// Renders a render package (scene.glb + render.json made by the app) to an mp4.
//   node render.mjs --package <folder> --out video.mp4 [--page render.html] [--frames N]
// Starts a tiny static server, opens render.html in headless Chromium (software WebGL, so no GPU is needed),
// asks the page for every frame as a PNG and streams them into ffmpeg (H.264, yuv420p, faststart).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const pkg = path.resolve(arg('package', 'package'));
const out = path.resolve(arg('out', 'video.mp4'));
const pageFile = path.resolve(arg('page', path.join(here, 'render.html')));
const www = path.resolve(arg('www', path.join(here, '..', 'android', 'app', 'src', 'main', 'assets', 'www')));
const limit = Number(arg('frames', 0));
const crf = arg('crf', '18');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.glb': 'model/gltf-binary', '.css': 'text/css' };
function within(base, rel) { const b = path.resolve(base), f = path.resolve(b, '.' + path.sep + rel); return f === b || f.startsWith(b + path.sep) ? f : null; }
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = p.startsWith('/www/') ? within(www, p.slice(5)) : p.startsWith('/pkg/') ? within(pkg, p.slice(5)) : p === '/' || p === '/render.html' ? pageFile : within(here, p.slice(1));
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'] });
let ff = null;
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !m.text().includes('GL Driver Message')) console.log('[page]', m.text()); });
  page.on('pageerror', (e) => { throw e; });
  await page.goto(base + '/');
  await page.waitForFunction('window.__ready === true || !!window.__error', null, { timeout: 15 * 60 * 1000 });
  const err = await page.evaluate('window.__error'); if (err) throw new Error('Render page failed:\n' + err);
  const info = await page.evaluate('window.__info');
  const frames = limit > 0 ? Math.min(limit, info.frames) : info.frames;
  console.log(`Rendering ${frames} frame(s) at ${info.width}x${info.height}, ${info.fps} fps (${info.glVersion}). In view: ${(info.objects?.included || []).join(', ')}. Left out: ${(info.objects?.left_out || []).join(', ') || 'nothing'}.`);

  fs.mkdirSync(path.dirname(out), { recursive: true });
  ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(info.fps), '-c:v', 'png', '-i', '-',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', crf, '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((resolve, reject) => { ff.on('error', reject); ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg exited with code ' + code)))); });
  ff.stdin.on('error', () => {}); // ffmpeg's own exit code reports the failure

  const t0 = Date.now();
  for (let i = 0; i < frames; i++) {
    const b64 = await page.evaluate((n) => window.__frame(n), i);
    if (!ff.stdin.write(Buffer.from(b64, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r));
    if (i % 10 === 0 || i === frames - 1) {
      const el = (Date.now() - t0) / 1000, eta = (el / (i + 1)) * (frames - i - 1);
      console.log(`frame ${i + 1}/${frames}  ${el.toFixed(0)}s elapsed, about ${eta.toFixed(0)}s left`);
    }
  }
  ff.stdin.end(); await done;
  console.log(`Wrote ${out} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
} finally {
  if (ff && ff.exitCode === null) ff.kill();
  await browser.close(); server.close();
}
