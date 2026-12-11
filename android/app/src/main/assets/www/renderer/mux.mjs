// Joins render parts and mixes the manifest's audio cues into the final mp4.
//   node mux.mjs --manifest manifest.json --out final.mp4 [--package <dir>] --parts part-0.mp4 part-1.mp4 ...
// Video is copied (concat demuxer, no re-encode). Audio: per cue trim/loop, fades, volume, delay to its global
// start, all padded to the full length, summed WITHOUT amix's 1/N attenuation, limited, then AAC 192k stereo 48 kHz,
// trimmed to exactly total_frames/fps. No usable cues => video only.
// If manifest.promo names a clip, it is inserted at the start / middle / end afterwards (that one step re-encodes; see promo.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { applyPromo } from './promo.mjs';

const run = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...o });

export function amixHasNormalize() {
  const r = run('ffmpeg', ['-hide_banner', '-h', 'filter=amix']);
  return /\bnormalize\b/.test((r.stdout || '') + (r.stderr || ''));
}

export function probeDuration(file) {
  const r = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  const d = parseFloat((r.stdout || '').trim());
  return Number.isFinite(d) ? d : null;
}

const f3 = (x) => (+x).toFixed(3);

// Resolve cues into usable ones: [{file, start, dur, loop, volume, fade_in, fade_out}]
export function resolveCues(manifest, pkgDir, total, { probe = probeDuration, exists = fs.existsSync, warn = console.warn } = {}) {
  const cues = [];
  for (const [i, c] of (manifest.audio || []).entries()) {
    const file = path.resolve(pkgDir, c.file || '');
    if (!c.file || !exists(file)) { warn(`mux: warning: audio cue ${i} (${c.file}) not found, skipped`); continue; }
    const start = Math.max(0, Number(c.start) || 0);
    if (start >= total) { warn(`mux: warning: audio cue ${i} starts after the end of the video, skipped`); continue; }
    const loop = !!c.loop;
    const room = total - start;
    const wanted = c.end != null && Number.isFinite(Number(c.end)) ? Number(c.end) - start : Infinity;
    let dur = Math.min(room, wanted);
    if (!loop) {
      const nat = probe(file);
      if (nat == null) { warn(`mux: warning: cannot read audio cue ${i} (${c.file}), skipped`); continue; }
      dur = Math.min(dur, nat);
    }
    if (!(dur > 0.001)) { warn(`mux: warning: audio cue ${i} has no duration, skipped`); continue; }
    cues.push({ file, start, dur, loop, volume: c.volume == null ? 1 : Number(c.volume), fade_in: Math.max(0, Number(c.fade_in) || 0), fade_out: Math.max(0, Number(c.fade_out) || 0) });
  }
  return cues;
}

export function buildFilter(cues, total, hasNormalize) {
  const parts = [], labels = [];
  cues.forEach((c, i) => {
    const ch = [`aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`, `atrim=0:${f3(c.dur)}`, 'asetpts=PTS-STARTPTS'];
    const fi = Math.min(c.fade_in, c.dur), fo = Math.min(c.fade_out, c.dur);
    if (fi > 0) ch.push(`afade=t=in:st=0:d=${f3(fi)}`);
    if (fo > 0) ch.push(`afade=t=out:st=${f3(c.dur - fo)}:d=${f3(fo)}`);
    if (c.volume !== 1) ch.push(`volume=${c.volume}`);
    const ms = Math.round(c.start * 1000);
    if (ms > 0) ch.push(`adelay=${ms}|${ms}`);
    ch.push(`apad=whole_dur=${f3(total)}`); // every input lives the whole time, so any amix scaling stays a constant 1/N
    parts.push(`[${i}:a]${ch.join(',')}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  const n = cues.length;
  let mix;
  if (n === 1) mix = `${labels[0]}anull`;
  else mix = `${labels.join('')}amix=inputs=${n}:duration=longest:dropout_transition=0${hasNormalize ? ':normalize=0' : ',volume=' + n}`;
  parts.push(`${mix},alimiter=limit=0.95:level=0,atrim=0:${f3(total)},asetpts=PTS-STARTPTS[aout]`);
  return parts.join(';');
}

export function buildArgs({ listFile, cues, total, out, hasNormalize }) {
  const a = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile];
  for (const c of cues) { if (c.loop) a.push('-stream_loop', '-1'); a.push('-i', c.file); }
  if (!cues.length) return [...a, '-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart', out];
  // The input indexes of the cues start at 1 (0 is the video list), so shift the filter labels.
  const filter = buildFilter(cues, total, hasNormalize).replace(/\[(\d+):a\]/g, (_, d) => `[${+d + 1}:a]`);
  return [...a, '-filter_complex', filter, '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', out];
}

function main() {
  const argv = process.argv.slice(2);
  const get = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : undefined; };
  const mf = get('manifest'), out = get('out');
  const pi = argv.indexOf('--parts');
  const parts = [];
  if (pi >= 0) for (let i = pi + 1; i < argv.length && !argv[i].startsWith('--'); i++) parts.push(argv[i]);
  if (!mf || !out || !parts.length) throw new Error('usage: node mux.mjs --manifest manifest.json --out final.mp4 [--package dir] --parts part-0.mp4 ...');
  const manifest = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const pkgDir = path.resolve(get('package') || path.dirname(mf));
  const fps = Number(manifest.settings?.fps), frames = Number(manifest.total_frames);
  const total = frames / fps;
  for (const p of parts) if (!fs.existsSync(p)) throw new Error('missing part: ' + p);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-'));
  try {
    const listFile = path.join(tmp, 'list.txt');
    fs.writeFileSync(listFile, parts.map((p) => `file '${path.resolve(p).replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    const cues = resolveCues(manifest, pkgDir, total);
    console.log(`mux: ${parts.length} part(s), ${frames} frames @ ${fps} fps = ${total.toFixed(3)} s, ${cues.length} audio cue(s)`);
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    const promoFile = manifest.promo && manifest.promo.file ? path.resolve(pkgDir, manifest.promo.file) : null;
    const usePromo = !!promoFile && fs.existsSync(promoFile);
    if (manifest.promo && manifest.promo.file && !usePromo) console.warn(`mux: warning: promo clip ${manifest.promo.file} not found in the package, skipped`);
    const finalOut = path.resolve(out);
    const stage = usePromo ? path.join(tmp, 'main.mp4') : finalOut;
    const args = buildArgs({ listFile, cues, total, out: stage, hasNormalize: cues.length > 1 && amixHasNormalize() });
    const r = run('ffmpeg', args);
    if (r.status !== 0) throw new Error('ffmpeg failed: ' + (r.stderr || r.error?.message || 'exit ' + r.status).slice(-2000));
    if (usePromo) {
      const segs = applyPromo({ main: stage, clip: promoFile, out: finalOut, manifest, total });
      console.log(`mux: promo clip inserted (${segs.filter((x) => x.kind === 'clip').length}x: ${segs.map((x) => x.kind === 'clip' ? 'clip' : `main ${x.from.toFixed(2)}-${x.to.toFixed(2)}`).join(', ')})`);
    }
    console.log(`mux: wrote ${out} (${(fs.statSync(out).size / 1048576).toFixed(2)} MB)`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { main(); } catch (e) { console.error('mux: ' + e.message); process.exit(1); }
}
