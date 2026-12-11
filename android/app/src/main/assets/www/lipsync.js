// Lip sync: dialogue text (+ the audio's loudness) -> viseme blendshape keys. Pure functions, no three.js, so the app and the tests share them.
//
// The 15 visemes are the Oculus / Ready Player Me set that characters now ship with as morph targets (viseme_sil, _PP, _FF, _TH, _DD,
// _kk, _CH, _SS, _nn, _RR, _aa, _E, _ih, _oh, _ou). Older characters name some of them differently (viseme_I, _O, _U, _FV, _MBP); those are
// understood too (see resolveChannels).
//
// How a line becomes mouth shapes:
//   1. textToPhones: the words are turned into a list of visemes with a relative length each (English spelling rules, a small
//      exceptions list, pauses at punctuation).
//   2. timing: the phones are spread over the time the line is spoken. With the audio file the app also has its loudness envelope:
//      the line's start and end are found from where the voice really is, and the phones are laid out on the audio's energy, so
//      they skip over the pauses and land on the loud parts (and the mouth opens wider where the voice is louder). Without audio
//      the line is spread evenly between `start` and `end`.
//   3. phonesToKeys: each phone becomes a short rise-hold-fall on its viseme channel; overlapping phones blend (coarticulation).

export const VISEMES = ['sil', 'PP', 'FF', 'TH', 'DD', 'kk', 'CH', 'SS', 'nn', 'RR', 'aa', 'E', 'ih', 'oh', 'ou'];

/** How strongly each viseme is shown at full intensity (the morph targets add up, so they are kept below 1) and how far the jaw opens. */
export const PEAK = { PP: 0.95, FF: 0.85, TH: 0.75, DD: 0.65, kk: 0.65, CH: 0.8, SS: 0.6, nn: 0.6, RR: 0.7, aa: 0.95, E: 0.8, ih: 0.7, oh: 0.9, ou: 0.85 };
export const OPENNESS = { PP: 0, FF: 0.1, TH: 0.15, DD: 0.25, kk: 0.3, CH: 0.2, SS: 0.15, nn: 0.2, RR: 0.35, aa: 1, E: 0.55, ih: 0.4, oh: 0.8, ou: 0.45 };

// Names older characters use for the same mouth shapes.
const ALIASES = { i: 'ih', o: 'oh', u: 'ou', a: 'aa', fv: 'FF', mbp: 'PP', f: 'FF', v: 'FF', th: 'TH', ee: 'ih', ae: 'aa', e: 'E', rr: 'RR', ss: 'SS', ch: 'CH', dd: 'DD', nn: 'nn', kk: 'kk', pp: 'PP', sil: 'sil' };
// When a character lacks a shape, the closest one it has is used.
const FALLBACK = { TH: ['DD', 'nn'], DD: ['nn', 'kk'], nn: ['DD', 'kk'], kk: ['DD', 'nn'], CH: ['SS', 'ou'], SS: ['CH', 'ih'], RR: ['ou', 'oh'], FF: ['PP'], PP: ['FF'], E: ['ih', 'aa'], ih: ['E'], oh: ['ou', 'aa'], ou: ['oh'], aa: ['E', 'oh'] };

/** 'viseme_aa', 'Viseme_AA', 'aa', 'MBP' ... -> 'aa' | 'PP' ... or null. */
export function canonicalViseme(name) {
  const raw = String(name || '').replace(/^(viseme|vis|v)[_\-\s]*/i, '').trim();
  if (!raw) return null;
  const exact = VISEMES.find((v) => v === raw); if (exact) return exact;
  const lower = raw.toLowerCase();
  const byCase = VISEMES.find((v) => v.toLowerCase() === lower && v !== 'E' && v !== 'e'); if (byCase && lower.length > 1) return byCase;
  if (raw === 'E') return 'E';
  return ALIASES[lower] || null;
}

/**
 * Which morph target drives which viseme. `names` = the morph target names of a mesh. Returns {map: {canonical: actualName}, missing: [canonical...], jaw: 'JawOpen'|null}.
 * A shape the mesh lacks is mapped to the nearest one it has (map[v] is then that one's name and `substituted` lists it).
 */
export function resolveChannels(names) {
  const direct = {}; let jaw = null;
  for (const n of names || []) {
    if (/^jaw[_\-\s]?open$/i.test(n)) jaw = n;
    if (!/^(viseme|vis|v)[_\-\s]/i.test(n) && !VISEMES.includes(n)) continue;
    const c = canonicalViseme(n); if (c && !(c in direct)) direct[c] = n;
  }
  const map = {}; const substituted = []; const missing = [];
  for (const v of VISEMES) {
    if (v === 'sil') continue;
    if (direct[v]) { map[v] = direct[v]; continue; }
    const alt = (FALLBACK[v] || []).find((a) => direct[a]);
    if (alt) { map[v] = direct[alt]; substituted.push(`${v}->${alt}`); } else missing.push(v);
  }
  return { map, missing, substituted, jaw, has: Object.keys(direct).filter((v) => v !== 'sil').length };
}

/* ---------------------------------------------------------------- text -> phones */
const V = 'aeiouy';
const isV = (c) => !!c && V.includes(c);
const NUMBERS = { 0: 'zero', 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six', 7: 'seven', 8: 'eight', 9: 'nine', 10: 'ten' };
// Irregular, very common words: [viseme, ...]
const EXC = {
  the: ['TH', 'E'], a: ['E'], to: ['DD', 'ou'], too: ['DD', 'ou'], two: ['DD', 'ou'], you: ['ih', 'ou'], your: ['ih', 'oh', 'RR'], youre: ['ih', 'oh', 'RR'], of: ['oh', 'FF'],
  one: ['ou', 'aa', 'nn'], once: ['ou', 'aa', 'nn', 'SS'], was: ['ou', 'aa', 'SS'], what: ['ou', 'aa', 'DD'], who: ['ou'], whom: ['ou', 'PP'], do: ['DD', 'ou'], does: ['DD', 'aa', 'SS'],
  said: ['SS', 'E', 'DD'], says: ['SS', 'E', 'SS'], have: ['aa', 'FF'], are: ['aa', 'RR'], were: ['ou', 'E', 'RR'], there: ['TH', 'E', 'RR'], their: ['TH', 'E', 'RR'], theyre: ['TH', 'E', 'RR'], where: ['ou', 'E', 'RR'],
  some: ['SS', 'aa', 'PP'], come: ['kk', 'aa', 'PP'], love: ['nn', 'aa', 'FF'], from: ['FF', 'RR', 'aa', 'PP'], they: ['TH', 'E'], thank: ['TH', 'aa', 'kk'], thanks: ['TH', 'aa', 'kk', 'SS'],
  hello: ['E', 'nn', 'oh'], hi: ['aa', 'ih'], hey: ['E'], oh: ['oh'], okay: ['oh', 'kk', 'E'], ok: ['oh', 'kk', 'E'], yes: ['ih', 'E', 'SS'], yeah: ['ih', 'E'], no: ['nn', 'oh'], not: ['nn', 'aa', 'DD'],
  we: ['ou', 'ih'], me: ['PP', 'ih'], he: ['ih'], she: ['CH', 'ih'], be: ['PP', 'ih'], my: ['PP', 'aa', 'ih'], i: ['aa', 'ih'], im: ['aa', 'ih', 'PP'], ill: ['aa', 'ih', 'nn'], ive: ['aa', 'ih', 'FF'], id: ['aa', 'ih', 'DD'],
  all: ['oh', 'nn'], also: ['oh', 'nn', 'SS', 'oh'], would: ['ou', 'ou', 'DD'], could: ['kk', 'ou', 'DD'], should: ['CH', 'ou', 'DD'], through: ['TH', 'RR', 'ou'], though: ['TH', 'oh'], thought: ['TH', 'oh', 'DD'],
  right: ['RR', 'aa', 'ih', 'DD'], night: ['nn', 'aa', 'ih', 'DD'], light: ['nn', 'aa', 'ih', 'DD'], money: ['PP', 'aa', 'nn', 'ih'], people: ['PP', 'ih', 'PP', 'ou', 'nn'], very: ['FF', 'E', 'RR', 'ih'],
  gonna: ['kk', 'aa', 'nn', 'aa'], wanna: ['ou', 'aa', 'nn', 'aa'], gotta: ['kk', 'aa', 'DD', 'aa'], kinda: ['kk', 'aa', 'ih', 'nn', 'DD', 'aa'],
};
// words ending -ow that sound like "ow" in "how" (aa + ou) rather than "oh"
const OW_OU = new Set(['how', 'now', 'wow', 'cow', 'down', 'town', 'brown', 'crown', 'allow', 'powder', 'power', 'tower', 'flower', 'shower', 'crowd', 'frown', 'drown', 'vow', 'bow']);

function wordPhones(w) {
  if (EXC[w]) return EXC[w].slice();
  const out = []; const push = (v) => { if (v && out[out.length - 1] !== v) out.push(v); };
  const n = w.length; let i = 0;
  const at = (k) => w[k] || '';
  const magicE = (k) => at(k + 1) && !isV(at(k + 1)) && at(k + 2) === 'e' && (k + 2 === n - 1 || (at(k + 3) === 's' && k + 3 === n - 1) || (at(k + 3) === 'd' && k + 3 === n - 1)); // a-consonant-e at the end: make, hope, time
  while (i < n) {
    const c = at(i), c1 = at(i + 1), c2 = at(i + 2); const rest = w.slice(i);
    // consonant groups first
    if (rest.startsWith('tch')) { push('CH'); i += 3; continue; }
    if (rest.startsWith('dge')) { push('CH'); push('E'); i += 3; continue; }
    if (rest.startsWith('sch')) { push('SS'); push('kk'); i += 3; continue; }
    if (rest.startsWith('igh')) { push('aa'); push('ih'); i += 3; continue; }
    if (rest.startsWith('ough')) { push('oh'); i += 4; continue; }
    if (rest.startsWith('augh')) { push('oh'); i += 4; continue; }
    if (rest.startsWith('eigh')) { push('E'); i += 4; continue; }
    if (rest.startsWith('sh') || rest.startsWith('ch')) { push('CH'); i += 2; continue; }
    if (rest.startsWith('th')) { push('TH'); i += 2; continue; }
    if (rest.startsWith('ph')) { push('FF'); i += 2; continue; }
    if (rest.startsWith('ck')) { push('kk'); i += 2; continue; }
    if (rest.startsWith('ng')) { push('kk'); i += 2; continue; }
    if (rest.startsWith('qu')) { push('kk'); push('ou'); i += 2; continue; }
    if (rest.startsWith('wh')) { push('ou'); i += 2; continue; }
    if (i === 0 && (rest.startsWith('kn') || rest.startsWith('gn'))) { push('nn'); i += 2; continue; }
    if (i === 0 && rest.startsWith('wr')) { push('RR'); i += 2; continue; }
    if (rest.startsWith('gh')) { i += 2; continue; } // silent after a vowel (night, though)
    if (rest.startsWith('mb') && i + 2 === n) { push('PP'); i += 2; continue; } // climb
    // vowel groups
    if (isV(c)) {
      if (rest.startsWith('ee') || rest.startsWith('ea') || rest.startsWith('ei') || rest.startsWith('ey') && i + 2 === n) { push(rest.startsWith('ei') ? 'E' : 'ih'); i += 2; continue; }
      if (rest.startsWith('oo')) { push('ou'); i += 2; continue; }
      if (rest.startsWith('ou')) { push('aa'); push('ou'); i += 2; continue; }
      if (rest.startsWith('ow')) { if (OW_OU.has(w)) { push('aa'); push('ou'); } else push('oh'); i += 2; continue; }
      if (rest.startsWith('ai') || rest.startsWith('ay')) { push('E'); i += 2; continue; }
      if (rest.startsWith('oa') || rest.startsWith('oe')) { push('oh'); i += 2; continue; }
      if (rest.startsWith('oi') || rest.startsWith('oy')) { push('oh'); push('ih'); i += 2; continue; }
      if (rest.startsWith('au') || rest.startsWith('aw')) { push('oh'); i += 2; continue; }
      if (rest.startsWith('ie')) { push('ih'); i += 2; continue; }
      if (rest.startsWith('ue') || rest.startsWith('ew') || rest.startsWith('eu') || rest.startsWith('ui')) { push('ou'); i += 2; continue; }
      if (c === 'e' && i === n - 1 && n > 2) { i++; continue; } // silent final e (make, time)
      if (c === 'e' && i === n - 2 && c1 === 's' && n > 3 && !'sxzh'.includes(at(i - 1))) { i++; continue; } // makes, takes
      if (c === 'e' && c1 === 'd' && i === n - 2 && n > 3 && !'td'.includes(at(i - 1))) { i++; continue; } // played, hoped
      const mg = magicE(i);
      if ((c === 'r' || c1 === 'r') && false) { /* placeholder to keep the ordering readable */ }
      if (c === 'a') { push(mg ? 'E' : 'aa'); i++; if (c1 === 'r') { /* ar: aa then the r below */ } continue; }
      if (c === 'e') { push('E'); i++; continue; }
      if (c === 'i') { if (mg) { push('aa'); push('ih'); } else push('ih'); i++; continue; }
      if (c === 'o') { push('oh'); i++; continue; }
      if (c === 'u') { push(mg || (i === 0 && !isV(c1)) ? 'ou' : (isV(c1) ? 'ou' : 'aa')); i++; continue; }
      if (c === 'y') { if (i === 0) push('ih'); else if (i === n - 1) push(n <= 3 ? 'aa' : 'ih'); else push('ih'); i++; continue; }
    }
    // single consonants
    if ('pbm'.includes(c)) push('PP');
    else if ('fv'.includes(c)) push('FF');
    else if ('dt'.includes(c)) push('DD');
    else if ('ln'.includes(c)) push('nn');
    else if ('kq'.includes(c)) push('kk');
    else if (c === 'c') push('eiy'.includes(c1) ? 'SS' : 'kk');
    else if (c === 'g') push(c1 === 'e' && i + 2 === n && n > 3 ? 'CH' : 'kk');
    else if ('sz'.includes(c)) push('SS');
    else if (c === 'x') { push('kk'); push('SS'); }
    else if (c === 'j') push('CH');
    else if (c === 'r') push('RR');
    else if (c === 'w') push('ou');
    // h and anything else: no shape of its own
    i++;
    if (c1 === c && 'bdfgklmnprstz'.includes(c)) i++; // double consonants (ll, tt) are one sound
  }
  return out;
}

/**
 * Text -> [{v, w, kind}]: v a viseme ('aa' ...), w its relative length, kind 'vowel' | 'cons' | 'pause'. Pauses have v 'sil'.
 */
export function textToPhones(text, opts = {}) {
  const out = [];
  const clean = String(text || '').replace(/[‘’]/g, "'").replace(/\b(\d+)\b/g, (m) => (NUMBERS[+m] ? ` ${NUMBERS[+m]} ` : ` ${m.split('').map((d) => NUMBERS[+d] || d).join(' ')} `));
  const tokens = clean.match(/[A-Za-z']+|[,;:]|[.!?]+|…|\.\.\.|-{1,2}|—/g) || [];
  const pause = (w) => { if (out.length && out[out.length - 1].kind !== 'pause') out.push({ v: 'sil', w, kind: 'pause' }); else if (out.length) out[out.length - 1].w = Math.max(out[out.length - 1].w, w); };
  for (const tok of tokens) {
    if (/^[,;:]$/.test(tok) || /^-{1,2}$/.test(tok) || tok === '—') { pause(0.7); continue; }
    if (/^[.!?]+$/.test(tok) || tok === '…' || tok === '...') { pause(tok === '…' || tok.length > 1 && tok[0] === '.' ? 1.4 : 1.2); continue; }
    const word = tok.toLowerCase().replace(/'/g, '');
    if (!word) continue;
    const ph = wordPhones(word);
    const stress = ph.findIndex((v) => ['aa', 'E', 'ih', 'oh', 'ou'].includes(v)); // the first vowel carries the stress
    ph.forEach((v, k) => {
      const vowel = ['aa', 'E', 'ih', 'oh', 'ou'].includes(v);
      const w = vowel ? (k === stress ? 1.25 : 0.9) : v === 'PP' || v === 'DD' ? 0.5 : v === 'RR' || v === 'nn' ? 0.6 : 0.55;
      out.push({ v, w: w * (opts.slow ? 1.1 : 1), kind: vowel ? 'vowel' : 'cons' });
    });
    if (ph.length) out.push({ v: 'sil', w: 0.3, kind: 'pause', gap: true }); // the small gap between words
  }
  while (out.length && out[out.length - 1].kind === 'pause') out.pop();
  return out;
}

/* ---------------------------------------------------------------- audio envelope */
/** Loudness (RMS, 0..1) of mono samples in steps of `hop` seconds. */
export function envelopeFromSamples(samples, sampleRate, hop = 0.01) {
  const step = Math.max(1, Math.round(sampleRate * hop)); const n = Math.ceil(samples.length / step); const env = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0, c = 0; for (let j = i * step; j < Math.min(samples.length, (i + 1) * step); j++) { s += samples[j] * samples[j]; c++; } env[i] = c ? Math.sqrt(s / c) : 0; }
  return { env, hop: step / sampleRate };
}
function smoothEnv(env, k) { if (k <= 0) return Float32Array.from(env); const out = new Float32Array(env.length); for (let i = 0; i < env.length; i++) { let s = 0, c = 0; for (let j = Math.max(0, i - k); j <= Math.min(env.length - 1, i + k); j++) { s += env[j]; c++; } out[i] = s / c; } return out; }
const percentile = (arr, f) => { const a = Array.from(arr).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(f * (a.length - 1)))] : 0; };

/** Where the voice is: {from, to} in seconds from the start of the audio, or null if it is silent. */
export function voicedRange(env, hop, { threshold = 0.1, minRun = 0.04 } = {}) {
  const sm = smoothEnv(env, 2); const ref = percentile(sm, 0.95); if (!(ref > 1e-5)) return null;
  const thr = ref * threshold; const need = Math.max(1, Math.round(minRun / hop));
  let a = -1, b = -1;
  for (let i = 0; i + need <= sm.length; i++) { let ok = true; for (let j = 0; j < need; j++) if (sm[i + j] < thr) { ok = false; break; } if (ok) { a = i; break; } }
  for (let i = sm.length - 1; i - need + 1 >= 0; i--) { let ok = true; for (let j = 0; j < need; j++) if (sm[i - j] < thr) { ok = false; break; } if (ok) { b = i; break; } }
  if (a < 0 || b < a) return null;
  return { from: a * hop, to: (b + 1) * hop };
}

/* ---------------------------------------------------------------- timing */
/** Give every phone a start and end between t0 and t1. With an envelope the phones are spread over the audio's energy. */
export function timePhones(phones, t0, t1, env = null, envT0 = 0, hop = 0.01) {
  if (!phones.length) return [];
  const useEnv = env && env.length > 4;
  const W = phones.map((p) => (useEnv && p.kind === 'pause' && !p.gap ? 0.15 : p.w));
  const total = W.reduce((a, b) => a + b, 0) || 1;
  let cum = 0; const frac = [0]; for (const w of W) { cum += w; frac.push(cum / total); }
  let at; // fraction -> time
  if (useEnv) {
    const sm = smoothEnv(env, 2); const i0 = Math.max(0, Math.floor((t0 - envT0) / hop)), i1 = Math.min(sm.length, Math.ceil((t1 - envT0) / hop));
    const seg = Array.from(sm.slice(i0, i1)); const mean = seg.reduce((a, b) => a + b, 0) / (seg.length || 1);
    const floor = Math.max(mean * 0.2, 1e-6); const E = seg.map((x) => Math.max(x, floor)); const sum = E.reduce((a, b) => a + b, 0);
    const cdf = [0]; for (const e of E) cdf.push(cdf[cdf.length - 1] + e / sum);
    at = (f) => {
      if (f <= 0) return t0; if (f >= 1) return t1;
      let lo = 0, hi = cdf.length - 1; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cdf[mid] < f) lo = mid; else hi = mid; }
      const span = cdf[hi] - cdf[lo] || 1e-9; const idx = lo + (f - cdf[lo]) / span;
      return Math.min(t1, Math.max(t0, envT0 + (i0 + idx) * hop));
    };
  } else at = (f) => t0 + f * (t1 - t0);
  return phones.map((p, i) => ({ ...p, start: at(frac[i]), end: at(frac[i + 1]) }));
}

/* ---------------------------------------------------------------- keys */
function pruneKeys(keys) { // drop keys that lie on the line through their neighbours
  if (keys.length < 3) return keys;
  const out = [keys[0]];
  for (let i = 1; i < keys.length - 1; i++) {
    const a = out[out.length - 1], b = keys[i], c = keys[i + 1];
    const f = (b[0] - a[0]) / (c[0] - a[0] || 1e-9); const lin = a[1] + (c[1] - a[1]) * f;
    if (Math.abs(lin - b[1]) > 0.004) out.push(b);
  }
  out.push(keys[keys.length - 1]); return out;
}
/** Piecewise-linear value of key list `k` at t (0 outside). */
const valueAt = (k, t) => { if (!k.length || t <= k[0][0] || t >= k[k.length - 1][0]) return 0; let i = 0; while (k[i + 1][0] < t) i++; const f = (t - k[i][0]) / (k[i + 1][0] - k[i][0] || 1e-9); return k[i][1] + (k[i + 1][1] - k[i][1]) * f; };

/**
 * Timed phones -> keys per channel name: Map(channelName -> [[t, weight], ...]) covering [first start - lead, last end + lead], starting and ending at 0.
 * channels: resolveChannels(...).map (canonical -> morph name). opts: intensity (0..1.5), env/envT0/hop (loudness), jaw (name of a JawOpen morph to use instead / as well).
 */
export function phonesToKeys(phones, channels, opts = {}) {
  const intensity = opts.intensity == null ? 1 : Math.max(0, +opts.intensity);
  const env = opts.env && opts.env.length > 4 ? smoothEnv(opts.env, 1) : null; const hop = opts.hop || 0.01; const envT0 = opts.envT0 || 0;
  const ref = env ? Math.max(percentile(env, 0.9), 1e-6) : 1;
  const parts = new Map(); // channel -> [envelope keys of each phone]
  const add = (ch, keys) => { if (!parts.has(ch)) parts.set(ch, []); parts.get(ch).push(keys); };
  for (const p of phones) {
    if (p.kind === 'pause' || p.v === 'sil') continue;
    const ch = channels[p.v]; const jaw = opts.jaw;
    if (!ch && !jaw) continue;
    let d = Math.max(1e-3, p.end - p.start); let c = (p.start + p.end) / 2;
    let amp = 1;
    if (env) {
      const at = (t) => Math.min(env.length - 1, Math.max(0, Math.round((t - envT0) / hop)));
      // a phone that straddles a silent gap peaks on its loudest part, never inside the silence
      let best = at(c); const a = at(p.start), b = at(p.end);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (env[i] > env[best]) best = i;
      if (env[best] < ref * 0.05) continue; // silent everywhere: keep the mouth shut
      if (env[at(c)] < ref * 0.1) { c = envT0 + best * hop; d = Math.min(d, 0.12); }
      amp = Math.min(1.15, Math.max(0.45, 0.45 + 0.75 * (env[best] / ref)));
    }
    const rise = Math.min(0.09, Math.max(0.03, d * 0.7)), fall = Math.min(0.1, Math.max(0.035, d * 0.8));
    const make = (peak) => { const v = Math.min(1, peak * amp * intensity); const hold = d > 0.26 ? Math.min(0.12, d * 0.3) : 0; const k = [[Math.max(0, c - hold - rise), 0], [c - hold, v]]; if (hold) k.push([c + hold, v]); k.push([c + hold + fall, 0]); return k; };
    if (ch) add(ch, make(PEAK[p.v] || 0.7));
    if (jaw) add(jaw, make((OPENNESS[p.v] || 0) * (opts.jawScale == null ? 0.8 : opts.jawScale)));
  }
  const out = new Map();
  for (const [ch, list] of parts) {
    const times = [...new Set(list.flat().map((k) => +k[0].toFixed(4)))].sort((a, b) => a - b);
    const keys = times.map((t) => [t, +Math.max(...list.map((k) => valueAt(k, t))).toFixed(3)]);
    out.set(ch, pruneKeys(keys));
  }
  return out;
}

/**
 * The whole job. Give `text` (or explicit `phones` [{v|viseme, start, end?, weight?}]) and where the line is spoken.
 * opts: text, phones, start (seconds on the timeline where the audio / line starts), end (optional), env, envHop (audio loudness from `start`),
 * intensity, channels (resolveChannels(...).map), jaw. Returns {keys, phones, from, to, voiced, estimated}.
 */
export function buildLipSync(o) {
  const warnings = [];
  const start = Math.max(0, +o.start || 0);
  let phones; let from = start, to = o.end != null ? +o.end : null; let voiced = null; let estimated = false;
  if (Array.isArray(o.phones) && o.phones.length) { // explicit timings from the caller
    const list = o.phones.map((p, i) => {
      const v = canonicalViseme(p.viseme || p.v);
      if (!v) throw new Error(`phones[${i}]: unknown viseme "${p.viseme || p.v}". Use one of ${VISEMES.join(', ')}.`);
      const s = +p.start; if (!Number.isFinite(s)) throw new Error(`phones[${i}] needs a start time.`);
      return { v, start: s, end: p.end != null ? +p.end : null, w: p.weight == null ? 1 : +p.weight, kind: v === 'sil' ? 'pause' : 'vowel' };
    }).sort((a, b) => a.start - b.start);
    list.forEach((p, i) => { if (p.end == null || !(p.end > p.start)) p.end = i + 1 < list.length ? list[i + 1].start : p.start + 0.12; });
    phones = list.map((p) => ({ ...p, peakScale: p.w })); from = phones[0].start; to = phones[phones.length - 1].end;
  } else {
    const base = textToPhones(o.text);
    if (!base.length) throw new Error('There is no speakable text in "' + o.text + '".');
    const env = o.env && o.env.length ? o.env : null; const hop = o.envHop || 0.01;
    if (env) {
      const vr = voicedRange(env, hop);
      if (vr) { voiced = { from: +(start + vr.from).toFixed(3), to: +(start + vr.to).toFixed(3) }; from = start + vr.from; if (to == null || o.trimToVoice !== false) to = Math.min(to == null ? Infinity : to, start + vr.to); }
      else warnings.push('The audio looks silent; the line was timed from the text only.');
    }
    if (to == null || !(to > from)) { // no usable end: estimate from the text (about 13 sounds a second)
      const sounds = base.filter((p) => p.kind !== 'pause').length; const pauses = base.filter((p) => p.kind === 'pause').reduce((a, p) => a + p.w * 0.12, 0);
      to = from + sounds / 13 + pauses; estimated = true;
      warnings.push('No end time or audio: the length was estimated from the text. Pass end or audio for exact timing.');
    }
    phones = timePhones(base, from, to, env && voiced ? env : null, start, hop);
  }
  const keys = phonesToKeys(phones, o.channels || {}, { intensity: o.intensity, env: o.env, hop: o.envHop || 0.01, envT0: start, jaw: o.jaw, jawScale: o.jawScale });
  return { keys, phones, from, to, voiced, estimated, warnings };
}
