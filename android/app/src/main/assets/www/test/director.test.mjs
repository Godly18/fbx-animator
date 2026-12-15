import assert from 'node:assert/strict';
import { findStops, emotionKeys, cleanAction, solveCharacter, objectKeys, expandPlacements, progress, cruiseSpeed, yawToward, forward, wrap180, shotKeys, emotionWeights, cleanCustom, firstDeviation, defaultSpeedMps } from '../director.js';

const near = (a, b, e = 1e-3, m = '') => assert.ok(Math.abs(a - b) < e, `${m} ${a} vs ${b}`);
const nearV = (a, b, e = 1e-3) => a.forEach((x, i) => near(x, b[i], e, `[${i}]`));
const UPM = 1; // metres
const clipFor = (n) => ({ walk: { name: 'walk', duration: 1.0, stride: 1.4, loop: true }, run: { name: 'run', duration: 0.8, stride: 3.6, loop: true }, sit: { name: 'sit', duration: 2.0 }, wave: { name: 'wave', duration: 1.5 } }[n] || null);
const env = (extra = {}) => ({ upm: UPM, clipFor, idle: { name: 'idle', duration: 3 }, custom: {}, pointOf: (n) => (n === 'Teddy' ? [4, 2, 0] : null), rigged: true, ...extra });
const A = (o) => cleanAction({ character: 'Vinnie', ...o });

// --- axes: yaw 0 faces +Y, +90 faces -X (left), -90 faces +X (right)
nearV(forward(0), [0, 1]); nearV(forward(90), [-1, 0]); nearV(forward(-90), [1, 0]);
near(yawToward(1, 0), -90); near(yawToward(-1, 0), 90); near(yawToward(0, 1), 0); near(Math.abs(yawToward(0, -1)), 180, 1e-9);
near(wrap180(270), -90); near(wrap180(-190), 170);

// --- easing profile: starts and ends at rest, covers exactly L, monotonic
for (const ease of ['ease', 'linear', 'in', 'out']) {
  near(progress(10, 4, ease, 0), 0); near(progress(10, 4, ease, 4), 10);
  let last = -1; for (let t = 0; t <= 4; t += 0.05) { const s = progress(10, 4, ease, t); assert.ok(s >= last - 1e-9); last = s; }
}
near(progress(10, 4, 'ease', 0.05) < 0.05 * cruiseSpeed(10, 4, 'ease') ? 1 : 0, 1, 1e-9, 'slow start');

// --- one walk: Vinnie walks to [3, 4] (5 m) from the origin at the library stride
let sol = solveCharacter([A({ action: 'walk', target_position: [3, 4] })], { p: [0, 0, 0], yaw: 0 }, env());
let s0 = sol.segments.find((s) => s.kind === 'move');
near(s0.t0, 0); near(s0.t1, 5 / 1.4 + 0.35, 1e-3, 'duration from distance'); nearV(s0.to.p, [3, 4, 0]);
near(s0.to.yaw, yawToward(3, 4)); // faces the target after the walk
nearV(s0.stateAt(s0.t0 + (s0.t1 - s0.t0) / 2).p.map((v) => v / 5), [0.3, 0.4, 0], 0.2); // somewhere along the line
const k = objectKeys(sol, { p: [0, 0, 0], yaw: 0 });
nearV(k.p[0].slice(1), [0, 0, 0]); nearV(k.p[k.p.length - 1].slice(1), [3, 4, 0]); assert.ok(k.p.length > 10, 'dense keys while moving');
for (let i = 1; i < k.p.length; i++) assert.ok(k.p[i][0] > k.p[i - 1][0]);
// the walk clip is placed in whole cycles at the speed that matches the distance covered
let pl = expandPlacements(sol).filter((p) => p.name === 'walk'); assert.ok(pl.length >= 3);
const cyc = pl[0].end - pl[0].start; near(cyc, 1 / pl[0].speed, 1e-3); near(pl[0].start, 0);
assert.ok(pl[0].inPlace, 'locomotion clips are played in place; the object carries the motion');
near(pl.length * cyc, s0.t1 - s0.t0, cyc + 1e-6);

// --- explicit duration changes the clip speed, not the distance
sol = solveCharacter([A({ action: 'walk', target_position: [0, 5], duration: 10 })], { p: [0, 0, 0], yaw: 0 }, env());
s0 = sol.segments.find((s) => s.kind === 'move'); near(s0.t1, 10); nearV(s0.to.p, [0, 5, 0]);
pl = expandPlacements(sol).filter((p) => p.name === 'walk'); assert.ok(pl[0].speed < 0.6, `slow walk plays the clip slowly (${pl[0].speed})`);
assert.ok(sol.notes.length === 0, sol.notes.join(';'));

// --- chaining: no start_time follows the previous block; later start_time leaves an idle gap; positions chain
sol = solveCharacter([
  A({ action: 'walk', target_position: [3, 0], start_time: 2 }),
  A({ action: 'walk', target_position: [3, 6] }),              // starts where the first ended
  A({ action: 'wave', start_time: 20 }),                        // gap of idle in between
  A({ action: 'walk', target_position: [0, 6] }),
], { p: [0, 0, 0], yaw: 0 }, env());
const m = sol.segments.filter((s) => s.kind === 'move');
near(m[0].t0, 2); near(m[1].t0, m[0].t1); nearV(m[1].from.p, [3, 0, 0]); nearV(m[1].to.p, [3, 6, 0]);
assert.equal(sol.segments[0].kind, 'gap', 'idle before the first action'); near(sol.segments[0].t1, 2);
const gaps = sol.segments.filter((s) => s.kind === 'gap'); assert.equal(gaps.length, 2); near(gaps[1].t1, 20);
nearV(m[2].from.p, [3, 6, 0]); // waving did not move him
near(m[2].from.yaw, 0, 1e-6, 'wave keeps the heading'); // wave starts after the last walk finished facing +Y

// --- heading: walking along -X turns him to face -X (right turn would be -90; going to -X is +90 = left)
sol = solveCharacter([A({ action: 'walk', target_position: [-3, 0] })], { p: [0, 0, 0], yaw: 0 }, env());
near(sol.segments.find((s) => s.kind === 'move').to.yaw, 90);
// shortest turn: from yaw 170 to -170 is a 20 degree turn, not 340
sol = solveCharacter([A({ action: 'turn', facing: -170 })], { p: [0, 0, 0], yaw: 170 }, env());
const tseg = sol.segments.find((s) => s.kind === 'turn'); near(tseg.yawAt(tseg.t0 + (tseg.t1 - tseg.t0) / 2), 180, 1e-6); near(wrap180(tseg.to.yaw + 170), 0, 1e-6);

// --- look_at a character
sol = solveCharacter([A({ action: 'turn', look_at: 'Teddy' })], { p: [0, 0, 0], yaw: 0 }, env());
near(sol.segments.find((s) => s.kind === 'turn').to.yaw, yawToward(4, 2));

// --- interruption: a block that starts before the previous ends cuts it where it is
sol = solveCharacter([A({ action: 'walk', target_position: [10, 0], start_time: 0 }), A({ action: 'idle', start_time: 3 })], { p: [0, 0, 0], yaw: 0 }, env());
const cut = sol.segments.find((s) => s.kind === 'move'); near(cut.limit, 3);
const idl = sol.segments.find((s) => s.action === 'idle'); assert.ok(idl.from.p[0] > 2 && idl.from.p[0] < 6, `stopped partway (${idl.from.p[0]})`);
nearV(idl.from.p, cut.posAt(3)); nearV(idl.to.p, idl.from.p);
assert.ok(expandPlacements(sol).filter((p) => p.name === 'walk').every((p) => p.end <= 3 + 1e-6), 'walk cycles stop at the cut');
// out-of-order start time is rejected
assert.throws(() => solveCharacter([A({ action: 'idle', start_time: 5 }), A({ action: 'idle', start_time: 2 })], { p: [0, 0, 0], yaw: 0 }, env()), /before the previous/);

// --- collisions: a stop truncates the walk, the character stands there until the block's original end, later blocks chain from it
const walk = A({ action: 'walk', target_position: [0, 10], start_time: 1 });
const full = solveCharacter([walk], { p: [0, 0, 0], yaw: 0 }, env()).segments.find((s) => s.kind === 'move');
walk.stop = { t: 4, p: [0.01, 3.1] };
sol = solveCharacter([walk, A({ action: 'walk', target_position: [5, 3.1] })], { p: [0, 0, 0], yaw: 0 }, env());
const hit = sol.segments.find((s) => s.kind === 'move');
near(hit.t1, full.t1, 1e-9); nearV(hit.to.p, [0.01, 3.1, 0]); nearV(hit.posAt(4.5), [0.01, 3.1, 0]); assert.ok(hit.posAt(3.9)[1] < 3.1 && hit.posAt(3.9)[1] > 2, 'approaches the stop point without going past it or backwards'); for (let x = 1; x < 4; x += 0.1) assert.ok(hit.posAt(x + 0.1)[1] >= hit.posAt(x)[1] - 1e-9);
const wp = expandPlacements(sol); assert.ok(wp.some((p) => p.name === 'idle' && Math.abs(p.start - 4) < 0.2), 'idle after the stop');
assert.ok(wp.filter((p) => p.name === 'walk' && p.start < full.t1).every((p) => p.start < 4), 'no walk cycles after the stop');
const second = sol.segments.filter((s) => s.kind === 'move')[1]; nearV(second.from.p, [0.01, 3.1, 0]); near(second.t0, full.t1);
near(firstDeviation(Float64Array.from([0, 0, 0, 0.1, 0.2, 0.3, 0.3]), 10, 0, 0, 0.6, 0.05).t, 0.3);
assert.equal(firstDeviation(Float64Array.from([0, 0, 0.1, 0, 0, 0]), 10, 0, 0, 0.5, 0.05), null, 'a single noisy frame is not a collision');
assert.equal(firstDeviation(Float64Array.from([0.5, 0.5, 0.5]), 10, 0, 0, 0.2, 0.05), null, 'already inside something at the start');

// --- target z warning and 2-element targets
sol = solveCharacter([A({ action: 'walk', target_position: [3, 0, 5] })], { p: [0, 0, 0], yaw: 0 }, env());
assert.ok(sol.notes.some((n) => /lifted/.test(n)), 'warns when z would lift the character');
sol = solveCharacter([A({ action: 'walk', target_position: [3, 0] })], { p: [1, 1, 2], yaw: 0 }, env()); nearV(sol.segments.find((s) => s.kind === 'move').to.p, [3, 0, 2]);

// --- distance along the heading; run is faster than walk
sol = solveCharacter([A({ action: 'run', distance: 6 })], { p: [0, 0, 0], yaw: 90 }, env()); nearV(sol.segments.find((s) => s.kind === 'move').to.p, [-6, 0, 0], 1e-6);
const tw = solveCharacter([A({ action: 'walk', target_position: [0, 20] })], { p: [0, 0, 0], yaw: 0 }, env()).segments.find((s) => s.kind === 'move').t1;
const tr = solveCharacter([A({ action: 'run', target_position: [0, 20] })], { p: [0, 0, 0], yaw: 0 }, env()).segments.find((s) => s.kind === 'move').t1; assert.ok(tr < tw / 2);
// a clip with no root motion falls back to default speeds scaled to the scene units (cm scene)
near(defaultSpeedMps('crouch_walk'), 0.9);
sol = solveCharacter([A({ action: 'walk', target_position: [0, 140] })], { p: [0, 0, 0], yaw: 0 }, env({ upm: 100, clipFor: () => ({ name: 'walk', duration: 1, stride: null }) }));
near(sol.segments.find((s) => s.kind === 'move').t1, 140 / 140 + 0.35, 0.01, 'cm scene: 1.4 m/s = 140 units/s');

// --- place (instant), turn, hold, dialogue length, unknown action
sol = solveCharacter([A({ action: 'place', target_position: [5, 5], facing: 90, start_time: 3 })], { p: [0, 0, 0], yaw: 0 }, env());
const pk = objectKeys(sol, { p: [0, 0, 0], yaw: 0 }); const before = pk.p.filter((x) => x[0] < 3 && x[0] > 2.99); assert.ok(before.length && before[0][1] === 0, 'stays put until just before the jump');
nearV(pk.p[pk.p.length - 1].slice(1), [5, 5, 0]);
sol = solveCharacter([A({ action: 'hold', dialogue: 'Hello everyone, this is a rather long line of dialogue.' })], { p: [0, 0, 0], yaw: 0 }, env());
assert.ok(sol.segments[0].t1 - sol.segments[0].t0 > 3, 'a dialogue-only block lasts as long as the line');
assert.throws(() => solveCharacter([A({ action: 'backflip' })], { p: [0, 0, 0], yaw: 0 }, env()), /Unknown action/);
assert.doesNotThrow(() => solveCharacter([A({ action: 'walk' })], { p: [0, 0, 0], yaw: 0 }, env()), 'walk without a target plays in place');

// --- validation
assert.throws(() => cleanAction({ action: 'walk' }), /character/); assert.throws(() => cleanAction({ character: 'V' }), /action/);
assert.throws(() => cleanAction({ character: 'V', action: 'walk', target_position: [1] }), /target_position/); assert.throws(() => cleanAction({ character: 'V', action: 'walk', duration: 0 }), /duration/);
assert.throws(() => cleanAction({ character: 'V', action: 'walk', emotion: 'grumpy' }), /Unknown emotion/); assert.throws(() => cleanAction({ character: 'V', action: 'walk', camera: 'fisheye' }), /camera shot/);
const full1 = cleanAction({ character: 'Vinnie', action: 'walk', start_time: 2, duration: 3, target_position: [3, 0, 5], emotion: 'happy', dialogue: 'Hello everyone!', camera: 'medium_shot' });
assert.equal(full1.emotion.name, 'happy'); assert.equal(full1.dialogue.text, 'Hello everyone!'); assert.equal(full1.camera.shot, 'medium_shot'); assert.deepEqual(full1.target_position, [3, 0, 5]);

// --- emotion -> morphs (visemes untouched; unknown names skipped; custom weights)
const names = ['viseme_aa', 'viseme_sil', 'mouthSmile_L', 'mouthSmile_R', 'cheekSquint_L', 'browDown_L', 'frown', 'eyeWide_L', 'jawOpen'];
const happy = emotionWeights({ name: 'happy', intensity: 1 }, names); assert.ok(happy.some((w) => w.name === 'mouthSmile_L' && w.value === 1)); assert.ok(!happy.some((w) => /viseme/.test(w.name)));
const half = emotionWeights({ name: 'happy', intensity: 0.5 }, names); near(half.find((w) => w.name === 'mouthSmile_L').value, 0.5);
assert.ok(emotionWeights({ name: 'angry', intensity: 1 }, names).some((w) => w.name === 'browDown_L'));
assert.deepEqual(emotionWeights({ name: 'custom', weights: { frown: 0.7, nope: 1 } }, names), [{ name: 'frown', value: 0.7 }]); assert.deepEqual(emotionWeights({ name: 'happy', intensity: 1 }, ['x', 'y']), []);

// --- camera: medium shot in front of the character, at his height, aimed at him
const subj = () => ({ p: [2, 3, 0], yaw: 0, h: 1.8 });
let ck = shotKeys(cleanAction({ character: 'V', action: 'hold', camera: 'medium_shot' }).camera, 4, 6, subj, null)[0];
near(ck.time, 4); assert.ok(ck.cut); near(ck.position[0], 2); assert.ok(ck.position[1] > 3 + 2, 'in front (+Y) of a character who faces +Y'); near(ck.position[2], 0.75 * 1.8); nearV(ck.look_at, [2, 3, 0.68 * 1.8]);
ck = shotKeys(cleanAction({ character: 'V', action: 'hold', camera: { shot: 'close_up', angle: 90 } }).camera, 0, 1, subj, null)[0]; assert.ok(ck.position[0] < 2 - 1.5, 'angle 90 puts the camera on his left (-X)'); near(ck.fov, 30);
const cu = shotKeys(cleanAction({ character: 'V', action: 'hold', camera: 'close_up' }).camera, 0, 1, subj, null)[0], wd = shotKeys(cleanAction({ character: 'V', action: 'hold', camera: 'wide' }).camera, 0, 1, subj, null)[0];
assert.ok(Math.hypot(wd.position[0] - 2, wd.position[1] - 3) > 3 * Math.hypot(cu.position[0] - 2, cu.position[1] - 3));
const other = () => ({ p: [2, 10, 0], yaw: 180, h: 1.8 });
const os = shotKeys(cleanAction({ character: 'V', action: 'hold', camera: 'over_shoulder' }).camera, 0, 1, subj, other)[0]; assert.ok(os.position[1] < 3, 'behind the subject'); near(os.look_at[1], 10);
const two = shotKeys(cleanAction({ character: 'V', action: 'hold', camera: 'two_shot' }).camera, 0, 1, subj, other)[0]; near(two.look_at[1], 6.5); assert.ok(Math.abs(two.position[0] - 2) > 2, 'to the side of the pair');
const mv = (t) => ({ p: [0, t, 0], yaw: 0, h: 1.8 }); const fk = shotKeys(cleanAction({ character: 'V', action: 'walk', camera: 'follow' }).camera, 0, 3, mv, null);
assert.ok(fk.length >= 6 && fk[0].cut && fk.slice(1).every((x) => !x.cut)); assert.ok(fk[fk.length - 1].position[1] > fk[0].position[1] + 2.5, 'follow moves with him'); assert.ok(fk.every((x) => x.position[1] < x.look_at[1]), 'behind him');

// --- custom actions
const cu1 = cleanCustom({ duration: 2, loop: false, tracks: { RightArm: { rot: [[0, 0, 0, 0], [1, 0, 0, 160], [2, 0, 0, 0]] } } }); assert.equal(cu1.duration, 2);
assert.throws(() => cleanCustom({ tracks: {} }), /at least one track/); assert.throws(() => cleanCustom({ tracks: { A: { rot: [[0, 1]] } } }), /\[time, x, y, z\]/);
sol = solveCharacter([A({ action: 'point', start_time: 1 })], { p: [0, 0, 0], yaw: 0 }, env({ custom: { point: cu1 } }));
const cp = expandPlacements(sol).find((p) => p.kind === 'custom'); near(cp.start, 1); near(cp.end, 3);

// --- characters without an armature move but have no clips
sol = solveCharacter([A({ action: 'walk', target_position: [0, 3] })], { p: [0, 0, 0], yaw: 0 }, env({ rigged: false })); assert.equal(expandPlacements(sol).length, 0); nearV(sol.segments.find((s) => s.kind === 'move').to.p, [0, 3, 0]);
// --- findStops: from simulated offsets to a stop position
{
  const walkB = A({ action: 'walk', target_position: [0, 10], start_time: 0 }); walkB.id = 'a1';
  const s = solveCharacter([walkB], { p: [0, 0, 0], yaw: 0 }, env()); const fps = 30; const N = 400;
  const off = new Float64Array(2 * N); // held back (engine dx, dz): from frame 60 (t=2s) the body lags by 0.2 m opposing +Y motion (engine z = user y)
  for (let f = 60; f < N; f++) { off[2 * f] = 0.01; off[2 * f + 1] = -0.2; }
  const stops = findStops(new Map([['Vinnie', s]]), { from: 0, fps, off: { Vinnie: off }, contacts: [{ t: 1.9, a: 'Vinnie', b: 'Safe', speed: 1.3 }, { t: 0.1, a: 'Vinnie', b: 'Floor', speed: 0 }] }, 0.05);
  assert.equal(stops.length, 1); near(stops[0].t, 2, 0.04); assert.equal(stops[0].by, 'Safe'); assert.equal(stops[0].id, 'a1');
  near(stops[0].p[1], s.segments[0].posAt(stops[0].t)[1] - 0.2, 1e-6); near(stops[0].p[0], -0.01, 1e-6); // user x = -engine x
  // feed the stop back: the walk ends there, the next block chains from it
  walkB.stop = { t: stops[0].t, p: stops[0].p };
  const s2 = solveCharacter([walkB, A({ action: 'idle' })], { p: [0, 0, 0], yaw: 0 }, env()); nearV(s2.segments[1].to.p, stops[0].p, 1e-6);
  assert.equal(findStops(new Map([['Vinnie', s2]]), { from: 0, fps, off: { Vinnie: new Float64Array(2 * N) }, contacts: [] }, 0.05).length, 0, 'no deviation, no stop');
  // already stopped near this time: not stopped again
  assert.equal(findStops(new Map([['Vinnie', s2]]), { from: 0, fps, off: { Vinnie: off }, contacts: [] }, 0.05).length, 0);
}

// --- emotionKeys: ramps, return to neutral, visemes untouched
{
  const meshes = { Face: ['viseme_aa', 'mouthSmile_L', 'browDown_L', 'frown'] };
  const ek = emotionKeys([{ t: 1, emotion: { name: 'happy', intensity: 1 } }, { t: 4, emotion: { name: 'angry', intensity: 1, hold: 2 } }], meshes);
  assert.ok(!('viseme_aa' in ek.Face)); const sm = ek.Face.mouthSmile_L; near(sm.find((k) => k[0] === 1.25)[1], 1); near(sm.find((k) => k[0] === 4.25)[1], 0, 1e-9, 'smile fades when angry starts');
  const bd = ek.Face.browDown_L; near(bd.find((k) => k[0] === 4.25)[1], 1); near(bd.find((k) => k[0] === 6.25)[1], 0, 1e-9, 'angry holds 2 s then neutral');
  for (const arr of Object.values(ek.Face)) for (let i = 1; i < arr.length; i++) assert.ok(arr[i][0] >= arr[i - 1][0], 'sorted');
  const quick = emotionKeys([{ t: 1, emotion: { name: 'happy', intensity: 1 } }, { t: 1.1, emotion: { name: 'sad', intensity: 1 } }], meshes);
  for (const arr of Object.values(quick.Face)) for (let i = 1; i < arr.length; i++) assert.ok(arr[i][0] > arr[i - 1][0] - 1e-9, 'a change inside a ramp stays in order');
}
console.log('director tests passed');
