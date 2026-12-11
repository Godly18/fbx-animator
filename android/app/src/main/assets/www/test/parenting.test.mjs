// Parenting: matrix maths, link records, and the solver against a small stand-in for three.js Object3D
// (same update rules: matrix from position/quaternion/scale unless matrixAutoUpdate is false, matrixWorld = parent.matrixWorld * matrix).
import assert from 'node:assert/strict';
import * as P from '../parenting.js';

const close = (a, b, tol = 1e-9, msg = '') => { assert.equal(a.length, b.length, msg); a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < tol, `${msg} [${i}] ${x} vs ${b[i]}`)); };
const qz = (deg) => { const h = (deg * Math.PI) / 360; return [0, 0, Math.sin(h), Math.cos(h)]; };
const qy = (deg) => { const h = (deg * Math.PI) / 360; return [0, Math.sin(h), 0, Math.cos(h)]; };
const apply = (m, v) => [m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12], m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13], m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14]];

/* ---- maths ---- */
{
  const M = P.compose([1, 2, 3], qz(90), [1, 1, 1]);
  close(apply(M, [1, 0, 0]), [1, 3, 3], 1e-12, 'rotate +90 about Z then move');
  const rnd = (n) => Array.from({ length: n }, () => Math.random() * 4 - 2);
  for (let i = 0; i < 50; i++) {
    const q = rnd(4); const n = Math.hypot(...q); const qq = q.map((x) => x / n);
    const s = [0.5 + Math.random() * 2, 0.5 + Math.random() * 2, 0.5 + Math.random() * 2];
    const m = P.compose(rnd(3), qq, s);
    close(P.mul(m, P.invert(m)), P.I4(), 1e-9, 'invert');
    const d = P.decompose(m);
    close(P.compose(d.p, d.q, d.s), m, 1e-9, 'decompose round trip');
  }
  // negative scale (mirror) survives a round trip
  const mir = P.compose([0, 0, 0], [0, 0, 0, 1], [-1, 1, 1]); close(P.compose(...Object.values(P.decompose(mir))), mir, 1e-12, 'mirror');
  assert.deepEqual(P.invert(new Array(16).fill(0)), P.I4()); // singular -> identity, never NaN
}

/* ---- relative <-> world, every inherit mix ---- */
{
  const Pw = P.compose([10, 0, 5], qz(90), [1, 1, 1]);
  const rel = { p: [2, 0, 0], q: qy(30), s: [1, 2, 1] };
  const all = P.relToWorld(Pw, rel, P.ALL);
  close(apply(all, [0, 0, 0]), [10, 2, 5], 1e-9, 'offset (2,0,0) in a parent turned 90 degrees about Z lands at +Y');
  const none = P.relToWorld(Pw, rel, P.NONE);
  close(apply(none, [0, 0, 0]), [2, 0, 0], 1e-9, 'world mode ignores the parent');
  const posOnly = P.relToWorld(Pw, rel, { p: true, r: false, s: false });
  close(apply(posOnly, [0, 0, 0]), [12, 0, 5], 1e-9, 'position only: parent position + offset along world axes');
  for (const inh of [P.ALL, P.NONE, { p: true, r: false, s: false }, { p: false, r: true, s: false }, { p: true, r: true, s: false }, { p: false, r: false, s: true }, { p: true, r: false, s: true }]) {
    const Pw2 = P.compose([3, -2, 7], qy(40), [1.5, 1.5, 1.5]);
    const W = P.relToWorld(Pw2, rel, inh);
    const back = P.worldToRel(Pw2, W, inh);
    close(back.p, rel.p, 1e-8, 'p ' + JSON.stringify(inh)); close(back.s, rel.s, 1e-8, 's ' + JSON.stringify(inh));
    close(P.compose(back.p, back.q, back.s), P.compose(rel.p, rel.q, rel.s), 1e-8, 'matrix ' + JSON.stringify(inh));
  }
}

/* ---- link records ---- */
{
  const a = P.normalizeLink({ child: 'Gun', parent: 'Hand' });
  assert.deepEqual([a.follow, a.start, a.end, a.inherit], ['local', 0, null, P.ALL]);
  assert.equal(P.normalizeLink({ child: 'Gun', parent: 'Hand', follow: 'world' }).follow, 'world');
  const part = P.normalizeLink({ child: 'Gun', parent: 'Hand', inherit: ['position'] });
  assert.equal(part.follow, 'partial'); assert.deepEqual(part.inherit, { p: true, r: false, s: false });
  assert.throws(() => P.normalizeLink({ child: 'A', parent: 'A' }), /own parent/);
  assert.throws(() => P.normalizeLink({ child: 'A' }), /child node and a parent/);
  assert.throws(() => P.normalizeLink({ child: 'A', parent: 'B', start: 3, end: 2 }), /later than start/);
  assert.throws(() => P.normalizeLink({ child: 'A', parent: 'B', follow: 'sideways' }), /follow must be/);

  const L = (c, p, s, e) => P.normalizeLink({ child: c, parent: p, start: s, end: e });
  let r = P.addLink([], L('Gun', 'HandR', 2, 6)); assert.equal(r.links.length, 1); assert.equal(r.previous, null);
  r = P.addLink(r.links, L('Gun', 'HandL', 4)); // hand-over at 4: the first link is cut there
  assert.deepEqual(r.links.map((l) => [l.parent, l.start, l.end]), [['HandR', 2, 4], ['HandL', 4, null]]);
  assert.equal(r.previous.parent, 'HandR');
  r = P.addLink(r.links, L('Gun', 'Belt', 1)); // earlier link replaces everything from 1 on
  assert.deepEqual(r.links.map((l) => [l.parent, l.start, l.end]), [['Belt', 1, null]]); assert.equal(r.dropped.length, 2);
  r = P.addLink(r.links, L('Cap', 'Head', 0)); assert.equal(r.links.length, 2);
  assert.equal(P.activeLink(r.links, 'Gun', 0.5), null); assert.equal(P.activeLink(r.links, 'Gun', 1).parent, 'Belt');
  const d = P.removeLinkFrom(r.links, 'Gun', 5); assert.deepEqual(d.links.find((l) => l.child === 'Gun'), { ...r.links.find((l) => l.child === 'Gun'), end: 5 });
  assert.equal(P.activeLink(d.links, 'Gun', 5), null);

  const anc = (n) => ({ Gun: ['Gun', 'Root'], Hand: ['Hand', 'Arm', 'Armature', 'Root'], Arm: ['Arm', 'Armature', 'Root'], Armature: ['Armature', 'Root'], Root: ['Root'] })[n];
  P.assertNoLoop([L('Gun', 'Hand', 0)], anc);
  assert.throws(() => P.assertNoLoop([L('Gun', 'Hand', 0), L('Armature', 'Gun', 0)], anc), /loop/); // the armature would depend on the gun that depends on its own bone
  assert.throws(() => P.assertNoLoop([L('Armature', 'Hand', 0)], anc), /loop/);                      // a node cannot ride on something inside itself
}

/* ---- key splicing ---- */
{
  const arr = [[0, 1], [1, 2], [2, 3], [3, 4], [5, 6]];
  assert.deepEqual(P.spliceKeys(arr, 2, 3, [[2, 9]]), [[0, 1], [1, 2], [2, 9], [5, 6]]);
  assert.deepEqual(P.spliceKeys(arr, 2, Infinity, [[2, 9]]), [[0, 1], [1, 2], [2, 9]]);
}

/* ---- the solver, against a three.js-like scene graph ---- */
class Obj {
  constructor(name) {
    this.name = name; this.parent = null; this.children = [];
    this.position = { x: 0, y: 0, z: 0 }; this.quaternion = { x: 0, y: 0, z: 0, w: 1 }; this.scale = { x: 1, y: 1, z: 1 };
    this.matrix = { elements: P.I4() }; this.matrixWorld = { elements: P.I4() };
    this.matrixAutoUpdate = true; this.matrixWorldNeedsUpdate = false;
  }
  add(c) { c.parent = this; this.children.push(c); return this; }
  updateMatrix() { this.matrix.elements = P.compose([this.position.x, this.position.y, this.position.z], [this.quaternion.x, this.quaternion.y, this.quaternion.z, this.quaternion.w], [this.scale.x, this.scale.y, this.scale.z]); this.matrixWorldNeedsUpdate = true; }
  updateMatrixWorld(force) {
    if (this.matrixAutoUpdate) this.updateMatrix();
    if (this.matrixWorldNeedsUpdate || force) { this.matrixWorld.elements = this.parent ? P.mul(this.parent.matrixWorld.elements, this.matrix.elements) : this.matrix.elements.slice(); this.matrixWorldNeedsUpdate = false; force = true; }
    for (const c of this.children) c.updateMatrixWorld(force);
  }
  updateWorldMatrix(up) {
    if (up && this.parent) this.parent.updateWorldMatrix(true, false);
    if (this.matrixAutoUpdate) this.updateMatrix();
    this.matrixWorld.elements = this.parent ? P.mul(this.parent.matrixWorld.elements, this.matrix.elements) : this.matrix.elements.slice();
  }
  set(p, q, s) { if (p) Object.assign(this.position, { x: p[0], y: p[1], z: p[2] }); if (q) Object.assign(this.quaternion, { x: q[0], y: q[1], z: q[2], w: q[3] }); if (s) Object.assign(this.scale, { x: s[0], y: s[1], z: s[2] }); return this; }
  world() { return apply(this.matrixWorld.elements, [0, 0, 0]); }
}
function rig() { // Root > Armature > Hips > Hand ; Root > Gun (top-level, like a prop) ; Hand will be animated
  const root = new Obj('Root'), arm = new Obj('Armature'), hips = new Obj('Hips'), hand = new Obj('Hand'), gun = new Obj('Gun');
  root.add(arm); arm.add(hips); hips.add(hand); root.add(gun);
  const nodes = { Root: root, Armature: arm, Hips: hips, Hand: hand, Gun: gun };
  return { root, nodes, get: (n) => nodes[n] || null };
}

{
  // gun lies at (5,0,0); hand at (10,0,5) turned 90 degrees about Z. Link with keep-world: rel = worldToRel
  const { root, nodes, get } = rig();
  nodes.Hips.set([10, 0, 0]); nodes.Hand.set([0, 0, 5], qz(90)); nodes.Gun.set([5, 0, 0]);
  root.updateMatrixWorld(true);
  const world0 = nodes.Gun.matrixWorld.elements.slice();
  const link = P.normalizeLink({ child: 'Gun', parent: 'Hand' });
  const rel = P.worldToRel(nodes.Hand.matrixWorld.elements, world0, link.inherit);
  nodes.Gun.set(rel.p, rel.q, rel.s);
  assert.equal(P.applyLinks([link], get, 0), 1);
  close(nodes.Gun.world(), [5, 0, 0], 1e-9, 'keep-world: no pop when the link starts');
  assert.equal(nodes.Gun.matrixAutoUpdate, false);
  assert.equal(P.ownedCount(), 1);

  // the hand walks to (20,0,5) and turns to 180: the gun follows, rotated with it
  nodes.Hips.set([20, 0, 0]); nodes.Hand.set([0, 0, 5], qz(180)); root.updateMatrixWorld(true);
  P.applyLinks([link], get, 1);
  const expect = apply(P.mul(nodes.Hand.matrixWorld.elements, P.compose(rel.p, rel.q, rel.s)), [0, 0, 0]);
  close(nodes.Gun.world(), expect, 1e-9, 'follows the hand');
  close(nodes.Gun.world(), [20, -5, 0], 1e-9, 'relative offset (0,5,-5) in the hand frame, hand now turned 180 degrees about Z at (20,0,5)');
  // authored values are untouched (nothing accumulates): applying again gives the same answer
  P.applyLinks([link], get, 1); close(nodes.Gun.world(), expect, 1e-9, 'idempotent');
  assert.deepEqual(nodes.Gun.position, { x: rel.p[0], y: rel.p[1], z: rel.p[2] });

  // world mode: the parent's motion is ignored
  const w = P.normalizeLink({ child: 'Gun', parent: 'Hand', follow: 'world' });
  nodes.Gun.set([5, 0, 0], [0, 0, 0, 1], [1, 1, 1]); root.updateMatrixWorld(true);
  P.applyLinks([w], get, 1); close(nodes.Gun.world(), [5, 0, 0], 1e-9, 'world mode holds its world position');
  nodes.Hips.set([40, 0, 0]); root.updateMatrixWorld(true); P.applyLinks([w], get, 2); close(nodes.Gun.world(), [5, 0, 0], 1e-9, 'still there after the parent moved');

  // position only: follows the parent's position, keeps world rotation
  const po = P.normalizeLink({ child: 'Gun', parent: 'Hand', inherit: ['position'] });
  nodes.Gun.set([1, 0, 0], qz(45), [1, 1, 1]); P.applyLinks([po], get, 0);
  const hp = apply(nodes.Hand.matrixWorld.elements, [0, 0, 0]);
  close(nodes.Gun.world(), [hp[0] + 1, hp[1], hp[2]], 1e-9, 'offset stays along world X');
  close(P.decompose(nodes.Gun.matrixWorld.elements).q, qz(45), 1e-9, 'rotation stays as authored in the world');

  // timed link: active 2..6 only; outside it the gun is back to its own (world) values, even though it has no keys of its own
  const timed = P.normalizeLink({ child: 'Gun', parent: 'Hand', start: 2, end: 6 });
  nodes.Gun.set([100, 0, 0], [0, 0, 0, 1], [1, 1, 1]); root.updateMatrixWorld(true);
  P.applyLinks([timed], get, 1); close(nodes.Gun.world(), [100, 0, 0], 1e-9, 'before the link'); assert.equal(nodes.Gun.matrixAutoUpdate, true);
  P.applyLinks([timed], get, 3); assert.equal(nodes.Gun.matrixAutoUpdate, false);
  P.applyLinks([timed], get, 7); close(nodes.Gun.world(), [100, 0, 0], 1e-9, 'after the link'); assert.equal(nodes.Gun.matrixAutoUpdate, true); assert.equal(P.ownedCount(), 0);
  P.applyLinks([], get, 0);
}

{
  // chain: Gun -> Hand (bone) and Hat -> Gun; the hat must be solved after the gun; also a linked child that has children keeps them moving
  const { root, nodes, get } = rig();
  const hat = new Obj('Hat'); root.add(hat); nodes.Hat = hat;
  const sight = new Obj('Sight'); nodes.Gun.add(sight); nodes.Sight = sight; sight.set([0, 0, 1]);
  nodes.Hips.set([10, 0, 0]); nodes.Hand.set([0, 0, 5], qz(90)); nodes.Gun.set([2, 0, 0]); hat.set([0, 1, 0]);
  const links = [P.normalizeLink({ child: 'Hat', parent: 'Gun' }), P.normalizeLink({ child: 'Gun', parent: 'Hand' })]; // listed in the "wrong" order on purpose
  root.updateMatrixWorld(true); P.applyLinks(links, get, 0);
  const gw = P.mul(nodes.Hand.matrixWorld.elements, P.compose([2, 0, 0], [0, 0, 0, 1], [1, 1, 1]));
  close(nodes.Gun.world(), apply(gw, [0, 0, 0]), 1e-9, 'gun on the hand');
  close(hat.world(), apply(P.mul(gw, P.compose([0, 1, 0], [0, 0, 0, 1], [1, 1, 1])), [0, 0, 0]), 1e-9, 'hat on the gun, solved after it');
  close(sight.world(), apply(gw, [0, 0, 1]), 1e-9, "the gun's own child moves with the gun");
  // loops are refused at solve time too
  const loop = [P.normalizeLink({ child: 'Gun', parent: 'Hat' }), P.normalizeLink({ child: 'Hat', parent: 'Gun' })];
  assert.throws(() => P.applyLinks(loop, get, 0), /loop/);
  assert.throws(() => P.applyLinks([P.normalizeLink({ child: 'Armature', parent: 'Hand' })], get, 0), /inside/);
  P.applyLinks([], get, 0);
}

{
  // a mesh inside a character (graph parent is not the root) linked to a bone of a different branch
  const { root, nodes, get } = rig();
  const body = new Obj('Body'), clip = new Obj('Clipboard'); root.add(body); body.add(clip); nodes.Body = body; nodes.Clipboard = clip; body.set([50, 0, 0], qz(90)); clip.set([1, 0, 0]);
  nodes.Hips.set([0, 0, 0]); nodes.Hand.set([3, 0, 0]);
  root.updateMatrixWorld(true);
  P.applyLinks([P.normalizeLink({ child: 'Clipboard', parent: 'Hand' })], get, 0);
  // clip local (1,0,0) is now relative to the hand at world (3,0,0)
  close(clip.world(), [4, 0, 0], 1e-9, 'sub-node of another object follows a bone, whatever its own parent does');
  P.applyLinks([], get, 0); root.updateMatrixWorld(true); close(clip.world(), [50, 1, 0], 1e-9, 'released: back to its own parent');
}
console.log('parenting tests ok');
