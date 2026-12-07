// End-to-end test: plan -> render chunks (stub page, real Chromium) -> mux -> ffprobe checks.
//   NODE_PATH=/opt/npm-tools/node_modules node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planChunks } from '../plan.mjs';
import { resolveRequest } from '../render.mjs';
import { buildFilter } from '../mux.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const R = path.join(here, '..');
const sh = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...o });
const FPS = 24, TOTAL = 97, W = 320, H = 180;

test('planChunks bounds and evenness', () => {
  assert.equal(planChunks(1).length, 1);
  assert.equal(planChunks(600).length, 1);
  assert.equal(planChunks(601).length, 2);
  assert.equal(planChunks(100000).length, 60);
  for (const t of [1, 97, 601, 1799, 18000, 100000]) {
    const c = planChunks(t);
    assert.equal(c[0].start, 0); assert.equal(c.at(-1).end, t);
    c.forEach((x, i) => { if (i) assert.equal(x.start, c[i - 1].end); });
    const lens = c.map((x) => x.end - x.start);
    assert.ok(Math.max(...lens) - Math.min(...lens) <= 1);
  }
});

test('static server is path traversal safe', () => {
  const root = '/srv/pkg', three = '/srv/three';
  assert.equal(resolveRequest('/manifest.json', root, three), '/srv/pkg/manifest.json');
  assert.equal(resolveRequest('/three/build/x.js', root, three), '/srv/three/build/x.js');
  assert.equal(resolveRequest('/../etc/passwd', root, three), null);
  assert.equal(resolveRequest('/%2e%2e/etc/passwd', root, three), null);
  assert.equal(resolveRequest('/three/../../etc/passwd', root, three), null);
});

test('buildFilter compensates amix without normalize', () => {
  const cues = [{ dur: 2, start: 0, volume: 1, fade_in: 0, fade_out: 0 }, { dur: 1, start: 1, volume: 0.5, fade_in: 0.2, fade_out: 0.2 }];
  assert.match(buildFilter(cues, 4, true), /normalize=0/);
  assert.match(buildFilter(cues, 4, false), /amix=[^;]*,volume=2/);
});

function makeFixture(dir) {
  fs.mkdirSync(path.join(dir, 'engine/renderer'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  fs.copyFileSync(path.join(here, 'stub/render.html'), path.join(dir, 'engine/renderer/render.html'));
  const gen = (name, src) => { const r = sh('ffmpeg', ['-y', '-loglevel', 'error', ...src, path.join(dir, 'audio', name)]); assert.equal(r.status, 0, r.stderr); };
  gen('tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=44100', '-ac', '1']);       // mono, natural end 3 s
  gen('loop.wav', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.5:sample_rate=48000']);                 // short, looped
  const manifest = { format: 'fbx-animator-render/2', job: 'test', three_version: '0.170.0',
    settings: { width: W, height: H, fps: FPS, background: '#15171b' },
    scenes: [{ id: 'a', name: 'A', path: 'scenes/a/scene.json', duration: 2, frames: 48, start_frame: 0 }, { id: 'b', name: 'B', path: 'scenes/b/scene.json', duration: 49 / 24, frames: 49, start_frame: 48 }],
    total_frames: TOTAL,
    audio: [{ file: 'audio/tone.wav', start: 0.5, volume: 0.8, fade_in: 0.3, fade_out: 0.3, end: null, loop: false },
            { file: 'audio/loop.wav', start: 1, volume: 0.3, fade_in: 0, fade_out: 0, end: 3, loop: true },
            { file: 'audio/missing.wav', start: 0, volume: 1, fade_in: 0, fade_out: 0, end: null, loop: false }] };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

const probe = (file, extra) => JSON.parse(sh('ffprobe', ['-v', 'error', '-of', 'json', ...extra, file]).stdout);
const chrome = fs.existsSync('/usr/bin/google-chrome') ? ['--chrome-path', '/usr/bin/google-chrome'] : [];

// Decode every frame as a gray 320x180 image and read the 16 block bits of its top row.
function readFrameNumbers(file) {
  const r = sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { encoding: 'buffer' });
  assert.equal(r.status, 0);
  const buf = r.stdout, size = W * H, nums = [];
  for (let f = 0; f < buf.length / size; f++) {
    let v = 0; for (let i = 0; i < 16; i++) v = (v << 1) | (buf[f * size + 8 * W + i * 16 + 8] > 128 ? 1 : 0);
    nums.push(v);
  }
  return nums;
}

test('plan -> render chunks -> mux', { timeout: 300000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtest-'));
  const pkg = path.join(tmp, 'pkg'); fs.mkdirSync(pkg);
  const manifest = makeFixture(pkg);
  const env = { ...process.env, PLAN_CHUNK_FRAMES: '40', GITHUB_OUTPUT: path.join(tmp, 'gho') };
  const p = sh('node', [path.join(R, 'plan.mjs'), '--manifest', path.join(pkg, 'manifest.json'), '--github-output'], { env });
  assert.equal(p.status, 0, p.stderr);
  const plan = JSON.parse(p.stdout);
  assert.equal(plan.chunks.length, 3);
  const gho = fs.readFileSync(env.GITHUB_OUTPUT, 'utf8');
  assert.match(gho, /^matrix=\{"include":\[\{"chunk":0,"start":0,"end":33\}/m);
  assert.match(gho, /^total_frames=97$/m);

  const parts = [];
  for (const c of plan.chunks) {
    const out = path.join(tmp, `part-${c.index}.mp4`);
    const r = sh('node', [path.join(R, 'render.mjs'), '--package', pkg, '--start', c.start, '--end', c.end, '--out', out, '--gl', 'software', '--progress-file', path.join(tmp, 'prog.json'), ...chrome], { env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /frame \d+\/\d+/);
    parts.push(out);
  }
  assert.ok(JSON.parse(fs.readFileSync(path.join(tmp, 'prog.json'), 'utf8')).frame > 0);

  const final = path.join(tmp, 'final.mp4');
  const m = sh('node', [path.join(R, 'mux.mjs'), '--manifest', path.join(pkg, 'manifest.json'), '--out', final, '--parts', ...parts]);
  assert.equal(m.status, 0, m.stdout + m.stderr);
  assert.match(m.stderr, /missing\.wav|audio cue 2/); // missing cue warned, not fatal

  const v = probe(final, ['-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets,width,height,codec_name,pix_fmt,avg_frame_rate']).streams[0];
  assert.equal(v.codec_name, 'h264'); assert.equal(v.pix_fmt, 'yuv420p');
  assert.equal(+v.nb_read_packets, TOTAL); assert.equal(v.width, W); assert.equal(v.height, H);
  const a = probe(final, ['-select_streams', 'a:0', '-show_entries', 'stream=codec_name,channels,sample_rate']).streams[0];
  assert.equal(a.codec_name, 'aac'); assert.equal(a.channels, 2); assert.equal(+a.sample_rate, 48000);
  const dur = (s) => +probe(final, ['-select_streams', s, '-show_entries', 'stream=duration']).streams[0].duration;
  const expected = TOTAL / FPS;
  assert.ok(Math.abs(dur('v:0') - expected) < 0.01, `video ${dur('v:0')} vs ${expected}`);
  assert.ok(Math.abs(dur('a:0') - expected) < 0.05, `audio ${dur('a:0')} vs ${expected}`);
  const fmtDur = +probe(final, ['-show_entries', 'format=duration']).format.duration;
  assert.ok(Math.abs(fmtDur - expected) < 0.05);

  // seamless joins: decoded frame numbers are exactly 0..96
  assert.deepEqual(readFrameNumbers(final), Array.from({ length: TOTAL }, (_, i) => i));

  // audio actually contains signal (and the first 0.4 s before the first cue is silent)
  const vol = sh('ffmpeg', ['-v', 'info', '-i', final, '-af', 'volumedetect', '-vn', '-f', 'null', '-']).stderr;
  const mean = /max_volume: (-?[\d.]+) dB/.exec(vol); assert.ok(mean && +mean[1] > -40 && +mean[1] <= 0, vol);
  const head = sh('ffmpeg', ['-v', 'info', '-t', '0.4', '-i', final, '-af', 'volumedetect', '-vn', '-f', 'null', '-']).stderr;
  assert.match(head, /max_volume: -(9\d|inf)/);

  // no cues => video only
  const m2 = { ...manifest, audio: [] }; const mf2 = path.join(tmp, 'm2.json'); fs.writeFileSync(mf2, JSON.stringify(m2));
  const f2 = path.join(tmp, 'noaudio.mp4');
  assert.equal(sh('node', [path.join(R, 'mux.mjs'), '--manifest', mf2, '--out', f2, '--parts', ...parts]).status, 0);
  assert.equal(probe(f2, ['-show_entries', 'stream=codec_type']).streams.length, 1);

  // render failure surfaces as a non-zero exit
  const bad = sh('node', [path.join(R, 'render.mjs'), '--package', pkg, '--start', '90', '--end', '200', '--out', path.join(tmp, 'bad.mp4'), '--gl', 'software', ...chrome], { env });
  assert.notEqual(bad.status, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('status.mjs writes status and chunk markers locally and never fails', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stest-'));
  const env = { ...process.env, STATUS_LOCAL_DIR: tmp };
  assert.equal(sh('node', [path.join(R, 'status.mjs'), '--job', 'j1', '--backend', 'github', '--phase', 'rendering', '--message', 'hi', '--total-frames', '97', '--chunks-total', '3'], { env }).status, 0);
  const s = JSON.parse(fs.readFileSync(path.join(tmp, 'status/j1.json'), 'utf8'));
  assert.equal(s.phase, 'rendering'); assert.equal(s.total_frames, 97); assert.equal(s.chunks_total, 3); assert.ok(s.updated);
  assert.equal(sh('node', [path.join(R, 'status.mjs'), '--job', 'j1', '--chunk', '2', '--frames', '31', '--seconds', '12.5'], { env }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'status/j1/chunks/2.json'), 'utf8')), { k: 2, frames: 31, seconds: 12.5 });
  const clean = { ...process.env }; for (const k of Object.keys(clean)) if (k.startsWith('R2_') || k === 'STATUS_LOCAL_DIR') delete clean[k];
  assert.equal(sh('node', [path.join(R, 'status.mjs'), '--job', 'j1', '--phase', 'done'], { env: clean }).status, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});
