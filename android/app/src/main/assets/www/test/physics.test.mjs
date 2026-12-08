import assert from 'node:assert/strict';
import { inflateMesh, coreOnly, autoMargin, simulate } from '../physics.js';

// a unit cube with split (unwelded) vertices, like an FBX
const P = []; const I = [];
const faces = [[0,0,1],[0,0,-1],[0,1,0],[0,-1,0],[1,0,0],[-1,0,0]];
for (const n of faces) {
  const a = n.findIndex((x) => x !== 0); const u = (a + 1) % 3, v = (a + 2) % 3; const b = P.length / 3;
  for (const [s, t] of [[-1,-1],[1,-1],[1,1],[-1,1]]) { const p = [0,0,0]; p[a] = n[a] * 0.5; p[u] = s * 0.5; p[v] = t * 0.5; P.push(...p); }
  if (n[a] > 0) I.push(b, b+1, b+2, b, b+2, b+3); else I.push(b, b+2, b+1, b, b+3, b+2);
}
const m = 0.05; const r = inflateMesh(Float32Array.from(P), Uint32Array.from(I), m);
assert.equal(r.positions.length / 3, 8, 'vertices welded');
assert.equal(r.index.length, 36);
for (let i = 0; i < r.positions.length; i += 3) assert.ok(Math.hypot(r.positions[i], r.positions[i+1], r.positions[i+2]) > Math.hypot(.5,.5,.5) + 0.02, 'pushed outward');
assert.ok(autoMargin(2) > 0);
// characters: arms (far from centre) are dropped
const body = []; for (let i = 0; i < 10; i++) body.push(0, i * 0.2, 0, 0.1, i * 0.2, 0.05); const arms = [1.5, 1.6, 0, -1.5, 1.6, 0];
assert.ok(coreOnly(Float32Array.from([...body, ...arms])).every((x, i, a) => i % 3 !== 0 || Math.abs(x) < 0.5));

// minimal stand-in for Rapier: bodies are points with a driven/gravity model and a floor-less world; enough to exercise the glue
class Body { constructor(d) { this.d = d; this.t = { ...d.t }; this.v = { x: 0, y: 0, z: 0 }; this.gs = d.gs ?? 1; this.en = true; }
  translation() { return this.t; } rotation() { return { x: 0, y: 0, z: 0, w: 1 }; } linvel() { return this.v; }
  setLinvel(v) { this.v = { ...v }; } setTranslation(t) { this.t = { ...t }; } setRotation() {} setEnabled(e) { this.en = e; } setGravityScale(g) { this.gs = g; }
  lockRotations() {} setNextKinematicTranslation(t) { this.t = { ...t }; } setNextKinematicRotation() {} }
const chain = (o) => new Proxy(o, { get: (t, k, rx) => (k in t ? t[k] : (...a) => { if (k === 'setTranslation') t.t = { x: a[0], y: a[1], z: a[2] }; if (k === 'setGravityScale') t.gs = a[0]; return rx; }) });
const R = { n: 0, cols: [], RigidBodyDesc: { fixed: () => chain({}), dynamic: () => chain({}), kinematicPositionBased: () => chain({}) },
  ColliderDesc: { convexHull: () => chain({}), trimesh: () => chain({}), cuboid: () => chain({}), ball: () => chain({}), capsule: () => chain({}) }, ActiveEvents: { COLLISION_EVENTS: 1 },
  EventQueue: class { drainCollisionEvents() {} },
  World: class { constructor(g) { this.g = g; this.bodies = []; } createRigidBody(d) { const b = new Body(d); this.bodies.push(b); return b; } createCollider() { const col = { handle: ++R.n, wrt: 0, setTranslationWrtParent() { col.wrt++; }, setRotationWrtParent() { col.wrt++; } }; R.cols.push(col); return col; }
    step() { for (const b of this.bodies) if (b.en && b.d.dyn !== false) { b.v.y -= this.g.y * 0 + 0; b.t = { x: b.t.x + b.v.x * this.timestep, y: b.t.y + b.v.y * this.timestep, z: b.t.z + b.v.z * this.timestep }; } } free() {} } };
const F = 31;
const tg = (fn) => { const p = new Float64Array(3 * F), q = new Float64Array(4 * F); for (let f = 0; f < F; f++) { p.set(fn(f), 3 * f); q.set([0, 0, 0, 1], 4 * f); } return { p, q, vis: new Uint8Array(F).fill(1) }; };
const out = simulate(R, { upm: 1, gravity: 9.81, fps: 30, from: 0, to: 1, substeps: 2, bodies: [
  { name: 'walker', mode: 'driven', mass: 70, shape: { type: 'hull', points: Float32Array.from(P) }, targets: tg((f) => [f / 30, 0, 0]) },
  { name: 'wall', mode: 'static', shape: { type: 'trimesh', positions: Float32Array.from(P), index: Uint32Array.from(I) }, targets: tg(() => [5, 0, 0]) },
] });
assert.equal(out.frames, 31);
// a character made of body pieces that follow the pose: pieces are repositioned every sub-step, several wall meshes become several colliders
R.cols.length = 0;
const parts = [{ kind: 'ball', r: 0.1 }, { kind: 'capsule', hh: 0.2, r: 0.05 }, { kind: 'cuboid', h: [0.1, 0.1, 0.1] }];
const poses = new Float64Array(F * parts.length * 7); for (let f = 0; f < F; f++) parts.forEach((_, i) => poses.set([f / 30, i * 0.3, 0, 0, 0, 0, 1], (f * 3 + i) * 7));
const out2 = simulate(R, { upm: 1, gravity: 9.81, fps: 30, from: 0, to: 1, substeps: 2, bodies: [
  { name: 'person', mode: 'driven', mass: 75, shape: { type: 'rig', parts, poses }, targets: tg((f) => [f / 30, 0, 0]) },
  { name: 'room', mode: 'static', shape: { type: 'multi', items: [{ type: 'trimesh', positions: Float32Array.from(P), index: Uint32Array.from(I) }, { type: 'trimesh', positions: Float32Array.from(P), index: Uint32Array.from(I) }] }, targets: tg(() => [5, 0, 0]) },
] });
assert.equal(R.cols.length, 3 + 2, 'one collider per body piece / per mesh');
assert.ok(R.cols.slice(0, 3).every((c) => c.wrt >= 2 * 2 * 30 - 4), 'pieces re-posed each sub-step: ' + R.cols[0].wrt);
assert.ok(Math.abs(out2.bodies.person.p[90] - 1) < 0.1);
assert.ok(Math.abs(out.bodies.walker.p[3 * 30] - 1) < 0.1, 'driven body follows its keys: ' + out.bodies.walker.p[90]);
console.log('physics tests ok');
