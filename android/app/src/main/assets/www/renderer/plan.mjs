// Decides how a package is split into render chunks.
//   node plan.mjs --manifest manifest.json [--github-output]
// chunk count = clamp(ceil(total_frames / 600), 1, 60); frames are split as evenly as possible.
// Prints {total_frames,fps,chunks:[{index,start,end}]}; with --github-output also appends
// matrix=..., total_frames=..., fps=..., chunks=... to $GITHUB_OUTPUT.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FRAMES_PER_CHUNK = 600, MAX_CHUNKS = 60;

export function planChunks(total, perChunk = FRAMES_PER_CHUNK, maxChunks = MAX_CHUNKS) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`manifest total_frames must be a positive integer (got ${total})`);
  const n = Math.min(maxChunks, Math.max(1, Math.ceil(total / perChunk)));
  const base = Math.floor(total / n), extra = total % n;
  const chunks = []; let at = 0;
  for (let i = 0; i < n; i++) { const len = base + (i < extra ? 1 : 0); chunks.push({ index: i, start: at, end: at + len }); at += len; }
  return chunks;
}

export function makePlan(manifest, perChunk = FRAMES_PER_CHUNK) {
  const total = Number(manifest.total_frames), fps = Number(manifest.settings?.fps);
  if (!(fps >= 1 && fps <= 60)) throw new Error(`manifest settings.fps must be 1..60 (got ${manifest.settings?.fps})`);
  return { total_frames: total, fps, chunks: planChunks(total, perChunk) };
}

function main() {
  const argv = process.argv.slice(2);
  const get = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : undefined; };
  const mf = get('manifest');
  if (!mf) throw new Error('usage: node plan.mjs --manifest manifest.json [--github-output]');
  const perChunk = Number(process.env.PLAN_CHUNK_FRAMES) || FRAMES_PER_CHUNK; // env override is for tests
  const plan = makePlan(JSON.parse(fs.readFileSync(mf, 'utf8')), perChunk);
  console.log(JSON.stringify(plan));
  if (argv.includes('--github-output')) {
    const matrix = { include: plan.chunks.map((c) => ({ chunk: c.index, start: c.start, end: c.end })) };
    const out = process.env.GITHUB_OUTPUT;
    if (!out) throw new Error('--github-output needs $GITHUB_OUTPUT');
    fs.appendFileSync(out, `matrix=${JSON.stringify(matrix)}\ntotal_frames=${plan.total_frames}\nfps=${plan.fps}\nchunks=${plan.chunks.length}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { main(); } catch (e) { console.error('plan: ' + e.message); process.exit(1); }
}
