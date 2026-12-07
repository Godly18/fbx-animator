// Camera shot maths shared by the app (preview, screenshots, packaging) and the headless renderer (GitHub Actions).
// Pure functions on plain arrays, no dependencies, so both sides compute exactly the same camera for a given time.
//
// A camera track is a list of keys:
//   { time, position:[x,y,z], look_at:[x,y,z] | look_at_node:'Name', look_offset:[x,y,z], fov, roll, ease, cut,
//     position_node:'Name' }
// - look_at_node: aim at a node/object that moves with the animation (a top-level object aims at its centre).
// - position_node: `position` is then an offset from that node, so the camera follows it (chase / tracking shots).
// - ease: 'auto' (default, smooth path through all keys), 'linear', 'smooth', 'in', 'out'.
// - cut: true = arrive at this key instantly (hard cut) instead of moving from the previous key.

export const DEFAULT_FOV = 50;
const num = (x, d) => (Number.isFinite(+x) && x !== null && x !== '' ? +x : d);
const vec = (a, name) => {
  if (!Array.isArray(a) || a.length !== 3 || a.some((x) => !Number.isFinite(+x))) throw new Error(`${name} must be [x, y, z] numbers.`);
  return a.map(Number);
};
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];

export function normalizeKeys(raw) {
  if (!Array.isArray(raw)) throw new Error('keys must be an array.');
  const out = [];
  raw.forEach((k, i) => {
    const t = num(k.time ?? k.t, NaN);
    if (!(t >= 0)) throw new Error(`key ${i}: time must be a number of seconds >= 0.`);
    const key = {
      t,
      position: vec(k.position, `key ${i} position`),
      position_node: k.position_node || null,
      look_at: k.look_at ? vec(k.look_at, `key ${i} look_at`) : null,
      look_at_node: k.look_at_node || null,
      look_offset: k.look_offset ? vec(k.look_offset, `key ${i} look_offset`) : [0, 0, 0],
      _inherit_offset: !k.look_offset,
      fov: k.fov == null ? null : num(k.fov, NaN),
      roll: num(k.roll, 0),
      ease: ['auto', 'linear', 'smooth', 'in', 'out'].includes(k.ease) ? k.ease : 'auto',
      cut: !!k.cut,
    };
    if (key.fov !== null && !(key.fov > 1 && key.fov < 170)) throw new Error(`key ${i}: fov must be between 1 and 170 degrees.`);
    out.push(key);
  });
  out.sort((a, b) => a.t - b.t);
  // a key without a target/fov keeps the previous key's, so Claude only has to restate what changes
  out.forEach((k, i) => {
    const p = out[i - 1];
    if (!k.look_at && !k.look_at_node) {
      if (!p) throw new Error('The first key needs look_at [x,y,z] or look_at_node.');
      k.look_at = p.look_at; k.look_at_node = p.look_at_node; if (k._inherit_offset) k.look_offset = p.look_offset;
    }
    if (k.fov === null) k.fov = p ? p.fov : DEFAULT_FOV;
  });
  out.forEach((k) => { delete k._inherit_offset; });
  for (let i = 1; i < out.length; i++) if (out[i].t === out[i - 1].t && !out[i].cut) throw new Error(`Two keys at ${out[i].t} s: give the second one "cut": true or a different time.`);
  return out;
}

/** Merge new keys into an existing track by time (a new key at the same time replaces the old one). */
export function mergeKeys(existing, incoming) {
  const m = new Map(existing.map((k) => [k.t, k]));
  incoming.forEach((k) => m.set(k.t, k));
  return [...m.values()].sort((a, b) => a.t - b.t);
}

const EASE = {
  auto: (f) => f, linear: (f) => f,
  smooth: (f) => f * f * (3 - 2 * f),
  in: (f) => f * f,
  out: (f) => 1 - (1 - f) * (1 - f),
};

/**
 * Camera pose at time t.  resolve(name) -> [x,y,z] | null gives the world position of an animated node at that moment.
 * Returns { position, target, fov, roll } or null for an empty track.
 */
export function cameraPoseAt(keys, t, resolve = () => null) {
  const n = keys.length; if (!n) return null;
  const posOf = (k) => (k.position_node ? add(resolve(k.position_node) || [0, 0, 0], k.position) : k.position);
  const aimOf = (k) => add(k.look_at_node ? (resolve(k.look_at_node) || k.look_at || [0, 0, 0]) : (k.look_at || [0, 0, 0]), k.look_offset);
  const at = (k) => ({ position: posOf(k), target: aimOf(k), fov: k.fov, roll: k.roll });
  if (n === 1 || t <= keys[0].t) return at(keys[0]);
  if (t >= keys[n - 1].t) return at(keys[n - 1]);
  let i = 0; while (keys[i + 1].t <= t) i++;
  const a = keys[i], b = keys[i + 1];
  if (b.cut) return at(a); // hold the shot until the cut
  const lin = (t - a.t) / (b.t - a.t);
  const f = EASE[a.ease](lin);
  let position;
  const pa = posOf(a), pb = posOf(b);
  if (a.ease === 'auto') {
    // smooth path through every key: cubic Hermite with time-aware tangents (no overshoot at uneven spacing)
    const prev = i > 0 && !a.cut ? keys[i - 1] : null;
    const next = i + 2 < n && !keys[i + 2].cut ? keys[i + 2] : null;
    const p0 = prev ? posOf(prev) : pa, t0 = prev ? prev.t : a.t;
    const p3 = next ? posOf(next) : pb, t3 = next ? next.t : b.t;
    const dt = b.t - a.t;
    const f2 = f * f, f3 = f2 * f;
    const h00 = 2 * f3 - 3 * f2 + 1, h10 = f3 - 2 * f2 + f, h01 = -2 * f3 + 3 * f2, h11 = f3 - f2;
    position = [0, 1, 2].map((c) => {
      const ma = (pb[c] - p0[c]) / (b.t - t0) * dt;
      const mb = (p3[c] - pa[c]) / (t3 - a.t) * dt;
      return h00 * pa[c] + h10 * ma + h01 * pb[c] + h11 * mb;
    });
  } else position = mix(pa, pb, f);
  return { position, target: mix(aimOf(a), aimOf(b), f), fov: a.fov + (b.fov - a.fov) * f, roll: a.roll + (b.roll - a.roll) * f };
}

/** Keys for a circular move around a point (a 360 reveal, a half orbit...). Angles in degrees, 0 = +Z side, 90 = +X side. */
export function orbitKeys(o) {
  const center = vec(o.center, 'center');
  const r = num(o.radius, NaN); if (!(r > 0)) throw new Error('radius must be greater than 0.');
  const h = num(o.height, 0), a0 = num(o.start_angle, 0), a1 = num(o.end_angle, 360);
  const t0 = num(o.start_time, 0), t1 = num(o.end_time, NaN); if (!(t1 > t0)) throw new Error('end_time must be later than start_time.');
  const steps = Math.max(2, Math.ceil(Math.abs(a1 - a0) / 30)); // a key every ~30 degrees keeps the path round
  const keys = [];
  for (let i = 0; i <= steps; i++) {
    const f = i / steps, a = ((a0 + (a1 - a0) * f) * Math.PI) / 180;
    keys.push({
      time: t0 + (t1 - t0) * f,
      position: [center[0] + Math.sin(a) * r, center[1] + h, center[2] + Math.cos(a) * r],
      look_at: o.look_at_node ? undefined : center, look_at_node: o.look_at_node, look_offset: o.look_offset,
      fov: o.fov, ease: 'auto',
    });
  }
  return keys;
}

/** Total length in seconds that a render of this track and clip needs, unless the user fixed a duration. `extra` = e.g. the end of the last audio cue. */
export function renderLength(keys, clipDuration, fixed, extra = 0) {
  if (fixed > 0) return fixed;
  return Math.max(keys.length ? keys[keys.length - 1].t : 0, clipDuration || 0, extra || 0);
}

/** Clip time for a timeline time: looping clips repeat, others hold their last pose. */
export function clipTime(t, clip) {
  if (!clip || !(clip.duration > 0)) return 0;
  return clip.loop ? t % clip.duration : Math.min(t, clip.duration);
}
