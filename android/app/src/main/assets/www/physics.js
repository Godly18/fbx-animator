// Collider shells + rigid-body simulation for the animation app. Pure JS (no three.js): everything works on plain arrays,
// and the physics engine itself (Rapier, loaded on demand) is passed in, so the logic can be tested with a stand-in.
//
// Body modes (see set_physics):
//   static     scenery: never moves (triangle-mesh collider of the inflated shell)
//   driven     follows the animator's keyframes but is blocked by colliders and pushes dynamic bodies (force limited)
//   dynamic    free physics (gravity); before release_at a body is driven, then it is let go (throw / drop)
//   kinematic  follows the keyframes exactly, pushes dynamic bodies, is never blocked

/** Load Rapier (copied into lib/rapier by setup-three.sh). */
export async function loadRapier() {
  const m = await import('./lib/rapier/rapier.es.js');
  const R = m.default || m; await R.init(); return R;
}

/**
 * A slightly bigger copy of a mesh: vertices are welded (FBX splits them at hard edges), then pushed `margin` along
 * their smooth normals. Same triangles, so it has the same shape as the original.
 */
export function inflateMesh(positions, index, margin) {
  const n = positions.length / 3; const eps = Math.max(margin * 0.01, 1e-7);
  const map = new Map(); const remap = new Uint32Array(n); const wp = [];
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(positions[3 * i] / eps)},${Math.round(positions[3 * i + 1] / eps)},${Math.round(positions[3 * i + 2] / eps)}`;
    let j = map.get(k); if (j === undefined) { j = wp.length / 3; map.set(k, j); wp.push(positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]); }
    remap[i] = j;
  }
  const tri = index ? Array.from(index, (i) => remap[i]) : Array.from({ length: n }, (_, i) => remap[i]);
  const idx = []; for (let t = 0; t + 2 < tri.length; t += 3) if (tri[t] !== tri[t + 1] && tri[t + 1] !== tri[t + 2] && tri[t] !== tri[t + 2]) idx.push(tri[t], tri[t + 1], tri[t + 2]);
  const nv = wp.length / 3; const nrm = new Float64Array(nv * 3);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = wp[b] - wp[a], uy = wp[b + 1] - wp[a + 1], uz = wp[b + 2] - wp[a + 2], vx = wp[c] - wp[a], vy = wp[c + 1] - wp[a + 1], vz = wp[c + 2] - wp[a + 2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx; // area-weighted face normal
    for (const v of [a, b, c]) { nrm[v] += fx; nrm[v + 1] += fy; nrm[v + 2] += fz; }
  }
  const out = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    const l = Math.hypot(nrm[3 * i], nrm[3 * i + 1], nrm[3 * i + 2]);
    const f = l > 1e-12 ? margin / l : 0;
    out[3 * i] = wp[3 * i] + nrm[3 * i] * f; out[3 * i + 1] = wp[3 * i + 1] + nrm[3 * i + 1] * f; out[3 * i + 2] = wp[3 * i + 2] + nrm[3 * i + 2] * f;
  }
  return { positions: out, index: Uint32Array.from(idx) };
}

/** Characters are T-poses with the arms out: collide with the body column only (arms/hands swing freely). */
export function coreOnly(points, halfWidthFraction = 0.22) {
  let lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
  for (let i = 0; i < points.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], points[i + a]); hi[a] = Math.max(hi[a], points[i + a]); }
  const cx = (lo[0] + hi[0]) / 2, h = hi[1] - lo[1] || 1; const keep = [];
  for (let i = 0; i < points.length; i += 3) if (Math.abs(points[i] - cx) <= halfWidthFraction * h) keep.push(points[i], points[i + 1], points[i + 2]);
  return keep.length >= 12 ? Float32Array.from(keep) : points;
}
/** Default shell thickness: 0.4% of the object's biggest size, never more than 1.5 cm (so things rest on the floor, not above it). */
export const autoMargin = (maxDim, upm = 1) => Math.max(Math.min(maxDim * 0.004, 0.015 * upm), 1e-4 * upm);

const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const qconj = (q) => [-q[0], -q[1], -q[2], q[3]];
const qrot = (q, v) => { const t = qmul(qmul(q, [v[0], v[1], v[2], 0]), qconj(q)); return [t[0], t[1], t[2]]; };
function qslerp(a, b, f) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]; let s = 1; if (d < 0) { s = -1; d = -d; }
  let k0 = 1 - f, k1 = f; if (d < 0.9995) { const th = Math.acos(d), sn = Math.sin(th); k0 = Math.sin((1 - f) * th) / sn; k1 = Math.sin(f * th) / sn; }
  const r = [0, 1, 2, 3].map((i) => k0 * a[i] + k1 * s * b[i]); const l = Math.hypot(...r) || 1; return r.map((x) => x / l);
}

/**
 * Run the simulation.
 * cfg: { upm (scene units per metre), gravity (m/s2), fps, from, to (seconds), substeps,
 *        bodies: [{ name, mode, mass, friction, restitution, linear_damping, angular_damping, accel (m/s2), lock_rotation, release_at, velocity,
 *                   shape: {type:'hull', points} | {type:'trimesh', positions, index} | {type:'multi', items:[hull|trimesh...]} (scene units, body frame)
 *                          | {type:'rig', parts:[{kind:'ball',r}|{kind:'cuboid',h:[x,y,z]}|{kind:'capsule',hh,r}], poses: Float64Array((F+1)*parts*7: world x,y,z,qx,qy,qz,qw per frame)}
 *                          a rig is a character's body pieces that follow its current pose, frame by frame,
 *                   targets: { p: Float64Array(3*(F+1)), q: Float64Array(4*(F+1)), vis: Uint8Array(F+1) } }] }
 * Returns { frames, bodies: { name: { p, q } } (scene units, one pose per frame), contacts: [{t, a, b, speed}] }.
 * simulateSteps is the same run as a generator: it yields {phase:'build'|'step', done, total} between bodies and between frames, so a caller can
 * hand the screen back in between (see simulateAsync) or stop early (generator.return() frees the world). simulate() runs it straight through.
 */
export function* simulateSteps(R, cfg) {
  const { upm, fps, from, substeps = 4 } = cfg; const F = Math.max(1, Math.round((cfg.to - from) * fps)); const dt = 1 / (fps * substeps);
  const world = new R.World({ x: 0, y: -cfg.gravity, z: 0 }); world.timestep = dt;
  try {
  if (cfg.floor != null) world.createCollider(R.ColliderDesc.cuboid(2000, 0.5, 2000).setTranslation(0, cfg.floor / upm - 0.5, 0).setFriction(0.8));
  const queue = new R.EventQueue(true); const byCollider = new Map();
  const tgt = (b, f) => { const i = Math.min(F, Math.max(0, f)); const k = Math.floor(i), r = i - k, k2 = Math.min(F, k + 1), T = b.targets;
    const p = [0, 1, 2].map((a) => (T.p[3 * k + a] + (T.p[3 * k2 + a] - T.p[3 * k + a]) * r) / upm);
    const q = qslerp([0, 1, 2, 3].map((a) => T.q[4 * k + a]), [0, 1, 2, 3].map((a) => T.q[4 * k2 + a]), r); return { p, q, vis: T.vis[r < 0.5 ? k : k2] }; };
  // pose of rig part i relative to the body frame at (fractional) frame fpos, in metres
  const rigRel = (b, fpos, i) => {
    const n = b.shape.parts.length, P = b.shape.poses; const k = Math.min(F, Math.max(0, Math.floor(fpos))), r = Math.min(1, Math.max(0, fpos - k)), k2 = Math.min(F, k + 1);
    const get = (kk) => { const o = (kk * n + i) * 7; return { p: [P[o], P[o + 1], P[o + 2]], q: [P[o + 3], P[o + 4], P[o + 5], P[o + 6]] }; };
    const A = get(k), B = get(k2); const wp = [0, 1, 2].map((a) => (A.p[a] + (B.p[a] - A.p[a]) * r) / upm); const wq = qslerp(A.q, B.q, r);
    const T = tgt(b, fpos); const cq = qconj(T.q); const d = qrot(cq, [wp[0] - T.p[0], wp[1] - T.p[1], wp[2] - T.p[2]]);
    return { p: d, q: qmul(cq, wq) };
  };
  const live = [];
  for (const b of cfg.bodies) {
    const t0 = tgt(b, 0); const pts = (a) => Float32Array.from(a, (x) => x / upm);
    const desc = b.mode === 'static' ? R.RigidBodyDesc.fixed() : b.mode === 'kinematic' ? R.RigidBodyDesc.kinematicPositionBased() : R.RigidBodyDesc.dynamic();
    desc.setTranslation(...t0.p).setRotation({ x: t0.q[0], y: t0.q[1], z: t0.q[2], w: t0.q[3] });
    const dyn = b.mode === 'dynamic' || b.mode === 'driven';
    if (dyn) { desc.setLinearDamping(b.linear_damping ?? 0.05).setAngularDamping(b.angular_damping ?? 0.3).setCcdEnabled(true); }
    if (b.mode === 'driven' && !(b.release_at > 0)) desc.setGravityScale(0).lockRotations();
    if (b.mode === 'driven' && b.release_at > 0) desc.setGravityScale(0).lockRotations();
    if (b.mode === 'dynamic' && b.lock_rotation) desc.lockRotations();
    const body = world.createRigidBody(desc);
    const makeDesc = (sh) => {
      let cd = sh.type === 'trimesh' ? R.ColliderDesc.trimesh(pts(sh.positions), sh.index) : R.ColliderDesc.convexHull(pts(sh.points));
      if (!cd) { // degenerate (flat) hull: fall back to its bounding box
        const p = sh.points || sh.positions; const lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
        for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], p[i + a]); hi[a] = Math.max(hi[a], p[i + a]); }
        cd = R.ColliderDesc.cuboid(...[0, 1, 2].map((a) => Math.max(1e-3, (hi[a] - lo[a]) / 2 / upm))).setTranslation(...[0, 1, 2].map((a) => (hi[a] + lo[a]) / 2 / upm));
      }
      return cd;
    };
    const finish = (cd, n) => { cd.setFriction(b.friction ?? 0.6).setRestitution(b.restitution ?? 0.1).setActiveEvents(R.ActiveEvents.COLLISION_EVENTS); if (dyn) cd.setMass(Math.max(0.01, (b.mass ?? 10) / n)); return cd; };
    if (b.shape.type === 'rig') {
      const parts = b.shape.parts; b.rigCols = [];
      parts.forEach((P, i) => {
        let cd = P.kind === 'ball' ? R.ColliderDesc.ball(P.r / upm) : P.kind === 'capsule' ? R.ColliderDesc.capsule(P.hh / upm, P.r / upm) : R.ColliderDesc.cuboid(P.h[0] / upm, P.h[1] / upm, P.h[2] / upm);
        const rel = rigRel(b, 0, i); cd.setTranslation(...rel.p).setRotation({ x: rel.q[0], y: rel.q[1], z: rel.q[2], w: rel.q[3] });
        const col = world.createCollider(finish(cd, parts.length), body); byCollider.set(col.handle, b.name); b.rigCols.push(col);
      });
    } else {
      const items = b.shape.type === 'multi' ? b.shape.items : [b.shape];
      for (const sh of items) { const col = world.createCollider(finish(makeDesc(sh), items.length), body); byCollider.set(col.handle, b.name); }
    }
    if (b.mode === 'dynamic' && b.velocity) body.setLinvel({ x: b.velocity[0] / upm, y: b.velocity[1] / upm, z: b.velocity[2] / upm }, true);
    if (b.mode === 'driven') { const t1 = tgt(b, 1 / substeps); body.setLinvel({ x: (t1.p[0] - t0.p[0]) / dt, y: (t1.p[1] - t0.p[1]) / dt, z: (t1.p[2] - t0.p[2]) / dt }, true); }
    live.push({ b, body, released: false, enabled: true });
    b.out = { p: new Float64Array(3 * (F + 1)), q: new Float64Array(4 * (F + 1)) };
    yield { phase: 'build', done: live.length, total: cfg.bodies.length };
  }
  const contacts = []; const lastHit = new Map(); const vel = (name) => { const L = live.find((x) => x.b.name === name); const v = L && L.body.linvel(); return v ? [v.x, v.y, v.z] : [0, 0, 0]; };
  const record = (f) => { for (const L of live) { const p = L.body.translation(), q = L.body.rotation(); L.b.out.p.set([p.x * upm, p.y * upm, p.z * upm], 3 * f); L.b.out.q.set([q.x, q.y, q.z, q.w], 4 * f); } };
  record(0);
  for (let f = 0; f < F; f++) {
    for (let s = 0; s < substeps; s++) {
      const tNow = from + (f + s / substeps) / fps; const fpos = f + (s + 1) / substeps;
      for (const L of live) {
        const { b, body } = L;
        if (b.rigCols && L.enabled) b.rigCols.forEach((col, i) => { const r = rigRel(b, fpos, i); col.setTranslationWrtParent({ x: r.p[0], y: r.p[1], z: r.p[2] }); col.setRotationWrtParent({ x: r.q[0], y: r.q[1], z: r.q[2], w: r.q[3] }); });
        if (b.mode === 'static') continue;
        const T = tgt(b, fpos);
        if (T.vis === 0 && L.enabled) { body.setEnabled(false); L.enabled = false; } else if (T.vis !== 0 && !L.enabled) { body.setEnabled(true); L.enabled = true; body.setTranslation({ x: T.p[0], y: T.p[1], z: T.p[2] }, true); body.setLinvel({ x: 0, y: 0, z: 0 }, true); }
        if (!L.enabled) continue;
        if (b.mode === 'kinematic') { body.setNextKinematicTranslation({ x: T.p[0], y: T.p[1], z: T.p[2] }); body.setNextKinematicRotation({ x: T.q[0], y: T.q[1], z: T.q[2], w: T.q[3] }); continue; }
        if (b.mode === 'driven' && !(b.release_at > 0 && tNow >= b.release_at)) {
          const c = body.translation(), v = body.linvel();
          const jump = Math.hypot(T.p[0] - c.x, T.p[1] - c.y, T.p[2] - c.z);
          if (jump > 4) { body.setTranslation({ x: T.p[0], y: T.p[1], z: T.p[2] }, true); body.setLinvel({ x: 0, y: 0, z: 0 }, true); } // a cut: teleport
          else {
            const a = (b.accel ?? 60) * dt; const want = [(T.p[0] - c.x) / dt, (T.p[1] - c.y) / dt, (T.p[2] - c.z) / dt]; const cur = [v.x, v.y, v.z];
            const dv = want.map((w, i) => w - cur[i]); const l = Math.hypot(...dv); const k = l > a ? a / l : 1; // limited push: a heavy thing resists
            body.setLinvel({ x: cur[0] + dv[0] * k, y: cur[1] + dv[1] * k, z: cur[2] + dv[2] * k }, true);
          }
          body.setRotation({ x: T.q[0], y: T.q[1], z: T.q[2], w: T.q[3] }, true);
        } else if (b.mode === 'driven' && !L.released) { // let go: gravity and free rotation from now on, with the velocity it had
          L.released = true; body.setGravityScale(1, true); body.lockRotations(false, true);
        }
      }
      world.step(queue);
      queue.drainCollisionEvents((h1, h2, started) => {
        if (!started) return; const A = byCollider.get(h1), B = byCollider.get(h2); if (!A || !B) return;
        const key = A < B ? A + '|' + B : B + '|' + A, t = from + (f + (s + 1) / substeps) / fps;
        if (t - (lastHit.get(key) ?? -9) < 0.25) return; lastHit.set(key, t);
        const va = vel(A), vb = vel(B); contacts.push({ t: +t.toFixed(3), a: A, b: B, speed: +(Math.hypot(va[0] - vb[0], va[1] - vb[1], va[2] - vb[2])).toFixed(2) });
      });
    }
    record(f + 1);
    yield { phase: 'step', done: f + 1, total: F };
  }
  const out = {}; for (const L of live) out[L.b.name] = L.b.out;
  return { frames: F + 1, bodies: out, contacts };
  } finally { try { world.free && world.free(); } catch { /* already gone */ } }
}
/** The whole run at once (the blocking form; used by tests and by the server-side runner). */
export function simulate(R, cfg) { const g = simulateSteps(R, cfg); let r; while (!(r = g.next()).done); return r.value; }
/**
 * The same run in time slices: after about `sliceMs` of work it gives the screen back (a macrotask turn), reports progress, and checks `cancelled()`.
 * Rejects with an Error whose name is 'Cancelled' when stopped.
 */
export async function simulateAsync(R, cfg, { sliceMs = 40, onProgress = () => {}, cancelled = () => false, tick = () => new Promise((r) => setTimeout(r, 0)), now = () => Date.now() } = {}) {
  const g = simulateSteps(R, cfg); let last = now();
  try {
    for (;;) {
      const r = g.next(); if (r.done) return r.value;
      if (cancelled()) throw Object.assign(new Error('Physics cancelled.'), { name: 'Cancelled' });
      if (now() - last >= sliceMs) { onProgress(r.value); await tick(); last = now(); if (cancelled()) throw Object.assign(new Error('Physics cancelled.'), { name: 'Cancelled' }); }
    }
  } finally { g.return(); }
}
export const _qmul = qmul; export const _qrot = qrot;
