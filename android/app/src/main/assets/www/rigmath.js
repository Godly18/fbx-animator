// Auto-rig maths. No three.js here, so it can be unit-tested in Node.
// Conventions: +Y up, character faces +Z, character left is +X, T-pose, feet near y = 0.

// The 25-bone humanoid used by the Cash & Carry pack (parents listed before children).
export const HUMANOID_25 = [
  ['Hips', null], ['Spine', 'Hips'], ['Spine1', 'Spine'], ['Spine2', 'Spine1'], ['Neck', 'Spine2'], ['Head', 'Neck'],
  ['Jaw', 'Head'], ['LeftEye', 'Head'], ['RightEye', 'Head'],
  ['LeftShoulder', 'Spine2'], ['LeftArm', 'LeftShoulder'], ['LeftForeArm', 'LeftArm'], ['LeftHand', 'LeftForeArm'],
  ['RightShoulder', 'Spine2'], ['RightArm', 'RightShoulder'], ['RightForeArm', 'RightArm'], ['RightHand', 'RightForeArm'],
  ['LeftUpLeg', 'Hips'], ['LeftLeg', 'LeftUpLeg'], ['LeftFoot', 'LeftLeg'], ['LeftToeBase', 'LeftFoot'],
  ['RightUpLeg', 'Hips'], ['RightLeg', 'RightUpLeg'], ['RightFoot', 'RightLeg'], ['RightToeBase', 'RightFoot'],
];

const r4 = (a) => a.map((x) => +x.toFixed(4));

/**
 * Suggest joint positions for a T-posed humanoid from the vertices of its body mesh.
 * @param {Float32Array} v world-space xyz triples
 * @returns {{joints:Array, measured:object}}
 */
export function suggestJoints(v) {
  const n = v.length / 3;
  let minY = Infinity, maxY = -Infinity, maxX = 0;
  for (let i = 0; i < n; i++) { const y = v[3 * i + 1], ax = Math.abs(v[3 * i]); if (y < minY) minY = y; if (y > maxY) maxY = y; if (ax > maxX) maxX = ax; }
  const H = maxY - minY, hs = maxX;
  if (!(H > 0)) throw new Error('Mesh has no height.');
  const ny = (i) => (v[3 * i + 1] - minY) / H, nx = (i) => v[3 * i] / H, nz = (i) => v[3 * i + 2] / H;

  // arm height: mean height of the vertices far out to the side (the arms in a T-pose)
  let s = 0, c = 0;
  for (let i = 0; i < n; i++) if (Math.abs(nx(i)) > 0.30) { s += ny(i); c++; }
  const armY = c ? s / c : 0.78;

  // neck: the narrowest slice above shoulder height (below 0.97 of the height), ignoring the arms
  const B = 0.005, nb = 200, bMin = new Float32Array(nb).fill(Infinity), bMax = new Float32Array(nb).fill(-Infinity), bCnt = new Uint32Array(nb);
  for (let i = 0; i < n; i++) {
    const x = nx(i); if (Math.abs(x) >= 0.2) continue;
    const k = Math.floor(ny(i) / B); if (k < 0 || k >= nb) continue;
    if (x < bMin[k]) bMin[k] = x; if (x > bMax[k]) bMax[k] = x; bCnt[k]++;
  }
  let neckY = 0.84, best = Infinity;
  for (let k = Math.floor((armY + 0.02) / B); k < Math.floor(0.97 / B); k++) {
    const cnt = bCnt[k] + bCnt[k + 1]; if (cnt <= 5) continue;
    const w = Math.max(bMax[k], bMax[k + 1]) - Math.min(bMin[k], bMin[k + 1]);
    if (w < best) { best = w; neckY = (k + 1) * B; }
  }

  // torso depth centre, leg spacing, toe reach, head width and face depth
  let tzMin = Infinity, tzMax = -Infinity, lx = 0, lc = 0, toeZ = -Infinity, headW = 0, headZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const y = ny(i), x = nx(i), z = nz(i);
    if (y > 0.55 && y < 0.7 && Math.abs(x) < 0.2) { if (z < tzMin) tzMin = z; if (z > tzMax) tzMax = z; }
    if (y > 0.25 && y < 0.35 && x > 0.005) { lx += x; lc++; }
    if (z > toeZ) toeZ = z;
    if (y > neckY + 0.05 && Math.abs(x) < 0.2) { if (Math.abs(x) > headW) headW = Math.abs(x); if (z > headZ) headZ = z; }
  }
  const zc = isFinite(tzMin) ? (tzMin + tzMax) / 2 : 0.015;
  const legX = lc ? lx / lc : 0.055;
  if (!isFinite(headZ)) headZ = 0.1;
  if (!headW) headW = 0.07;

  const hipsN = 0.67 * armY, kneeN = 0.53 * hipsN, ankleN = 0.05;
  const Y = (f) => minY + f * H, F = (f) => f * H;
  const top = 1.0;
  const P = {};
  const put = (name, x, yN, z, extra) => { P[name] = { position: r4([x, Y(yN), z]), ...extra }; };
  const lerp = (a, b, t) => a + (b - a) * t;

  put('Hips', 0, hipsN, F(zc));
  put('Spine', 0, lerp(hipsN, armY, 0.25), F(zc));
  put('Spine1', 0, lerp(hipsN, armY, 0.55), F(zc));
  put('Spine2', 0, lerp(hipsN, armY, 0.85), F(zc));
  put('Neck', 0, (armY + neckY) / 2, F(zc));
  put('Head', 0, neckY, F(zc), { tail: r4([0, Y(top), F(zc)]) });
  put('Jaw', 0, lerp(neckY, top, 0.30), F(headZ) * 0.2, { tail: r4([0, Y(lerp(neckY, top, 0.12)), F(headZ) * 0.8]), bias: 1.5 });
  for (const [sd, sg] of [['Left', 1], ['Right', -1]]) {
    put(sd + 'Eye', sg * F(headW) * 0.4, lerp(neckY, top, 0.62), F(headZ) * 0.75, { tail: r4([sg * F(headW) * 0.4, Y(lerp(neckY, top, 0.62)), F(headZ) * 0.95]), bias: 4 });
    put(sd + 'Shoulder', sg * hs * 0.10, armY, F(zc), { bias: 1.5 });
    put(sd + 'Arm', sg * hs * 0.20, armY, F(zc));
    put(sd + 'ForeArm', sg * hs * 0.58, armY, F(zc));
    put(sd + 'Hand', sg * hs * 0.88, armY, F(zc), { tail: r4([sg * hs, Y(armY), F(zc)]) });
    put(sd + 'UpLeg', sg * F(legX), hipsN - 0.015, F(zc) * 0.5);
    put(sd + 'Leg', sg * F(legX), kneeN, F(zc) * 0.3);
    put(sd + 'Foot', sg * F(legX), ankleN, 0);
    put(sd + 'ToeBase', sg * F(legX), ankleN * 0.45, F(toeZ) * 0.55, { tail: r4([sg * F(legX), Y(ankleN * 0.3), F(toeZ)]) });
  }
  const joints = HUMANOID_25.map(([name, parent]) => ({ name, parent, ...P[name] }));
  return { joints, measured: { height: +H.toFixed(3), half_span: +hs.toFixed(3), arm_height: +(armY * H).toFixed(3), neck_height: +(neckY * H).toFixed(3), toe_reach: +(toeZ * H).toFixed(3) } };
}

/**
 * Auto skin weights: each vertex is weighted to its nearest bone segments (up to 4, inverse-distance^4).
 * @param {Float32Array} pos world-space xyz triples
 * @param {Array} joints [{name,parent,position,tail?,bias?}], parents before children, world coordinates
 * @returns {{index:Uint16Array, weight:Float32Array}}
 */
export function skinWeights(pos, joints, height) {
  const J = joints.length, n = pos.length / 3;
  const byName = new Map(joints.map((j, i) => [j.name, i]));
  const kids = joints.map(() => []);
  joints.forEach((j, i) => { if (j.parent != null) kids[byName.get(j.parent)].push(i); });
  const segs = joints.map((j, i) => {
    const a = j.position;
    if (j.tail) return [[a, j.tail]];
    if (kids[i].length) return kids[i].map((k) => [a, joints[k].position]);
    const p = j.parent != null ? joints[byName.get(j.parent)].position : null;
    const d = p ? [(a[0] - p[0]) * 0.6, (a[1] - p[1]) * 0.6, (a[2] - p[2]) * 0.6] : [0, (height || 1) * 0.05, 0];
    return [[a, [a[0] + d[0], a[1] + d[1], a[2] + d[2]]]];
  });
  const bias = joints.map((j) => j.bias || 1);
  const eps = (height || 1) * 0.01;
  const index = new Uint16Array(n * 4), weight = new Float32Array(n * 4), dist = new Float64Array(J);
  const sel = [0, 0, 0, 0], sd = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const px = pos[3 * i], py = pos[3 * i + 1], pz = pos[3 * i + 2];
    for (let b = 0; b < J; b++) {
      let best = Infinity;
      for (const [a, c] of segs[b]) {
        const abx = c[0] - a[0], aby = c[1] - a[1], abz = c[2] - a[2];
        const l = abx * abx + aby * aby + abz * abz;
        let t = l ? ((px - a[0]) * abx + (py - a[1]) * aby + (pz - a[2]) * abz) / l : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const dx = px - (a[0] + abx * t), dy = py - (a[1] + aby * t), dz = pz - (a[2] + abz * t);
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz); if (d < best) best = d;
      }
      dist[b] = best * bias[b];
    }
    sd.fill(Infinity); sel.fill(0);
    for (let b = 0; b < J; b++) {
      const d = dist[b]; if (d >= sd[3]) continue;
      let k = 3; while (k > 0 && sd[k - 1] > d) { sd[k] = sd[k - 1]; sel[k] = sel[k - 1]; k--; }
      sd[k] = d; sel[k] = b;
    }
    let sum = 0; const w = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) { w[k] = 1 / Math.pow(sd[k] + eps, 4); sum += w[k]; }
    for (let k = 0; k < 4; k++) { index[4 * i + k] = sel[k]; weight[4 * i + k] = w[k] / sum; }
  }
  return { index, weight };
}
