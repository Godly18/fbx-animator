import assert from 'node:assert/strict';
import { VISEMES, canonicalViseme, resolveChannels, textToPhones, buildLipSync, envelopeFromSamples, voicedRange } from '../lipsync.js';

// names
assert.equal(canonicalViseme('viseme_PP'), 'PP');
assert.equal(canonicalViseme('viseme_aa'), 'aa');
assert.equal(canonicalViseme('viseme_E'), 'E');
assert.equal(canonicalViseme('viseme_O'), 'oh');
assert.equal(canonicalViseme('viseme_MBP'), 'PP');
assert.equal(canonicalViseme('Smile'), null);

// channels: Vinnie has all 15
const all = VISEMES.map((v) => 'viseme_' + v);
const full = resolveChannels(['Blink', ...all]);
assert.equal(full.missing.length, 0); assert.equal(full.map.PP, 'viseme_PP'); assert.equal(full.has, 14);
// old style rig with fewer shapes: substitutes, jaw fallback
const old = resolveChannels(['viseme_aa', 'viseme_O', 'viseme_MBP', 'JawOpen']);
assert.equal(old.map.PP, 'viseme_MBP'); assert.equal(old.map.oh, 'viseme_O'); assert.ok(old.jaw === 'JawOpen');
assert.ok(old.substituted.length > 0);
assert.equal(resolveChannels(['Blink']).has, 0);

// text -> phones
const ph = (t) => textToPhones(t).filter((p) => p.kind !== 'pause').map((p) => p.v);
assert.ok(ph('mop')[0] === 'PP' && ph('mop').includes('oh'));
assert.ok(ph('five').includes('FF'));
assert.ok(ph('the').includes('TH'));
assert.ok(textToPhones('Hello, world.').some((p) => p.kind === 'pause'));

// build: even spread
const ch = full.map;
const r = buildLipSync({ text: 'Put the money in the bag.', start: 2, end: 4, channels: ch });
assert.ok(r.keys.size > 3);
for (const [name, keys] of r.keys) {
  assert.ok(name.startsWith('viseme_'));
  for (let i = 0; i < keys.length; i++) {
    assert.ok(keys[i][1] >= 0 && keys[i][1] <= 1, 'value range');
    if (i) assert.ok(keys[i][0] > keys[i - 1][0], 'strictly increasing times');
  }
  assert.ok(keys[0][0] >= 1.8 && keys[keys.length - 1][0] <= 4.3, 'inside the line window');
}
assert.equal(r.estimated, false);

// audio envelope with silence in the middle: the phones skip the gap
const sr = 8000, hop = 0.01, secs = 3;
const samples = new Float32Array(sr * secs);
for (let i = 0; i < samples.length; i++) { const t = i / sr; const on = (t > 0.3 && t < 1.2) || (t > 1.9 && t < 2.7); samples[i] = on ? Math.sin(2 * Math.PI * 200 * t) * 0.5 : 0; }
const { env } = envelopeFromSamples(samples, sr, hop);
const vr = voicedRange(env, hop);
assert.ok(Math.abs(vr.from - 0.3) < 0.08 && Math.abs(vr.to - 2.7) < 0.08, JSON.stringify(vr));
const r2 = buildLipSync({ text: 'Hold it right there', start: 10, env, envHop: hop, channels: ch });
assert.ok(Math.abs(r2.from - 10.3) < 0.08 && Math.abs(r2.to - 12.7) < 0.08);
const inGap = [...r2.keys.values()].flat().filter(([t, v]) => v > 0.2 && t > 11.3 && t < 11.8);
assert.equal(inGap.length, 0, 'mouth is closed in the silent gap');

// no end, no audio -> estimated + warning
const r3 = buildLipSync({ text: 'Hello', start: 0, channels: ch });
assert.ok(r3.estimated && r3.warnings.length);

// explicit phones, jaw fallback only
const r4 = buildLipSync({ phones: [{ viseme: 'PP', start: 1, end: 1.1 }, { viseme: 'aa', start: 1.1, end: 1.4 }], start: 1, channels: {}, jaw: 'JawOpen' });
assert.ok(r4.keys.has('JawOpen'));
assert.throws(() => buildLipSync({ phones: [{ viseme: 'zz', start: 0 }], channels: ch }), /unknown viseme/);
assert.throws(() => buildLipSync({ text: '...', channels: ch }), /speakable/);
console.log('lipsync tests ok');
