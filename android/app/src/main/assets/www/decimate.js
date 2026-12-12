// Light mode: shrink a triangle mesh by vertex clustering. Pure typed-array maths (no three.js), used only for the editor preview.
// Final renders read the original FBX files, so they keep full quality.
//
// Vertices are grouped by grid cell (and a coarse UV cell, so texture seams stay separate); the first vertex of each cell is the one kept.
// Because kept vertices are whole original vertices, every per-vertex attribute (normals, uv, skin weights, morph targets) can simply be
// gathered with `vertexSource`, and skinning and blend shapes keep working.

const UVQ = 16; // UV cells per unit

function bounds(pos) {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { const v = pos[i + k]; if (v < b[k]) b[k] = v; if (v > b[k + 3]) b[k + 3] = v; }
  return b;
}

/**
 * position: Float32Array xyz per vertex. uv: optional Float32Array (2 per vertex). index: optional (else triangles are 3 consecutive vertices).
 * groups: optional [{start,count,materialIndex}] in index (or vertex) units. targetVerts: about how many vertices to keep.
 * Returns null when the mesh is already small enough, else { vertexSource: Uint32Array (old vertex id of each new vertex), index: Uint32Array, groups, vertices, triangles }.
 */
export function decimateMesh({ position, uv = null, index = null, groups = null, targetVerts }) {
  const n = position.length / 3; const corners = index ? index.length : n;
  if (!(targetVerts > 0) || corners / 3 <= targetVerts * 2.2) return null;
  const b = bounds(position); const span = Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2], 1e-9);
  const used = new Uint8Array(n); if (index) for (let i = 0; i < index.length; i++) used[index[i]] = 1; else used.fill(1);
  const mod = (v) => ((v % 64) + 64) % 64;
  const keyOf = (v, R) => {
    const inv = R / span; const cx = Math.min(R - 1, Math.floor((position[3 * v] - b[0]) * inv)), cy = Math.min(R - 1, Math.floor((position[3 * v + 1] - b[1]) * inv)), cz = Math.min(R - 1, Math.floor((position[3 * v + 2] - b[2]) * inv));
    let k = (cx * R + cy) * R + cz;
    if (uv) k = (k * 64 + mod(Math.floor(uv[2 * v] * UVQ))) * 64 + mod(Math.floor(uv[2 * v + 1] * UVQ));
    return k;
  };
  const countAt = (R) => { const s = new Set(); for (let v = 0; v < n; v++) if (used[v]) s.add(keyOf(v, R)); return s.size; };
  let lo = 4, hi = 2048; // smallest grid that keeps about targetVerts vertices
  for (let it = 0; it < 9 && hi - lo > 1; it++) { const mid = (lo + hi) >> 1; if (countAt(mid) > targetVerts) hi = mid; else lo = mid; }
  const R = lo;
  const ids = new Map(); const src = [];
  const newId = new Int32Array(n).fill(-1);
  for (let v = 0; v < n; v++) { if (!used[v]) continue; const k = keyOf(v, R); let id = ids.get(k); if (id === undefined) { id = src.length; ids.set(k, id); src.push(v); } newId[v] = id; }
  const outIdx = []; const outGroups = [];
  const ranges = groups && groups.length ? groups : [{ start: 0, count: corners, materialIndex: 0 }];
  for (const g of ranges) {
    const first = outIdx.length;
    for (let c = g.start; c + 2 < g.start + g.count; c += 3) {
      const a = newId[index ? index[c] : c], bb = newId[index ? index[c + 1] : c + 1], cc = newId[index ? index[c + 2] : c + 2];
      if (a === bb || bb === cc || a === cc) continue; // collapsed
      outIdx.push(a, bb, cc);
    }
    outGroups.push({ start: first, count: outIdx.length - first, materialIndex: g.materialIndex || 0 });
  }
  return { vertexSource: Uint32Array.from(src), index: Uint32Array.from(outIdx), groups: outGroups, vertices: src.length, triangles: outIdx.length / 3, grid: R };
}

/** New typed array holding the items of `array` (itemSize numbers each) for the vertices in `source`. */
export function gather(array, itemSize, source) {
  const out = new array.constructor(source.length * itemSize);
  for (let i = 0; i < source.length; i++) { const s = source[i] * itemSize; for (let k = 0; k < itemSize; k++) out[i * itemSize + k] = array[s + k]; }
  return out;
}
