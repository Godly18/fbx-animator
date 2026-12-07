// Keyframe maths shared by the app and tests. Pure functions on plain arrays (no three.js).
// Key shapes: p/s = [t,x,y,z], q = [t,x,y,z,w], v (visibility) = [t, 0|1], morph = [t, value].

export function seg(keys, t) {
  if (t <= keys[0][0]) return [keys[0], keys[0], 0];
  const L = keys[keys.length - 1]; if (t >= L[0]) return [L, L, 0];
  let i = 0; while (keys[i + 1][0] < t) i++;
  const a = keys[i], b = keys[i + 1]; return [a, b, (t - a[0]) / (b[0] - a[0])];
}
export function lerpKeys(keys, t) {
  const [a, b, f] = seg(keys, t); const out = [];
  for (let i = 1; i < a.length; i++) out.push(a[i] + (b[i] - a[i]) * f); return out;
}
/** slerp of two xyzw arrays */
export function slerpArr(a, b, f) {
  let [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  let d = ax * bx + ay * by + az * bz + aw * bw;
  if (d < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; d = -d; }
  let s0, s1;
  if (d > 0.9995) { s0 = 1 - f; s1 = f; }
  else { const th = Math.acos(d), sn = Math.sin(th); s0 = Math.sin((1 - f) * th) / sn; s1 = Math.sin(f * th) / sn; }
  const x = s0 * ax + s1 * bx, y = s0 * ay + s1 * by, z = s0 * az + s1 * bz, w = s0 * aw + s1 * bw;
  const n = Math.hypot(x, y, z, w) || 1; return [x / n, y / n, z / n, w / n];
}
export function slerpKeys(keys, t) {
  const [a, b, f] = seg(keys, t); return slerpArr(a.slice(1), b.slice(1), f);
}
/** Step (hold) value: the last key at or before t; before the first key, the first key's value. */
export function stepKey(keys, t) {
  let v = keys[0][1];
  for (const k of keys) { if (k[0] <= t + 1e-9) v = k[1]; else break; }
  return v;
}
export function visibleAt(keys, t) { return !(keys && keys.length) || stepKey(keys, t) > 0.5; }

/** Insert or replace a key at (almost) the same time, keeping the array sorted. */
export function put(arr, key) {
  const i = arr.findIndex((k) => Math.abs(k[0] - key[0]) < 1e-4);
  if (i >= 0) arr[i] = key; else { arr.push(key); arr.sort((x, y) => x[0] - y[0]); }
}

/**
 * Make a node visible only between start and end (seconds). start 0 / end null = no limit on that side.
 * Returns the visibility keys it wrote.
 */
export function showBetween(vkeys, start, end) {
  if (start > 1e-4) put(vkeys, [0, 0]);
  put(vkeys, [Math.max(0, start), 1]);
  if (end != null && end > start) put(vkeys, [end, 0]);
  return vkeys;
}

/**
 * Drop keys that linear interpolation of their neighbours reproduces within tolerance (used after a physics bake
 * wrote a key per frame). kind 'p' (position/scale vector) or 'q' (quaternion). Always keeps the first and last key.
 */
export function reduceKeys(keys, kind, tol) {
  if (keys.length <= 2) return keys.slice();
  const out = [keys[0]]; let anchor = 0;
  const err = (a, b, k) => {
    const f = (k[0] - a[0]) / (b[0] - a[0]);
    if (kind === 'q') {
      const q = slerpArr(a.slice(1), b.slice(1), f), kq = k.slice(1);
      const d = Math.abs(q[0] * kq[0] + q[1] * kq[1] + q[2] * kq[2] + q[3] * kq[3]);
      return 2 * Math.acos(Math.min(1, d)); // radians
    }
    let m = 0; for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i] + (b[i] - a[i]) * f - k[i])); return m;
  };
  for (let i = 2; i < keys.length; i++) {
    const a = keys[anchor], b = keys[i];
    let bad = false; for (let j = anchor + 1; j < i; j++) if (err(a, b, keys[j]) > tol) { bad = true; break; }
    if (bad) { out.push(keys[i - 1]); anchor = i - 1; }
  }
  out.push(keys[keys.length - 1]); return out;
}
