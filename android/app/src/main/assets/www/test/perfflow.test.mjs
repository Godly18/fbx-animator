// Runs the real performance section of app.js (act / flush / collisions / save format) against small stand-ins for three.js, the clip
// library and the physics engine, so the glue between director.js and the app is exercised without a device.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as D from '../director.js';
import { mergeTrack } from '../clipmath.js';

const near = (a, b, e = 1e-3, m = '') => assert.ok(Math.abs(a - b) < e, `${m} ${a} vs ${b}`);
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const a = src.indexOf('/* ------------------------------------------------------------------ performance: act'); const b = src.indexOf('\nconst commands = {');
assert.ok(a > 0 && b > a, 'performance section found');
const code = src.slice(a, b);

const D2R = Math.PI / 180;
class Q { constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
  fromArray(v) { [this.x, this.y, this.z, this.w] = v; return this; } toArray() { return [this.x, this.y, this.z, this.w]; }
  setFromEuler(e) { const c1 = Math.cos(e.x / 2), c2 = Math.cos(e.y / 2), c3 = Math.cos(e.z / 2), s1 = Math.sin(e.x / 2), s2 = Math.sin(e.y / 2), s3 = Math.sin(e.z / 2);
    this.x = s1 * c2 * c3 + c1 * s2 * s3; this.y = c1 * s2 * c3 - s1 * c2 * s3; this.z = c1 * c2 * s3 + s1 * s2 * c3; this.w = c1 * c2 * c3 - s1 * s2 * s3; return this; } }
class V3 { constructor(x = 0, y = 0, z = 0) { Object.assign(this, { x, y, z }); } }
const eul = (v) => ({ x: v[0] * D2R, y: v[1] * D2R, z: v[2] * D2R });
const eulDeg = (q) => { const { x, y, z, w } = q; const m13 = 2 * (x * z + w * y); const ey = Math.asin(Math.max(-1, Math.min(1, m13))); const ex = Math.atan2(-2 * (y * z - w * x), 1 - 2 * (x * x + y * y)); const ez = Math.atan2(-2 * (x * y - w * z), 1 - 2 * (y * y + z * z)); return [ex, ey, ez].map((r) => r / D2R); };
const uV = (v) => [-v[0], v[2], v[1]], uQ = (q) => [-q[0], q[2], q[1], q[3]], uS = (v) => [v[0], v[2], v[1]];

const H = { applied: [], sims: 0, dialogues: [], simPlan: [] };
const mk = (name, extra = {}) => { const n = { name, parent: null, children: [], traverse(fn) { fn(n); n.children.forEach((c) => c.traverse(fn)); }, updateWorldMatrix() {}, getWorldPosition() { return { toArray: () => n.pos || [0, 0, 0] }; }, ...extra }; return n; };
const root = mk('root');
const hips = mk('hips'), rarm = mk('rarm'), arm = mk('Vinnie__Armature'); arm.children = [hips, rarm];
const face = mk('Vinnie_Face', { morphTargetDictionary: { mouthSmile_L: 0, browDown_L: 1, frown: 2 } });
const vinnie = mk('Vinnie'); vinnie.children = [face];
const safe = mk('Safe', { pos: [-2, 0, 3] }); for (const n of [vinnie, safe, arm]) n.parent = root; hips.parent = arm; rarm.parent = arm; face.parent = vinnie;
const nodes = new Map([vinnie, safe, arm, hips, rarm, face].map((n) => [n.name, n]));
const rest = new Map([['Vinnie', { p: [0, 0, 0], q: [0, 0, 0, 1], s: [1, 1, 1] }], ['hips', { p: [0, 1, 0], q: [0, 0, 0, 1], s: [1, 1, 1] }], ['rarm', { p: [0, 0, 0], q: [0, 0, 0, 1], s: [1, 1, 1] }]]);
const rig = { object: 'Vinnie', armature: 'Vinnie__Armature', bones: [{ standard: 'Hips', node: 'hips' }, { standard: 'RightArm', node: 'rarm' }] };
const clips = {}; const scn = { audio: [], subs: [], physics: {}, world: {}, baked: false, links: [], perf: { clip: null, chars: {}, camTimes: [], seq: 0, pending: false, collisions: true, report: null } };
const LIB = { walk: 1, idle: 3, wave: 1.5 };
const ctx = {
  scn, nodes, root, rest, clips, lib: [], D2R, Q, V3, eul, eulDeg, uV, uQ, uS, mergeTrack,
  topName: (n) => (n === 'Vinnie__Armature' ? 'Vinnie' : n), rigOf: (n) => (n === 'Vinnie' ? rig : undefined),
  restPose() {}, liveBoxIn: () => ({ max: { y: 1.8 }, min: { y: 0 } }), unitsPerMeter: () => 1,
  listAnimations: async () => ({ clips: Object.entries(LIB).map(([name, duration]) => ({ name, duration })), single_file_clips: [] }),
  findClipSource: async (n) => ({ ac: { duration: LIB[n], tracks: [] }, s: { hipsRest: [0, 1, 0] } }),
  convertClip: () => ({ tracks: { hips: { p: [[0, 0, 1, 0], [1, 0, 1, 1.4]], q: [] } } }),
  trackOf: (c, n) => (c.tracks[n] ??= { p: [], q: [], s: [], v: [], m: {} }),
  applyClip: async (x) => { H.applied.push(x); }, resolveChannels: () => ({ map: {}, jaw: null, has: false }), visemeMeshes: () => [],
  addDialogue: async (x) => { H.dialogues.push(x); return { from: x.start, to: x.end ?? x.start + 2, lip_sync: null }; }, findAudio: (n) => n, audioDuration: async () => 2, clearLipSync() {},
  ensureShells() {}, physObjects: () => [{ name: 'Vinnie' }, { name: 'Safe' }], colData: new Map([['Vinnie', 1], ['Safe', 1]]),
  clearPhysicsBake() { scn.baked = false; }, syncAnimUI() {}, seek() {}, saveSoon() {}, syncCamUI() {}, setStatus() {}, log() {},
  async simulatePhysics() { H.sims++; H.applied.push({ sim: true }); const plan = H.simPlan.shift(); H.setLastSim(plan ? plan() : { from: 0, fps: 30, upm: 1, off: {}, moved: {}, contacts: [] }); return { contacts_total: 1 }; },
  ...D, FORMAT: undefined, PERF_FORMAT: D.FORMAT,
};
const prefix = `let lastSim = null, activeClip = null, curTime = 0, busyCmds = 0, cmdChain = Promise.resolve(), camRaw = [];
const ensureClip = (name) => { clips[name] ??= { name, duration: 2, fps: 30, loop: true, tracks: {} }; activeClip = name; return clips[name]; };
const setCamera = (raw) => { camRaw = raw.map((k) => ({ ...k })); };
const mergeRaw = (a, b) => { const m = new Map(a.map((k) => [+k.time, k])); b.forEach((k) => m.set(+k.time, k)); return [...m.values()].sort((x, y) => x.time - y.time); };
const setSceneName = () => {};\n`;
const names = Object.keys(ctx);
const factory = new Function(...names, prefix + code + '\nreturn { actCmd, getPerformanceCmd, editActionCmd, removeActionCmd, defineActionCmd, listActionsCmd, perfFile, loadPerfFile, perfPlans, flushPerformance, perfBeforeCommand, setLast: (v) => { lastSim = v; }, camRaw: () => camRaw, activeClip: () => activeClip };');
const A = factory(...names.map((n) => ctx[n])); H.setLastSim = A.setLast;

// ---------------------------------------------------------------- 1. act only plans
const r1 = await A.actCmd({ character: 'Vinnie', action: 'walk', start_time: 2, duration: 3, target_position: [3, 4], emotion: 'happy', dialogue: 'Hello everyone!', camera: 'medium_shot' });
near(r1.start, 2); near(r1.end, 5); assert.deepEqual(r1.to_position, [3, 4, 0]); assert.equal(r1.id, 'a1'); assert.match(r1.note, /get_performance/);
assert.equal(Object.keys(clips).length, 0, 'nothing is written until the performance is applied'); assert.equal(scn.perf.pending, true);
const r2 = await A.actCmd({ character: 'Vinnie', action: 'turn', look_at: 'Safe' }); near(r2.start, 5);
await assert.rejects(() => A.actCmd({ character: 'Vinnie', action: 'backflip' }), /Unknown action/);
await assert.rejects(() => A.actCmd({ character: 'Vinnie', action: 'idle', start_time: 1 }), /before the previous/);
assert.equal(scn.perf.chars.Vinnie.blocks.length, 2, 'failed acts are rolled back'); assert.equal(scn.perf.seq, 2);
await assert.rejects(() => A.actCmd({ character: 'Nobody', action: 'walk' }), /not a top-level object/);

// ---------------------------------------------------------------- 2. applying: keys, clips, emotion, dialogue, camera, collision stop
// first pass: Vinnie is held back from 3.5 s (0.2 m behind where the animation wants him); after the stop is applied nothing is in the way
const heldBack = () => { const off = new Float64Array(2 * 300); for (let f = 105; f < 300; f++) { off[2 * f + 1] = 0.2; } return { from: 0, fps: 30, upm: 1, off: { Vinnie: off }, moved: { Safe: [0, 0.4, 0] }, contacts: [{ t: 3.4, a: 'Vinnie', b: 'Safe', speed: 1.1 }] }; };
H.simPlan.push(heldBack);
const perf = await A.getPerformanceCmd({});
const walk = scn.perf.chars.Vinnie.blocks[0];
assert.ok(walk.stop, 'the walk was stopped'); near(walk.stop.t, 3.5, 0.05); assert.equal(walk.stop.by, 'Safe');
const rep = perf.last_solve.collisions; assert.equal(rep.checked, true); assert.equal(rep.passes, 2, 'one pass found the stop, the next confirmed it'); assert.equal(rep.stopped.length, 1); assert.equal(rep.stopped[0].blocked_by, 'Safe');
assert.deepEqual(rep.pushed, [{ object: 'Safe', moved_by: [0, 0.4, 0] }].filter(() => false), 'plain object pushed list comes from the last pass only'); // last pass had no movement
assert.equal(H.sims, 2);
const c = clips.Main; assert.ok(c, 'clip created'); assert.equal(A.activeClip(), 'Main');
// the object carries the travel: last position key is where it was stopped (user axes -> engine axes)
const pk = c.tracks.Vinnie.p; const last = pk[pk.length - 1]; const stopUser = walk.stop.p; near(last[1], -stopUser[0]); near(last[2], stopUser[2]); near(last[3], stopUser[1]);
for (let i = 1; i < pk.length; i++) assert.ok(pk[i][0] > pk[i - 1][0], 'position keys sorted');
const yawKeys = c.tracks.Vinnie.q; assert.ok(yawKeys.length >= 2); assert.equal(yawKeys[0][0], 0);
// library clips: idle before the first action, walk cycles until the stop, idle after, then the turn
const marks = H.applied.map((x, i) => (x.sim ? i : -1)).filter((i) => i >= 0); assert.equal(marks.length, 2);
const firstWrite = H.applied.slice(0, marks[0]); assert.ok(firstWrite.some((x) => x.clip === 'walk' && x.start > walk.stop.t), 'before the stop was known the walk ran to its target');
const ap = H.applied.slice(marks[0] + 1, marks[1]); assert.ok(ap.every((x) => x.mode === 'merge' && x.as === 'Main'));
assert.equal(ap[0].clip, 'idle'); near(ap[0].start, 0); assert.ok(ap.find((x) => x.clip === 'walk' && x.in_place === true), 'walks play in place');
const walks = ap.filter((x) => x.clip === 'walk'); near(walks[0].start, 2); assert.ok(walks.every((x) => x.start < walk.stop.t), 'no walk cycle after the stop');
assert.ok(ap.some((x) => x.clip === 'idle' && x.start >= walk.stop.t - 0.2 && x.start < 5), 'idle after the stop');
// emotion: face morph keys, ramped in at the block start
const sm = c.tracks.Vinnie_Face.m.mouthSmile_L; near(sm.find((k) => k[0] === 2.25)[1], 1); assert.deepEqual(Object.keys(c.tracks.Vinnie_Face.m).sort(), ['mouthSmile_L']);
// dialogue: added once at the block start, with an estimated end
assert.equal(H.dialogues.length, 1); near(H.dialogues[0].start, 2); assert.equal(H.dialogues[0].speaker, 'Vinnie'); assert.equal(H.dialogues[0].lipsync, false); assert.ok(H.dialogues[0].end > 2.5);
// camera: a cut at 2 s in front of Vinnie (engine axes), aimed at him
const cam = A.camRaw(); assert.equal(cam.length, 1); near(cam[0].time, 2); assert.equal(cam[0].cut, true); assert.deepEqual(scn.perf.camTimes, [2]); assert.ok(Math.abs(cam[0].position[2]) > 2, 'in front of him');
// the second action chains from the stop point, at the original end of the walk
const sum = perf.characters[0].actions; near(sum[1].start, 5); assert.deepEqual(sum[1].from_position, walk.stop.p.map((v) => +v.toFixed(3)));
assert.equal(sum[0].stopped.blocked_by, 'Safe');

// ---------------------------------------------------------------- 3. applying again changes nothing it should not
H.applied.length = 0; H.dialogues.length = 0; H.simPlan.length = 0; // (simulations now find nothing)
const again = await A.getPerformanceCmd({}, true); // force: rewrite everything; with the sim clear the earlier stop is gone
assert.equal(scn.perf.chars.Vinnie.blocks[0].stop, undefined, 'stops are re-found from scratch each time');
assert.equal(H.dialogues.length, 0, 'unchanged dialogue is not added twice'); assert.ok(H.applied.some((x) => x.clip));
assert.equal(A.camRaw().length, 1, 'director camera keys are replaced, not duplicated');

// ---------------------------------------------------------------- 4. edit, remove, custom actions, save format
const e = await A.editActionCmd({ id: 'a1', duration: 5, emotion: null, camera: null }); near(e.end, 7); assert.equal(e.emotion, undefined);
const e2 = await A.getPerformanceCmd({}); near(e2.characters[0].actions[1].start, 7, 1e-6, 'later action follows'); assert.equal(A.camRaw().length, 0, 'removing the camera from the action removes its key'); assert.equal(Object.keys(clips.Main.tracks.Vinnie_Face?.m || {}).length, 0, 'emotion keys removed');
await assert.rejects(() => A.editActionCmd({ id: 'a9' }), /No action/);
const def = A.defineActionCmd({ character: 'Vinnie', name: 'point', duration: 1.5, tracks: { RightArm: { rot: [[0, 0, 0, 0], [0.5, 0, 0, 150], [1.5, 0, 0, 0]] } } }); assert.deepEqual(def.bones, ['RightArm']);
await A.actCmd({ character: 'Vinnie', action: 'point' }); await A.getPerformanceCmd({});
const rq = clips.Main.tracks.rarm.q; assert.ok(rq.length >= 3 && rq.some((k) => Math.abs(k[3]) > 0.5 || Math.abs(k[2]) > 0.5), 'custom action wrote bone rotation keys');
await assert.rejects(async () => { A.defineActionCmd({ character: 'Vinnie', name: 'bad', duration: 1, tracks: { Tail: { rot: [[0, 1, 2, 3]] } } }); await A.actCmd({ character: 'Vinnie', action: 'bad' }); await A.getPerformanceCmd({}); }, /no bone or node "Tail"/);
await A.removeActionCmd({ id: scn.perf.chars.Vinnie.blocks.find((x) => x.action === 'bad').id });
const la = await A.listActionsCmd({}); assert.deepEqual(la.library_clips.sort(), ['idle', 'walk', 'wave']); assert.ok(la.custom.Vinnie.point);
const file = A.perfFile('Vinnie'); assert.equal(file.format, 'fbx-animator-performance/1'); assert.equal(file.blocks.length, scn.perf.chars.Vinnie.blocks.length); JSON.parse(JSON.stringify(file));
scn.perf.chars = {}; assert.equal(A.loadPerfFile(file), true); assert.equal(scn.perf.chars.Vinnie.blocks[0].id, 'a1'); assert.equal(A.loadPerfFile({ format: 'x' }), false);
await assert.rejects(() => A.removeActionCmd({ character: 'Vinnie' }), /all:true/);
const rm = await A.removeActionCmd({ character: 'Vinnie', all: true }); assert.equal(rm.remaining, 0);
scn.perf.pending = true; await A.getPerformanceCmd({}); assert.equal(clips.Main.tracks.Vinnie.p.length, 0, 'a character with no actions gives its body back');

// ---------------------------------------------------------------- 5. commands that look at the scene apply pending actions first
await A.actCmd({ character: 'Vinnie', action: 'idle', duration: 1 }); assert.equal(scn.perf.pending, true);
assert.equal(await A.perfBeforeCommand('list_clips').then(() => scn.perf.pending), false); // flushed before the command
await A.actCmd({ character: 'Vinnie', action: 'idle', duration: 1 }); await A.perfBeforeCommand('act'); assert.equal(scn.perf.pending, true, 'another act does not trigger it');
console.log('perf flow tests passed');
