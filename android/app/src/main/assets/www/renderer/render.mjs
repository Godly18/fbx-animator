// Renders frames [start,end) of the GLOBAL timeline of a render package to one part mp4.
//   node render.mjs --package <dir> --start N --end M --out part.mp4
//        [--crf 18] [--preset veryfast] [--gl auto|software|gpu] [--chrome-path P | --channel chrome]
//        [--progress-file p.json] [--frame-timeout 120]
// A static server rooted at <dir> serves /manifest.json, /engine/..., /scenes/..., /assets/..., /audio/...;
// /three/ is mapped to <this folder>/node_modules/three/. The page /engine/renderer/render.html provides
// window.__ready/__error/__info/__load(a,b)/__frame(g) (see the shared contract).
// Every chunk of a job uses identical encode settings so the parts can be joined with `-c copy`.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const die = (m) => { if (!isMain) return; console.error('render: ' + m); process.exit(1); };

const pkg = path.resolve(arg('package', 'package'));
const out = path.resolve(arg('out', 'part.mp4'));
const start = Number(arg('start', NaN)), end = Number(arg('end', NaN));
if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) die(`need integer --start N --end M with 0 <= N < M (got ${arg('start')}, ${arg('end')})`);
const crf = String(arg('crf', '18')), preset = arg('preset', 'veryfast');
const glMode = arg('gl', 'auto');
if (!['auto', 'software', 'gpu'].includes(glMode)) die('--gl must be auto, software or gpu');
const chromePath = arg('chrome-path', ''), channel = arg('channel', '');
const progressFile = arg('progress-file', '');
const frameTimeoutMs = Number(arg('frame-timeout', 120)) * 1000;
const pagePath = arg('page-path', '/engine/renderer/render.html');
const threeDir = path.resolve(arg('three-dir', path.join(here, 'node_modules', 'three')));
const GOP = '60';

async function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try { return (await import(name)).chromium; } catch { /* try next */ }
  }
  // ESM ignores NODE_PATH, so honour it by hand.
  for (const dir of (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of ['playwright', 'playwright-core']) {
      try { return createRequire(path.join(dir, 'x.js'))(name).chromium; } catch { /* next */ }
    }
  }
  throw new Error('Playwright is not installed (run `npm install` in this folder)');
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.fbx': 'application/octet-stream', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wasm': 'application/wasm', '.map': 'application/json', '.svg': 'image/svg+xml' };
function within(base, rel) {
  const b = path.resolve(base), f = path.resolve(b, '.' + path.sep + rel);
  return f === b || f.startsWith(b + path.sep) ? f : null;
}
export function resolveRequest(pathname, root, three) {
  let p; try { p = decodeURIComponent(pathname); } catch { return null; }
  if (p.includes('\0')) return null;
  if (p.startsWith('/three/')) return within(three, p.slice(7));
  return within(root, p.slice(1));
}
const server = http.createServer((req, res) => {
  const file = resolveRequest(new URL(req.url, 'http://x').pathname, pkg, threeDir);
  let st = null; try { st = file && fs.statSync(file); } catch { /* 404 */ }
  if (!st || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

const SOFT = ['--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'];
const GPU = ['--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface', '--no-sandbox', '--ignore-gpu-blocklist', '--enable-webgl'];

const withTimeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} took longer than ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(t)); };

async function openPage(chromium, mode, size, base) {
  const args = mode === 'gpu' ? GPU : SOFT;
  let browser;
  const bundled = () => chromium.launch({ args });
  if (chromePath) {
    try { browser = await chromium.launch({ executablePath: chromePath, args }); }
    catch (e) { console.log(`[render] could not start ${chromePath} (${String(e.message).split('\n')[0]}); using Playwright's Chromium`); }
  } else if (channel) {
    try { browser = await chromium.launch({ channel, args }); }
    catch (e) { console.log(`[render] channel "${channel}" not available (${String(e.message).split('\n')[0]}); using Playwright's Chromium`); }
  }
  if (!browser) browser = await bundled();
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 1 });
  const crashed = new Promise((_, rej) => { page.on('crash', () => rej(new Error('the render page crashed (out of memory?)'))); page.on('close', () => rej(new Error('the render page was closed unexpectedly'))); });
  crashed.catch(() => {});
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !m.text().includes('GL Driver Message')) console.log('[page]', m.text()); });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  browser.on('disconnected', () => console.log('[render] browser disconnected'));
  await page.goto(base + pagePath);
  await withTimeout(page.waitForFunction('window.__ready === true || !!window.__error', null, { timeout: 0 }), 10 * 60 * 1000, 'loading the render page');
  const err = await page.evaluate('window.__error');
  if (err) { await browser.close().catch(() => {}); throw new Error('render page failed to start:\n' + err); }
  const info = await page.evaluate('window.__info');
  if (!info) { await browser.close().catch(() => {}); throw new Error('render page did not provide window.__info'); }
  return { browser, page, info, crashed };
}

const isSoftware = (info) => info.software === true || /swiftshader|llvmpipe|software/i.test(String(info.gl || ''));

let ff = null, browser = null;
async function main() {
  const chromium = await loadPlaywright();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let size = { width: 640, height: 360 };
  try { const s = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8')).settings || {}; if (s.width > 0 && s.height > 0) size = { width: s.width, height: s.height }; } catch { /* page reports its own error */ }

  let h;
  if (glMode === 'software') h = await openPage(chromium, 'software', size, base);
  else {
    let gpu = null;
    try { gpu = await openPage(chromium, 'gpu', size, base); } catch (e) { console.log('[render] GPU mode failed: ' + String(e.message).split('\n')[0]); }
    if (gpu && !isSoftware(gpu.info)) h = gpu;
    else {
      if (glMode === 'gpu' && gpu) console.log('[render] --gl gpu requested but the page reports software WebGL; continuing anyway');
      if (glMode === 'gpu' && gpu) h = gpu;
      else { if (gpu) { console.log('[render] no hardware WebGL available, switching to software'); await gpu.browser.close().catch(() => {}); } h = await openPage(chromium, 'software', size, base); }
    }
  }
  browser = h.browser;
  const { page, info, crashed } = h;
  const total = info.total_frames;
  if (Number.isInteger(total) && end > total) throw new Error(`--end ${end} is beyond the timeline (${total} frames)`);
  const fps = info.fps, n = end - start;
  console.log(`Rendering frames [${start}, ${end}) = ${n} frame(s) at ${info.width}x${info.height}, ${fps} fps. WebGL: ${info.gl} (${isSoftware(info) ? 'software' : 'hardware'})`);

  const loaded = await Promise.race([page.evaluate(([a, b]) => window.__load(a, b), [start, end]), crashed]);
  console.log('Loaded scenes: ' + JSON.stringify(loaded?.scenes ?? loaded));

  fs.mkdirSync(path.dirname(out), { recursive: true });
  ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
    '-an', '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-pix_fmt', 'yuv420p', '-r', String(fps), '-g', GOP,
    '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
  let ffFailed = null;
  const ffDone = new Promise((resolve, reject) => {
    ff.on('error', (e) => { ffFailed = e; reject(new Error('could not run ffmpeg: ' + e.message)); });
    ff.on('close', (code) => { if (code === 0) resolve(); else { ffFailed = new Error('ffmpeg exited with code ' + code); reject(ffFailed); } });
  });
  ffDone.catch(() => {});
  ff.stdin.on('error', () => {}); // ffmpeg's own exit code reports the failure

  const t0 = Date.now();
  const writeProgress = (i) => {
    if (!progressFile) return;
    const el = (Date.now() - t0) / 1000;
    try { fs.writeFileSync(progressFile, JSON.stringify({ start, end, frame: i, frames: n, elapsed: +el.toFixed(1), eta: +((el / Math.max(i, 1)) * (n - i)).toFixed(1) })); } catch { /* ignore */ }
  };
  for (let i = 0; i < n; i++) {
    if (ffFailed) throw ffFailed;
    const g = start + i;
    let b64;
    try { b64 = await withTimeout(Promise.race([page.evaluate((x) => window.__frame(x), g), crashed]), frameTimeoutMs, `frame ${g}`); }
    catch (e) { throw new Error(`frame ${g} failed: ${e.message}`); }
    if (typeof b64 !== 'string' || b64.length < 16) throw new Error(`frame ${g}: the page returned no image`);
    if (!ff.stdin.write(Buffer.from(b64, 'base64'))) await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), ffDone.catch(() => {})]);
    if (i % 10 === 0 || i === n - 1) {
      const el = (Date.now() - t0) / 1000, eta = (el / (i + 1)) * (n - i - 1);
      console.log(`frame ${i + 1}/${n} (global ${g})  ${el.toFixed(0)}s elapsed, about ${eta.toFixed(0)}s left`);
      writeProgress(i + 1);
    }
  }
  ff.stdin.end();
  await ffDone;
  writeProgress(n);
  console.log(`Wrote ${out} (${(fs.statSync(out).size / 1048576).toFixed(2)} MB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

if (isMain) {
  let code = 0;
  try { await main(); } catch (e) { console.error('render failed: ' + (e && e.message || e)); code = 1; }
  finally {
    if (ff && ff.exitCode === null) ff.kill();
    try { if (browser) await withTimeout(browser.close(), 15000, 'closing the browser'); } catch { /* ignore */ }
    server.close();
  }
  process.exit(code);
}
