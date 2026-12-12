import assert from 'node:assert/strict';
import { decimateMesh, gather } from '../decimate.js';

// a UV sphere, non-indexed (like FBXLoader output), with uv, a skin attribute and a morph target
function sphere(nu, nv) {
  const P = [], UV = [];
  const pt = (i, j) => { const th = (i / nu) * Math.PI * 2, ph = (j / nv) * Math.PI; return [Math.cos(th) * Math.sin(ph), Math.cos(ph), Math.sin(th) * Math.sin(ph), i / nu, j / nv]; };
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
    const a = pt(i, j), b = pt(i + 1, j), c = pt(i + 1, j + 1), d = pt(i, j + 1);
    for (const q of [a, b, c, a, c, d]) { P.push(q[0], q[1], q[2]); UV.push(q[3], q[4]); }
  }
  return { position: Float32Array.from(P), uv: Float32Array.from(UV) };
}
const m = sphere(200, 100); const verts = m.position.length / 3, tris = verts / 3; // 40000 triangles
assert.equal(decimateMesh({ ...m, targetVerts: 30000 }), null, 'small enough: untouched');
const r = decimateMesh({ ...m, targetVerts: 2000 });
assert.ok(r, 'reduced');
assert.ok(r.vertices < 6000 && r.vertices > 300, 'vertices ' + r.vertices);
assert.ok(r.triangles < tris / 4, 'triangles ' + r.triangles);
for (const i of r.index) assert.ok(i < r.vertices);
for (let t = 0; t < r.index.length; t += 3) assert.ok(r.index[t] !== r.index[t + 1] && r.index[t + 1] !== r.index[t + 2] && r.index[t] !== r.index[t + 2]);
// kept vertices keep their original attributes
const pos2 = gather(m.position, 3, r.vertexSource), uv2 = gather(m.uv, 2, r.vertexSource);
for (let k = 0; k < r.vertices; k += 97) { const s = r.vertexSource[k]; assert.equal(pos2[3 * k], m.position[3 * s]); assert.equal(uv2[2 * k + 1], m.uv[2 * s + 1]); }
assert.ok(pos2 instanceof Float32Array && pos2.length === r.vertices * 3);
const skin = Uint16Array.from({ length: verts * 4 }, (_, i) => i % 7); assert.ok(gather(skin, 4, r.vertexSource) instanceof Uint16Array);
// the shape stays a sphere: kept vertices are on the unit sphere
for (let k = 0; k < r.vertices; k++) assert.ok(Math.abs(Math.hypot(pos2[3 * k], pos2[3 * k + 1], pos2[3 * k + 2]) - 1) < 1e-4);
// groups (two materials) are kept, with ranges that tile the new index
const half = (tris / 2) * 3;
const rg = decimateMesh({ ...m, targetVerts: 2000, groups: [{ start: 0, count: half, materialIndex: 0 }, { start: half, count: half, materialIndex: 1 }] });
assert.equal(rg.groups.length, 2); assert.equal(rg.groups[0].start + rg.groups[0].count, rg.groups[1].start); assert.equal(rg.groups[1].start + rg.groups[1].count, rg.index.length);
assert.equal(rg.groups[1].materialIndex, 1);
// indexed input
const idx = Uint32Array.from({ length: verts }, (_, i) => i);
const ri = decimateMesh({ position: m.position, uv: m.uv, index: idx, targetVerts: 2000 }); assert.ok(ri && ri.vertices === r.vertices);
console.log('decimate tests ok', r.vertices, 'vertices', r.triangles, 'triangles from', tris);
