// Stand-in for Rapier used by the tests (bodies are points that follow a simple velocity model).
// minimal stand-in for Rapier: bodies are points with a driven/gravity model and a floor-less world; enough to exercise the glue
class Body { constructor(d) { this.d = d; this.t = { ...d.t }; this.v = { x: 0, y: 0, z: 0 }; this.gs = d.gs ?? 1; this.en = true; }
  translation() { return this.t; } rotation() { return { x: 0, y: 0, z: 0, w: 1 }; } linvel() { return this.v; }
  setLinvel(v) { this.v = { ...v }; } setTranslation(t) { this.t = { ...t }; } setRotation() {} setEnabled(e) { this.en = e; } setGravityScale(g) { this.gs = g; }
  lockRotations() {} setNextKinematicTranslation(t) { this.t = { ...t }; } setNextKinematicRotation() {} }
const chain = (o) => new Proxy(o, { get: (t, k, rx) => (k in t ? t[k] : (...a) => { if (k === 'setTranslation') t.t = { x: a[0], y: a[1], z: a[2] }; if (k === 'setGravityScale') t.gs = a[0]; return rx; }) });
export const R = { n: 0, cols: [], RigidBodyDesc: { fixed: () => chain({}), dynamic: () => chain({}), kinematicPositionBased: () => chain({}) },
  ColliderDesc: { convexHull: () => chain({}), trimesh: () => chain({}), cuboid: () => chain({}), ball: () => chain({}), capsule: () => chain({}) }, ActiveEvents: { COLLISION_EVENTS: 1 },
  EventQueue: class { drainCollisionEvents() {} },
  World: class { constructor(g) { this.g = g; this.bodies = []; } createRigidBody(d) { const b = new Body(d); this.bodies.push(b); return b; } createCollider() { const col = { handle: ++R.n, wrt: 0, setTranslationWrtParent() { col.wrt++; }, setRotationWrtParent() { col.wrt++; } }; R.cols.push(col); return col; }
    step() { for (const b of this.bodies) if (b.en && b.d.dyn !== false) { b.v.y -= this.g.y * 0 + 0; b.t = { x: b.t.x + b.v.x * this.timestep, y: b.t.y + b.v.y * this.timestep, z: b.t.z + b.v.z * this.timestep }; } } free() {} } };
