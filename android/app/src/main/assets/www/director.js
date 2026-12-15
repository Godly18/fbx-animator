// The "director": a per-character performance layer. Claude sends one high-level action per call (act); this module keeps each
// character's list of action blocks, chains them in time, works out durations, headings, easing, emotion, dialogue and camera
// shots, and returns plain key lists for the app to write. Pure JS (no three.js) so it is tested without a device.
//
// Axes are the app's user axes everywhere: X right, Y forward, Z up. Yaw is degrees about Z: 0 faces +Y, +90 faces -X (a turn to the left).
// Positions are in scene units (see unitsPerMeter); speeds are scaled with `upm` (scene units per metre).

export const FORMAT = 'fbx-animator-performance/1';
const R2D = 180 / Math.PI, D2R = Math.PI / 180;
export const wrap180 = (a) => { a = ((a % 360) + 360) % 360; return a > 180 ? a - 360 : a; };
export const forward = (yaw) => [-Math.sin(yaw * D2R), Math.cos(yaw * D2R)];
export const yawToward = (dx, dy) => Math.atan2(-dx, dy) * R2D;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (u) => { u = clamp(u, 0, 1); return u * u * (3 - 2 * u); };
const num = (v, d = null) => { if (v == null || v === '') return d; const n = Number(v); return Number.isFinite(n) ? n : d; };
const lerp3 = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
const r4 = (v) => Math.round(v * 10000) / 10000;

export const TURN_RATE = 240;     // degrees per second when a character turns
export const RAMP = 0.35;         // seconds to speed up / slow down when walking
export const GAP_MIN = 0.05;      // a gap between two blocks longer than this is filled with idle
export const LOCOMOTION_RE = /(walk|run|jog|sprint|sneak|tiptoe|strafe|crawl|limp|stroll|march|skip|hop|move|drive)/i;
export const isLocomotion = (a) => LOCOMOTION_RE.test(String(a));
export const BUILTIN_ACTIONS = ['hold', 'idle', 'turn', 'place'];
/** Metres per second of a locomotion action when its clip has no root motion to measure. */
export function defaultSpeedMps(name) {
  const n = String(name).toLowerCase();
  if (/sprint/.test(n)) return 5.5; if (/jog/.test(n)) return 2.6; if (/run/.test(n)) return 3.6;
  if (/(sneak|tiptoe|crouch)/.test(n)) return 0.9; if (/crawl/.test(n)) return 0.5; if (/(stroll|limp)/.test(n)) return 1.0;
  return 1.4;
}

/* ------------------------------------------------------------------ action blocks */
export const SHOTS = ['close_up', 'medium_shot', 'full_shot', 'wide', 'low_angle', 'high_angle', 'over_shoulder', 'two_shot', 'follow'];
export const EASES = ['ease', 'linear', 'in', 'out'];

function cleanPoint(v, label) {
  if (v == null) return null;
  if (!Array.isArray(v) || v.length < 2 || v.length > 3) throw new Error(`${label} must be [x, y] or [x, y, z] (X right, Y forward, Z up).`);
  const x = num(v[0]), y = num(v[1]); if (x == null || y == null) throw new Error(`${label}: x and y must be numbers.`);
  return [x, y, v.length > 2 ? num(v[2]) : null];
}
/** Validate and normalise one action as it comes from the tool call. Throws a message Claude can act on. */
export function cleanAction(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('act needs an object with character and action.');
  const character = String(raw.character || '').trim(); if (!character) throw new Error('character is required.');
  const extras = raw.dialogue || raw.emotion || raw.camera;
  let action = raw.action != null ? String(raw.action).trim() : '';
  if (!action) { if (!extras) throw new Error('action is required: a library clip (walk, run, sit, ...), a custom action, or turn, idle, hold, place.'); action = 'hold'; }
  const b = { character, action };
  const start = raw.start_time ?? raw.start; b.start = start == null ? null : num(start); if (b.start != null && b.start < 0) throw new Error('start_time must be 0 or more.');
  if (start != null && b.start == null) throw new Error('start_time must be a number of seconds.');
  b.duration = raw.duration == null ? null : num(raw.duration); if (raw.duration != null && !(b.duration > 0)) throw new Error('duration must be more than 0 seconds.');
  b.target_position = cleanPoint(raw.target_position, 'target_position');
  b.distance = raw.distance == null ? null : num(raw.distance); if (raw.distance != null && b.distance == null) throw new Error('distance must be a number.');
  b.facing = raw.facing == null ? null : num(raw.facing); if (raw.facing != null && b.facing == null) throw new Error('facing must be a number of degrees (0 = +Y, +90 = turn left).');
  const la = raw.look_at;
  b.look_at = la == null ? null : typeof la === 'string' ? la : (la && typeof la === 'object' && !Array.isArray(la) && la.node) ? String(la.node) : cleanPoint(la, 'look_at');
  b.speed = raw.speed == null ? null : clamp(num(raw.speed, 1), 0.1, 4);
  b.ease = raw.ease == null ? 'ease' : String(raw.ease); if (!EASES.includes(b.ease)) throw new Error(`ease must be one of ${EASES.join(', ')}.`);
  b.blend = raw.blend == null ? null : Math.max(0, num(raw.blend, 0.2));
  b.loop = raw.loop == null ? null : !!raw.loop;
  b.in_place = raw.in_place == null ? null : !!raw.in_place;
  b.clip = raw.clip ? String(raw.clip) : null;
  const em = raw.emotion;
  if (em != null) {
    const o = typeof em === 'string' ? { name: em } : em; const name = String(o.name || (o.weights ? 'custom' : '')).toLowerCase().trim();
    if (!name) throw new Error('emotion needs a name (for example happy, sad, angry, surprised, scared, neutral) or weights {morph: value}.');
    if (!o.weights && name !== 'neutral' && !EMOTIONS[name]) throw new Error(`Unknown emotion "${name}". Use ${['neutral', ...Object.keys(EMOTIONS)].join(', ')} or pass weights {morph: value}.`);
    b.emotion = { name, intensity: clamp(num(o.intensity, 1), 0, 1.5), weights: o.weights && typeof o.weights === 'object' ? o.weights : null, hold: o.hold == null ? null : Math.max(0, num(o.hold, 0)) };
  } else b.emotion = null;
  const dl = raw.dialogue;
  if (dl != null) {
    const o = typeof dl === 'string' ? { text: dl } : dl; if (!o.text || !String(o.text).trim()) throw new Error('dialogue needs text.');
    b.dialogue = { text: String(o.text).trim(), audio: o.audio ? String(o.audio) : null, speaker: o.speaker ? String(o.speaker) : null, offset: Math.max(0, num(o.offset, 0)), end: o.end == null ? null : num(o.end), intensity: o.intensity == null ? null : num(o.intensity), volume: o.volume == null ? null : num(o.volume), audio_len: o.audio_len == null ? null : num(o.audio_len) };
  } else b.dialogue = null;
  const cm = raw.camera;
  if (cm != null) {
    const o = typeof cm === 'string' ? { shot: cm } : cm; const shot = String(o.shot || '').toLowerCase().replace(/[\s-]+/g, '_'); if (!SHOTS.includes(shot)) throw new Error(`camera shot must be one of ${SHOTS.join(', ')}.`);
    b.camera = { shot, angle: o.angle == null ? null : num(o.angle), distance: o.distance == null ? null : num(o.distance), height: o.height == null ? null : num(o.height), fov: o.fov == null ? null : num(o.fov), cut: o.cut !== false, to: o.to ? String(o.to) : null, duration: o.duration == null ? null : num(o.duration), offset: Math.max(0, num(o.offset, 0)) };
  } else b.camera = null;
  return b;
}

/* ------------------------------------------------------------------ emotion -> face morphs */
export const EMOTIONS = {
  happy: [[/smile/i, 1], [/cheek.?(squint|raise)/i, 0.4]],
  sad: [[/frown/i, 0.8], [/brow.?(inner.?)?(up|sad)/i, 0.8], [/mouth.?(down|sad)/i, 0.5]],
  angry: [[/brow.?(angry|down|lower)/i, 1], [/frown/i, 0.8], [/(nose|lip).?(sneer|snarl)/i, 0.4]],
  surprised: [[/brow.?(outer.?)?up/i, 1], [/eye.?wide/i, 1], [/(jaw|mouth).?open/i, 0.35]],
  scared: [[/brow.?(inner.?)?up/i, 1], [/eye.?wide/i, 1], [/(jaw|mouth).?open/i, 0.25]],
  disgusted: [[/(nose|lip).?(sneer|snarl)/i, 1], [/brow.?(angry|down|lower)/i, 0.5]],
  worried: [[/brow.?(inner.?)?up/i, 0.8], [/frown/i, 0.4]],
  smug: [[/smile/i, 0.5], [/brow.?(outer.?)?up/i, 0.4]],
  confused: [[/brow.?(outer.?)?up/i, 0.6], [/(mouth|lip).?(pucker|side)/i, 0.4]],
  laugh: [[/smile/i, 1], [/(jaw|mouth).?open/i, 0.5], [/cheek.?(squint|raise)/i, 0.6]],
};
/** Weights to set for an emotion given the morph names of one mesh: [{name, value}]. Visemes are never touched (they belong to lip sync). */
export function emotionWeights(emotion, names) {
  const usable = names.filter((n) => !/^viseme/i.test(n)); const out = new Map();
  if (emotion.weights) { for (const [k, v] of Object.entries(emotion.weights)) if (names.includes(k)) out.set(k, clamp(num(v, 0), 0, 1)); return [...out].map(([name, value]) => ({ name, value })); }
  for (const [re, w] of EMOTIONS[emotion.name] || []) for (const n of usable) if (re.test(n)) out.set(n, Math.max(out.get(n) || 0, clamp(w * emotion.intensity, 0, 1)));
  return [...out].map(([name, value]) => ({ name, value: +value.toFixed(3) }));
}

/* ------------------------------------------------------------------ motion profiles */
/** Distance travelled after t seconds out of a move of length L lasting T seconds. */
export function progress(L, T, ease, t) {
  t = clamp(t, 0, T); if (T <= 0 || L <= 0) return L;
  if (ease === 'linear') return L * t / T;
  if (ease === 'in') return L * (t / T) ** 2;
  if (ease === 'out') return L * (1 - (1 - t / T) ** 2);
  const r = Math.min(RAMP, T / 3), vmax = L / (T - r); // trapezoid: ramp up, cruise, ramp down
  if (t < r) return vmax * t * t / (2 * r);
  if (t <= T - r) return vmax * (r / 2 + (t - r));
  return L - vmax * (T - t) * (T - t) / (2 * r);
}
export const cruiseSpeed = (L, T, ease) => (ease === 'ease' ? L / (T - Math.min(RAMP, T / 3)) : L / T);

/* ------------------------------------------------------------------ solving one character */
/**
 * blocks: cleaned actions of ONE character in the order they were added (their start times must not go backwards).
 * init: { p: [x,y,z], yaw }.  env: {
 *   upm,
 *   clipFor(action) -> { name, duration, loop, stride (units/s at speed 1, or null) } | null   library clip an action uses
 *   idle: { name, duration } | null,
 *   custom: { [name]: { duration, loop } },
 *   pointOf(ref, t) -> [x,y,z] | null   a node/character name or point, at time t (for look_at)
 * }
 * Returns { segments, end, notes }. Each segment has t0, t1, limit (cut short by the next block), posAt(t), yawAt(t), placements.
 */
export function solveCharacter(blocks, init, env) {
  const upm = env.upm || 1; const segs = []; let state = { p: init.p.slice(), yaw: init.yaw || 0 }; let prev = null; let cursor = 0;
  const gap = (a, b, st) => {
    const g = { id: null, action: 'idle', kind: 'gap', t0: a, t1: b, limit: null, from: st, to: st, moves: false, rotates: false, notes: [],
      posAt: () => st.p, yawAt: () => st.yaw, placements: env.idle ? [{ kind: 'clip', name: env.idle.name, t0: a, t1: b, speed: 1, loop: true, inPlace: true, blend: 0.2, duration: env.idle.duration }] : [] };
    g.stateAt = (t) => ({ p: st.p, yaw: st.yaw }); return g;
  };
  for (const b of blocks) {
    const t0 = b.start != null ? b.start : cursor;
    if (prev) {
      if (t0 < prev.t0 - 1e-6) throw new Error(`"${b.action}" at ${t0}s starts before the previous action of ${b.character} (${prev.t0}s). Give it a later start_time, or leave start_time out to follow the previous action.`);
      if (t0 < prev.t1 - 1e-6) { prev.limit = t0; } // the new action interrupts the old one
      state = prev.stateAt(Math.min(t0, prev.t1));
      if (t0 > prev.t1 + GAP_MIN) segs.push(gap(prev.t1, t0, state));
    } else if (t0 > GAP_MIN) segs.push(gap(0, t0, state));
    const seg = planBlock(b, state, t0, env, upm); segs.push(seg); prev = seg; cursor = seg.t1;
  }
  const last = segs[segs.length - 1];
  return { segments: segs, end: last ? (last.limit ?? last.t1) : 0, notes: segs.flatMap((s) => s.notes.map((n) => `${s.id || 'gap'}: ${n}`)) };
}

function resolveYaw(b, from, t, env) {
  if (b.facing != null) return b.facing;
  if (b.look_at != null) {
    const p = Array.isArray(b.look_at) ? b.look_at : env.pointOf && env.pointOf(b.look_at, t);
    if (!p) return { error: `look_at "${b.look_at}" was not found.` };
    const dx = p[0] - from.p[0], dy = p[1] - from.p[1]; if (Math.hypot(dx, dy) < 1e-6) return null; return yawToward(dx, dy);
  }
  return null;
}

function planBlock(b, from, t0, env, upm) {
  const notes = []; const action = b.action; const lc = action.toLowerCase();
  const seg = { id: b.id || null, action, kind: 'perform', t0, t1: t0, limit: null, from: { p: from.p.slice(), yaw: from.yaw }, to: null, moves: false, rotates: false, notes, placements: [], block: b };
  const wantYaw = resolveYaw(b, from, t0, env); if (wantYaw && wantYaw.error) { notes.push(wantYaw.error); }
  const yawGoal = typeof wantYaw === 'number' ? wantYaw : null;
  const speechT = b.dialogue ? Math.max(0.8, b.dialogue.audio_len ?? (b.dialogue.text.length * 0.065 + 0.3)) + b.dialogue.offset : 0;
  const customDef = env.custom && env.custom[action];
  const lib = !customDef && !BUILTIN_ACTIONS.includes(lc) ? env.clipFor(b.clip || action) : null;
  const known = customDef || lib || BUILTIN_ACTIONS.includes(lc);
  const noRig = env.rigged === false;
  if (!known && !isLocomotion(action)) throw new Error(`Unknown action "${action}". Use list_actions to see the library clips and custom actions, or define_action to create one from keyframes.`);
  const speed = b.speed || 1; const blend = b.blend ?? 0.2;
  const idlePl = (a, z) => (env.idle && z - a > 0.02 ? [{ kind: 'clip', name: env.idle.name, t0: a, t1: z, speed: 1, loop: true, inPlace: true, blend, duration: env.idle.duration }] : []);
  const yawProfile = (fromYaw, toYaw, a, dur) => (t) => (dur <= 1e-6 ? toYaw : fromYaw + wrap180(toYaw - fromYaw) * smooth((t - a) / dur));

  // ---- place: instant jump
  if (lc === 'place') {
    const tp = b.target_position; const to = tp ? [tp[0], tp[1], tp[2] ?? from.p[2]] : from.p.slice(); const yaw = yawGoal ?? from.yaw; const T = b.duration ?? 0;
    seg.kind = 'place'; seg.t1 = t0 + T; seg.to = { p: to, yaw }; seg.moves = false; seg.jump = true; seg.rotates = false;
    seg.posAt = (t) => (t < t0 ? from.p : to); seg.yawAt = (t) => (t < t0 ? from.yaw : yaw); seg.placements = idlePl(t0, seg.t1);
  } else if (lc === 'turn') { // ---- turn on the spot
    const goal = yawGoal ?? (b.target_position ? yawToward(b.target_position[0] - from.p[0], b.target_position[1] - from.p[1]) : null);
    if (goal == null) { notes.push('turn needs facing (degrees), look_at, or target_position to face; nothing to turn to.'); }
    const d = Math.abs(wrap180((goal ?? from.yaw) - from.yaw)); const T = b.duration ?? clamp(d / TURN_RATE, 0.3, 2);
    seg.kind = 'turn'; seg.t1 = t0 + T; seg.rotates = d > 0.5; seg.posAt = () => from.p; seg.yawAt = yawProfile(from.yaw, goal ?? from.yaw, t0, T); seg.placements = idlePl(t0, seg.t1);
    seg.to = { p: from.p, yaw: goal ?? from.yaw };
  } else if (isLocomotion(action) && (b.target_position || b.distance != null)) { // ---- travel
    seg.kind = 'move'; seg.moves = true;
    let tp; let heading;
    if (b.target_position) {
      tp = [b.target_position[0], b.target_position[1], b.target_position[2] ?? from.p[2]];
      if (b.target_position[2] != null && Math.abs(b.target_position[2] - from.p[2]) > 0.6 * upm && !noRig) notes.push(`target z (up) is ${b.target_position[2]} but the character is at z ${r4(from.p[2])}: the character will be lifted. For travel on the ground pass [x, y] only.`);
    } else { heading = b.facing ?? from.yaw; const f = forward(heading); tp = [from.p[0] + f[0] * b.distance, from.p[1] + f[1] * b.distance, from.p[2]]; }
    const dx = tp[0] - from.p[0], dy = tp[1] - from.p[1], dz = tp[2] - from.p[2]; const L = Math.hypot(dx, dy);
    heading = L > 1e-6 ? yawToward(dx, dy) : from.yaw;
    const meta = lib; const stride = (meta && meta.stride) || defaultSpeedMps(action) * upm; const v = stride * speed;
    const ramp = b.ease === 'ease' ? Math.min(RAMP, L / v / 2) : 0;
    let T = b.duration ?? (L > 1e-6 ? L / v + ramp : 0.5);
    if (b.duration == null && L < 1e-6) notes.push('already at the target: stands there.');
    const vmax = L > 1e-6 ? cruiseSpeed(L, T, b.ease) : 0;
    const turn = Math.abs(wrap180(heading - from.yaw)); const turnDur = turn > 3 ? clamp(turn / TURN_RATE, 0.15, Math.min(0.6, T)) : 0;
    const stop = b.stop && b.stop.t > t0 && b.stop.t < t0 + T - 0.02 ? b.stop : null;
    const stopP = stop ? [stop.p[0], stop.p[1], stop.p[2] ?? tp[2]] : null;
    const fin = !stop && yawGoal != null && b.target_position ? yawGoal : null; const finDur = fin != null && Math.abs(wrap180(fin - heading)) > 3 ? Math.min(0.4, T / 3) : 0;
    seg.t1 = t0 + T;
    const sAt = (t) => (L > 1e-6 ? progress(L, T, b.ease, t - t0) / L : 1);
    const sStop = stop ? Math.max(sAt(stop.t), 1e-9) : 1; // a stopped move keeps its pace but ends exactly where the character was stopped
    seg.posAt = (t) => (stop ? (t >= stop.t ? stopP : lerp3(from.p, stopP, Math.min(1, sAt(t) / sStop))) : lerp3(from.p, tp, sAt(t)));
    seg.rotates = turn > 3 || finDur > 0;
    const hY = yawProfile(from.yaw, heading, t0, turnDur);
    seg.yawAt = (t) => (finDur > 0 && t > t0 + T - finDur ? heading + wrap180(fin - heading) * smooth((t - (t0 + T - finDur)) / finDur) : hY(t));
    seg.to = { p: seg.posAt(t0 + T), yaw: seg.yawAt(t0 + T) }; seg.moveEnd = stop ? stop.t : t0 + T; seg.stop = stop; seg.heading = heading; seg.dz = dz;
    if (meta && !noRig) { // the walk cycle: speed matched to the distance covered, a whole number of cycles
      const animSpeed0 = vmax / stride; const animSpeed = clamp(animSpeed0, 0.25, 3); if (animSpeed !== animSpeed0 && L > 1e-6) notes.push(`clip speed limited to ${animSpeed.toFixed(2)} (wanted ${animSpeed0.toFixed(2)}): the feet may slide. Use a faster/slower action (walk, run) or a different duration.`);
      const cycleDur = meta.duration / animSpeed; const cycles = Math.max(1, Math.round(T / cycleDur)); const fitted = clamp((meta.duration * cycles) / T, 0.25, 3);
      const moveT1 = stop ? stop.t : t0 + T;
      seg.placements.push({ kind: 'clip', name: meta.name, t0, t1: moveT1, speed: L > 1e-6 ? fitted : 1, loop: true, inPlace: b.in_place ?? true, blend, duration: meta.duration });
      if (stop) seg.placements.push(...idlePl(stop.t, t0 + T));
    } else if (!meta && !noRig) notes.push(`no "${action}" clip in the library: moved without animation. Check list_actions.`);
  } else if (customDef) { // ---- custom keyframe action
    const T = b.duration ?? Math.max(customDef.duration / speed, speechT, 0.1);
    seg.kind = 'custom'; seg.t1 = t0 + T; seg.posAt = () => from.p; seg.to = { p: from.p, yaw: yawGoal ?? from.yaw };
    const turnD = yawGoal != null ? Math.abs(wrap180(yawGoal - from.yaw)) : 0; seg.rotates = turnD > 0.5;
    seg.yawAt = yawProfile(from.yaw, yawGoal ?? from.yaw, t0, Math.min(T, clamp(turnD / TURN_RATE, 0.2, 0.8)));
    seg.placements.push({ kind: 'custom', name: action, t0, t1: t0 + T, speed, loop: b.loop ?? customDef.loop ?? false, blend, duration: customDef.duration });
  } else if (lib) { // ---- a library clip played where the character stands
    const loop = b.loop ?? (isLocomotion(action) || /^(idle|stand|wait|talk|breath|loop)/i.test(lib.name) || lib.loop === true);
    const natural = lib.duration / speed; const T = b.duration ?? Math.max(natural, loop ? speechT : 0, 0.1);
    let sp = speed; if (b.duration != null && !loop) { sp = clamp(lib.duration / b.duration, 0.25, 4); if (Math.abs(sp - lib.duration / b.duration) > 1e-6) notes.push(`clip speed limited to ${sp.toFixed(2)}: the pose is held after it ends.`); }
    seg.kind = 'perform'; seg.t1 = t0 + T; seg.posAt = () => from.p; seg.to = { p: from.p, yaw: yawGoal ?? from.yaw };
    const turnD = yawGoal != null ? Math.abs(wrap180(yawGoal - from.yaw)) : 0; seg.rotates = turnD > 0.5;
    seg.yawAt = yawProfile(from.yaw, yawGoal ?? from.yaw, t0, Math.min(T, clamp(turnD / TURN_RATE, 0.2, 0.8)));
    if (b.target_position && !isLocomotion(action)) notes.push(`target_position is ignored for "${action}" (it does not travel). Add a walk to the place first.`);
    if (isLocomotion(action) && b.duration == null) notes.push(`"${action}" without target_position or distance plays in place.`);
    if (!noRig) seg.placements.push({ kind: 'clip', name: lib.name, t0, t1: t0 + T, speed: sp, loop, blend, inPlace: b.in_place ?? (loop || isLocomotion(action)), duration: lib.duration });
  } else { // ---- idle / hold (and locomotion actions with nowhere to go)
    const T = b.duration ?? Math.max(lc === 'hold' ? 0.1 : 1, speechT);
    seg.kind = lc === 'hold' ? 'hold' : 'perform'; seg.t1 = t0 + T; seg.posAt = () => from.p; seg.to = { p: from.p, yaw: yawGoal ?? from.yaw };
    const turnD = yawGoal != null ? Math.abs(wrap180(yawGoal - from.yaw)) : 0; seg.rotates = turnD > 0.5;
    seg.yawAt = yawProfile(from.yaw, yawGoal ?? from.yaw, t0, Math.min(T, clamp(turnD / TURN_RATE, 0.2, 0.8)));
    if (lc === 'idle' && !noRig) { if (env.idle) seg.placements = idlePl(t0, t0 + T); else notes.push('no idle clip in the library: the pose is held.'); }
  }
  seg.stateAt = (t) => { const tt = Math.min(t, seg.limit ?? seg.t1); return { p: seg.posAt(tt), yaw: seg.yawAt(tt) }; };
  return seg;
}

/* ------------------------------------------------------------------ keys */
function pushKey(arr, k) { const l = arr[arr.length - 1]; if (l && Math.abs(l[0] - k[0]) < 1e-4) arr[arr.length - 1] = k; else if (!l || k[0] > l[0]) arr.push(k); }
/** The object's own position and yaw keys for a solved character: { p: [[t,x,y,z]], yaw: [[t,deg]] } (user axes). */
export function objectKeys(sol, init, step = 0.1) {
  const p = [], yaw = []; pushKey(p, [0, ...init.p.map(r4)]); pushKey(yaw, [0, r4(init.yaw)]);
  for (const s of sol.segments) {
    const a = s.t0, z = Math.min(s.t1, s.limit ?? s.t1);
    if (s.jump) { const pre = Math.max(0, a - 0.001); while (p.length && p[p.length - 1][0] > pre + 1e-6) p.pop(); while (yaw.length && yaw[yaw.length - 1][0] > pre + 1e-6) yaw.pop(); pushKey(p, [pre, ...s.from.p.map(r4)]); pushKey(yaw, [pre, r4(s.from.yaw)]); pushKey(p, [a, ...s.to.p.map(r4)]); pushKey(yaw, [a, r4(s.to.yaw)]); if (z > a) { pushKey(p, [z, ...s.to.p.map(r4)]); pushKey(yaw, [z, r4(s.to.yaw)]); } continue; }
    const times = (dense) => { const out = [a]; if (dense) for (let t = a + step; t < z - 1e-6; t += step) out.push(t); if (z > a) out.push(z); return out; };
    for (const t of times(s.moves)) pushKey(p, [r4(t), ...s.posAt(t).map(r4)]);
    for (const t of times(s.rotates)) pushKey(yaw, [r4(t), r4(s.yawAt(t))]);
  }
  return { p, yaw };
}

/** All clip placements of a solved character, cycles expanded: [{kind, name, start, end, speed, blend, inPlace}], in time order. */
export function expandPlacements(sol) {
  const out = [];
  for (const s of sol.segments) {
    const limit = s.limit ?? s.t1;
    for (const pl of s.placements) {
      const hi = Math.min(pl.t1, limit); if (hi <= pl.t0 + 1e-6) continue;
      const one = pl.duration / pl.speed;
      if (pl.loop && one > 1e-6) { for (let i = 0, t = pl.t0; t < hi - 0.05 || i === 0; i++, t = pl.t0 + i * one) out.push({ kind: pl.kind, name: pl.name, start: r4(t), end: r4(Math.min(t + one, hi)), speed: pl.speed, blend: i === 0 ? pl.blend : Math.min(0.08, pl.blend), inPlace: !!pl.inPlace, seg: s.id }); }
      else out.push({ kind: pl.kind, name: pl.name, start: r4(pl.t0), end: r4(Math.min(pl.t0 + one, hi)), speed: pl.speed, blend: pl.blend, inPlace: !!pl.inPlace, seg: s.id });
    }
  }
  return out;
}

/** A custom action's channels placed on the timeline. def.tracks: { bone: { rot: [[t, rx, ry, rz]...], pos: [[t, x, y, z]...] } } (times in seconds from the action start). */
export function cleanCustom(def) {
  if (!def || typeof def !== 'object') throw new Error('define_action needs name, duration and tracks.');
  const tracks = {}; let maxT = 0;
  for (const [bone, tr] of Object.entries(def.tracks || {})) {
    const o = {};
    for (const [k, w] of [['rot', 3], ['pos', 3], ['scale', 3]]) {
      if (!tr[k]) continue;
      if (!Array.isArray(tr[k]) || !tr[k].length) throw new Error(`${bone}.${k} must be a list of [time, x, y, z] keys.`);
      o[k] = tr[k].map((key, i) => { if (!Array.isArray(key) || key.length !== w + 1 || key.some((x) => !Number.isFinite(+x))) throw new Error(`${bone}.${k}[${i}] must be [time, x, y, z].`); return key.map(Number); }).sort((a, b) => a[0] - b[0]);
      maxT = Math.max(maxT, o[k][o[k].length - 1][0]);
    }
    if (Object.keys(o).length) tracks[bone] = o;
  }
  if (!Object.keys(tracks).length) throw new Error('A custom action needs at least one track with rot or pos keys.');
  const duration = def.duration != null ? num(def.duration) : maxT; if (!(duration > 0)) throw new Error('duration must be more than 0 seconds.');
  return { duration, loop: !!def.loop, tracks };
}

/* ------------------------------------------------------------------ camera */
const SHOT = {
  close_up: { dist: 1.0, cam: 0.92, look: 0.9, fov: 30 }, medium_shot: { dist: 2.3, cam: 0.75, look: 0.68, fov: 40 }, full_shot: { dist: 3.4, cam: 0.62, look: 0.5, fov: 45 },
  wide: { dist: 7, cam: 1.0, look: 0.45, fov: 55 }, low_angle: { dist: 2.6, cam: 0.2, look: 0.7, fov: 45 }, high_angle: { dist: 3, cam: 2.0, look: 0.5, fov: 45 },
  follow: { dist: 3.2, cam: 0.9, look: 0.6, fov: 45, angle: 180 }, over_shoulder: { dist: 0.9, cam: 0.95, look: 0.85, fov: 40 }, two_shot: { dist: 1, cam: 0.8, look: 0.6, fov: 45 },
};
/**
 * Camera keys (user axes) for a shot. subject(t) -> {p, yaw, h}; other(t) -> {p, yaw, h} | null (the second character for over_shoulder / two_shot).
 * Returns [{time, position, look_at, fov, cut, ease}].
 */
export function shotKeys(cam, t0, t1, subject, other) {
  const S = SHOT[cam.shot]; const fov = cam.fov ?? S.fov; const mk = (t, position, look_at, cut) => ({ time: r4(t), position: position.map(r4), look_at: look_at.map(r4), fov, cut, ease: 'auto' });
  const pose = (t) => {
    const s = subject(t), h = s.h; const k = cam.distance ?? 1, hk = cam.height ?? 1;
    if (cam.shot === 'over_shoulder' || cam.shot === 'two_shot') {
      const o = other ? other(t) : null;
      if (!o) { const m = SHOT.medium_shot; const f = forward(s.yaw + 180); return { pos: [s.p[0] + f[0] * m.dist * h * k, s.p[1] + f[1] * m.dist * h * k, s.p[2] + m.cam * h * hk], look: [s.p[0], s.p[1], s.p[2] + m.look * h] }; }
      const dx = o.p[0] - s.p[0], dy = o.p[1] - s.p[1]; const d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
      if (cam.shot === 'over_shoulder') { const back = S.dist * h * k, side = 0.35 * h; return { pos: [s.p[0] - ux * back + uy * side, s.p[1] - uy * back - ux * side, s.p[2] + S.cam * h * hk], look: [o.p[0], o.p[1], o.p[2] + S.look * o.h] }; }
      const mx = (s.p[0] + o.p[0]) / 2, my = (s.p[1] + o.p[1]) / 2; const far = Math.max(d * 1.1, 2.5 * h) * k; // two_shot: camera to the side, both in frame
      return { pos: [mx - uy * far, my + ux * far, s.p[2] + S.cam * h * hk], look: [mx, my, s.p[2] + S.look * h] };
    }
    const ang = cam.angle ?? S.angle ?? 0; const f = forward(s.yaw + ang); const dist = S.dist * h * k;
    return { pos: [s.p[0] + f[0] * dist, s.p[1] + f[1] * dist, s.p[2] + S.cam * h * hk], look: [s.p[0], s.p[1], s.p[2] + S.look * h] };
  };
  if (cam.shot !== 'follow') { const q = pose(t0); return [mk(t0, q.pos, q.look, cam.cut)]; }
  const end = Math.max(t1, t0 + 0.1); const keys = [];
  for (let t = t0; t < end - 1e-6; t += 0.5) { const q = pose(t); keys.push(mk(t, q.pos, q.look, t === t0 ? cam.cut : false)); }
  const q = pose(end); keys.push(mk(end, q.pos, q.look, false)); return keys;
}

/* ------------------------------------------------------------------ collisions */
/** First time (>= t0, < t1) the horizontal deviation of a body from its target exceeded tol for `run` frames in a row; null if never. dev[i] is the deviation at frame i of a simulation starting at `from`. */
export function firstDeviation(dev, fps, from, t0, t1, tol, run = 2) {
  const i0 = Math.max(0, Math.round((t0 - from) * fps)), i1 = Math.min(dev.length - 1, Math.round((t1 - from) * fps));
  if (i0 >= dev.length || dev[i0] > tol) return null; // already inside something when the move began: not this move's doing
  let n = 0;
  for (let i = i0; i <= i1; i++) { if (dev[i] > tol) { if (++n >= run) return { frame: i - run + 1, t: from + (i - run + 1) / fps }; } else n = 0; }
  return null;
}

/**
 * Where did the physics stop a walking character? sim = { from, fps, off: { name: Float64Array [dx0, dz0, dx1, dz1, ...] }, contacts: [{t, a, b, speed}] }
 * where off is the simulated body position minus where the animation wanted it (engine axes, horizontal). sols: Map name -> solveCharacter result.
 * Returns [{ character, id, t, p: [x, y, z] (user axes), by, speed }]: the character stops at p at time t (the first moment it was held back).
 */
export function findStops(sols, sim, tol) {
  const out = [];
  for (const [name, sol] of sols) {
    const off = sim.off && sim.off[name]; if (!off) continue;
    const n = off.length / 2, dev = new Float64Array(n); for (let i = 0; i < n; i++) dev[i] = Math.hypot(off[2 * i], off[2 * i + 1]);
    for (const seg of sol.segments) {
      if (seg.kind !== 'move') continue;
      const hit = firstDeviation(dev, sim.fps, sim.from, seg.t0 + 0.05, Math.min(seg.moveEnd, seg.limit ?? seg.t1), tol);
      if (!hit) continue;
      if (seg.stop && hit.t >= seg.stop.t - 0.05) continue; // already stopped about here
      const pos = seg.posAt(hit.t), f = hit.frame;
      const c = (sim.contacts || []).filter((k) => (k.a === name || k.b === name) && k.t >= hit.t - 0.4 && k.t <= hit.t + 0.1).sort((a, b) => Math.abs(a.t - hit.t) - Math.abs(b.t - hit.t))[0];
      out.push({ character: name, id: seg.id, t: +hit.t.toFixed(3), p: [pos[0] - off[2 * f], pos[1] + off[2 * f + 1], pos[2]], by: c ? (c.a === name ? c.b : c.a) : null, speed: c ? c.speed : null });
    }
  }
  return out;
}

/**
 * Morph keys for the emotion events of one character. events: [{t, emotion}] (emotion as cleaned by cleanAction); meshNames: { mesh: [morph names] }.
 * Returns { mesh: { morph: [[t, value], ...] } }. Each change ramps over `ramp` seconds; an emotion with `hold` returns to neutral afterwards.
 */
export function emotionKeys(events, meshNames, ramp = 0.25) {
  const evs = [];
  for (const e of events) { evs.push({ t: e.t, emotion: e.emotion }); if (e.emotion.hold) evs.push({ t: e.t + e.emotion.hold, emotion: { name: 'neutral', intensity: 1 } }); }
  evs.sort((a, b) => a.t - b.t);
  const valueAt = (arr, t) => { if (t <= arr[0][0]) return arr[0][1]; for (let i = 1; i < arr.length; i++) if (arr[i][0] >= t) { const a = arr[i - 1], b = arr[i]; return b[0] - a[0] < 1e-9 ? b[1] : a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]); } return arr[arr.length - 1][1]; };
  const out = {}, goal = {};
  for (const ev of evs) {
    const target = {};
    if (ev.emotion.name !== 'neutral') for (const [mesh, names] of Object.entries(meshNames)) for (const w of emotionWeights(ev.emotion, names)) target[mesh + '\u0000' + w.name] = w.value;
    for (const k of new Set([...Object.keys(goal), ...Object.keys(target)])) {
      const [mesh, morph] = k.split('\u0000'); const arr = ((out[mesh] ??= {})[morph] ??= [[0, 0]]);
      const v0 = valueAt(arr, ev.t); while (arr.length > 1 && arr[arr.length - 1][0] >= ev.t - 1e-6) arr.pop();
      if (arr.length === 1 && arr[0][0] >= ev.t - 1e-6) arr.pop();
      arr.push([r4(ev.t), +v0.toFixed(4)], [r4(ev.t + ramp), target[k] ?? 0]); goal[k] = target[k] ?? 0; if (!target[k]) delete goal[k];
    }
  }
  return out;
}
