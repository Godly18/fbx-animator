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

/**
 * Chain a retargeted library track into an existing track (apply_clip with start/blend).
 *   existing: sorted keys of this bone/channel ([] if none). incoming: the library clip's keys, times from 0.
 *   start: where the clip begins; speed: time scale (2 = twice as fast); blend: seconds of blend from the current pose into the clip's first pose;
 *   end: start + the clip's duration; isQuat: keys are [t,x,y,z,w] (slerped), else [t,...] (lerped); rest: the bone's rest value (used when it has no keys).
 * Keys outside [start - blend, end] are kept. A hold key at start - blend carries the pose evaluated from the existing keys, so the old motion does
 * not slowly drift into the clip's first key (and a bone with no keys holds its rest pose until then); a hold key at `end` keeps the last pose.
 */
export const HOLD = 1e-3;
export function mergeTrack(existing, incoming, { start = 0, speed = 1, blend = 0, end, isQuat = false, rest = null }) {
  const shifted = incoming.map((k) => [start + k[0] / speed, ...k.slice(1)]);
  if (!shifted.length) return existing.slice();
  const last = shifted[shifted.length - 1]; const stop = end != null ? end : last[0];
  const cutLo = start > 1e-9 ? start - Math.max(blend, HOLD) : start;
  const eval_ = (t) => (existing.length ? (isQuat ? slerpKeys(existing, t) : lerpKeys(existing, t)) : rest);
  const out = existing.filter((k) => k[0] < cutLo - 1e-6 || k[0] > stop + 1e-6);
  if (start > 1e-9) { const v = eval_(cutLo); if (v) out.push([cutLo, ...v]); }
  out.push(...shifted);
  if (last[0] < stop - 1e-6 && !out.some((k) => Math.abs(k[0] - stop) < 1e-4)) out.push([stop, ...last.slice(1)]);
  out.sort((a, b) => a[0] - b[0]);
  const res = []; // two keys at the same time: the later one (the clip's) wins
  for (const k of out) { if (res.length && Math.abs(res[res.length - 1][0] - k[0]) < 1e-4) res[res.length - 1] = k; else res.push(k); }
  return res;
}
