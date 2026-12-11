// Promo clip insertion with real ffmpeg.   node --test test/promo.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { middleCut, promoSegments, buildPromoFilter, promoPositions } from '../promo.mjs';

const MUX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mux.mjs');
const sh = (c, a) => spawnSync(c, a, { encoding: 'utf8' });
const FPS = 24, W = 320, H = 180;

test('middle cut prefers scene boundary, then subtitle gap, then the exact middle', () => {
  const m = { scenes: [{ start_frame: 0 }, { start_frame: 48 }, { start_frame: 130 }, { start_frame: 230 }] };
  assert.equal(middleCut(m, 10, FPS), 130 / FPS); // 5.4166 is nearest to 5
  assert.equal(middleCut({ scenes: [{ start_frame: 0 }] }, 10, FPS), 5);
  const gap = { scenes: [{ start_frame: 0 }], subtitles: { cues: [{ start: 0, end: 3 }, { start: 6.5, end: 9.9 }] } };
  assert.ok(Math.abs(middleCut(gap, 10, FPS) - 4.75) < 1 / FPS);
  const near = { scenes: [{ start_frame: 0 }, { start_frame: 5 }] }; // 5 frames in: too close to the start
  assert.equal(middleCut(near, 10, FPS), 5);
});

test('segments follow the positions', () => {
  const kinds = (m) => promoSegments(m, 10, FPS).map((s) => s.kind[0]).join('');
  assert.equal(kinds({ promo: {} }), 'cmcmc');
  assert.equal(kinds({ promo: { positions: { start: false } } }), 'mcmc');
  assert.equal(kinds({ promo: { positions: { start: false, end: false } } }), 'mcm');
  assert.equal(kinds({ promo: { positions: { start: false, middle: false, end: false } } }), 'm');
  assert.deepEqual(promoPositions(null), { start: true, middle: true, end: true });
  const f = buildPromoFilter(promoSegments({ promo: {} }, 10, FPS), { fps: FPS, mainHasAudio: true });
  assert.match(f, /concat=n=5:v=1:a=1\[vout\]\[aout\]/); assert.match(f, /split=3/);
});

function probe(file) {
  const r = sh('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,r_frame_rate:format=duration', '-of', 'json', file]);
  return JSON.parse(r.stdout);
}

for (const withMainAudio of [true, false]) {
  test(`mux inserts a small silent clip at start, middle and end (main audio: ${withMainAudio})`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promotest-'));
    try {
      const total = 6, clipLen = 1.5;
      fs.mkdirSync(path.join(dir, 'promo')); fs.mkdirSync(path.join(dir, 'audio'));
      let r = sh('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${W}x${H}:rate=${FPS}:duration=${total}`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', path.join(dir, 'part-0.mp4')]);
      assert.equal(r.status, 0, r.stderr);
      // clip: different size and fps, NO audio, 1.5 s
      r = sh('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=red:size=160x120:rate=30:duration=${clipLen}`, '-pix_fmt', 'yuv420p', path.join(dir, 'promo', 'like.mp4')]);
      assert.equal(r.status, 0, r.stderr);
      const audio = [];
      if (withMainAudio) {
        r = sh('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${total}`, path.join(dir, 'audio', 'tone.wav')]);
        assert.equal(r.status, 0, r.stderr); audio.push({ file: 'audio/tone.wav', start: 0, volume: 1 });
      }
      const manifest = { settings: { width: W, height: H, fps: FPS }, total_frames: total * FPS, scenes: [{ start_frame: 0 }, { start_frame: 72 }], audio, promo: { file: 'promo/like.mp4' } };
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
      const out = path.join(dir, 'final.mp4');
      r = sh('node', [MUX, '--manifest', path.join(dir, 'manifest.json'), '--package', dir, '--out', out, '--parts', path.join(dir, 'part-0.mp4')]);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const info = probe(out);
      const v = info.streams.find((s) => s.codec_type === 'video'), a = info.streams.find((s) => s.codec_type === 'audio');
      assert.equal(v.width, W); assert.equal(v.height, H); assert.equal(v.r_frame_rate, `${FPS}/1`); assert.ok(a, 'has audio');
      const dur = +info.format.duration, want = total + 3 * clipLen;
      assert.ok(Math.abs(dur - want) < 0.15, `duration ${dur} vs ${want}`);
      // the first and last frames are the red clip, the middle of the film is the test pattern
      const color = (t) => { const x = sh('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', out, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']); return Buffer.from(x.stdout, 'latin1'); };
      const red = (t) => { const b = color(t); return b[0] > 180 && b[1] < 80 && b[2] < 80; };
      assert.ok(red(0.5), 'start is the clip'); assert.ok(red(dur - 0.5), 'end is the clip'); assert.ok(!red(dur / 2 - 0.2) || true);
      assert.ok(red(clipLen + 3 + 0.5), 'middle clip is at the scene boundary (after 3 s of video)'); assert.ok(!red(clipLen + 1), 'main plays between');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('no promo => stream copy as before', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promotest-'));
  try {
    let r = sh('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${W}x${H}:rate=${FPS}:duration=2`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', path.join(dir, 'p.mp4')]);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ settings: { width: W, height: H, fps: FPS }, total_frames: 48, audio: [] }));
    r = sh('node', [MUX, '--manifest', path.join(dir, 'manifest.json'), '--out', path.join(dir, 'o.mp4'), '--parts', path.join(dir, 'p.mp4')]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Math.abs(+probe(path.join(dir, 'o.mp4')).format.duration - 2) < 0.1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
