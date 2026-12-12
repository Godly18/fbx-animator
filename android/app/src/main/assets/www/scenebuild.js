// Scene building pieces shared by the app and the headless renderer, so a scene rebuilt from a saved recipe on the
// render machine is made by the same code as in the app.
import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';
import { skinWeights } from './rigmath.js';

/** Loading manager that resolves an FBX's texture references from a {lowercase file name: url} map. */
export function loadManager(map) {
  const mgr = new THREE.LoadingManager();
  mgr.setURLModifier((u) => { const b = decodeURIComponent(u.split(/[\\/]/).pop().split('#')[0].split('?')[0]).toLowerCase(); return map[b] || u; });
  mgr.addHandler(/\.tga$/i, new TGALoader(mgr));
  return mgr;
}
export async function parseFbxBytes(bytes, fileName, map) {
  // a string is a URL the page can fetch (a project file): the loader reads it itself, which saves two full copies of the file in memory
  if (typeof bytes === 'string') return new FBXLoader(loadManager(map)).loadAsync(bytes + '#' + fileName);
  const url = URL.createObjectURL(new Blob([bytes]));
  try { return await new FBXLoader(loadManager(map)).loadAsync(url + '#' + fileName); }
  finally { URL.revokeObjectURL(url); }
}

/** Every node of an object in traversal order (the order is stable for a given FBX file). */
export function nodeList(obj) { const l = []; obj.traverse((o) => l.push(o)); return l; }
/** Give the nodes the names saved in a scene recipe (same length as nodeList). Returns false if the lengths differ. */
export function assignNames(obj, names) {
  const l = nodeList(obj); if (!Array.isArray(names) || names.length !== l.length) return false;
  l.forEach((o, i) => { o.name = names[i]; }); return true;
}

/**
 * Create the skeleton for an unrigged object and skin every plain mesh of it (weights from rigmath.skinWeights).
 * joints: [{name,parent,position(world),tail,bias}], listed parents first.
 * armatureName / boneName(std) choose the node names. Returns {armature, list:[{std,bone,world,parent}], skeleton, skinned}.
 * The caller adds nothing else; on a throw the armature is not left in `root`.
 */
export function buildArmature({ obj, root, joints, armatureName, boneName }) {
  const V3 = THREE.Vector3;
  const meshes = []; obj.traverse((m) => { if (m.isMesh && !m.isSkinnedMesh) meshes.push(m); });
  const height = new THREE.Box3().setFromObject(obj).getSize(new V3()).y || 1;
  const armature = new THREE.Group(); armature.name = armatureName; root.add(armature);
  const byStd = new Map(); const list = [];
  try {
    for (const j of joints) {
      if (byStd.has(j.name)) throw new Error(`Duplicate joint "${j.name}".`);
      if (j.parent && !byStd.has(j.parent)) throw new Error(`Joint "${j.name}": parent "${j.parent}" must be listed before it.`);
      const b = new THREE.Bone(); b.name = boneName(j.name); b.userData.std = j.name;
      const wp = new V3(...j.position);
      const rec = { std: j.name, bone: b, world: wp, parent: j.parent || null };
      if (j.parent) { const p = byStd.get(j.parent); p.bone.add(b); b.position.copy(wp).sub(p.world); }
      else { armature.add(b); b.position.copy(wp); }
      byStd.set(j.name, rec); list.push(rec);
    }
  } catch (err) { root.remove(armature); throw err; }
  armature.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(list.map((r) => r.bone));
  const jw = joints.map((j) => ({ name: j.name, parent: j.parent || null, position: j.position, tail: j.tail, bias: j.bias }));
  const v = new V3();
  for (const m of meshes) {
    const g = m.geometry.clone(); const pos = g.attributes.position; m.updateWorldMatrix(true, false);
    const wpos = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld); wpos[3 * i] = v.x; wpos[3 * i + 1] = v.y; wpos[3 * i + 2] = v.z; }
    const { index, weight } = skinWeights(wpos, jw, height);
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(index, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weight, 4));
    const sm = new THREE.SkinnedMesh(g, m.material);
    sm.name = m.name; sm.position.copy(m.position); sm.quaternion.copy(m.quaternion); sm.scale.copy(m.scale); sm.frustumCulled = false; sm.userData = m.userData;
    if (g.morphAttributes.position) { sm.updateMorphTargets(); (m.morphTargetInfluences || []).forEach((x, i) => { sm.morphTargetInfluences[i] = x; }); } // keep face blendshapes
    [...m.children].forEach((c) => sm.add(c));
    const par = m.parent; par.remove(m); par.add(sm);
    par.updateMatrixWorld(true); sm.bind(skeleton);
  }
  return { armature, list, skeleton, skinned: meshes.length, jw };
}
