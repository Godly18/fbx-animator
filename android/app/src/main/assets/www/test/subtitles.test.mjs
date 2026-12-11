import assert from 'node:assert/strict';
import { normalizeCues, normalizeStyle, activeCue, splitCue, wrapText, drawCue, toSRT, parseSRT, srtTime, shiftCues } from '../subtitles.js';

const cues = normalizeCues([
  { text: '  Put the   money in the bag. ', start: 2, end: 4, speaker: 'Vinnie' },
  { text: 'First', start: 0.5, end: 1.5 },
  { text: '', start: 9, end: 10 },
]);
assert.equal(cues.length, 2); assert.equal(cues[0].text, 'First'); assert.equal(cues[1].text, 'Put the money in the bag.');
assert.throws(() => normalizeCues([{ text: 'x', start: 3, end: 3 }]), /end/);
assert.throws(() => normalizeCues([{ text: 'x', start: 'a', end: 3 }]), /numeric/);

assert.equal(activeCue(cues, 0.4), null);
assert.equal(activeCue(cues, 0.5).text, 'First');
assert.equal(activeCue(cues, 1.5), null, 'end is exclusive');
assert.equal(activeCue(cues, 3.99).speaker, 'Vinnie');
assert.equal(activeCue(cues, 4), null);
assert.equal(activeCue([{ text: 'a', start: 0, end: 5 }, { text: 'b', start: 2, end: 3 }], 2.5).text, 'b', 'latest start wins');

const long = splitCue({ text: 'This is the first sentence. This is the second one, which is a little bit longer than the first.', start: 0, end: 10 }, 40);
assert.ok(long.length >= 3); assert.equal(long[0].start, 0); assert.equal(long.at(-1).end, 10);
long.forEach((c, i) => { assert.ok(c.text.length <= 40, c.text); if (i) assert.equal(c.start, long[i - 1].end); });
assert.equal(splitCue({ text: 'short', start: 0, end: 1 }, 40).length, 1);

const measure = (s) => s.length * 10;
assert.deepEqual(wrapText('aaa bbb ccc ddd', 75, measure), ['aaa bbb', 'ccc ddd']);
assert.deepEqual(wrapText('supercalifragilistic x', 50, measure), ['supercalifragilistic', 'x']);

// drawing with a recording context
const calls = [];
const ctx = { measureText: (s) => ({ width: s.length * parseInt(ctx.font.match(/(\d+)px/)[1]) * 0.5 }), fillRect: (...a) => calls.push(['rect', ...a]), fillText: (t, x, y) => calls.push(['text', t, x, y]), strokeText: (t) => calls.push(['stroke', t]), set font(v) { this._f = v; }, get font() { return this._f || '10px x'; } };
const box = drawCue(ctx, cues[1], { speakerNames: true, position: 'bottom' }, 1280, 720);
assert.ok(box && box.y + box.h <= 720 && box.x >= 0 && box.x + box.w <= 1280);
assert.ok(calls.some((c) => c[0] === 'text' && /VINNIE: Put/.test(c[1])));
assert.equal(drawCue(ctx, null, {}, 1280, 720), null);
const top = drawCue(ctx, cues[0], { position: 'top' }, 1280, 720); assert.ok(top.y < 100);
const huge = drawCue(ctx, { text: 'word '.repeat(300), start: 0, end: 1 }, { maxLines: 2 }, 640, 360);
assert.ok(huge.h < 360);
assert.equal(normalizeStyle({ position: 'x', fontSize: 5 }).position, 'bottom'); assert.equal(normalizeStyle({ fontSize: 5 }).fontSize, 0.2);

// srt
assert.equal(srtTime(3661.5), '01:01:01,500');
const srt = toSRT(cues);
assert.match(srt, /1\n00:00:00,500 --> 00:00:01,500\nFirst\n/);
const back = parseSRT(srt); assert.deepEqual(back.map((c) => [c.text, c.start, c.end]), cues.map((c) => [c.text, c.start, c.end]));
assert.equal(shiftCues(cues, 10)[0].start, 10.5);
console.log('subtitles tests ok');
