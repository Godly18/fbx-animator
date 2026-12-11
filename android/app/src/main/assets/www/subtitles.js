// Subtitles: cue list -> the cue on screen at time t -> pixels (2D canvas) or an .srt file. Pure functions (the drawing takes any 2D context),
// shared by the app preview, the headless renderer and the tests.
//
// A cue is {text, start, end, speaker?}. Times are seconds on the whole video's timeline (the app converts scene-local times when it builds the render package).

export const DEFAULT_STYLE = {
  fontSize: 0.05,        // of the frame height
  font: 'sans-serif',
  weight: 'bold',
  color: '#ffffff',
  outline: '#000000',
  outlineWidth: 0.12,    // of the font size
  background: 'rgba(0,0,0,0.55)', // '' = none
  position: 'bottom',    // bottom | top | middle
  margin: 0.06,          // of the frame height, from the edge
  maxWidth: 0.82,        // of the frame width
  speakerNames: false,   // prefix "NAME: "
  speakerColors: {},     // {Vinnie: '#ffd24a'}
  maxLines: 3,
};

export function normalizeStyle(raw) {
  const s = { ...DEFAULT_STYLE, ...(raw || {}) };
  const num = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
  s.fontSize = num(s.fontSize, 0.015, 0.2, DEFAULT_STYLE.fontSize);
  s.outlineWidth = num(s.outlineWidth, 0, 0.5, DEFAULT_STYLE.outlineWidth);
  s.margin = num(s.margin, 0, 0.4, DEFAULT_STYLE.margin);
  s.maxWidth = num(s.maxWidth, 0.2, 1, DEFAULT_STYLE.maxWidth);
  s.maxLines = Math.round(num(s.maxLines, 1, 6, 3));
  if (!['bottom', 'top', 'middle'].includes(s.position)) s.position = 'bottom';
  s.speakerNames = !!s.speakerNames;
  s.speakerColors = s.speakerColors && typeof s.speakerColors === 'object' ? s.speakerColors : {};
  return s;
}

/** Clean a list of cues: numbers, text trimmed, sorted by start, empty/invalid ones dropped. Throws on a cue whose end is not after its start. */
export function normalizeCues(list) {
  const out = [];
  (list || []).forEach((c, i) => {
    const text = String(c && c.text != null ? c.text : '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    const start = +c.start, end = +c.end;
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error(`Subtitle ${i + 1} ("${text.slice(0, 24)}") needs numeric start and end times.`);
    if (!(end > start)) throw new Error(`Subtitle ${i + 1} ("${text.slice(0, 24)}"): end (${end}) must be after start (${start}).`);
    const cue = { text, start: +Math.max(0, start).toFixed(3), end: +end.toFixed(3) };
    if (c.speaker) cue.speaker = String(c.speaker);
    out.push(cue);
  });
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** The cue shown at time t (the latest one that has started), or null. Cues are half open: [start, end). */
export function activeCue(cues, t) {
  let hit = null;
  for (const c of cues || []) { if (c.start > t) break; if (t < c.end) hit = c; }
  return hit;
}

/** Cues overlapping [from,to) with times shifted by `offset` and cut to that window. */
export function shiftCues(cues, offset = 0) { return (cues || []).map((c) => ({ ...c, start: +(c.start + offset).toFixed(3), end: +(c.end + offset).toFixed(3) })); }

/** Split a long line into several cues of at most maxChars, timing each by its share of the characters. Breaks after sentence marks first, then at spaces. */
export function splitCue(cue, maxChars = 84) {
  const text = String(cue.text || '').trim();
  if (text.length <= maxChars) return [cue];
  const pieces = [];
  let cur = '';
  for (const sentence of text.match(/[^.!?…]+[.!?…]*\s*/g) || [text]) {
    if ((cur + sentence).trim().length <= maxChars) { cur += sentence; continue; }
    if (cur.trim()) pieces.push(cur.trim());
    cur = '';
    if (sentence.trim().length <= maxChars) { cur = sentence; continue; }
    let line = '';
    for (const w of sentence.trim().split(/\s+/)) { if ((line + ' ' + w).trim().length > maxChars && line) { pieces.push(line.trim()); line = w; } else line = (line + ' ' + w).trim(); }
    cur = line;
  }
  if (cur.trim()) pieces.push(cur.trim());
  const total = pieces.reduce((a, p) => a + p.length, 0), dur = cue.end - cue.start;
  let t = cue.start;
  return pieces.map((p, i) => { const e = i === pieces.length - 1 ? cue.end : t + dur * (p.length / total); const o = { ...cue, text: p, start: +t.toFixed(3), end: +e.toFixed(3) }; t = e; return o; });
}

/** Greedy word wrap with a measure(text) -> pixel width function. Words wider than the line are kept whole. */
export function wrapText(text, maxWidth, measure) {
  const lines = []; let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    const next = line ? line + ' ' + w : w;
    if (line && measure(next) > maxWidth) { lines.push(line); line = w; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** The text shown for a cue (with the speaker's name in front when the style asks for it). */
export function cueLabel(cue, style) { return style && style.speakerNames && cue.speaker ? `${cue.speaker.toUpperCase()}: ${cue.text}` : cue.text; }

/**
 * Draw one cue onto a 2D context of size W x H. Returns the drawn box {x,y,w,h} (or null when there is nothing to draw).
 * If the text needs more than maxLines lines, the font is shrunk (down to 60%) before lines are dropped.
 */
export function drawCue(ctx, cue, rawStyle, W, H) {
  if (!cue) return null;
  const st = normalizeStyle(rawStyle);
  const text = cueLabel(cue, st);
  let size = Math.round(st.fontSize * H), lines = [];
  const setFont = () => { ctx.font = `${st.weight} ${size}px ${st.font}`; };
  const maxW = st.maxWidth * W;
  for (let k = 0; k < 8; k++) {
    setFont(); lines = wrapText(text, maxW, (s) => ctx.measureText(s).width);
    if (lines.length <= st.maxLines || size <= st.fontSize * H * 0.6) break;
    size = Math.max(6, Math.floor(size * 0.9));
  }
  if (lines.length > st.maxLines) lines = lines.slice(0, st.maxLines);
  setFont();
  const lineH = Math.round(size * 1.25), pad = Math.round(size * 0.35);
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const boxW = Math.ceil(widest + pad * 2), boxH = lineH * lines.length + pad * 2;
  const x = Math.round((W - boxW) / 2), m = Math.round(st.margin * H);
  const y = st.position === 'top' ? m : st.position === 'middle' ? Math.round((H - boxH) / 2) : H - m - boxH;
  if (st.background) { ctx.fillStyle = st.background; ctx.fillRect(x, y, boxW, boxH); }
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  const color = (cue.speaker && st.speakerColors[cue.speaker]) || st.color;
  lines.forEach((l, i) => {
    const cy = y + pad + lineH * i + lineH / 2, cx = W / 2;
    if (st.outlineWidth > 0 && st.outline) { ctx.lineWidth = Math.max(1, size * st.outlineWidth * 2); ctx.strokeStyle = st.outline; ctx.strokeText(l, cx, cy); }
    ctx.fillStyle = color; ctx.fillText(l, cx, cy);
  });
  return { x, y, w: boxW, h: boxH };
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
export function srtTime(t) { const ms = Math.round(Math.max(0, t) * 1000); return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`; }

/** SubRip (.srt) text for the cues. */
export function toSRT(cues, style) {
  const st = normalizeStyle(style);
  return normalizeCues(cues).map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${cueLabel(c, st)}\n`).join('\n');
}

/** Parse .srt text back into cues. */
export function parseSRT(text) {
  const cues = [];
  for (const block of String(text).replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.length);
    const ti = lines.findIndex((l) => /-->/.test(l)); if (ti < 0) continue;
    const m = lines[ti].match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/); if (!m) continue;
    const sec = (h, mi, s, ms) => +h * 3600 + +mi * 60 + +s + +String(ms).padEnd(3, '0').slice(0, 3) / 1000;
    cues.push({ text: lines.slice(ti + 1).join(' '), start: sec(m[1], m[2], m[3], m[4]), end: sec(m[5], m[6], m[7], m[8]) });
  }
  return normalizeCues(cues);
}
