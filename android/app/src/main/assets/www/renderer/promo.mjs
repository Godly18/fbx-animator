// "Like and subscribe" clip: inserted into the finished video at the beginning, middle and end.
//   manifest.promo = { file: 'promo/clip.mp4', positions: { start: true, middle: true, end: true } }
// The clip is first normalised (frame size, fps, pixel format, AAC 48 kHz stereo; silent audio if it has none), then the main video is
// cut at the middle and everything is joined with ffmpeg's concat filter. No promo => nothing here runs and the video is copied as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const run = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...o });
const f3 = (x) => (+x).toFixed(3);

export function promoPositions(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  return { start: p.start !== false, middle: p.middle !== false, end: p.end !== false };
}

/**
 * Where the middle clip goes (seconds, a whole frame). Best place first: a scene boundary near the middle (a natural cut), then a gap between
 * two subtitles near the middle, else the exact middle. Boundaries closer than 8% of the video to either end are not used.
 */
export function middleCut(manifest, total, fps) {
  const mid = total / 2, margin = total * 0.08;
  const ok = (t) => t > margin && t < total - margin;
  const nearest = (list) => list.filter(ok).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
  const bounds = (manifest.scenes || []).map((s) => s.start_frame / fps).filter((t) => t > 0);
  let t = nearest(bounds);
  if (t == null) {
    const cues = ((manifest.subtitles && manifest.subtitles.cues) || []).slice().sort((a, b) => a.start - b.start);
    const gaps = []; let reach = 0;
    for (const c of cues) { if (c.start > reach + 0.05) gaps.push((reach + c.start) / 2); reach = Math.max(reach, c.end); }
    if (total - reach > 0.05) gaps.push((reach + total) / 2);
    t = nearest(gaps);
  }
  if (t == null) t = mid;
  return Math.round(t * fps) / fps;
}

/** The order of pieces in the final video: [{kind:'clip'} | {kind:'main', from, to}] with main pieces in seconds. */
export function promoSegments(manifest, total, fps) {
  const pos = promoPositions(manifest.promo && manifest.promo.positions);
  const segs = [];
  if (pos.start) segs.push({ kind: 'clip' });
  if (pos.middle && total > 1) {
    const m = middleCut(manifest, total, fps);
    segs.push({ kind: 'main', from: 0, to: m }, { kind: 'clip' }, { kind: 'main', from: m, to: total });
  } else segs.push({ kind: 'main', from: 0, to: total });
  if (pos.end) segs.push({ kind: 'clip' });
  return segs;
}

/** Filter graph. Inputs: 0 = main video, 1 = normalised clip (video+audio), 2 = silence for the main video when it has no audio track. */
export function buildPromoFilter(segs, { fps, mainHasAudio }) {
  const clips = segs.filter((s) => s.kind === 'clip').length;
  const parts = [];
  if (clips) {
    parts.push(`[1:v]split=${clips}${Array.from({ length: clips }, (_, i) => `[cv${i}]`).join('')}`);
    parts.push(`[1:a]asplit=${clips}${Array.from({ length: clips }, (_, i) => `[ca${i}]`).join('')}`);
  }
  const ma = mainHasAudio ? '0:a' : '2:a';
  const labels = []; let ci = 0, mi = 0;
  for (const s of segs) {
    if (s.kind === 'clip') { labels.push(`[cv${ci}][ca${ci}]`); ci++; continue; }
    const a = Math.round(s.from * fps), b = Math.round(s.to * fps);
    parts.push(`[0:v]trim=start_frame=${a}:end_frame=${b},setpts=PTS-STARTPTS,fps=${fps}[mv${mi}]`);
    parts.push(`[${ma}]atrim=${f3(a / fps)}:${f3(b / fps)},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[ma${mi}]`);
    labels.push(`[mv${mi}][ma${mi}]`); mi++;
  }
  parts.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=1[vout][aout]`);
  return parts.join(';');
}

export function hasStream(file, type, runner = run) {
  const r = runner('ffprobe', ['-v', 'error', '-select_streams', type === 'audio' ? 'a' : 'v', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]);
  return /\S/.test(r.stdout || '');
}

/** Make `clip` match the video: size (letterboxed), fps, yuv420p, AAC 48k stereo. */
export function normalizeClip({ clip, out, width, height, fps, runner = run }) {
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},format=yuv420p`;
  const withAudio = hasStream(clip, 'audio', runner);
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', clip];
  if (!withAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  args.push('-map', '0:v:0', '-map', withAudio ? '0:a:0' : '1:a:0', '-vf', vf);
  if (withAudio) args.push('-af', 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-shortest', '-movflags', '+faststart', out);
  const r = runner('ffmpeg', args);
  if (r.status !== 0) throw new Error('promo clip could not be read: ' + (r.stderr || '').slice(-1200));
}

/** Insert the clip into `main` and write `out`. Returns the piece list. */
export function applyPromo({ main, clip, out, manifest, total, runner = run }) {
  const fps = Number(manifest.settings.fps), W = Number(manifest.settings.width), H = Number(manifest.settings.height);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'promo-'));
  try {
    const norm = path.join(tmp, 'clip.mp4');
    normalizeClip({ clip, out: norm, width: W, height: H, fps, runner });
    const segs = promoSegments(manifest, total, fps);
    const mainHasAudio = hasStream(main, 'audio', runner);
    const filter = buildPromoFilter(segs, { fps, mainHasAudio });
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', main, '-i', norm];
    if (!mainHasAudio) args.push('-f', 'lavfi', '-t', f3(total), '-i', 'anullsrc=r=48000:cl=stereo');
    args.push('-filter_complex', filter, '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', out);
    const r = runner('ffmpeg', args);
    if (r.status !== 0) throw new Error('inserting the promo clip failed: ' + (r.stderr || r.error?.message || 'exit ' + r.status).slice(-1500));
    return segs;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
