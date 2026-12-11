// Parenting ("links") shared by the app and the headless renderer.
//
// A link says: from `start` to `end` (clip-time seconds, end null = for ever) the node `child` is parented to the node `parent`
// (any object, mesh or bone: a gun parented to Vinnie__RightHand). While the link is active the child's own position / rotation /
// scale values (whatever the animation or the rest pose give it) are read as values RELATIVE TO THE PARENT for the channels it
// inherits, and as world values for the channels it does not:
//   follow 'local'  inherit position + rotation + scale: the child rides with the parent (default, a gun in a hand)
//   follow 'world'  inherit nothing: the child keeps its own world position / rotation / scale while the parent moves
//   inherit [...]   any mix, for example ['position'] = follow the parent's position but keep the world rotation
// The link is a constraint solved after the animation is sampled (see applyLinks), so the child stays where it is in the scene
// graph (top-level objects stay top-level: saving, colliders and the camera resolver keep working) and the same code runs in the
// phone app and on the render machine.
//
// The maths works on plain column-major 4x4 arrays (the layout of three.js Matrix4.elements) so it can be tested without three.js.

export const ALL = { p: true, r: true, s: true };
export const NONE = { p: false, r: false, s: false };
const EPS = 1e-3; // seconds: the "hold" key written just before a link starts / ends so values never blend across the switch
export const HOLD_EPS = EPS;

/* ---------------------------------------------------------------- 4x4 / quaternion maths (column-major) */
export const I4 = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function mul(a, b) { // a * b
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

export function invert(m) { // general 4x4 inverse (same as three.js Matrix4.invert); identity if singular
  const [n11, n21, n31, n41, n12, n22, n32, n42, n13, n23, n33, n43, n14, n24, n34, n44] = m;
  const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
  const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
  const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
  const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;
  const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-20) return I4();
  const d = 1 / det;
  return [
    t11 * d,
    (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * d,
    (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * d,
    (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * d,
    t12 * d,
    (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * d,
    (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * d,
    (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * d,
    t13 * d,
    (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * d,
    (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * d,
    (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * d,
    t14 * d,
    (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * d,
    (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * d,
    (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * d,
  ];
}

export function compose(p, q, s) { // same as three.js Matrix4.compose
  const [x, y, z, w] = q; const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  return [(1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0, (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0, p[0], p[1], p[2], 1];
}

export function decompose(m) { // same as three.js Matrix4.decompose -> {p, q, s}
  let sx = Math.hypot(m[0], m[1], m[2]); const sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (det < 0) sx = -sx;
  const ix = sx ? 1 / sx : 0, iy = sy ? 1 / sy : 0, iz = sz ? 1 / sz : 0;
  const m11 = m[0] * ix, m21 = m[1] * ix, m31 = m[2] * ix, m12 = m[4] * iy, m22 = m[5] * iy, m32 = m[6] * iy, m13 = m[8] * iz, m23 = m[9] * iz, m33 = m[10] * iz;
  const tr = m11 + m22 + m33; let x, y, z, w;
  if (tr > 0) { const s = 0.5 / Math.sqrt(tr + 1); w = 0.25 / s; x = (m32 - m23) * s; y = (m13 - m31) * s; z = (m21 - m12) * s; }
  else if (m11 > m22 && m11 > m33) { const s = 2 * Math.sqrt(1 + m11 - m22 - m33); w = (m32 - m23) / s; x = 0.25 * s; y = (m12 + m21) / s; z = (m13 + m31) / s; }
  else if (m22 > m33) { const s = 2 * Math.sqrt(1 + m22 - m11 - m33); w = (m13 - m31) / s; x = (m12 + m21) / s; y = 0.25 * s; z = (m23 + m32) / s; }
  else { const s = 2 * Math.sqrt(1 + m33 - m11 - m22); w = (m21 - m12) / s; x = (m13 + m31) / s; y = (m23 + m32) / s; z = 0.25 * s; }
  return { p: [m[12], m[13], m[14]], q: [x, y, z, w], s: [sx, sy, sz] };
}

export const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
export const qinv = (q) => [-q[0], -q[1], -q[2], q[3]];
export function qrot(q, v) { // rotate vector v by unit quaternion q
  const [x, y, z, w] = q; const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  return [vx + w * tx + (y * tz - z * ty), vy + w * ty + (z * tx - x * tz), vz + w * tz + (x * ty - y * tx)];
}

/* ---------------------------------------------------------------- relative <-> world */
/** World matrix of a child whose own values are `rel` ({p, q, s}), under a parent with world matrix Pw, for the inherited channels. */
export function relToWorld(Pw, rel, inh = ALL) {
  if (inh.p && inh.r && inh.s) return mul(Pw, compose(rel.p, rel.q, rel.s)); // exactly what a real scene-graph parent does
  const P = decompose(Pw);
  const wq = inh.r ? qmul(P.q, rel.q) : rel.q;
  const ws = inh.s ? rel.s.map((v, i) => v * P.s[i]) : rel.s;
  let wp = rel.p;
  if (inh.p) {
    let off = rel.p.slice();
    if (inh.s) off = off.map((v, i) => v * P.s[i]);
    if (inh.r) off = qrot(P.q, off);
    wp = [P.p[0] + off[0], P.p[1] + off[1], P.p[2] + off[2]];
  }
  return compose(wp, wq, ws);
}
/** The inverse: the values `rel` that put a child at world matrix `W` under a parent with world matrix Pw. */
export function worldToRel(Pw, W, inh = ALL) {
  if (inh.p && inh.r && inh.s) return decompose(mul(invert(Pw), W));
  const P = decompose(Pw), C = decompose(W);
  const q = inh.r ? qmul(qinv(P.q), C.q) : C.q;
  const s = inh.s ? C.s.map((v, i) => (P.s[i] ? v / P.s[i] : v)) : C.s;
  let p = C.p;
  if (inh.p) {
    let off = [C.p[0] - P.p[0], C.p[1] - P.p[1], C.p[2] - P.p[2]];
    if (inh.r) off = qrot(qinv(P.q), off);
    if (inh.s) off = off.map((v, i) => (P.s[i] ? v / P.s[i] : v));
    p = off;
  }
  return { p, q, s };
}

/* ---------------------------------------------------------------- link records */
const num = (x, d) => (x !== null && x !== '' && x !== undefined && Number.isFinite(+x) ? +x : d);

/** Which channels a link inherits. `follow` 'local' | 'world', optionally overridden by `inherit` (array of names or {position,rotation,scale}). */
export function inheritOf(follow, inherit) {
  if (inherit != null) {
    if (Array.isArray(inherit)) {
      const set = new Set(inherit.map((x) => String(x).toLowerCase()));
      return { p: set.has('position') || set.has('p'), r: set.has('rotation') || set.has('r'), s: set.has('scale') || set.has('s') };
    }
    const o = inherit; const g = (a, b) => !!(o[a] ?? o[b]);
    return { p: g('position', 'p'), r: g('rotation', 'r'), s: g('scale', 's') };
  }
  return follow === 'world' ? { ...NONE } : { ...ALL };
}
export const followLabel = (inh) => (inh.p && inh.r && inh.s ? 'local' : !inh.p && !inh.r && !inh.s ? 'world' : 'partial');

/** Validate and clean one link. Throws a message Claude can act on. */
export function normalizeLink(raw) {
  if (!raw || !raw.child || !raw.parent) throw new Error('A parent link needs a child node and a parent node.');
  if (raw.child === raw.parent) throw new Error(`"${raw.child}" cannot be its own parent.`);
  if (raw.follow != null && !['local', 'world'].includes(raw.follow)) throw new Error('follow must be "local" (move with the parent) or "world" (keep the world position).');
  const start = Math.max(0, num(raw.start, 0));
  const end = raw.end == null ? null : num(raw.end, NaN);
  if (end !== null && !(end > start)) throw new Error('end must be later than start.');
  const inherit = inheritOf(raw.follow || 'local', raw.inherit);
  return { child: String(raw.child), parent: String(raw.parent), follow: followLabel(inherit), inherit, start, end };
}

export const isActive = (l, t) => t >= l.start - 1e-9 && (l.end == null || t < l.end - 1e-9);
/** The link of `child` that is active at t (the one that started last), or null. */
export function activeLink(links, child, t) {
  let best = null;
  for (const l of links || []) if (l.child === child && isActive(l, t) && (!best || l.start >= best.start)) best = l;
  return best;
}

/**
 * Add a link for its child. A link defines the child's parenting from its start onwards, so earlier links that run past
 * the start are cut off there and later links of the same child are dropped (add links in time order).
 * Returns {links, previous (the link active at the new start, or null), dropped (links removed)}.
 */
export function addLink(links, link) {
  const previous = activeLink(links, link.child, link.start);
  const dropped = []; const out = [];
  for (const l of links) {
    if (l.child !== link.child) { out.push(l); continue; }
    if (l.start >= link.start - 1e-9) { dropped.push(l); continue; }
    out.push(l.end == null || l.end > link.start ? { ...l, end: link.start } : l);
  }
  out.push(link);
  return { links: out, previous, dropped };
}
/** Detach a child from time t on. Returns {links, previous, dropped}. */
export function removeLinkFrom(links, child, t) {
  const previous = activeLink(links, child, t);
  const dropped = []; const out = [];
  for (const l of links) {
    if (l.child !== child) { out.push(l); continue; }
    if (l.start >= t - 1e-9) { dropped.push(l); continue; }
    out.push(l.end == null || l.end > t ? { ...l, end: t } : l);
  }
  return { links: out, previous, dropped };
}

/** Throws if the node graph plus these links would make a node depend on itself. `ancestors(name)` = [name, its parent, ...] in the scene graph. */
export function assertNoLoop(links, ancestors) {
  const deps = (n) => {
    const out = ancestors(n).slice(1); // the nodes above it in the scene graph
    for (const l of links) if (l.child === n) out.push(...ancestors(l.parent));
    return out;
  };
  const state = new Map();
  const visit = (n, path) => {
    if (state.get(n) === 2) return;
    if (state.get(n) === 1) throw new Error(`That would make a loop of parents (${[...path, n].join(' -> ')}).`);
    state.set(n, 1);
    for (const d of deps(n)) visit(d, [...path, n]);
    state.set(n, 2);
  };
  for (const l of links) visit(l.child, []);
}

/* ---------------------------------------------------------------- keyframe splicing */
/** Replace the keys of one channel between lo and hi (inclusive, seconds; hi may be Infinity) with `add`. Keeps the array sorted. */
export function spliceKeys(arr, lo, hi, add) {
  const keep = arr.filter((k) => k[0] < lo - 1e-6 || k[0] > hi + 1e-6);
  const out = [...keep];
  for (const k of add) { const i = out.findIndex((x) => Math.abs(x[0] - k[0]) < 1e-4); if (i >= 0) out[i] = k; else out.push(k); }
  return out.sort((a, b) => a[0] - b[0]);
}

/* ---------------------------------------------------------------- solving a pose (glue to three.js objects) */
const ownedNodes = new Set(); // nodes whose matrix we control right now (matrixAutoUpdate = false)
export const ownedCount = () => ownedNodes.size;

function setElements(dst, src) { for (let i = 0; i < 16; i++) dst[i] = src[i]; }
const ancestorsOrSelf = (n, self) => { const out = []; for (let o = self ? n : n.parent; o; o = o.parent) out.push(o); return out; };

/**
 * Pose every linked child for clip time t. Call it after the animation has been sampled and root.updateMatrixWorld(true).
 * links: [{child, parent, inherit, start, end}]; getNode(name) -> Object3D | null.
 * The child's own position / quaternion / scale stay exactly as the animation made them (they are the values relative to the
 * parent); only the child's `matrix` is replaced, so nothing accumulates from frame to frame. Children whose link is not active
 * (any more) get their normal matrix back.
 */
export function applyLinks(links, getNode, t) {
  const best = new Map(); // child name -> active link
  for (const l of links || []) if (isActive(l, t)) { const b = best.get(l.child); if (!b || l.start >= b.start) best.set(l.child, l); }
  const active = [];
  for (const l of best.values()) { const C = getNode(l.child), P = getNode(l.parent); if (C && P && C !== P) active.push({ l, C, P }); }
  const now = new Set(active.map((a) => a.C));
  for (const n of [...ownedNodes]) if (!now.has(n)) { n.matrixAutoUpdate = true; n.updateMatrix(); n.matrixWorldNeedsUpdate = true; n.updateMatrixWorld(true); ownedNodes.delete(n); }
  if (!active.length) return 0;

  const byNode = new Map(active.map((a) => [a.C, a])); const depth = new Map(); const visiting = new Set();
  const dep = (a) => {
    if (depth.has(a)) return depth.get(a);
    if (visiting.has(a)) throw new Error(`Parent links form a loop at "${a.l.child}".`);
    visiting.add(a); let d = 0;
    for (const o of ancestorsOrSelf(a.P, true)) { if (o === a.C) throw new Error(`"${a.l.parent}" is inside "${a.l.child}", so it cannot be its parent.`); const b = byNode.get(o); if (b && b !== a) d = Math.max(d, dep(b) + 1); }
    for (const o of ancestorsOrSelf(a.C, false)) { const b = byNode.get(o); if (b && b !== a) d = Math.max(d, dep(b) + 1); }
    visiting.delete(a); depth.set(a, d); return d;
  };
  active.forEach(dep);
  active.sort((x, y) => depth.get(x) - depth.get(y));

  for (const { l, C, P } of active) {
    P.updateWorldMatrix(true, false);
    const G = C.parent; if (G) G.updateWorldMatrix(true, false);
    const rel = { p: [C.position.x, C.position.y, C.position.z], q: [C.quaternion.x, C.quaternion.y, C.quaternion.z, C.quaternion.w], s: [C.scale.x, C.scale.y, C.scale.z] };
    const Cw = relToWorld(P.matrixWorld.elements, rel, l.inherit);
    const L = G ? mul(invert(G.matrixWorld.elements), Cw) : Cw;
    C.matrixAutoUpdate = false; setElements(C.matrix.elements, L); C.matrixWorldNeedsUpdate = true; ownedNodes.add(C);
    C.updateMatrixWorld(true);
  }
  return active.length;
}

/** Give every node we control its normal matrix back (used when the scene is cleared). */
export function releaseAll() {
  for (const n of ownedNodes) { n.matrixAutoUpdate = true; n.updateMatrix(); n.matrixWorldNeedsUpdate = true; }
  ownedNodes.clear();
}
