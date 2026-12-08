// The user axes (X right, Y forward, Z up) <-> engine axes (three.js: Y up, characters face +Z, +X is their left) conversion.
import assert from 'node:assert/strict';
const uV = (v) => [-v[0], v[2], v[1]]; const uQ = (q) => [-q[0], q[2], q[1], q[3]];
const C = [[-1, 0, 0], [0, 0, 1], [0, 1, 0]]; const mm = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
assert.equal(det(C), 1, 'a proper rotation, so handedness is kept');
assert.deepEqual(uV(uV([1, 2, 3])).map((x) => x + 0), [1, 2, 3], 'its own inverse');
assert.deepEqual(uV([0, 1, 0]).map((x) => x + 0), [0, 0, 1], 'user forward (+Y) is the engine +Z that characters face');
assert.deepEqual(uV([0, 0, 1]).map((x) => x + 0), [0, 1, 0], 'user up (+Z) is the engine +Y');
assert.deepEqual(uV([1, 0, 0]), [-1, 0, 0], 'user right (+X) is the engine -X (a character that faces +Z has its left on +X)');
const quatToMat = ([x, y, z, w]) => [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]];
for (const q of [[0.1, 0.2, 0.3, 0.9273], [0.5, 0, 0, 0.866], [0, 0, 0.7071, 0.7071]]) {
  const n = Math.hypot(...q); const qn = q.map((v) => v / n); const R = mm(mm(C, quatToMat(qn)), C); const R2 = quatToMat(uQ(qn));
  R.flat().forEach((v, i) => assert.ok(Math.abs(v - R2.flat()[i]) < 1e-9, 'quaternion conversion equals C R C'));
}
console.log('axes tests ok');
