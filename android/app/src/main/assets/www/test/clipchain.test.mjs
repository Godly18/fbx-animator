import assert from 'node:assert/strict';
import { mergeTrack, lerpKeys, slerpKeys } from '../clipmath.js';

const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);
const REST = [0, 0, 0];
// five clips of one bone ("Spine" position channel): clip i moves x from i to i+1 over `dur` seconds
const clip = (i, dur) => [[0, i, 0, 0], [dur, i + 1, 0, 0]];
let track = []; let t0 = 2.0; const spans = [];
for (let i = 0; i < 5; i++) {
  const dur = 3 + i * 0.25, end = t0 + dur;
  track = mergeTrack(track, clip(i * 10, dur), { start: t0, speed: 1, blend: 0.2, end, rest: REST });
  spans.push([t0, end]); t0 = end + 0.2;
}
// before the first clip: rest pose, no drift towards clip 1's first key
for (const t of [0, 0.5, 1.0, 1.7, 1.79]) near(lerpKeys(track, t)[0], 0);
// middle of each segment: exactly that clip's motion (i*10 + 0.5)
spans.forEach(([a, b], i) => near(lerpKeys(track, (a + b) / 2)[0], i * 10 + 0.5));
// keys are sorted and unique in time
for (let i = 1; i < track.length; i++) assert.ok(track[i][0] > track[i - 1][0]);
// no leftover keys from other clips: every key is the hold, the clip's own keys, or its end hold
// at the start of clip 2 the pose blends from clip 1's last pose (x=10... end of clip 1 = 1) to clip 2's first (10)
near(lerpKeys(track, spans[0][1])[0], 1); near(lerpKeys(track, spans[1][0])[0], 10); near(lerpKeys(track, spans[1][0] - 0.1)[0], 5.5);
// blend longer than the gap is handled by the caller; blend 0 still holds 1 ms before so nothing slides
const hard = mergeTrack([[0, 5, 0, 0]], [[0, 9, 0, 0], [1, 9, 0, 0]], { start: 3, blend: 0, end: 4, rest: REST });
near(lerpKeys(hard, 2.5)[0], 5); near(lerpKeys(hard, 3)[0], 9); near(lerpKeys(hard, 2.998)[0], 5);
// keys outside the range stay, keys inside are replaced
const ex = [[0, 0, 0, 0], [1, 1, 0, 0], [5, 7, 0, 0], [9, 3, 0, 0]];
const m = mergeTrack(ex, [[0, 100, 0, 0], [2, 200, 0, 0]], { start: 4, blend: 0.5, end: 6, rest: REST });
assert.ok(!m.some((k) => k[1] === 7), 'old key at 5 replaced');
near(lerpKeys(m, 3.5)[0], lerpKeys(ex, 3.5)[0]); // hold key = the old motion at start - blend
assert.ok(m.some((k) => k[0] === 9 && k[1] === 3), 'later key kept'); assert.ok(m.some((k) => k[0] === 1 && k[1] === 1));
near(lerpKeys(m, 6)[0], 200);
// speed 2: half the length
const fast = mergeTrack([], [[0, 0, 0, 0], [4, 8, 0, 0]], { start: 1, speed: 2, blend: 0.2, end: 3, rest: REST });
near(lerpKeys(fast, 2)[0], 4); near(lerpKeys(fast, 3)[0], 8);
// end hold when the clip's keys stop before its duration
const short = mergeTrack([], [[0, 1, 0, 0], [1, 2, 0, 0]], { start: 0, end: 3, rest: REST });
assert.ok(short.some((k) => Math.abs(k[0] - 3) < 1e-6 && k[1] === 2));
// start 0 behaves like a plain insert (no hold before)
assert.equal(mergeTrack([], [[0, 1, 0, 0]], { start: 0, end: 0 }).length, 1);
// quaternions: hold key slerps the old rotation; a bone with no keys holds its rest rotation
const qid = [0, 0, 0, 1], qz = [0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)];
const q1 = mergeTrack([], [[0, ...qz], [1, ...qz]], { start: 2, blend: 0.2, end: 3, isQuat: true, rest: qid });
const at = slerpKeys(q1, 1.0); near(at[2], 0); near(at[3], 1);
const qold = mergeTrack([[0, ...qid], [4, ...qz]], [[0, ...qid], [1, ...qid]], { start: 2, blend: 0.2, end: 3, isQuat: true, rest: qid });
const held = slerpKeys(qold, 1.8); const exp = slerpKeys([[0, ...qid], [4, ...qz]], 1.8); near(held[2], exp[2], 1e-6);
console.log('clipchain tests ok');
