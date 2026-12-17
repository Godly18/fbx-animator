import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { unzipSync, zipSync, strToU8 } from 'three/addons/libs/fflate.module.js';
import { suggestJoints } from './rigmath.js';
import { lerpKeys, slerpKeys, stepKey, put, showBetween, reduceKeys, mergeTrack } from './clipmath.js';
import { parseFbxBytes, buildArmature } from './scenebuild.js';
import { loadRapier, inflateMesh, autoMargin, simulateAsync } from './physics.js';
import { runOnServer } from './physremote.js';
import { normalizeKeys, cameraPoseAt, orbitKeys, renderLength, clipTime } from './camtrack.js';
import { applyLinks, releaseAll, ownedCount, normalizeLink, addLink, removeLinkFrom, assertNoLoop, spliceKeys, worldToRel, relToWorld, decompose, activeLink, HOLD_EPS } from './parenting.js';
import { normalizeCues, normalizeStyle, activeCue, drawCue, splitCue, shiftCues, toSRT } from './subtitles.js';
import { decimateMesh, gather } from './decimate.js';
import { resolveChannels, buildLipSync, envelopeFromSamples, voicedRange, VISEMES } from './lipsync.js';
import { cleanAction, solveCharacter, objectKeys, expandPlacements, shotKeys, emotionKeys, findStops, cleanCustom, isLocomotion, BUILTIN_ACTIONS, SHOTS, EMOTIONS, FORMAT as PERF_FORMAT } from './director.js';
import { RENDER_DEFAULTS, cleanSettings, setupLighting, applyLighting, liveBox as liveBoxIn, makeResolver, applyTrack, fitLens, clipToThree } from './engine.js';

/* ------------------------------------------------------------------ helpers */
const V3 = THREE.Vector3, Q = THREE.Quaternion;
const $ = (s) => document.querySelector(s);
const rnd = (a, n = 4) => a.map((x) => +x.toFixed(n));
const san = (s) => String(s || 'node').replace(/[^A-Za-z0-9_-]/g, '_');
const stem = (s) => san(String(s).replace(/\.[^.]+$/, ''));
const eul = (a) => new THREE.Euler(...a.map(THREE.MathUtils.degToRad), 'XYZ');
const eulDeg = (q) => { const e = new THREE.Euler().setFromQuaternion(q, 'XYZ'); return [e.x, e.y, e.z].map(THREE.MathUtils.radToDeg); };
/* Axes Claude and the numeric fields use: X sideways (+X = the character's right), Y forward (the way characters face), Z up.
   The engine, saved files and renderer keep three.js axes (Y up, characters face +Z, +X is the character's left); everything is converted at the
   edge. The conversion is a proper rotation (it is its own inverse): user (x, y, z) <-> engine (-x, z, y). Only top-level objects and world-space
   values are converted; bones and other child nodes keep the local axes of their parent. */
const uV = (v) => [-v[0], v[2], v[1]];
const uQ = (q) => [-q[0], q[2], q[1], q[3]];
const uS = (v) => [v[0], v[2], v[1]];
const AXES_NOTE = 'X sideways (+X = right of a character that faces +Y), Y forward, Z up. Top-level objects and world values use these axes; bones and other child nodes use their own local axes.';
/** Arguments of set_transform / set_keyframe in the user's axes -> engine axes (only for top-level objects or world space). */
function engineArgs(a, name) {
  const o = find(name); if (!(o.parent === root || a.space === 'world')) return a;
  if (a.space !== 'world' && relativeChild(name)) return a; // parented: the values are relative to the parent, in its axes
  const b = { ...a };
  if (a.position) b.position = uV(a.position);
  if (a.scale) b.scale = uS(a.scale);
  if (a.quaternion) b.quaternion = uQ(a.quaternion);
  else if (a.rotation) { b.quaternion = uQ(new Q().setFromEuler(eul(a.rotation)).toArray()); delete b.rotation; }
  return b;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Memory profile. Light mode is for phones with 1-3 GB of RAM (switched on by itself, or with the "Light mode" box in the Scenes tab):
// textures are shrunk to 512 px, meshes over 40k triangles are simplified, morph normals are dropped, colliders are built only when needed,
// and the 3D view is drawn only when something changes. It only affects the editor: final renders use the original FBX files at full quality.
const MEM = (() => {
  let pref = null; try { pref = localStorage.getItem('lightMode'); } catch { /* storage blocked */ }
  const dm = Number(navigator.deviceMemory) || 4; const light = pref === 'on' ? true : pref === 'off' ? false : dm <= 3;
  return { low: light, light, pref, maxTex: light ? 512 : 2048, maxTris: light ? 40000 : Infinity, pr: light ? 1 : Math.min(window.devicePixelRatio || 1, 2), minFrameMs: light ? 40 : 0, saveMs: light ? 2500 : 1200, gap: light ? 60 : 0 };
})();
let drawUntil = 0, lastDraw = 0; const kick = (ms = 800) => { drawUntil = Math.max(drawUntil, performance.now() + ms); }; // light mode: ask for a few redraws
let busyCmds = 0, assetLoads = 0; // commands from Claude / FBX loads in progress: autosave waits for them

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
const setStatus = (s) => { $('#status').textContent = s; };
window.addEventListener('error', (e) => toast('Error: ' + e.message));
window.addEventListener('unhandledrejection', (e) => toast('Error: ' + (e.reason && e.reason.message || e.reason)));

/* ------------------------------------------------------------------ 3D scene */
const canvas = $('#c'), view = $('#view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: !MEM.low, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(MEM.pr);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15171b);
const lights = setupLighting(scene); // the same light rig the GitHub render uses
const grid = new THREE.GridHelper(40, 40, 0x4a505e, 0x2a2e38); scene.add(grid);
const root = new THREE.Group(); root.name = 'SceneRoot'; scene.add(root);
const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 10000); camera.position.set(4, 3, 6);
const orbit = new OrbitControls(camera, canvas); orbit.enableDamping = true;
const tc = new TransformControls(camera, canvas);
const tcHelper = tc.getHelper(); scene.add(tcHelper);
let dragging = false;
tc.addEventListener('dragging-changed', (e) => { dragging = e.value; orbit.enabled = !e.value; });
tc.addEventListener('objectChange', () => refreshFields());

function resize() {
  const r = view.getBoundingClientRect();
  if (!r.width || !r.height) return;
  renderer.setSize(r.width, r.height, false);
  camera.aspect = r.width / r.height; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view); resize();

function frameAll() {
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) return;
  const c = box.getCenter(new V3()), s = box.getSize(new V3());
  const d = Math.max(s.x, s.y, s.z, 0.001) * 1.7;
  camera.position.set(c.x + d * 0.55, c.y + d * 0.35, c.z + d);
  camera.near = d / 1000; camera.far = d * 200; camera.updateProjectionMatrix();
  orbit.target.copy(c); orbit.update();
  grid.scale.setScalar(Math.max(s.x, s.y, s.z) / 10); grid.position.y = box.min.y;
}

/* ------------------------------------------------------------------ registry */
let nodes = new Map();
const used = new Set();
const rest = new Map();     // node name -> rest TRS
const rigs = [];            // created armatures (for the export sidecar)
const rigJoints = new Map(); // object name -> {joints, at} so a saved project can rebuild the same rig
const helpers = [];         // skeleton line helpers
let selected = null;
const shells = new Map(); // object name -> {mesh}: the transparent collider shells (physics)
const colData = new Map(); // object name -> inflated shape data used by the simulation
let showCol = !MEM.low; { const sc = document.getElementById('showcol'); if (sc) sc.checked = showCol; } // colliders are drawn by default, except on low-memory phones

function uniq(base) { let k = base, i = 2; while (used.has(k)) k = `${base}_${i++}`; used.add(k); return k; }
function register(obj, saved) { // saved = node names from a scene recipe (same traversal order): reuse them so saved tracks still bind
  const list = []; obj.traverse((o) => list.push(o));
  const ok = Array.isArray(saved) && saved.length === list.length && saved.every((n) => !used.has(n)) && new Set(saved).size === saved.length;
  list.forEach((o, i) => { if (ok) { o.name = saved[i]; used.add(saved[i]); } else o.name = uniq(san(o.name || o.type)); });
  obj.userData.loadNames = list.map((o) => o.name); // kept in the saved scene so a rebuild (here or on the render machine) gets the same names
}
function indexNodes() { nodes = new Map(); root.traverse((o) => { if (o !== root) nodes.set(o.name, o); }); }
function snapshotRest() {
  root.traverse((o) => { if (o !== root && !rest.has(o.name)) rest.set(o.name, { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() }); });
}
function refresh() { indexNodes(); snapshotRest(); buildTree(); }
function find(n) { const o = nodes.get(n); if (!o) throw new Error(`No node named "${n}". Call get_hierarchy to see valid names.`); return o; }
function hasRig(o) { let r = false; o.traverse((c) => { if (c.isSkinnedMesh) r = true; }); return r; }
function restPose() {
  for (const [n, r] of rest) { const o = nodes.get(n); if (!o) continue; o.position.fromArray(r.p); o.quaternion.fromArray(r.q); o.scale.fromArray(r.s); o.visible = true; }
  root.updateMatrixWorld(true);
  linkedRestPose();
}

function clearScene() {
  releaseAll(); disposeAllShells(); perfPlans.clear();
  tc.detach(); selected = null;
  [...root.children].forEach((c) => root.remove(c));
  helpers.splice(0).forEach((h) => scene.remove(h));
  used.clear(); rest.clear(); rigs.length = 0; rigJoints.clear(); nodes = new Map(); lib.forEach((e) => { e.node = null; });
  Object.keys(clips).forEach((k) => delete clips[k]); activeClip = null; curTime = 0; playing = false;
}

/* ------------------------------------------------------------------ library: index the zip, load assets on demand */
let zipData = null;
let lib = [];              // FBX entries {path, cat, name, size, kind, node}
let texFiles = [];         // external texture files {path, cat, base}
const texCache = new Map();
const animSrc = new Map(); // path -> {clips: AnimationClip[], hipsRest: [x,y,z]}
const helperFor = new Map();
const CAT_ORDER = ['characters', 'props', 'bank_lobby', 'vault', 'street', 'vehicles', 'composed_scenes', 'animations'];
const IMG = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tga']);

// Where asset bytes come from: the zip held in memory, or a project folder on the device/PC.
let source = 'zip';
function indexZip(data) {
  const files = [];
  // returning false skips decompression, so this only reads the zip's file list
  unzipSync(data, { filter: (f) => { if (!f.name.endsWith('/') && !f.name.includes('__MACOSX')) files.push({ path: f.name, size: f.originalSize }); return false; } });
  return indexFiles(files);
}
// Saved animation files and project.json live in the project's animations/ folder; they are not assets.
const isProjectMeta = (p) => /^animations\/.+\.json$/i.test(p);
function indexFiles(allFiles) {
  const files = allFiles.filter((f) => !isProjectMeta(f.path));
  const split = files.map((f) => f.path.split('/'));
  const strip = split.length && split.every((p) => p.length > 1 && p[0] === split[0][0]) ? 1 : 0;
  lib = []; texFiles = [];
  files.forEach((f, i) => {
    const parts = split[i].slice(strip); const base = parts[parts.length - 1]; const ext = base.split('.').pop().toLowerCase();
    const cat = parts.length > 1 ? parts[0] : '(top level)';
    if (ext === 'fbx') lib.push({ path: f.path, rel: parts.join('/'), cat, name: stem(base), size: f.size, node: null, kind: cat === 'characters' ? 'character' : cat === 'animations' ? 'animation' : cat === 'composed_scenes' ? 'composed' : 'asset' });
    else if (IMG.has(ext) && cat !== 'previews' && parts.length > 1) texFiles.push({ path: f.path, rel: parts.join('/'), cat, base });
  });
  const rank = (c) => { const i = CAT_ORDER.indexOf(c); return i < 0 ? 99 : i; };
  lib.sort((a, b) => rank(a.cat) - rank(b.cat) || a.cat.localeCompare(b.cat) || a.name.localeCompare(b.name));
  return strip;
}
const extract = async (path) => {
  if (source === 'folder') {
    const r = await fetch('/project/' + path.split('/').map(encodeURIComponent).join('/'));
    if (!r.ok) throw new Error('Cannot read ' + path + ' from the project folder.');
    return new Uint8Array(await r.arrayBuffer());
  }
  return unzipSync(zipData, { filter: (f) => f.name === path })[path];
};

async function textureMap(e) {
  const map = {};
  for (const t of texFiles.filter((x) => x.cat === e.cat)) {
    if (!texCache.has(t.path)) texCache.set(t.path, source === 'folder' ? '/project/' + t.path.split('/').map(encodeURIComponent).join('/') + '#' + t.base : URL.createObjectURL(new Blob([await extract(t.path)])) + '#' + t.base); // folder files are read straight from disk, not held in memory
    map[t.base.toLowerCase()] = texCache.get(t.path);
  }
  return map;
}
/** Light mode: simplify heavy meshes and drop what only costs memory. Skinning and blend shapes keep working (see decimate.js). */
function lightenObject(obj) {
  const done = []; 
  obj.traverse((m) => {
    if (!m.isMesh || !m.geometry) return;
    const g = m.geometry; const pos = g.attributes.position; if (!pos || pos.isInterleavedBufferAttribute) return;
    if (g.morphAttributes && g.morphAttributes.normal) delete g.morphAttributes.normal; // only used for shading of blend shapes
    const tris = (g.index ? g.index.count : pos.count) / 3; if (tris <= MEM.maxTris) return;
    try {
      const uv = g.attributes.uv && !g.attributes.uv.isInterleavedBufferAttribute ? g.attributes.uv.array : null;
      const r = decimateMesh({ position: pos.array, uv: uv && g.attributes.uv.itemSize === 2 ? uv : null, index: g.index ? g.index.array : null, groups: g.groups, targetVerts: Math.round(MEM.maxTris / 2) });
      if (!r) return;
      for (const [k, a] of Object.entries(g.attributes)) { if (a.isInterleavedBufferAttribute) throw new Error('interleaved ' + k); }
      for (const [k, a] of Object.entries(g.attributes)) g.setAttribute(k, new THREE.BufferAttribute(gather(a.array, a.itemSize, r.vertexSource), a.itemSize, a.normalized));
      for (const [k, list] of Object.entries(g.morphAttributes || {})) g.morphAttributes[k] = list.map((a) => new THREE.BufferAttribute(gather(a.array, a.itemSize, r.vertexSource), a.itemSize, a.normalized));
      g.setIndex(new THREE.BufferAttribute(r.index, 1)); g.clearGroups(); if (r.groups.length > 1 || (g.groups && g.groups.length)) r.groups.forEach((x) => g.addGroup(x.start, x.count, x.materialIndex));
      g.computeBoundingBox(); g.computeBoundingSphere(); done.push(`${m.name || 'mesh'} ${Math.round(tris / 1000)}k→${Math.round(r.triangles / 1000)}k`);
    } catch (err) { log('light mode: kept ' + (m.name || 'mesh') + ' as is (' + err.message + ')'); }
  });
  if (done.length) log('light mode simplified: ' + done.join(', '));
}
/** Big textures are the main RAM cost of an FBX (a 4096x4096 map is 64 MB). Shrink them to the profile's limit before they reach the GPU. */
function shrinkTextures(obj) {
  const seen = new Set();
  obj.traverse((m) => {
    if (!m.isMesh) return;
    for (const mat of [].concat(m.material || [])) for (const k in mat) {
      const t = mat[k]; if (!t || !t.isTexture || seen.has(t)) continue; seen.add(t);
      const im = t.image; if (!im || !im.width || !(im instanceof HTMLImageElement || im instanceof HTMLCanvasElement || (typeof ImageBitmap !== 'undefined' && im instanceof ImageBitmap))) continue;
      const big = Math.max(im.width, im.height); if (big <= MEM.maxTex) continue;
      try {
        const k2 = MEM.maxTex / big; const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(im.width * k2)); c.height = Math.max(1, Math.round(im.height * k2));
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); t.image = c; t.needsUpdate = true;
      } catch { /* keep the original */ }
    }
  });
}
async function parseFbx(e) {
  const src = source === 'folder' ? '/project/' + e.path.split('/').map(encodeURIComponent).join('/') : await extract(e.path);
  const o = await parseFbxBytes(src, e.path.split('/').pop(), await textureMap(e)); shrinkTextures(o); if (MEM.light) lightenObject(o); return o;
}

function convertClip(ac, mapName) {
  const c = { name: ac.name, duration: ac.duration, fps: 30, loop: true, tracks: {} };
  const keyOf = { position: 'p', quaternion: 'q', scale: 's' };
  for (const t of ac.tracks) {
    const i = t.name.lastIndexOf('.'); const node = mapName(t.name.slice(0, i)); const k = keyOf[t.name.slice(i + 1)];
    if (!node || !k) continue;
    const w = k === 'q' ? 4 : 3; const tr = (c.tracks[node] ??= { p: [], q: [], s: [], v: [], m: {} });
    for (let j = 0; j < t.times.length; j++) tr[k].push([t.times[j], ...Array.from(t.values.slice(j * w, j * w + w))]);
  }
  return c;
}
function importEmbedded(obj, map) {
  const out = [];
  for (const ac of obj.animations || []) {
    const c = convertClip(ac, (n) => map.get(n));
    if (!Object.keys(c.tracks).length) continue;
    c.name = clips[ac.name] ? `${obj.name}_${ac.name}` : ac.name; clips[c.name] = c; out.push(c.name);
  }
  obj.animations = [];
  return out;
}

// FBX loads run one at a time (two parses at once would double the peak memory), and autosave waits for them.
let assetChain = Promise.resolve();
function addAsset(path, savedNames) {
  assetLoads++;
  const run = assetChain.then(() => addAssetNow(path, savedNames)).finally(() => { assetLoads--; kick(1500); });
  assetChain = run.catch(() => {});
  return run;
}
async function addAssetNow(path, savedNames) {
  const e = lib.find((x) => x.path === path); if (!e) throw new Error('Not in the library: ' + path);
  if (e.kind === 'animation') return loadAnimSource(e);
  if (e.node && nodes.has(e.node)) return { name: e.node, already_in_scene: true };
  const obj = await parseFbx(e);
  obj.name = e.name;
  const orig = []; obj.traverse((o) => orig.push([o.name, o]));
  register(obj, savedNames);
  const map = new Map(); orig.forEach(([n, o]) => { if (!map.has(n)) map.set(n, o.name); });
  obj.traverse((o) => { if (o.isMesh) o.frustumCulled = false; });
  const first = !root.children.length;
  if (e.kind === 'character') obj.position.x = -lib.filter((x) => x.kind === 'character' && x.node).length * 2.6; // line characters up along +X (user axes) so T-poses do not overlap
  root.add(obj); e.node = obj.name;
  const imported = importEmbedded(obj, map);
  refresh(); if (first) frameAll(); syncAnimUI();
  if (!MEM.low) { try { buildShell(obj); } catch (err) { log('collider failed for ' + obj.name + ': ' + err.message); } } // low-memory phones build colliders only when needed
  const morphs = []; obj.traverse((o) => { if (o.morphTargetDictionary && !morphs.length) morphs.push(...Object.keys(o.morphTargetDictionary)); });
  return { name: obj.name, kind: e.kind, rigged: hasRig(obj), embedded_clips: imported, morph_targets: morphs.length };
}

function removeAsset(name) {
  const o = find(name); if (o.parent !== root) throw new Error('Only top-level objects can be removed.');
  const drop = (obj) => {
    obj.traverse((n) => { used.delete(n.name); rest.delete(n.name); for (const c of Object.values(clips)) delete c.tracks[n.name]; if (n.geometry) n.geometry.dispose(); dropLinksOf(n.name); });
    root.remove(obj);
  };
  const ri = rigs.findIndex((r) => r.object === o.name);
  if (ri >= 0) {
    const r = rigs[ri]; const arm = nodes.get(r.armature); if (arm) drop(arm);
    const h = helperFor.get(r.armature); if (h) { scene.remove(h); helpers.splice(helpers.indexOf(h), 1); helperFor.delete(r.armature); }
    rigs.splice(ri, 1); rigJoints.delete(name);
  }
  drop(o); disposeShell(name); delete scn.physics[name]; dropPerf(name);
  const e = lib.find((x) => x.node === name); if (e) e.node = null;
  tc.detach(); selected = null; refresh(); syncAnimUI();
}

function resolveEntries(a) {
  const out = [];
  if (a.category) out.push(...lib.filter((e) => e.cat === a.category));
  for (const n of [...(a.names || []), ...(a.paths || [])]) {
    const k = String(n).toLowerCase();
    const e = lib.find((x) => x.path.toLowerCase() === k) || lib.find((x) => x.name.toLowerCase() === k);
    if (!e) throw new Error(`Not in the library: ${n}. Call list_library.`);
    out.push(e);
  }
  return [...new Set(out)];
}
async function addMany(entries, report) {
  const first = !root.children.length; const results = [];
  for (const [i, e] of entries.entries()) {
    if (report) setStatus(`Loading ${i + 1}/${entries.length}: ${e.name}`);
    try { results.push(await addAsset(e.path)); } catch (err) { results.push({ name: e.name, error: err.message }); }
    await sleep(MEM.gap); // let the UI and the garbage collector breathe between files
  }
  if (first) frameAll();
  setStatus(`${root.children.length} object${root.children.length === 1 ? '' : 's'} in scene`);
  buildLibrary();
  return results;
}

/* animation sources: rig-only FBX files whose clips we retarget onto our own armatures */
async function loadAnimSource(e) {
  if (!animSrc.has(e.path)) {
    const obj = await parseFbx(e); let hips = null; obj.traverse((o) => { if (o.name === 'Hips') hips = o; });
    animSrc.set(e.path, { clips: obj.animations || [], hipsRest: hips ? hips.position.toArray() : [0, 1, 0] });
  }
  const s = animSrc.get(e.path);
  return { source: e.name, clips: s.clips.map((c) => ({ name: c.name, duration: +c.duration.toFixed(3) })) };
}
async function findClipSource(clip, source) {
  const anims = lib.filter((x) => x.kind === 'animation');
  const norm = (n) => String(n || '').toLowerCase().replace(/\.fbx$/, '').replace(/^anim_/, '');
  const want = norm(clip);
  const named = anims.filter((x) => norm(x.name) === want || norm(String(x.path || '').split('/').pop()) === want);
  const cands = source
    ? anims.filter((x) => x.name.toLowerCase() === String(source).toLowerCase() || x.path === source)
    : [...named, ...anims.filter((x) => /allclips/i.test(x.name) && !named.includes(x))];
  for (const e of cands) {
    await loadAnimSource(e); const sc = animSrc.get(e.path);
    let ac = sc.clips.find((c) => c.name === clip) || sc.clips.find((c) => norm(c.name) === want);
    // a single-clip file named after the clip: its internal take may be called anything ("Take 001", "mixamo.com", ...)
    if (!ac && named.includes(e) && sc.clips.length) ac = sc.clips.slice().sort((a, b) => b.duration - a.duration)[0];
    if (ac) return { ac, s: sc };
  }
  throw new Error(`Clip "${clip}" not found. Call list_animations for the available clips.`);
}
async function listAnimations() {
  const anims = lib.filter((e) => e.kind === 'animation'); const all = anims.find((e) => /allclips/i.test(e.name));
  const clipsAll = all ? (await loadAnimSource(all)).clips : [];
  return { clips: clipsAll, single_file_clips: anims.filter((e) => e !== all).map((e) => e.name.replace(/^anim_/, '')), note: 'apply_clip retargets a clip by standard bone name onto a character rigged with auto_rig. Hips translation is scaled to the character.' };
}
async function applyClip(a) {
  const rig = rigs.find((r) => r.object === a.character || r.id === a.character);
  if (!rig) throw new Error(`"${a.character}" has no armature yet. Call auto_rig first.`);
  const { ac, s } = await findClipSource(a.clip, a.source);
  const std = new Map(rig.bones.map((b) => [b.standard, b.node]));
  const hipsName = std.get('Hips'); const tRest = rest.get(hipsName).p; const sRest = s.hipsRest;
  const ratio = sRest[1] ? tRest[1] / sRest[1] : 1;
  const conv = convertClip(ac, (n) => std.get(n));
  const name = san(a.as || a.clip);
  const c = clips[name] ?? (clips[name] = { name, duration: 0, fps: 30, loop: true, tracks: {} });
  // Chaining: start (seconds in the target clip), blend, mode merge|replace, speed, carry_position. Without start/mode/speed it is the old behaviour:
  // the clip's own times, replacing the animated bones' tracks from t=0.
  const chained = a.start != null || a.mode != null || a.speed != null || a.blend != null;
  const notes = [];
  let start = Number(a.start ?? 0); if (!(start >= 0)) { notes.push(`start ${a.start} is not valid, using 0`); start = 0; }
  let speed = Number(a.speed ?? 1); if (!(speed > 0)) { notes.push(`speed ${a.speed} is not valid, using 1`); speed = 1; } else if (speed < 0.1 || speed > 4) { speed = Math.min(4, Math.max(0.1, speed)); notes.push(`speed limited to ${speed}`); }
  let blend = Number(a.blend ?? 0.2); if (!(blend >= 0)) { notes.push(`blend ${a.blend} is not valid, using 0`); blend = 0; }
  if (blend > start && start > 0) { notes.push(`blend ${blend} is longer than start ${start}, using ${start}`); blend = start; }
  const mode = a.mode === 'replace' ? 'replace' : a.mode === 'merge' || a.start != null ? 'merge' : 'replace';
  const end = start + ac.duration / speed;
  let carried = false;
  for (const [node, tr] of Object.entries(conv.tracks)) {
    const isHips = node === hipsName;
    if (isHips && tr.p.length) { const f0 = tr.p[0]; tr.p = tr.p.map(([t, x, y, z]) => [t, tRest[0] + ((a.in_place ? f0[1] : x) - sRest[0]) * ratio, tRest[1] + (y - sRest[1]) * ratio, tRest[2] + ((a.in_place ? f0[3] : z) - sRest[2]) * ratio]); } // in_place: the object carries the travel, so the hips stay over the same spot
    if (!chained) { c.tracks[node] = { p: tr.p, q: tr.q, s: [], v: [], m: {} }; continue; }
    const old = c.tracks[node] && mode === 'merge' ? c.tracks[node] : null;
    const r = rest.get(node) || { p: [0, 0, 0], q: [0, 0, 0, 1], s: [1, 1, 1] };
    if (isHips && a.carry_position && tr.p.length) { // continue from where the hips are, not from the clip's own starting spot (X and Z only; height stays the clip's)
      const cur = old && old.p.length ? lerpKeys(old.p, start) : r.p; const f = tr.p[0];
      const dx = cur[0] - f[1], dz = cur[2] - f[3]; tr.p = tr.p.map(([t, x, y, z]) => [t, x + dx, y, z + dz]); carried = true;
    }
    const keep = old || { p: [], q: [], s: [], v: [], m: {} };
    c.tracks[node] = { p: tr.p.length ? mergeTrack(keep.p, tr.p, { start, speed, blend, end, rest: r.p }) : keep.p, q: tr.q.length ? mergeTrack(keep.q, tr.q, { start, speed, blend, end, isQuat: true, rest: r.q }) : keep.q, s: keep.s, v: keep.v, m: keep.m };
  }
  c.duration = Math.max(c.duration, chained ? end : ac.duration);
  activeClip = name; syncAnimUI(); seek(0, c);
  return { clip: name, character: rig.object, ...(chained ? { start: +start.toFixed(3), end: +end.toFixed(3), blend: +blend.toFixed(3), mode, speed, ...(carried ? { carry_position: true } : {}) } : {}), bones_animated: Object.keys(conv.tracks).length, duration: +c.duration.toFixed(3), loop: c.loop, ...(notes.length ? { notes } : {}) };
}
function characterOf(o) {
  while (o && o.parent && o.parent !== root) o = o.parent;
  const r = o && rigs.find((x) => x.object === o.name || x.armature === o.name); return r ? r.object : null;
}

/* library panel */
function buildLibrary() {
  const el = $('#lib'); el.textContent = '';
  if (!lib.length) { el.innerHTML = '<p class="empty">Open a zip to browse its assets.</p>'; return; }
  const q = $('#libq').value.trim().toLowerCase();
  for (const cat of [...new Set(lib.map((e) => e.cat))]) {
    const items = lib.filter((e) => e.cat === cat && (!q || e.name.toLowerCase().includes(q))); if (!items.length) continue;
    const d = document.createElement('details'); d.open = !!q || cat === 'characters';
    const sum = document.createElement('summary'); sum.className = 'libcat';
    const inScene = items.filter((e) => e.node).length;
    const t = document.createElement('span'); t.textContent = cat.replace(/_/g, ' '); sum.appendChild(t);
    const c = document.createElement('span'); c.className = 'tag'; c.textContent = (inScene ? inScene + ' / ' : '') + items.length; sum.appendChild(c);
    if (!['animations', 'composed_scenes'].includes(cat)) {
      const b = document.createElement('button'); b.textContent = 'Add all'; b.style.marginLeft = 'auto';
      b.onclick = (ev) => { ev.preventDefault(); runBusy(b, () => addMany(items.filter((e) => !e.node), true)); }; sum.appendChild(b);
    }
    d.appendChild(sum); items.forEach((e) => d.appendChild(libRow(e))); el.appendChild(d);
  }
}
function libRow(e) {
  const r = document.createElement('div'); r.className = 'item';
  const n = document.createElement('span'); n.className = 'nm'; n.textContent = e.name;
  const sz = document.createElement('span'); sz.className = 'sz'; sz.textContent = Math.round(e.size / 1024) + ' KB';
  r.append(n, sz);
  const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = () => runBusy(b, fn); r.appendChild(b); };
  if (e.kind === 'animation') btn('Clips', async () => showClips(e, await loadAnimSource(e)));
  else {
    if (e.kind === 'character' && e.node && nodes.has(e.node) && !hasRig(nodes.get(e.node))) btn('Rig', async () => { autoRig(e.node); toast(e.node + ' rigged. Check it in the Scene tab.'); });
    btn(e.node ? 'Remove' : 'Add', async () => { if (e.node) removeAsset(e.node); else await addAsset(e.path); });
  }
  return r;
}
function showClips(e, info) {
  const m = $('#libmsg'); m.textContent = '';
  const h = document.createElement('p'); h.className = 'hint'; h.textContent = `${e.name}: tap a clip to apply it to the selected rigged character.`; m.appendChild(h);
  const box = document.createElement('div'); box.className = 'chips';
  info.clips.forEach((c) => {
    const b = document.createElement('button'); b.textContent = c.name; b.title = c.duration + ' s';
    b.onclick = () => runBusy(b, async () => {
      const ch = selected && characterOf(selected); if (!ch) return toast('Select a rigged character in the Scene tab first.');
      const r = await applyClip({ character: ch, clip: c.name, source: e.name }); toast(`${r.clip} applied to ${ch}`);
    });
    box.appendChild(b);
  });
  m.appendChild(box);
}
async function runBusy(b, fn) {
  const t = b.textContent; b.disabled = true; b.textContent = '…';
  try { await fn(); } catch (err) { toast(err.message); } finally { b.disabled = false; b.textContent = t; buildLibrary(); }
}

async function openZip(file) {
  setStatus('Reading zip…');
  zipData = new Uint8Array(await file.arrayBuffer());
  source = 'zip'; closeProject();
  clearScene(); resetCamera(); texCache.clear(); animSrc.clear(); helperFor.clear(); audioFiles.clear(); syncAudioUI();
  const strip = indexZip(zipData);
  refresh(); buildLibrary(); syncAnimUI();
  setStatus(`${lib.length} FBX file${lib.length === 1 ? '' : 's'} indexed`);
  toast(lib.length ? 'Zip indexed. Add what you need from the Library tab.' : 'No .fbx files found in that zip.');
  await startProject(file.name, strip);
}

/* ------------------------------------------------------------------ scene tree */
function buildTree() {
  const el = $('#tree'); el.textContent = '';
  if (!root.children.length) { el.innerHTML = '<p class="empty">Open a zip of FBX files to see the scene here.</p>'; return; }
  root.children.forEach((c) => el.appendChild(treeNode(c, true)));
  markSelected();
}
function treeNode(o, top) {
  const kids = o.children.filter((c) => !c.isLight);
  const wrap = document.createElement(kids.length ? 'details' : 'div');
  if (!kids.length) wrap.className = 'leaf';
  const head = document.createElement(kids.length ? 'summary' : 'div');
  const lbl = document.createElement('div'); lbl.className = 'lbl'; lbl.dataset.n = o.name;
  const name = document.createElement('span'); name.textContent = o.name; lbl.appendChild(name);
  const tag = (t, cls = '') => { const s = document.createElement('span'); s.className = 'tag ' + cls; s.textContent = t; lbl.appendChild(s); };
  if (o.isBone) tag('bone'); else if (o.isSkinnedMesh) tag('skinned'); else if (o.isMesh) tag('mesh');
  if (top) hasRig(o) ? tag('rigged', 'good') : (hasMesh(o) ? tag('unrigged', 'warn') : 0);
  lbl.addEventListener('click', () => select(o));
  head.appendChild(lbl); wrap.appendChild(head);
  if (kids.length) { const inner = document.createElement('div'); kids.forEach((k) => inner.appendChild(treeNode(k, false))); wrap.appendChild(inner); }
  return wrap;
}
function hasMesh(o) { let r = false; o.traverse((c) => { if (c.isMesh) r = true; }); return r; }
function markSelected() {
  document.querySelectorAll('.lbl.sel').forEach((e) => e.classList.remove('sel'));
  if (selected) { const e = document.querySelector(`.lbl[data-n="${selected.name}"]`); if (e) e.classList.add('sel'); }
}
function select(o) {
  selected = o; tc.attach(o); markSelected(); refreshFields(); renderKeys();
  $('#selname').textContent = o.name;
}

// tap a mesh in the viewport to select it
const ray = new THREE.Raycaster(); let down = null;
canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
canvas.addEventListener('pointerup', (e) => {
  if (!down || dragging) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), dt = performance.now() - down.t; down = null;
  if (moved > 6 || dt > 350) return;
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = ray.intersectObject(root, true).find((h) => h.object.isMesh);
  if (hit) { select(hit.object); document.querySelector(`.lbl[data-n="${hit.object.name}"]`)?.scrollIntoView({ block: 'nearest' }); }
});

/* ------------------------------------------------------------------ transforms */
let space = 'local';

function setTransform(name, a) {
  const o = find(name); const sp = a.space || 'local';
  o.parent.updateWorldMatrix(true, false);
  const lk = scn.links.length ? activeLink(scn.links, name, poseClipTime()) : null;
  if (lk && sp === 'world' && (lk.inherit.p || lk.inherit.r || lk.inherit.s)) { setLinkedWorld(o, lk, a); return; }
  if (sp === 'local') {
    if (a.position) o.position.fromArray(a.position);
    if (a.quaternion) o.quaternion.fromArray(a.quaternion); else if (a.rotation) o.quaternion.setFromEuler(eul(a.rotation));
    if (a.scale) o.scale.fromArray(a.scale);
  } else {
    if (a.position) o.position.copy(o.parent.worldToLocal(new V3(...a.position)));
    if (a.quaternion || a.rotation) {
      const qw = a.quaternion ? new Q().fromArray(a.quaternion) : new Q().setFromEuler(eul(a.rotation));
      const pq = new Q(); o.parent.getWorldQuaternion(pq);
      o.quaternion.copy(pq.invert().multiply(qw));
    }
    if (a.scale) { const ps = new V3(); o.parent.getWorldScale(ps); o.scale.set(a.scale[0] / ps.x, a.scale[1] / ps.y, a.scale[2] / ps.z); }
  }
  o.updateMatrixWorld(true);
  relinkPose();
}
function readTransform(o, user = false) { // user: report in the user's axes (top-level objects locally, everything in world space)
  o.updateWorldMatrix(true, false);
  const wp = new V3(), wq = new Q(), ws = new V3(); o.matrixWorld.decompose(wp, wq, ws);
  const fmt = (p, q, sc, conv) => conv
    ? { position: rnd(uV(p.toArray())), rotation_deg: rnd(eulDeg(new Q().fromArray(uQ(q.toArray()))), 2), quaternion: rnd(uQ(q.toArray()), 5), scale: rnd(uS(sc.toArray())) }
    : { position: rnd(p.toArray()), rotation_deg: rnd(eulDeg(q), 2), quaternion: rnd(q.toArray(), 5), scale: rnd(sc.toArray()) };
  const top = o.parent === root && !relativeChild(o.name);
  const lk = scn.links.length ? activeLink(scn.links, o.name, poseClipTime()) : null;
  return { node: o.name, ...(user ? { axes: AXES_NOTE } : {}), ...(lk ? { parented_to: lk.parent, follow: lk.follow, note: 'local values are relative to the parent' } : {}), local: fmt(o.position, o.quaternion, o.scale, user && top), world: fmt(wp, wq, ws, user) };
}
// numeric fields
const fieldDefs = [['Position', 'p', 0.01], ['Rotation °', 'r', 1], ['Scale', 's', 0.01]];
fieldDefs.forEach(([label, key, step]) => {
  const g = document.createElement('div'); g.className = 'fieldgroup';
  g.innerHTML = `<span>${label}</span>` + [0, 1, 2].map((i) => `<input type="number" step="${step}" data-k="${key}" data-ax="${i}" aria-label="${label} ${'XYZ'[i]}">`).join('');
  $('#fields').appendChild(g);
});
const inputs = [...document.querySelectorAll('#fields input')];
function refreshFields() {
  if (!selected) { inputs.forEach((i) => { i.value = ''; }); return; }
  const t = readTransform(selected, true)[space];
  const vals = { p: t.position, r: t.rotation_deg, s: t.scale };
  inputs.forEach((i) => { if (document.activeElement !== i) i.value = vals[i.dataset.k][+i.dataset.ax]; });
}
inputs.forEach((i) => i.addEventListener('change', () => {
  if (!selected) return;
  const get = (k) => inputs.filter((x) => x.dataset.k === k).map((x) => parseFloat(x.value) || 0);
  setTransform(selected.name, engineArgs({ position: get('p'), rotation: get('r'), scale: get('s'), space }, selected.name));
  refreshFields();
}));
$('#modes').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  tc.setMode(b.dataset.mode);
  document.querySelectorAll('#modes button').forEach((x) => x.classList.toggle('on', x === b));
});
$('#spaces').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  space = b.dataset.space; tc.setSpace(space);
  document.querySelectorAll('#spaces button').forEach((x) => x.classList.toggle('on', x === b));
  refreshFields();
});
$('#resetnode').addEventListener('click', () => {
  if (!selected) return; const r = rest.get(selected.name); if (!r) return;
  selected.position.fromArray(r.p); selected.quaternion.fromArray(r.q); selected.scale.fromArray(r.s); refreshFields();
});

/* ------------------------------------------------------------------ hierarchy + mesh info (for Claude) */
function nodeInfo(o, depth, max) {
  const info = {
    name: o.name,
    type: o.isBone ? 'Bone' : o.isSkinnedMesh ? 'SkinnedMesh' : o.isMesh ? 'Mesh' : o.type,
    position: rnd((o.parent === root ? uV : (x) => x)(o.position.toArray()), 3), rotation_deg: rnd(o.parent === root ? eulDeg(new Q().fromArray(uQ(o.quaternion.toArray()))) : eulDeg(o.quaternion), 1), scale: rnd((o.parent === root ? uS : (x) => x)(o.scale.toArray()), 3),
  };
  if (o.userData && o.userData.std) info.standard_bone = o.userData.std;
  if (o.morphTargetDictionary) info.morph_targets = Object.keys(o.morphTargetDictionary);
  const lk = scn.links.filter((l) => l.child === o.name); if (lk.length) info.parent_links = lk.map(linkOut);
  const held = scn.links.filter((l) => l.parent === o.name).map((l) => l.child); if (held.length) info.holds = held;
  const kids = o.children.filter((c) => !c.isLight);
  if (kids.length) {
    if (depth >= max) info.children_hidden = kids.length;
    else info.children = kids.map((k) => nodeInfo(k, depth + 1, max));
  }
  return info;
}
function countNodes(o) { let n = 0; o.traverse(() => n++); return n; }

const ubox = (b) => ({ min: rnd([-b.max.x, b.min.z, b.min.y], 3), max: rnd([-b.min.x, b.max.z, b.max.y], 3) }); // a Box3 in engine axes -> user axes
function hierarchy(a = {}) {
  const list = a.object ? [find(a.object)] : root.children;
  const max = a.depth ?? 4;
  return {
    conventions: { axes: AXES_NOTE, up: '+Z', forward: '+Y', right: '+X', character_faces: '+Y (every object is added facing +Y)', rotation: 'Euler XYZ in degrees about the X, Y, Z axes above (yaw = about Z); child nodes and bones: local rotation relative to parent', units: 'scene units as imported (FBX files are often in centimetres)' },
    objects: list.map((o) => {
      const b = liveBox(o);
      const e = lib.find((x) => x.node === o.name);
      return { name: o.name, kind: /__Armature$/.test(o.name) ? 'armature' : e ? e.kind : 'object', rigged: hasRig(o), has_mesh: hasMesh(o), node_count: countNodes(o), world_bbox: ubox(b), ...(a.summary ? {} : { tree: nodeInfo(o, 0, max) }) };
    }),
    clips: clipSummary(),
  };
}

function meshInfo(name, slices = 24) {
  const obj = find(name); obj.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(obj), size = box.getSize(new V3());
  const rows = Array.from({ length: slices }, () => ({ minX: 1e9, maxX: -1e9, minZ: 1e9, maxZ: -1e9, n: 0 }));
  const v = new V3(); let verts = 0;
  obj.traverse((m) => {
    if (!m.isMesh) return;
    const pos = m.geometry.attributes.position; verts += pos.count;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
      const k = Math.max(0, Math.min(slices - 1, Math.floor(((v.y - box.min.y) / (size.y || 1)) * slices)));
      const r = rows[k]; r.minX = Math.min(r.minX, v.x); r.maxX = Math.max(r.maxX, v.x); r.minZ = Math.min(r.minZ, v.z); r.maxZ = Math.max(r.maxZ, v.z); r.n++;
    }
  });
  const dy = size.y / slices;
  return {
    object: name, vertices: verts, rigged: hasRig(obj),
    world_bbox: { ...ubox(box), size: rnd(uS(size.toArray()), 3) },
    note: 'Slices run bottom to top. The height_profile rows keep the engine axes (up = y, front = z, sideways = x); world_bbox uses the user axes (up = z, forward = y, sideways = x, with +x being the right). In a T-pose the widest rows are the arms.',
    height_profile: rows.map((r, i) => r.n ? { y0: +(box.min.y + i * dy).toFixed(3), y1: +(box.min.y + (i + 1) * dy).toFixed(3), minX: +r.minX.toFixed(3), maxX: +r.maxX.toFixed(3), minZ: +r.minZ.toFixed(3), maxZ: +r.maxZ.toFixed(3) } : { y0: +(box.min.y + i * dy).toFixed(3), y1: +(box.min.y + (i + 1) * dy).toFixed(3), empty: true }),
  };
}

/* ------------------------------------------------------------------ rigging */
function bodyVerts(obj) {
  obj.updateWorldMatrix(true, true); let best = null;
  obj.traverse((m) => {
    if (!m.isMesh || m.isSkinnedMesh) return;
    const score = (/_Body$/i.test(m.name) ? 1e9 : 0) + m.geometry.attributes.position.count;
    if (!best || score > best.score) best = { m, score };
  });
  if (!best) throw new Error(`"${obj.name}" has no unskinned mesh to measure.`);
  const pos = best.m.geometry.attributes.position, out = new Float32Array(pos.count * 3), v = new V3();
  for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i).applyMatrix4(best.m.matrixWorld); out[3 * i] = v.x; out[3 * i + 1] = v.y; out[3 * i + 2] = v.z; }
  return out;
}
function suggestRigFor(name) {
  const obj = find(name); const w = bodyVerts(obj);
  let lo = Infinity, hi = -Infinity; for (let i = 0; i < w.length; i += 3) { lo = Math.min(lo, w[i]); hi = Math.max(hi, w[i]); }
  const cx = (lo + hi) / 2; for (let i = 0; i < w.length; i += 3) w[i] -= cx; // the maths assumes a body centred on x = 0
  const { joints, measured } = suggestJoints(w);
  joints.forEach((j) => { j.position[0] = +(j.position[0] + cx).toFixed(4); if (j.tail) j.tail[0] = +(j.tail[0] + cx).toFixed(4); });
  return { object: name, convention: 'World coordinates. Pass joints to create_armature, or call auto_rig to do both.', measured, joints };
}
function autoRig(name) { const s = suggestRigFor(name); return { ...createArmature(name, s.joints), measured: s.measured }; }

function createArmature(objName, joints, saved) { // saved = {armature, bones:{std:nodeName}} from a scene recipe
  const obj = find(objName);
  if (!Array.isArray(joints) || joints.length < 2) throw new Error('Provide at least 2 joints.');
  const meshes = []; obj.traverse((m) => { if (m.isMesh && !m.isSkinnedMesh) meshes.push(m); });
  if (!meshes.length) throw new Error(hasRig(obj) ? `"${objName}" is already rigged.` : `"${objName}" has no meshes to skin.`);
  const id = san(objName); const claimed = [];
  const claim = (want, fallback) => { const n = want && !used.has(want) ? want : uniq(fallback); used.add(n); claimed.push(n); return n; };
  let res;
  try {
    res = buildArmature({ obj, root, joints, armatureName: claim(saved && saved.armature, `${id}__Armature`), boneName: (std) => claim(saved && saved.bones && saved.bones[std], `${id}__${std}`) });
  } catch (err) { claimed.forEach((n) => used.delete(n)); throw err; }
  const { armature, list, jw } = res;
  const byStd = new Map(list.map((r) => [r.std, r]));
  const h = new THREE.SkeletonHelper(armature); h.visible = $('#skel').checked; scene.add(h); helpers.push(h); helperFor.set(armature.name, h);
  rigJoints.set(objName, { joints: jw, at: { p: obj.position.toArray(), q: obj.quaternion.toArray(), s: obj.scale.toArray() } });
  rigs.push({ id, object: objName, armature: armature.name, bones: list.map((r) => ({ node: r.bone.name, standard: r.std, parent: r.parent ? byStd.get(r.parent).bone.name : null })) });
  refresh();
  if (!MEM.low || colData.has(obj.name)) { try { buildShell(obj); } catch (err) { log('collider failed for ' + obj.name + ': ' + err.message); } } // the collider now follows the bones
  return { armature: armature.name, bones: list.map((r) => r.bone.name), skinned_meshes: res.skinned, weighting: 'automatic, nearest bone segment (up to 4 influences per vertex); face morph targets kept' };
}
$('#skel').addEventListener('change', (e) => helpers.forEach((h) => { h.visible = e.target.checked; }));

/* ------------------------------------------------------------------ clips + keyframes */
const clips = {}; let activeClip = null; let curTime = 0; let playing = false;

function ensureClip(name, opts = {}) {
  if (!clips[name]) clips[name] = { name, duration: 2, fps: 30, loop: true, tracks: {} };
  const c = clips[name];
  if (opts.duration != null) c.duration = opts.duration;
  if (opts.fps != null) c.fps = opts.fps;
  if (opts.loop != null) c.loop = !!opts.loop;
  activeClip = name; syncAnimUI(); return c;
}
function getClip(name) {
  if (name) { if (!clips[name]) throw new Error(`No clip "${name}". Use set_clip to create it.`); return clips[name]; }
  return activeClip ? clips[activeClip] : ensureClip('Clip1');
}
function sample(c, t) {
  for (const [n, tr] of Object.entries(c.tracks)) {
    const o = nodes.get(n); if (!o) continue;
    if (tr.p.length) o.position.fromArray(lerpKeys(tr.p, t));
    if (tr.q.length) o.quaternion.fromArray(slerpKeys(tr.q, t));
    if (tr.s.length) o.scale.fromArray(lerpKeys(tr.s, t));
    if (tr.v && tr.v.length) o.visible = stepKey(tr.v, t) > 0.5;
    for (const [mn, arr] of Object.entries(tr.m || {})) { const i = o.morphTargetDictionary && o.morphTargetDictionary[mn]; if (i !== undefined && arr.length) o.morphTargetInfluences[i] = lerpKeys(arr, t)[0]; }
  }
  root.updateMatrixWorld(true);
  if (scn.links.length || ownedCount()) { // parent links are solved after the animation, in clip time (the renderer does the same)
    try { applyLinks(scn.links, nodeGet, t); } catch (err) { log('parent links: ' + err.message); }
    root.updateMatrixWorld(true);
  }
}
function recordKey(c, node, t, ch) {
  const o = find(node); const tr = (c.tracks[node] ??= { p: [], q: [], s: [], v: [], m: {} }); const r = rest.get(node);
  const cur = { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() };
  for (const k of ch) {
    if (t > 1e-4 && !tr[k].length && r) put(tr[k], [0, ...r[k]]);
    put(tr[k], [t, ...cur[k]]);
    if (tr.src && tr.src[k]) put(tr.src[k], [t, ...cur[k]]); // after a physics bake: your edit goes into the authored keys too
  }
  c.duration = Math.max(c.duration, t); syncAnimUI();
}
function seek(t, c = getClip()) { curTime = Math.max(0, t); sample(c, camView ? clipTime(curTime, c) : curTime); syncTime(); refreshFields(); }

const toThree = clipToThree;
function clipSummary() {
  return Object.values(clips).map((c) => ({
    name: c.name, duration: c.duration, fps: c.fps, loop: c.loop, active: c.name === activeClip,
    animated_nodes: Object.fromEntries(Object.entries(c.tracks).map(([n, t]) => [n, { position_keys: t.p.length, rotation_keys: t.q.length, scale_keys: t.s.length, visibility_keys: (t.v || []).length, morph_channels: Object.keys(t.m || {}).length }])),
  }));
}

// animate UI
function syncAnimUI() {
  const sel = $('#clip'); sel.textContent = '';
  Object.keys(clips).forEach((n) => { const o = document.createElement('option'); o.value = n; o.textContent = n; o.selected = n === activeClip; sel.appendChild(o); });
  const c = activeClip && clips[activeClip];
  if (c) { $('#dur').value = c.duration; $('#fps').value = c.fps; $('#loop').checked = c.loop; $('#time').max = camView && camKeys.length ? Math.max(c.duration, renderDuration()) : c.duration; }
  syncTime(); renderKeys();
}
function syncTime() { $('#time').value = curTime; $('#timeval').textContent = curTime.toFixed(2) + ' s'; const ct = $('#camtime'); if (ct) ct.value = curTime; try { updateSubPreview(); } catch { /* not ready yet */ } }
function renderKeys() {
  const el = $('#keys'); el.textContent = '';
  const c = activeClip && clips[activeClip]; if (!c || !selected || !c.tracks[selected.name]) return;
  const tr = c.tracks[selected.name]; const ts = [...new Set([...tr.p, ...tr.q, ...tr.s, ...(tr.v || []), ...Object.values(tr.m || {}).flat()].map((k) => +k[0].toFixed(3)))].sort((a, b) => a - b);
  ts.forEach((t) => { const b = document.createElement('button'); b.textContent = t.toFixed(2); b.onclick = () => seek(t); el.appendChild(b); });
}
$('#clip').addEventListener('change', (e) => { activeClip = e.target.value; syncAnimUI(); seek(0); });
$('#addclip').addEventListener('click', () => { const n = san($('#newclip').value.trim()); if (!n || n === 'node') return toast('Enter a clip name.'); $('#newclip').value = ''; ensureClip(n); });
['dur', 'fps'].forEach((id) => $('#' + id).addEventListener('change', () => { const c = getClip(); c.duration = Math.max(0.1, parseFloat($('#dur').value) || 2); c.fps = Math.max(1, parseInt($('#fps').value) || 30); syncAnimUI(); }));
$('#loop').addEventListener('change', (e) => { getClip().loop = e.target.checked; });
$('#time').addEventListener('input', (e) => { playing = false; updPlay(); seek(parseFloat(e.target.value)); });
function updPlay() { $('#play').textContent = playing ? 'Pause' : 'Play'; }
$('#play').addEventListener('click', () => { const c = getClip(); if (!playing && curTime >= (camView && camKeys.length ? renderDuration() : c.duration)) curTime = 0; playing = !playing; updPlay(); });
document.querySelectorAll('[data-key]').forEach((b) => b.addEventListener('click', () => {
  if (!selected) return toast('Select a node first.');
  const ch = b.dataset.key.split(''); recordKey(getClip(), selected.name, curTime, ch); toast(`Key set at ${curTime.toFixed(2)} s`);
}));
$('#delkey').addEventListener('click', () => {
  if (!selected) return; const c = getClip(); const tr = c.tracks[selected.name]; if (!tr) return;
  ['p', 'q', 's', 'v'].forEach((k) => { if (tr[k]) tr[k] = tr[k].filter((x) => Math.abs(x[0] - curTime) > 1e-3); }); renderKeys();
});

function recordMorph(c, node, name, t, v) {
  const tr = (c.tracks[node] ??= { p: [], q: [], s: [], v: [], m: {} }); tr.m ??= {};
  const arr = (tr.m[name] ??= []); if (t > 1e-4 && !arr.length) put(arr, [0, 0]); put(arr, [t, v]);
  c.duration = Math.max(c.duration, t); syncAnimUI();
}
function setMorph(a) {
  const o = find(a.node); const dict = o.morphTargetDictionary;
  if (!dict) throw new Error(`"${a.node}" has no face/morph targets. Use get_hierarchy: meshes with morph_targets list them.`);
  const c = a.time != null ? getClip(a.clip) : null; if (c) { activeClip = c.name; seek(a.time, c); }
  for (const [k, v] of Object.entries(a.weights || {})) {
    if (dict[k] === undefined) throw new Error(`Unknown morph "${k}". Available: ${Object.keys(dict).join(', ')}`);
    o.morphTargetInfluences[dict[k]] = v; if (c) recordMorph(c, a.node, k, a.time, v);
  }
  return Object.fromEntries(Object.entries(dict).filter(([, i]) => o.morphTargetInfluences[i] > 0.0005).map(([k, i]) => [k, +o.morphTargetInfluences[i].toFixed(3)]));
}

/* ------------------------------------------------------------------ screenshots */
// World bounding box of what is on screen NOW (see engine.js: three.js caches a skinned mesh's box in its load pose).
const liveBox = (obj) => liveBoxIn(root, obj);
function screenshot(a = {}) {
  if (a.view === 'camera') return cameraShot(a);
  const target = a.object ? find(a.object) : root;
  const box = liveBox(target); if (box.isEmpty()) throw new Error('Nothing to show.');
  const c = box.getCenter(new V3()), s = box.getSize(new V3());
  const cam = camera.clone(); const aspect = canvas.width / canvas.height; cam.aspect = aspect;
  const t = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
  const view = a.view || 'front';
  let dir = new V3(0, 0, 1), up = new V3(0, 1, 0), w = s.x, h = s.y, depth = s.z;
  if (view === 'back') dir.set(0, 0, -1);
  else if (view === 'side') { dir.set(1, 0, 0); w = s.z; depth = s.x; }
  else if (view === 'top') { dir.set(0, 1, 0); up.set(0, 0, -1); w = s.x; h = s.z; depth = s.y; }
  else if (view === 'persp') { dir.set(0.6, 0.35, 1).normalize(); w = h = Math.max(s.x, s.y, s.z); depth = w; }
  const d = Math.max(h / (2 * t), w / (2 * t * aspect)) * 1.2 + depth / 2;
  cam.position.copy(c).addScaledVector(dir, d); cam.up.copy(up); cam.near = d / 500; cam.far = d * 20; cam.lookAt(c); cam.updateProjectionMatrix();
  const keep = [tcHelper.visible, grid.visible]; tcHelper.visible = false; if (a.grid === false) grid.visible = false;
  renderer.render(scene, cam);
  const url = canvas.toDataURL('image/jpeg', 0.82);
  tcHelper.visible = keep[0]; grid.visible = keep[1];
  return { image: url.split(',')[1], mime: 'image/jpeg', view, width: canvas.width, height: canvas.height };
}

/* ------------------------------------------------------------------ export */
const b64 = (u8) => { let s = ''; const n = 0x8000; for (let i = 0; i < u8.length; i += n) s += String.fromCharCode.apply(null, u8.subarray(i, i + n)); return btoa(s); };
async function exportZip() {
  playing = false; updPlay();
  const active = Object.values(clips).filter((c) => Object.keys(c.tracks).length);
  if (!root.children.length) return toast('Nothing to export yet.');
  const t0 = curTime; restPose();
  const glb = await new GLTFExporter().parseAsync(root, { binary: true, animations: active.map(toThree) });
  const objects = root.children.map((o) => { const b = liveBox(o); return { name: o.name, rigged: hasRig(o), bbox: { min: rnd(b.min.toArray(), 3), max: rnd(b.max.toArray(), 3) } }; });
  const sidecar = {
    format: 'fbx-animator/1', exported_at: new Date().toISOString(),
    conventions: { up: '+Y', character_faces: '+Z', character_left: '+X', rotation: 'quaternion in glTF, Euler XYZ degrees in tool calls', bone_naming: '<CharacterId>__<StandardBone>' },
    objects, characters: rigs,
    clips: active.map((c) => ({ name: c.name, duration: c.duration, fps: c.fps, loop: c.loop, animated_nodes: Object.keys(c.tracks) })),
  };
  const zip = zipSync({ 'scene.glb': new Uint8Array(glb), 'scene.json': strToU8(JSON.stringify(sidecar, null, 2)) });
  if (window.Android && window.Android.saveFile) window.Android.saveFile('scene_export.zip', b64(zip));
  else { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([zip], { type: 'application/zip' })); a.download = 'scene_export.zip'; a.click(); }
  seek(t0);
  return { clips: active.length, bytes: zip.length };
}
$('#exportbtn').addEventListener('click', () => exportZip().then((r) => r && toast(`Exported ${r.clips} clip(s). Upload scene_export.zip to Claude.`)));

/* ------------------------------------------------------------------ project folder: scenes, animations, autosave */
// A project is a folder the user picks when a zip is opened. It holds the unpacked assets, an audio/ folder and an
// animations/ folder with one sub-folder per SCENE (one scene per scene of the script):
//   animations/project.json                 scene order, project-wide settings
//   animations/<Scene>/scene.json           objects (asset, saved node names, rig), camera, audio cues, settings
//   animations/<Scene>/<Object>.anim.json   the object's keyframes (position, rotation, scale, visibility, morphs)
// Everything saves automatically. Claude starts a scene with begin_scene, builds and animates it, then starts the next.
// Projects saved by older versions (animations/<Object>.anim.json, one global camera.json) still open as one scene.
const native = () => (window.Android && window.Android.writeProjectFile ? window.Android : null);
let proj = null; // {name, root, group (current scene), scenes:[names], last, written, loaded, trackOwner, restoring, timer, needsName}
const newPerf = () => ({ clip: null, chars: {}, camTimes: [], seq: 0, pending: false, collisions: true, report: null });
const newScn = () => ({ audio: [], physics: {}, world: {}, baked: false, stale: false, links: [], subs: [], perf: newPerf() }); // per-scene extras saved in scene.json
let scn = newScn();
const audioFiles = new Map(); // audio pack: file name -> {size, mem?: Uint8Array (when there is no project folder)}
const AUDIO_RE = /\.(wav|mp3|ogg|m4a|aac|flac|opus)$/i;

function closeProject() { if (proj && proj.timer) clearInterval(proj.timer); proj = null; setProjLabel(); }
function setProjLabel(extra) {
  const el = $('#projmsg'); if (!el) return;
  el.textContent = proj ? `Project folder: ${proj.root}${proj.group ? ' · scene: ' + proj.group : ''}${extra ? ' · ' + extra : ''}` : (native() ? 'No project folder. Open a zip or a folder to save your animations automatically.' : '');
}
window.__projectEvent = (ev) => {
  if (!ev) return;
  if (ev.type === 'progress') setStatus(`Copying to project folder… ${ev.done} files`);
  else if (ev.type === 'extracted') { setStatus(`${lib.length} FBX file${lib.length === 1 ? '' : 's'} · folder ready`); setProjLabel('zip copied (' + ev.files + ' files)'); }
  else if (ev.type === 'error') toast(ev.message);
  else if (ev.type === 'projectStarted') projectStarted(ev).catch((err) => toast('Could not start the project: ' + err.message));
  else if (ev.type === 'cancelled') { setProjLabel(); toast(ev.message || 'No folder chosen, so nothing is saved automatically. Open the zip again to pick one.'); }
  else if (ev.type === 'folderPicked') openFolder(ev).catch((err) => toast('Open folder failed: ' + err.message));
};
window.addEventListener('message', (e) => { if (e.data && e.data.__projectEvent) window.__projectEvent(e.data.__projectEvent); }); // desktop shell

function beginProject(r) {
  closeProject();
  proj = { name: r.name, root: r.root, group: null, scenes: [], last: new Map(), written: new Map(), loaded: new Map(), trackOwner: new Map(), restoring: true, metaSaved: false, timer: null, needsName: false };
  proj.timer = setInterval(() => { try { saveProject(); } catch (err) { log('save failed: ' + err.message); } }, 3000);
  setProjLabel();
}
async function startProject(zipName, strip) {
  const n = native(); if (!n || !n.startProject) return;
  let r; try { r = JSON.parse(n.startProject(zipName.replace(/\.zip$/i, ''), strip)); } catch (err) { return toast('Could not open the folder picker: ' + err.message); }
  if (!r.ok) { setProjLabel(); return toast(r.error || 'Could not open the folder picker.'); }
  if (r.pending) { setProjLabel('choose where to unpack the zip…'); toast('Choose the folder to unpack the zip into.'); }
}
// The user picked the folder (system file manager): the app continues from here.
async function projectStarted(ev) {
  if (source !== 'zip' || !zipData) return; // another zip or folder was opened in the meantime
  beginProject(ev);
  toast(ev.existed ? 'Project folder found. Restoring saved scenes…' : 'Folder ready. Unpacking the zip…');
  await openProjectScene();
}
async function openFolder(ev) {
  const n = native(); if (!n) return;
  setStatus('Reading folder…');
  const files = JSON.parse(n.listProject());
  source = 'folder'; zipData = null; closeProject();
  clearScene(); resetCamera(); texCache.clear(); animSrc.clear(); helperFor.clear();
  indexFiles(files);
  refresh(); buildLibrary(); syncAnimUI();
  setStatus(`${lib.length} FBX file${lib.length === 1 ? '' : 's'} in folder`);
  beginProject({ name: ev.name, root: ev.root });
  toast(lib.length ? 'Folder opened. Restoring saved scenes…' : 'No .fbx files found in that folder.');
  await openProjectScene();
}

const topOf = (o) => { while (o.parent && o.parent !== root) o = o.parent; return o; };
const hasTrackData = (tr) => tr.p.length || tr.q.length || tr.s.length || (tr.v && tr.v.length) || Object.keys(tr.m || {}).length;
function collectByObject() {
  const arm = new Map(rigs.map((r) => [r.armature, r.object])); const out = new Map();
  for (const c of Object.values(clips)) for (const [n, tr] of Object.entries(c.tracks)) {
    if (!hasTrackData(tr)) continue;
    const o = nodes.get(n); let owner = null;
    if (o) { const t = topOf(o); owner = arm.get(t.name) || t.name; } else owner = proj.trackOwner.get(n) || null; // keep tracks of objects that are not in the scene right now
    if (!owner) continue;
    const d = out.get(owner) || out.set(owner, new Map()).get(owner);
    const cc = d.get(c.name) || d.set(c.name, { name: c.name, duration: c.duration, fps: c.fps, loop: c.loop, tracks: {} }).get(c.name);
    cc.tracks[n] = tr;
  }
  return out;
}
const safeFolder = (s) => s.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
const cleanSceneName = (s) => safeFolder(String(s || '').trim()).replace(/[^A-Za-z0-9_-]/g, '_').replace(/^\.+|\.+$/g, '').slice(0, 40);
const sceneDir = (name = proj && proj.group) => (name ? 'animations/' + name : 'animations');
const sceneSettings = () => ({ background: rcfg.background, shadows: rcfg.shadows, ambient_intensity: rcfg.ambient_intensity, sun_intensity: rcfg.sun_intensity, sun_position: rcfg.sun_position, cull_offscreen: rcfg.cull_offscreen, clip: rcfg.clip, duration: rcfg.duration });

/** The objects of the current scene, as saved in scene.json (enough to rebuild the scene from the asset files). */
function sceneObjects() {
  const armNames = new Set(rigs.map((r) => r.armature)); const out = [];
  for (const o of root.children) {
    if (armNames.has(o.name) || !hasMesh(o)) continue;
    const e = lib.find((x) => x.node === o.name); if (!e) continue;
    const rj = rigJoints.get(o.name), rg = rigs.find((r) => r.object === o.name), rst = rest.get(o.name);
    out.push({
      name: o.name, asset: e.rel, cat: e.cat, kind: e.kind, loadNames: o.userData.loadNames || null,
      transform: rj ? rj.at : rst ? { p: rst.p, q: rst.q, s: rst.s } : { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() },
      rig: rj && rg ? { joints: rj.joints, armature: rg.armature, bones: Object.fromEntries(rg.bones.map((b) => [b.standard, b.node])) } : null,
      physics: scn.physics[o.name] || null,
    });
  }
  return out;
}
const audioEnd = () => scn.audio.reduce((m, c) => Math.max(m, cueEnd(c)), 0);
const cueEnd = (c) => (c.end != null ? c.end : c.start + (c.dur || 0));

function writeIf(rel, obj, strip = ['saved', 'updated']) {
  const n = native(); const text = JSON.stringify(obj);
  const key = JSON.stringify(obj, (k, v) => (strip.includes(k) ? undefined : v));
  if (proj.last.get(rel) === key) return false;
  const res = n.writeProjectFile(rel, text);
  if (res !== 'ok') { log('save failed: ' + res); toast('Could not save ' + rel + ': ' + res); return false; }
  proj.last.set(rel, key); return true;
}

function saveProject() {
  const n = native(); if (!n || !proj || proj.restoring) return;
  const stamp = new Date().toISOString();
  let wrote = 0;
  if (proj.group) {
    const scene = { format: 'fbx-animator-scene/1', name: proj.group, duration: +renderDuration().toFixed(3), settings: sceneSettings(), camera: camRaw, objects: sceneObjects(), audio: scn.audio, links: scn.links, subtitles: { cues: scn.subs }, physics: { world: scn.world, baked: scn.baked, stale: scn.stale }, performance: { clip: scn.perf.clip, camTimes: scn.perf.camTimes, seq: scn.perf.seq, collisions: scn.perf.collisions }, saved: stamp };
    if (writeIf(`${sceneDir()}/scene.json`, scene)) wrote++;
  } else {
    const camText = JSON.stringify({ format: 'fbx-animator-camera/1', settings: rcfg, keys: camRaw }); // older projects keep one global camera file
    if ((camRaw.length || proj.camLast) && camText !== proj.camLast && n.writeProjectFile('animations/camera.json', camText) === 'ok') proj.camLast = camText;
  }
  proj.perfFiles ??= new Map(); // per-character performance files: <scene>/<Character>.perf.json
  for (const [cn, C] of Object.entries(scn.perf.chars)) {
    const rel = `${sceneDir()}/${san(cn)}.perf.json`; const old = proj.perfFiles.get(cn);
    if (old && old !== rel) { n.deleteProjectFile(old); proj.last.delete(old); }
    if (C.blocks.length || Object.keys(C.custom).length) { if (writeIf(rel, perfFile(cn))) wrote++; proj.perfFiles.set(cn, rel); }
  }
  for (const [cn, rel] of [...proj.perfFiles]) if (!scn.perf.chars[cn] || !(scn.perf.chars[cn].blocks.length || Object.keys(scn.perf.chars[cn].custom).length)) { n.deleteProjectFile(rel); proj.last.delete(rel); proj.perfFiles.delete(cn); }
  const by = collectByObject();
  const names = [...by.keys()].sort();
  proj.needsName = names.length > 1 && !proj.group; // two or more animated objects but no scene yet: Claude must name the scene
  showNameBox();
  for (const name of names) {
    const rel = `${sceneDir()}/${san(name)}.anim.json`;
    const prev = proj.loaded.get(name); const rj = rigJoints.get(name); const rst = rest.get(name);
    const core = { format: 'fbx-animator-anim/1', object: name, transform: rj ? rj.at : rst ? rst : prev ? prev.transform : null, rig: rj ? rj.joints : prev ? prev.rig || null : null, clips: [...by.get(name).values()] };
    if (!writeIf(rel, { ...core, saved: stamp })) continue;
    wrote++;
    for (const [old, obj] of [...proj.written]) if (obj === name && old !== rel) { if (n.deleteProjectFile(old)) proj.written.delete(old); } // renamed scene: drop the old copy
    proj.written.set(rel, name);
  }
  // an object whose tracks were all cleared no longer has a file
  for (const [rel, obj] of [...proj.written]) if (!by.has(obj) && !proj.loaded.has(obj) && n.deleteProjectFile(rel)) proj.written.delete(rel);
  const meta = { format: 'fbx-animator-project/2', name: proj.name, group: proj.group, scenes: proj.scenes, settings: { width: rcfg.width, height: rcfg.height, fps: rcfg.fps }, subtitle_style: projExtra.subStyle, promo: projExtra.promo, updated: stamp };
  if (writeIf('animations/project.json', meta)) wrote++;
  if (wrote) { setProjLabel('saved ' + new Date().toLocaleTimeString()); syncScenesUI(); }
}
let saveTimer = 0;
const saveSoon = () => {
  clearTimeout(saveTimer);
  const attempt = () => { // never save while Claude's commands, an FBX load or a scene restore are running
    if (busyCmds > 0 || assetLoads > 0 || (proj && proj.restoring)) { saveTimer = setTimeout(attempt, 1500); return; }
    if (scn.perf && scn.perf.pending) { queuePerfFlush(); return; } // apply the planned actions first so the saved keys are the real ones
    try { saveProject(); } catch (err) { log('save failed: ' + err.message); }
  };
  saveTimer = setTimeout(attempt, MEM.saveMs);
};
const markDirty = () => { if (scn.baked) scn.stale = true; saveSoon(); }; // an edit after a physics bake means the bake is out of date

/* ---- scene name / scenes ---- */
function needsSceneName() {
  if (!proj || proj.restoring || proj.group) return false;
  try { return collectByObject().size > 1; } catch { return false; }
}
// Names (or renames) the current scene. A project that has no scene yet puts its current work into this one.
function setSceneName(raw) {
  if (!proj) throw new Error('No project folder is open. Open a zip (and pick a folder) or use Open folder first.');
  const name = cleanSceneName(raw); if (!name) throw new Error('Give the scene a short name, for example Bank_Heist_Lobby.');
  if (name === proj.group) return name;
  if (proj.scenes.includes(name)) throw new Error(`There is already a scene called "${name}".`);
  const n = native(); const old = proj.group;
  if (old) { n.deleteProjectFile(`animations/${old}/scene.json`); proj.scenes = proj.scenes.map((s) => (s === old ? name : s)); proj.last.delete(`animations/${old}/scene.json`); }
  else proj.scenes.push(name);
  proj.group = name; proj.needsName = false; proj.last.clear();
  saveProject(); showNameBox(); setProjLabel();
  return name;
}
function showNameBox() {
  const box = $('#namebox'); if (!box) return;
  const show = !!(proj && proj.needsName);
  if (box.hidden === show) box.hidden = !show;
}
$('#namebtn') && $('#namebtn').addEventListener('click', () => {
  const inp = $('#nameinp');
  try { const nm = setSceneName(inp.value); inp.value = ''; toast('Scene: ' + nm); } catch (err) { toast(err.message); }
});

// Empty the viewport and the per-scene state. Project-wide settings (size, fps) stay.
function resetSceneContents() {
  const keep = { width: rcfg.width, height: rcfg.height, fps: rcfg.fps };
  clearScene(); camRaw = []; camKeys = []; rcfg = cleanSettings(keep, RENDER_DEFAULTS); camView = false;
  const cb = $('#camview'); if (cb) cb.checked = false;
  scn = newScn(); camBackground(); lightsFor(); buildLibrary(); refresh(); syncAnimUI(); syncCamUI();
}
function requireProject() {
  if (!proj || !native()) throw new Error('Scenes are saved in a project folder: open a zip (and pick a folder) or use Open folder first.');
  if (proj.restoring) throw new Error('The project is still loading. Try again in a moment.');
}
function beginScene(raw) {
  requireProject();
  const name = cleanSceneName(raw); if (!name) throw new Error('Give the scene a short name, for example Lobby_Heist (letters, digits, _ or -).');
  if (proj.scenes.includes(name)) throw new Error(`Scene "${name}" already exists. Use open_scene to continue it.`);
  if (!proj.group && (root.children.length || Object.keys(clips).length)) throw new Error('The current work is not in a scene yet. Call name_scene to name it first, then begin_scene for the next one.');
  saveProject();
  resetSceneContents();
  proj.group = name; proj.scenes.push(name); proj.needsName = false;
  proj.last.clear(); proj.written.clear(); proj.loaded.clear(); proj.trackOwner.clear();
  saveProject(); showNameBox(); setProjLabel();
  return { scene: name, order: proj.scenes.indexOf(name) + 1, note: 'Empty scene. add_assets, animate, set the camera; it saves automatically. Call begin_scene again for the next scene of the script.' };
}
async function openScene(raw) {
  requireProject();
  const name = cleanSceneName(raw); if (!proj.scenes.includes(name)) throw new Error(`No scene "${name}". Call list_scenes.`);
  if (name === proj.group) return { scene: name, already_open: true };
  saveProject(); resetSceneContents();
  proj.group = name; proj.last.clear(); proj.written.clear(); proj.loaded.clear(); proj.trackOwner.clear(); proj.restoring = true;
  await restoreScene(name);
  return { scene: name, objects: root.children.filter((o) => !/__Armature$/.test(o.name)).map((o) => o.name), duration: renderDuration() };
}
function readJson(rel) { const n = native(); try { const t = n.readProjectFile(rel); return t ? JSON.parse(t) : null; } catch { return null; } }
function sceneInfo(name) {
  if (name === proj.group) return { name, current: true, objects: sceneObjects().length, duration: +renderDuration().toFixed(2), camera_keys: camKeys.length, audio_cues: scn.audio.length, subtitles: scn.subs.length, parent_links: scn.links.length, physics_baked: scn.baked, physics_stale: scn.stale };
  const sj = readJson(`animations/${name}/scene.json`);
  return sj ? { name, objects: (sj.objects || []).length, duration: sj.duration, camera_keys: (sj.camera || []).length, audio_cues: (sj.audio || []).length, subtitles: ((sj.subtitles && sj.subtitles.cues) || []).length, parent_links: (sj.links || []).length, physics_baked: !!(sj.physics && sj.physics.baked), physics_stale: !!(sj.physics && sj.physics.stale) } : { name, missing: true };
}
function listScenes() {
  requireProject();
  const list = proj.scenes.map((s, i) => ({ order: i + 1, ...sceneInfo(s) }));
  const total = list.reduce((a, s) => a + (s.duration || 0), 0);
  return { project: proj.name, current: proj.group, scenes: list, total_seconds: +total.toFixed(2), frames_at_fps: Math.round(total * rcfg.fps), render: { width: rcfg.width, height: rcfg.height, fps: rcfg.fps } };
}
function deleteScene(raw) {
  requireProject();
  const name = cleanSceneName(raw); if (!proj.scenes.includes(name)) throw new Error(`No scene "${name}".`);
  const n = native(); const files = JSON.parse(n.listProject()).map((f) => f.path).filter((p) => p.startsWith(`animations/${name}/`) && p.endsWith('.json'));
  files.forEach((f) => n.deleteProjectFile(f));
  proj.scenes = proj.scenes.filter((s) => s !== name);
  if (proj.group === name) { resetSceneContents(); proj.group = null; proj.last.clear(); proj.written.clear(); proj.loaded.clear(); proj.trackOwner.clear(); }
  saveProject(); setProjLabel();
  return { deleted: name, removed_files: files.length, scenes: proj.scenes };
}
function reorderScenes(order) {
  requireProject();
  const names = (order || []).map(cleanSceneName);
  if (names.length !== proj.scenes.length || !names.every((x) => proj.scenes.includes(x)) || new Set(names).size !== names.length) throw new Error('order must list every existing scene exactly once: ' + proj.scenes.join(', '));
  proj.scenes = names; saveProject(); return { scenes: proj.scenes };
}

/* ---- opening a project: scenes found in the folder ---- */
async function openProjectScene() {
  const n = native(); if (!n || !proj) return;
  const p = proj;
  let files = []; try { files = JSON.parse(n.listProject()); } catch {}
  const meta = readJson('animations/project.json') || {};
  const found = files.map((f) => f.path.match(/^animations\/([^/]+)\/scene\.json$/)).filter(Boolean).map((m) => m[1]);
  p.scenes = [...(meta.scenes || []).filter((s) => found.includes(s)), ...found.filter((s) => !(meta.scenes || []).includes(s))];
  if (meta.settings) rcfg = cleanSettings(meta.settings, rcfg);
  projExtra = { subStyle: meta.subtitle_style && typeof meta.subtitle_style === 'object' ? meta.subtitle_style : {}, promo: cleanPromo(meta.promo) };
  indexAudio(files); syncPromoUI();
  if (p.scenes.length) {
    const first = p.scenes.includes(meta.group) ? meta.group : p.scenes[0];
    p.group = first;
    await restoreScene(first);
  } else { // an older project (no scene.json): its saved animations open as one scene, named by Claude later
    const legacy = files.some((f) => /^animations\/.+\.anim\.json$/i.test(f.path));
    p.group = legacy && meta.group ? meta.group : null;
    if (p.group && !p.scenes.includes(p.group)) p.scenes.push(p.group);
    await restoreScene(p.group);
  }
}

async function restoreScene(name) {
  const n = native(); if (!n || !proj) return;
  const p = proj; p.restoring = true;
  try {
    let files = []; try { files = JSON.parse(n.listProject()); } catch {}
    const dir = sceneDir(name);
    const sj = name ? readJson(`${dir}/scene.json`) : null;
    if (sj) {
      rcfg = cleanSettings({ ...(sj.settings || {}), width: rcfg.width, height: rcfg.height, fps: rcfg.fps }, RENDER_DEFAULTS);
      camRaw = Array.isArray(sj.camera) ? sj.camera : []; camKeys = camRaw.length ? normalizeKeys(camRaw) : [];
      scn = { ...newScn(), audio: Array.isArray(sj.audio) ? sj.audio : [], links: cleanLinks(sj.links), subs: cleanSubs(sj.subtitles && sj.subtitles.cues), physics: {}, world: (sj.physics && sj.physics.world) || {}, baked: !!(sj.physics && sj.physics.baked), stale: !!(sj.physics && sj.physics.stale) };
      if (sj.performance) { scn.perf.clip = sj.performance.clip || null; scn.perf.camTimes = Array.isArray(sj.performance.camTimes) ? sj.performance.camTimes : []; scn.perf.seq = +sj.performance.seq || 0; scn.perf.collisions = sj.performance.collisions !== false; }
      lightsFor();
    } else if (!name) {
      const d = readJson('animations/camera.json');
      if (d && d.format === 'fbx-animator-camera/1' && Array.isArray(d.keys)) { rcfg = cleanSettings(d.settings || {}); camRaw = d.keys; camKeys = normalizeKeys(camRaw); p.camLast = JSON.stringify(d); lightsFor(); }
    }
    const best = new Map(); const re = new RegExp('^' + dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[^/]+\\.anim\\.json$', 'i');
    for (const f of files) {
      if (!re.test(f.path)) continue;
      const d = readJson(f.path);
      if (!d || d.format !== 'fbx-animator-anim/1' || !d.object || !Array.isArray(d.clips)) continue;
      p.written.set(f.path, d.object);
      const cur = best.get(d.object); if (!cur || (d.saved || '') > (cur.saved || '')) best.set(d.object, d);
    }
    const order = []; // objects in the saved order first, then any that only have animation files
    for (const o of (sj && sj.objects) || []) order.push([o.name, o]);
    for (const k of best.keys()) if (!order.some(([x]) => x === k)) order.push([k, null]);
    const notes = []; let i = 0;
    for (const [oname, rec] of order) {
      setStatus(`Restoring ${++i}/${order.length}: ${oname}`);
      const d = best.get(oname) || null;
      if (d) {
        p.loaded.set(oname, d);
        for (const c of d.clips) for (const node of Object.keys(c.tracks)) p.trackOwner.set(node, oname);
        for (const c of d.clips) {
          const cl = (clips[c.name] ??= { name: c.name, duration: c.duration, fps: c.fps, loop: c.loop, tracks: {} });
          cl.duration = Math.max(cl.duration, c.duration); Object.assign(cl.tracks, c.tracks);
        }
      }
      try {
        let o = nodes.get(oname);
        if (!o) {
          const e = (rec && lib.find((x) => x.rel === rec.asset && x.kind !== 'animation')) || lib.find((x) => x.name === oname && x.kind !== 'animation');
          if (!e) { notes.push(`${oname} is not in this library`); continue; }
          await addAsset(e.path, rec && rec.loadNames); o = find(e.node || oname);
        }
        const tf = (rec && rec.transform) || (d && d.transform);
        if (tf) { o.position.fromArray(tf.p); o.quaternion.fromArray(tf.q); o.scale.fromArray(tf.s); rest.set(o.name, { p: tf.p, q: tf.q, s: tf.s }); o.updateMatrixWorld(true); }
        const rig = rec && rec.rig;
        if (rig && Array.isArray(rig.joints) && rig.joints.length && !hasRig(o)) createArmature(o.name, rig.joints, rig);
        else if (d && Array.isArray(d.rig) && d.rig.length && !hasRig(o)) createArmature(o.name, d.rig);
        if (rec && rec.physics) { scn.physics[o.name] = rec.physics; if (rec.physics.collider === false || rec.physics.margin != null) { try { buildShell(o); } catch { /* shell is optional */ } } }
      } catch (err) { notes.push(`${oname}: ${err.message}`); }
      await sleep(MEM.gap + 20);
    }
    const perfRe = new RegExp('^' + dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[^/]+\\.perf\\.json$', 'i'); proj.perfFiles = new Map();
    for (const f of files) if (perfRe.test(f.path)) { const d = readJson(f.path); if (d && nodes.has(d.character) && loadPerfFile(d)) proj.perfFiles.set(d.character, f.path); }
    activeClip = (sj && sj.settings && sj.settings.clip && clips[sj.settings.clip] ? sj.settings.clip : null) || Object.keys(clips)[0] || null;
    syncAnimUI(); refresh(); if (activeClip) seek(0); else root.updateMatrixWorld(true);
    if (order.length || name) toast(notes.length ? 'Restored with problems: ' + notes.join('; ') : name ? `Scene "${name}" opened (${order.length} object${order.length === 1 ? '' : 's'}).` : `Restored ${order.length} animated object${order.length === 1 ? '' : 's'}.`);
  } finally {
    syncCamUI(); p.restoring = false; setProjLabel(); syncScenesUI();
    setStatus(`${lib.length} FBX file${lib.length === 1 ? '' : 's'} · ${Object.keys(clips).length} clip${Object.keys(clips).length === 1 ? '' : 's'}`);
  }
}

/* ---- audio pack ---- */
function indexAudio(files) {
  audioFiles.clear();
  for (const f of files) { const m = f.path.match(/^audio\/([^/]+)$/); if (m && AUDIO_RE.test(m[1])) audioFiles.set(m[1], { size: f.size }); }
  syncAudioUI();
}
async function openAudioZip(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  const found = unzipSync(data, { filter: (f) => !f.name.endsWith('/') && !f.name.includes('__MACOSX') && AUDIO_RE.test(f.name) });
  const n = native(); let saved = 0, skipped = 0;
  for (const [path, bytes] of Object.entries(found)) {
    const base = san(path.split('/').pop().replace(AUDIO_RE, '')) + '.' + path.split('.').pop().toLowerCase();
    if (n && proj && n.writeProjectBinary) {
      if (bytes.length > 80 * 1048576) { skipped++; continue; }
      const res = n.writeProjectBinary('audio/' + base, b64(bytes)); if (res !== 'ok') { toast('Could not save ' + base + ': ' + res); skipped++; continue; }
      audioFiles.set(base, { size: bytes.length });
    } else audioFiles.set(base, { size: bytes.length, mem: bytes });
    saved++;
  }
  syncAudioUI();
  toast(saved ? `${saved} audio file${saved === 1 ? '' : 's'} added${skipped ? `, ${skipped} skipped` : ''}${n && proj ? '' : ' (kept in memory: open a project folder to keep them)'}.` : 'No audio files found in that zip.');
}
async function audioBytes(base) {
  const a = audioFiles.get(base); if (!a) throw new Error(`No audio file "${base}". Call list_audio.`);
  if (a.mem) return a.mem;
  const r = await fetch('/project/audio/' + encodeURIComponent(base)); if (!r.ok) throw new Error('Cannot read audio/' + base);
  return new Uint8Array(await r.arrayBuffer());
}
const audioDur = new Map();
async function audioDuration(base) {
  if (audioDur.has(base)) return audioDur.get(base);
  const url = URL.createObjectURL(new Blob([await audioBytes(base)]));
  const d = await new Promise((res) => {
    const a = new Audio(); const t = setTimeout(() => res(null), 4000);
    a.preload = 'metadata'; a.onloadedmetadata = () => { clearTimeout(t); res(Number.isFinite(a.duration) ? +a.duration.toFixed(3) : null); }; a.onerror = () => { clearTimeout(t); res(null); }; a.src = url;
  });
  URL.revokeObjectURL(url); audioDur.set(base, d); return d;
}
function findAudio(name) {
  const k = String(name).toLowerCase().replace(/^audio\//, '');
  const all = [...audioFiles.keys()];
  const hit = all.find((x) => x.toLowerCase() === k) || all.find((x) => x.toLowerCase().replace(AUDIO_RE, '') === k.replace(AUDIO_RE, ''));
  if (!hit) throw new Error(`No audio file "${name}". Call list_audio (the audio pack must be opened first).`);
  return hit;
}
async function listAudio(a = {}) {
  const q = (a.search || '').toLowerCase(); const out = [];
  for (const [name, f] of audioFiles) if (!q || name.toLowerCase().includes(q)) out.push({ name, size_kb: Math.round(f.size / 1024), duration: a.probe === false ? undefined : await audioDuration(name).catch(() => null) });
  return { total: audioFiles.size, files: out.slice(0, a.limit || 300) };
}
async function setAudio(a) {
  const file = findAudio(a.file); const dur = await audioDuration(file).catch(() => null);
  const start = Math.max(0, +a.start || 0);
  const cue = { file, start, volume: a.volume == null ? 1 : Math.min(4, Math.max(0, +a.volume)), fade_in: Math.max(0, +a.fade_in || 0), fade_out: Math.max(0, +a.fade_out || 0), loop: !!a.loop, end: a.end == null ? null : +a.end, dur: dur || 0, label: a.label || undefined };
  if (cue.end != null && !(cue.end > start)) throw new Error('end must be later than start.');
  if (cue.loop && cue.end == null) throw new Error('A looping cue needs an end time (seconds on this scene\'s timeline).');
  scn.audio = scn.audio.filter((c) => !(c.file === file && Math.abs(c.start - start) < 1e-3)); scn.audio.push(cue); scn.audio.sort((x, y) => x.start - y.start);
  syncCamUI(); saveSoon();
  return { cue, scene_length: +renderDuration().toFixed(2), note: dur ? undefined : 'Could not read this file\'s length; give end explicitly if the scene should cover it.' };
}

/* ------------------------------------------------------------------ camera director + render package */
// Claude directs the camera (a track of keys, see camtrack.js). The app is the render engine: it previews the shot,
// takes camera-view screenshots, and packs only what the camera sees (scene.glb + render.json) for a headless run of the
// same three.js engine on GitHub Actions (render/render.mjs), which draws every frame and encodes the mp4 with ffmpeg.
let camRaw = [];                          // camera keys as given (time, position, look_at ...)
let camKeys = [];                         // the same, normalised
let rcfg = { ...RENDER_DEFAULTS };        // render settings
let camView = false;                      // viewport shows the camera's frame instead of the free orbit view
const dirCam = new THREE.PerspectiveCamera(50, 16 / 9, 0.05, 20000);
const resolveNode = makeResolver(root, (n) => nodes.get(n));
const renderClip = () => (rcfg.clip && clips[rcfg.clip]) || (activeClip && clips[activeClip]) || null;
const renderDuration = () => renderLength(camKeys, (renderClip() || {}).duration, rcfg.duration, audioEnd());
const camBackground = () => scene.background.set(camView ? rcfg.background : 0x15171b);
const lightsFor = () => applyLighting(lights, rcfg);

function poseAtTime(t) { // pose the animation and the camera at timeline time t
  const c = renderClip(); if (c) sample(c, clipTime(t, c)); else root.updateMatrixWorld(true);
  applyTrack(dirCam, camKeys, t, resolveNode, rcfg.width / rcfg.height);
}
function setCamera(raw) { // validate first, then commit
  const keys = normalizeKeys(raw); camRaw = raw.map((k) => ({ ...k })); camKeys = keys; syncCamUI(); saveSoon();
}
function resetCamera() { camRaw = []; camKeys = []; scn = newScn(); rcfg = { ...RENDER_DEFAULTS }; camView = false; const cb = $('#camview'); if (cb) cb.checked = false; camBackground(); lightsFor(); syncCamUI(); }
const mergeRaw = (a, b) => { const m = new Map(a.map((k) => [+k.time, k])); b.forEach((k) => m.set(+k.time, k)); return [...m.values()].sort((x, y) => x.time - y.time); };

// viewport: draw the camera's frame, letterboxed to the render aspect
function drawFrame() {
  if (!(camView && camKeys.length)) { renderer.render(scene, camera); return; }
  const W = view.clientWidth, H = view.clientHeight, ar = rcfg.width / rcfg.height;
  let w = W, h = W / ar; if (h > H) { h = H; w = H * ar; }
  const x = (W - w) / 2, y = (H - h) / 2;
  const hide = [tcHelper, grid, ...helpers]; const keep = hide.map((o) => o.visible); hide.forEach((o) => { o.visible = false; });
  camBackground();
  renderer.setScissorTest(false); renderer.setViewport(0, 0, W, H); renderer.setClearColor(0x000000, 1); renderer.clear();
  renderer.setViewport(x, y, w, h); renderer.setScissor(x, y, w, h); renderer.setScissorTest(true);
  applyTrack(dirCam, camKeys, curTime, resolveNode, ar); fitLens(dirCam, new THREE.Box3().setFromObject(root));
  renderer.render(scene, dirCam);
  renderer.setScissorTest(false); renderer.setViewport(0, 0, W, H);
  hide.forEach((o, i) => { o.visible = keep[i]; });
}

// what the camera sees through the shot, as an image Claude can check (shadows only appear in the final render)
function cameraShot(a) {
  if (!camKeys.length) throw new Error('There is no camera track yet. Call camera_set_keys or camera_orbit first.');
  const t = a.time != null ? Math.max(0, +a.time) : curTime; const keepT = curTime;
  const w = Math.min(rcfg.width, 960), h = Math.max(2, Math.round((w * rcfg.height) / rcfg.width / 2) * 2);
  poseAtTime(t);
  const hide = [tcHelper, grid, ...helpers]; const keep = hide.map((o) => o.visible); hide.forEach((o) => { o.visible = false; });
  const bg = scene.background.getHex(); scene.background.set(rcfg.background);
  const pr = renderer.getPixelRatio(); renderer.setPixelRatio(1); renderer.setSize(w, h, false);
  let url;
  try {
    fitLens(dirCam, new THREE.Box3().setFromObject(root)); renderer.render(scene, dirCam);
    const cue = scn.subs.length ? activeCue(scn.subs, t) : null;
    if (cue) { const o = document.createElement('canvas'); o.width = canvas.width; o.height = canvas.height; const x = o.getContext('2d'); x.drawImage(canvas, 0, 0); drawCue(x, cue, projExtra.subStyle, o.width, o.height); url = o.toDataURL('image/jpeg', 0.85); }
    else url = canvas.toDataURL('image/jpeg', 0.85);
  }
  finally {
    renderer.setPixelRatio(pr); resize(); scene.background.set(bg); hide.forEach((o, i) => { o.visible = keep[i]; });
    const c = renderClip(); curTime = keepT; if (c) sample(c, clipTime(keepT, c)); syncTime();
  }
  return { image: url.split(',')[1], mime: 'image/jpeg', view: 'camera', width: w, height: h, time: t, duration: renderDuration(), note: 'Shadows are drawn only in the final render.' + (scn.subs.length ? ' Subtitles are shown as they will be burned in.' : '') };
}

/* ---- render package: every saved scene of the project ---- */
// One zip for the render machine: manifest.json, the engine files of THIS app (so the render uses the very same code),
// a recipe per scene (assets used, saved rig, keyframes incl. visibility and physics results, camera), the FBX assets and
// textures those scenes use, and the audio files used by the cues. Only what the scenes use is packed.
const ENGINE_FILES = ['parenting.js', 'subtitles.js', 'renderer/promo.mjs', 'camtrack.js', 'engine.js', 'rigmath.js', 'scenebuild.js', 'clipmath.js', 'renderer/render.html', 'renderer/render.js', 'renderer/render.mjs', 'renderer/plan.mjs', 'renderer/mux.mjs', 'renderer/status.mjs', 'renderer/package.json'];
const sceneOff = new Set(); // scenes unticked in the Scenes tab are left out of the render
const urlBytes = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`Cannot read ${u} (${r.status})`); return new Uint8Array(await r.arrayBuffer()); };

async function buildProjectPackage(opt = {}, step = () => {}) {
  requireProject(); saveProject();
  const wanted = opt.scenes && opt.scenes.length ? opt.scenes.map(cleanSceneName) : proj.scenes.filter((s) => !sceneOff.has(s));
  if (!wanted.length) throw new Error('There are no scenes to render. Tick at least one scene in the Scenes tab.');
  const unknown = wanted.filter((s) => !proj.scenes.includes(s)); if (unknown.length) throw new Error('Unknown scene(s): ' + unknown.join(', '));
  const fps = rcfg.fps; const ordered = proj.scenes.filter((s) => wanted.includes(s));
  const projFiles = JSON.parse(native().listProject()); const problems = [], notes = [];
  const files = {}; const scenesOut = []; const subsOut = []; const audio = []; const assetRels = new Set(); const cats = new Set(); let start = 0;
  for (const [i, name] of ordered.entries()) {
    const dir = `animations/${name}`; const sj = readJson(`${dir}/scene.json`); const before = problems.length;
    if (!sj) { problems.push(`${name}: no saved data`); continue; }
    if (!(sj.objects || []).length) problems.push(`${name}: no objects`);
    if (!(sj.camera || []).length) problems.push(`${name}: no camera keys`);
    if (sj.physics && sj.physics.stale) problems.push(`${name}: physics is out of date (open the scene and call simulate_physics)`);
    if (!(sj.duration > 0.04)) problems.push(`${name}: zero length`);
    if (problems.length > before) continue;
    const merged = { name: null, duration: 0, fps: 30, loop: false, tracks: {} }; const seen = new Map();
    for (const f of projFiles.filter((x) => x.path.startsWith(dir + '/') && x.path.endsWith('.anim.json'))) {
      const d = readJson(f.path); if (!d || !Array.isArray(d.clips)) continue;
      for (const c of d.clips) (seen.get(c.name) || seen.set(c.name, []).get(c.name)).push(c);
    }
    const clipName = (sj.settings && sj.settings.clip && seen.has(sj.settings.clip) ? sj.settings.clip : null) || [...seen.keys()][0] || null;
    if (clipName) {
      merged.name = clipName;
      for (const c of seen.get(clipName)) { for (const [tn, tr] of Object.entries(c.tracks)) { const { src, ...rest2 } = tr; merged.tracks[tn] = rest2; } merged.duration = Math.max(merged.duration, c.duration); merged.fps = c.fps; merged.loop = c.loop; }
      const other = [...seen.keys()].filter((k) => k !== clipName); if (other.length) notes.push(`${name}: clip(s) ${other.join(', ')} are not rendered (only "${clipName}" plays; set_render_settings clip chooses it)`);
    }
    const frames = Math.max(1, Math.round(sj.duration * fps)); const id = `${String(i + 1).padStart(3, '0')}_${name}`;
    const recipe = { format: 'fbx-animator-scene/1', id, name, duration: sj.duration, settings: sj.settings || {}, objects: (sj.objects || []).map(({ physics, ...o }) => o), clip: clipName ? merged : null, camera: normalizeKeys(sj.camera), links: cleanLinks(sj.links) };
    files[`scenes/${id}/scene.json`] = strToU8(JSON.stringify(recipe));
    for (const o of sj.objects) { assetRels.add(o.asset); cats.add(o.cat); }
    for (const c of sj.audio || []) audio.push({ file: 'audio/' + c.file, start: +(start / fps + c.start).toFixed(4), volume: c.volume, fade_in: c.fade_in, fade_out: c.fade_out, end: c.end == null ? null : +(start / fps + c.end).toFixed(4), loop: !!c.loop });
    { const end = (start + frames) / fps; for (const c of shiftCues(cleanSubs(sj.subtitles && sj.subtitles.cues), start / fps)) if (c.start < end) subsOut.push({ ...c, end: Math.min(c.end, +end.toFixed(3)) }); }
    scenesOut.push({ id, name, path: `scenes/${id}/scene.json`, duration: sj.duration, frames, start_frame: start, shadows: !(sj.settings && sj.settings.shadows === false) });
    start += frames;
  }
  if (problems.length) throw new Error('Cannot render yet: ' + problems.join('; ') + '.');
  step('Packing assets…');
  const textures = [];
  for (const rel of assetRels) {
    const e = lib.find((x) => x.rel === rel); if (!e) throw new Error(`Asset ${rel} is not in the library any more.`);
    files['assets/' + rel] = [await extract(e.path), { level: 1 }];
  }
  for (const t of texFiles.filter((x) => cats.has(x.cat))) { files['assets/' + t.rel] = [await extract(t.path), { level: 0 }]; textures.push({ path: 'assets/' + t.rel, cat: t.cat, base: t.base }); }
  for (const f of new Set(audio.map((a) => a.file))) { step('Packing audio…'); files[f] = [await audioBytes(f.slice(6)), { level: 0 }]; }
  const promo = await packPromo(files, notes);
  step('Packing engine…');
  for (const f of ENGINE_FILES) files['engine/' + f] = await urlBytes('./' + f);
  const manifest = {
    format: 'fbx-animator-render/2', created: new Date().toISOString(), project: proj.name, job: opt.job || '', three_version: '0.170.0',
    settings: { width: rcfg.width, height: rcfg.height, fps, background: rcfg.background, shadows: scenesOut.every((s) => s.shadows), ambient_intensity: rcfg.ambient_intensity, sun_intensity: rcfg.sun_intensity, sun_position: rcfg.sun_position },
    scenes: scenesOut, total_frames: start, audio, textures,
    ...(subsOut.length ? { subtitles: { cues: subsOut, style: normalizeStyle(projExtra.subStyle) } } : {}),
    ...(promo ? { promo } : {}),
  };
  files['manifest.json'] = strToU8(JSON.stringify(manifest));
  step('Compressing…'); await sleep(20);
  const zip = zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v])));
  return { zip, manifest, notes };
}

/* ---- sending the render: GitHub Actions or Kaggle (through the relay) ---- */
const ghConfig = () => { try { return JSON.parse(localStorage.getItem('gh') || '{}'); } catch { return {}; } };
let backend = (() => { try { return localStorage.getItem('backend') === 'kaggle' ? 'kaggle' : 'github'; } catch { return 'github'; } })();
let job = null; // {id, backend, phase: packaging|uploading|dispatched|queued|rendering|joining|done|failed, ...}
const ACTIVE = ['packaging', 'uploading', 'dispatched', 'queued', 'planning', 'rendering', 'joining'];
const jobBusy = () => job && ['packaging', 'uploading'].includes(job.phase);
async function gh(path, opt = {}) {
  const { repo, token } = ghConfig();
  const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
  let r;
  try { r = await fetch(url, { ...opt, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opt.headers || {}) } }); }
  catch (e) { throw new Error(`Could not reach GitHub (${e.message}). Check the connection; "Save package" and the manual steps in the README work if this keeps happening.`); }
  if (r.status === 204) return null;
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const hint = r.status === 401 ? ' The token is wrong or expired.' : r.status === 403 ? ' The token lacks permission (needs Contents and Actions: read and write on this repository).' : r.status === 404 ? ` Not found: check the repository name "${repo}", and that .github/workflows/render-video.yml exists on its default branch.` : '';
    throw new Error(`GitHub said ${r.status}: ${body.message || 'error'}.${hint}`);
  }
  return body;
}
const relayHttp = () => $('#url').value.trim().replace(/\/+$/, '').replace(/^ws/i, 'http');
async function relayApi(path, opt = {}) {
  const base = relayHttp(); if (!base) throw new Error('Enter the relay address in the Link tab first.');
  let r; try { r = await fetch(base + path, { ...opt, headers: { Authorization: 'Bearer ' + $('#token').value.trim(), ...(opt.headers || {}) } }); } catch (e) { throw new Error('Cannot reach the relay: ' + e.message); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || `Relay said ${r.status}`);
  return j;
}
function putWithProgress(url, blob, onProgress, type = 'application/zip') {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); x.open('PUT', url); x.setRequestHeader('Content-Type', type);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(new Error(`Upload to the bucket failed (${x.status}). If this is a CORS error, see docs/relay-storage.md.`)));
    x.onerror = () => reject(new Error('Upload to the bucket failed (network or CORS). See docs/relay-storage.md.')); x.send(blob);
  });
}
function setJob(patch) { job = { ...job, ...patch }; syncCamUI(); }

async function startRender(o = {}) {
  if (jobBusy()) throw new Error(`A render is still being sent (${job.phase}).`);
  requireProject();
  const be = o.backend === 'kaggle' || o.backend === 'github' ? o.backend : backend;
  if (be === 'github') { const { repo, token } = ghConfig(); if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !token) throw new Error('Enter the GitHub repository (owner/name) and a token in the Scenes tab first.'); }
  else { const st = await relayApi('/api/status'); if (!st.kaggle || !st.kaggle.configured) throw new Error('The relay has no Kaggle credentials (KAGGLE_USERNAME / KAGGLE_KEY). See docs/relay-storage.md.'); if (!st.r2 || !st.r2.configured) throw new Error('The relay has no R2 bucket configured. See docs/relay-storage.md.'); }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
  const id = `${stamp}-${san(o.name || proj.name || 'video').slice(0, 40)}`;
  job = { id, backend: be, phase: 'packaging', started: new Date().toISOString() }; syncCamUI();
  (async () => {
    try {
      playing = false; updPlay();
      const { zip, manifest, notes } = await buildProjectPackage({ scenes: o.scenes, job: id }, (m) => setJob({ detail: m }));
      const mb = +(zip.length / 1048576).toFixed(1);
      setJob({ phase: 'uploading', package_mb: mb, frames: manifest.total_frames, scenes: manifest.scenes.length, notes, detail: '' });
      if (be === 'github') {
        const { repo } = ghConfig();
        // Preferred: send the package through the Cloudflare bucket (reliable, shows progress, no GitHub upload server involved).
        let viaBucket = false; try { const st = await relayApi('/api/status'); viaBucket = !!(st.r2 && st.r2.configured); } catch { /* relay not connected: use the release asset */ }
        if (viaBucket) {
          const up = await relayApi('/api/jobs/upload-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
          await putWithProgress(up.put_url, new Blob([zip], { type: 'application/zip' }), (f) => setJob({ detail: `uploading ${(f * 100).toFixed(0)}%` }));
          const pu = await relayApi('/api/jobs/package-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
          const info = await gh(`/repos/${repo}`);
          await gh(`/repos/${repo}/actions/workflows/render-video.yml/dispatches`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref: info.default_branch, inputs: { job: id, release_id: '0', package_url: pu.url } }) });
          setJob({ phase: 'dispatched', detail: '', actions_url: `https://github.com/${repo}/actions/workflows/render-video.yml` });
          toast('Render sent to GitHub Actions.'); pollJob(); return;
        }
        const rel = await gh(`/repos/${repo}/releases`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tag_name: `render-${id}`, name: `Render ${id}`, draft: true, body: 'Created by FBX Animator. The finished video is attached here when the workflow ends.' }) });
        await gh(rel.upload_url.replace(/\{.*$/, '') + '?name=render_package.zip', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Blob([zip], { type: 'application/zip' }) });
        const info = await gh(`/repos/${repo}`);
        await gh(`/repos/${repo}/actions/workflows/render-video.yml/dispatches`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref: info.default_branch, inputs: { job: id, release_id: String(rel.id) } }) });
        setJob({ phase: 'dispatched', release_id: rel.id, release_url: rel.html_url, actions_url: `https://github.com/${repo}/actions/workflows/render-video.yml` });
        toast('Render sent to GitHub Actions.');
      } else {
        const up = await relayApi('/api/jobs/upload-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
        await putWithProgress(up.put_url, new Blob([zip], { type: 'application/zip' }), (f) => setJob({ detail: `uploading ${(f * 100).toFixed(0)}%` }));
        const k = await relayApi('/api/jobs/kaggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
        setJob({ phase: 'queued', kaggle_url: k.url, detail: '' });
        toast('Render sent to Kaggle.');
      }
      pollJob();
    } catch (err) { setJob({ phase: 'failed', error: err.message }); toast(err.message); }
  })();
  return { started: true, job: id, backend: be, note: 'Packing every saved scene and uploading in the background. Call render_status to follow it; the finished video appears in the Videos tab.' };
}
async function renderStatus() {
  if (!job) return { phase: 'idle', note: 'No render has been started since the app opened.' };
  if (ACTIVE.includes(job.phase) && !['packaging', 'uploading'].includes(job.phase)) {
    const patch = {};
    if (job.backend === 'github') {
      try {
        const { repo } = ghConfig();
        const runs = await gh(`/repos/${repo}/actions/workflows/render-video.yml/runs?event=workflow_dispatch&per_page=20`);
        const run = (runs.workflow_runs || []).find((r) => (r.display_title || r.name) === `Render ${job.id}`);
        if (run) { patch.run_url = run.html_url; if (run.status === 'in_progress' && job.phase !== 'done') patch.phase = 'rendering'; if (run.status === 'completed') { patch.phase = run.conclusion === 'success' ? 'done' : 'failed'; if (run.conclusion !== 'success') patch.error = `The workflow ended with "${run.conclusion}". Open run_url for the log.`; } }
      } catch (err) { patch.poll_error = err.message; }
    }
    try { // the render machines report progress to the bucket; the relay reads it
      const j = (await relayApi('/api/jobs')).jobs.find((x) => x.id === job.id);
      if (j) { patch.remote = { phase: j.phase, message: j.message, chunks_done: j.chunks_done, chunks_total: j.chunks_total }; if (job.backend === 'kaggle' || !patch.phase) { if (['planning', 'rendering', 'joining', 'uploading', 'queued'].includes(j.phase)) patch.phase = j.phase; else if (j.phase === 'done' || j.phase === 'failed') patch.phase = j.phase; } if (j.phase === 'failed') patch.error = j.message || 'The render failed.'; if (j.phase === 'done') patch.video_key = j.video_key; }
    } catch { /* relay not connected: GitHub status alone is fine */ }
    if (job.backend === 'github' && patch.phase === 'done' && job.release_id) {
      try { const rel = await gh(`/repos/${ghConfig().repo}/releases/${job.release_id}`); const v = (rel.assets || []).find((x) => x.name.endsWith('.mp4')); if (v) patch.video = { name: v.name, size_mb: +(v.size / 1048576).toFixed(1) }; } catch {}
    }
    if (Object.keys(patch).length) setJob(patch);
    if (patch.phase === 'done' || patch.phase === 'failed') refreshVideos().catch(() => {});
  }
  return { ...job };
}
let pollTimer = 0;
function pollJob() { clearTimeout(pollTimer); if (job && ACTIVE.includes(job.phase)) pollTimer = setTimeout(() => renderStatus().finally(pollJob), 15000); }

/* ---- Scenes tab ---- */
function syncScenesUI() {
  const el = $('#scenelist'); if (!el) return; el.textContent = '';
  if (!proj) { el.innerHTML = '<p class="empty">Open a zip or a folder to work in scenes.</p>'; return; }
  if (!proj.scenes.length) { el.innerHTML = '<p class="empty">No scenes yet. Ask Claude to begin_scene, or type a name below.</p>'; }
  proj.scenes.forEach((name, i) => {
    const info = sceneInfo(name); const r = document.createElement('div'); r.className = 'item scene' + (info.current ? ' cur' : '');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !sceneOff.has(name); cb.title = 'Include in the render'; cb.onchange = () => { cb.checked ? sceneOff.delete(name) : sceneOff.add(name); };
    const n = document.createElement('span'); n.className = 'nm';
    n.textContent = `${i + 1}. ${name}`;
    const meta = document.createElement('span'); meta.className = 'sz';
    meta.textContent = info.missing ? 'no data' : `${info.objects} obj · ${(info.duration || 0).toFixed(1)} s · ${info.camera_keys} cam${info.audio_cues ? ' · ' + info.audio_cues + ' audio' : ''}${info.physics_stale ? ' · physics stale' : ''}`;
    r.append(cb, n, meta);
    const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = () => runBusy(b, fn).then(syncScenesUI); r.appendChild(b); };
    if (!info.current) btn('Open', async () => { await openScene(name); });
    btn('Delete', async () => { if (confirm(`Delete scene "${name}" and its animation files?`)) deleteScene(name); });
    el.appendChild(r);
  });
  const total = proj.scenes.filter((s) => !sceneOff.has(s)).reduce((a, s) => a + (sceneInfo(s).duration || 0), 0);
  const sum = $('#scenesum'); if (sum) sum.textContent = proj.scenes.length ? `${proj.scenes.length} scene${proj.scenes.length === 1 ? '' : 's'}; ticked: ${(total / 60).toFixed(1)} min, ${Math.round(total * rcfg.fps)} frames at ${rcfg.width}×${rcfg.height}, ${rcfg.fps} fps.` : '';
}
function syncAudioUI() { const e = $('#audiosum'); if (e) e.textContent = audioFiles.size ? `Audio pack: ${audioFiles.size} file${audioFiles.size === 1 ? '' : 's'}.` : 'No audio pack opened.'; }

/* ---- Camera tab + render status ---- */
function syncCamUI() {
  const set = (id, v) => { const e = $(id); if (e && document.activeElement !== e) e.value = v; };
  set('#rw', rcfg.width); set('#rh', rcfg.height); set('#rfps', rcfg.fps); set('#rdur', rcfg.duration || '');
  const dur = renderDuration();
  const sum = $('#camsum'); if (!sum) return;
  sum.textContent = camKeys.length ? `${camKeys.length} camera key${camKeys.length === 1 ? '' : 's'} · ${dur.toFixed(1)} s · ${rcfg.width}×${rcfg.height} at ${rcfg.fps} fps` : 'No camera track yet. Ask Claude to set the shots.';
  const ct = $('#camtime'); ct.max = dur || 1; ct.value = curTime;
  const el = $('#camkeys'); el.textContent = '';
  camKeys.forEach((k) => { const b = document.createElement('button'); b.textContent = k.t.toFixed(1) + (k.cut ? ' cut' : ''); b.onclick = () => { playing = false; updPlay(); seek(k.t); }; el.appendChild(b); });
  const js = $('#jobmsg'); if (!js) return;
  const rm = job && job.remote && job.remote.chunks_total ? ` · ${job.remote.chunks_done || 0}/${job.remote.chunks_total} parts` : '';
  js.textContent = !job ? '' : job.phase === 'failed' ? `Render failed: ${job.error}` : `Render ${job.id} (${job.backend}): ${job.phase}${job.detail ? ' ' + job.detail : ''}${job.package_mb ? ` · package ${job.package_mb} MB` : ''}${rm}${job.phase === 'done' ? ' · open the Videos tab' : ''}`;
  const jl = $('#joblink'); const href = job && (job.backend === 'kaggle' ? job.kaggle_url : job.run_url || job.actions_url); jl.hidden = !href; if (href) { jl.href = href; jl.textContent = job.backend === 'kaggle' ? 'Open the Kaggle notebook' : 'Open the run on GitHub'; }
}

/* ---- Videos tab: the bucket, through the relay ---- */
async function refreshVideos() {
  const list = $('#vidlist'); if (!list) return;
  const msg = $('#vidmsg');
  try {
    const [v, j] = await Promise.all([relayApi('/api/videos'), relayApi('/api/jobs').catch(() => ({ jobs: [] }))]);
    msg.textContent = v.videos.length ? '' : 'No videos in the bucket. Finished renders appear here and are deleted after 2 days.';
    list.textContent = '';
    for (const x of v.videos) {
      const r = document.createElement('div'); r.className = 'item vid';
      const left = Math.max(0, (new Date(x.expires_at) - Date.now()) / 3600000);
      const n = document.createElement('span'); n.className = 'nm'; n.textContent = x.name;
      const m = document.createElement('span'); m.className = 'sz'; m.textContent = `${(x.size / 1048576).toFixed(1)} MB · deleted in ${left >= 1 ? Math.round(left) + ' h' : '<1 h'}`;
      r.append(n, m);
      const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = () => runBusy(b, fn).then(refreshVideos).catch(() => {}); r.appendChild(b); };
      btn('Download', async () => { const u = await relayApi('/api/videos/url?key=' + encodeURIComponent(x.key)); if (window.Android && window.Android.downloadFile) { window.Android.downloadFile(u.url, u.filename); toast('Downloading to your Downloads folder…'); } else window.open(u.url, '_blank', 'noopener'); });
      btn('Play', async () => { const u = await relayApi('/api/videos/url?inline=1&key=' + encodeURIComponent(x.key)); if (window.Android && window.Android.openUrl) window.Android.openUrl(u.url); else window.open(u.url, '_blank', 'noopener'); });
      btn('Delete', async () => { if (confirm(`Delete ${x.name} from the bucket?`)) await relayApi('/api/videos?key=' + encodeURIComponent(x.key), { method: 'DELETE' }); });
      list.appendChild(r);
    }
    const jobs = $('#vidjobs'); jobs.textContent = '';
    for (const x of j.jobs.filter((q) => ACTIVE.includes(q.phase) || q.phase === 'failed').slice(0, 6)) {
      const p = document.createElement('p'); p.className = 'hint'; p.textContent = `${x.id} (${x.backend}): ${x.phase}${x.chunks_total ? ` ${x.chunks_done || 0}/${x.chunks_total} parts` : ''}${x.message ? ' · ' + x.message : ''}`; jobs.appendChild(p);
    }
  } catch (err) { list.textContent = ''; msg.textContent = err.message; }
}

$('#joblink').addEventListener('click', (e) => { e.preventDefault(); const u = e.currentTarget.href; if (window.Android && window.Android.openUrl) window.Android.openUrl(u); else window.open(u, '_blank', 'noopener'); });
$('#camview').addEventListener('change', (e) => {
  if (e.target.checked && !camKeys.length) { e.target.checked = false; return toast('There is no camera track yet.'); }
  camView = e.target.checked; camBackground();
  if (camView) { const c = renderClip(); if (c) { activeClip = c.name; syncAnimUI(); } lightsFor(); }
  seek(curTime);
});
$('#camtime').addEventListener('input', (e) => { playing = false; updPlay(); seek(parseFloat(e.target.value)); });
['rw', 'rh', 'rfps', 'rdur'].forEach((id) => $('#' + id).addEventListener('change', () => {
  try {
    const before = [rcfg.width, rcfg.height];
    rcfg = cleanSettings({ width: $('#rw').value, height: $('#rh').value, fps: $('#rfps').value, duration: $('#rdur').value || 0 }, rcfg);
    if (+$('#rw').value > rcfg.width || +$('#rh').value > rcfg.height) toast(`Renders are capped at 720p: using ${rcfg.width}×${rcfg.height}.`);
    void before;
  } catch (err) { toast(err.message); }
  syncCamUI(); saveSoon();
}));
{ const g = ghConfig(); $('#ghrepo').value = g.repo || ''; $('#ghtoken').value = g.token || ''; }
['ghrepo', 'ghtoken'].forEach((id) => $('#' + id).addEventListener('change', () => {
  try { localStorage.setItem('gh', JSON.stringify({ repo: $('#ghrepo').value.trim(), token: $('#ghtoken').value.trim() })); } catch {}
}));
function syncBackendUI() {
  document.querySelectorAll('#backend button').forEach((b) => b.classList.toggle('on', b.dataset.backend === backend));
  const gh = $('#ghfields'); if (gh) gh.hidden = backend !== 'github';
}
$('#backend').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; backend = b.dataset.backend; try { localStorage.setItem('backend', backend); } catch {} syncBackendUI(); });
syncBackendUI();
$('#renderbtn').addEventListener('click', () => { $('#ghrepo').dispatchEvent(new Event('change')); startRender({}).catch((err) => toast(err.message)); });
$('#pkgbtn').addEventListener('click', async () => {
  try {
    toast('Packing…'); const { zip, manifest } = await buildProjectPackage({}, (m) => setStatus(m));
    if (window.Android && window.Android.saveFile) window.Android.saveFile('render_package.zip', b64(zip));
    else { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([zip], { type: 'application/zip' })); a.download = 'render_package.zip'; a.click(); }
    toast(`Package saved (${(zip.length / 1048576).toFixed(1)} MB, ${manifest.scenes.length} scene(s)).`);
  } catch (err) { toast(err.message); }
});
$('#addscene').addEventListener('click', () => { try { const r = beginScene($('#newscene').value); $('#newscene').value = ''; toast('Scene started: ' + r.scene); syncScenesUI(); } catch (err) { toast(err.message); } });
$('#promobtn').addEventListener('click', () => $('#promoin').click());
$('#promoin').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) storePromo(f).catch((err) => toast(err.message)); e.target.value = ''; });
$('#promoon').addEventListener('change', (e) => { try { setPromo({ enabled: e.target.checked }); } catch (err) { toast(err.message); } });
['start', 'middle', 'end'].forEach((k) => $('#promo-' + k).addEventListener('change', (e) => { try { setPromo({ positions: { [k]: e.target.checked } }); } catch (err) { toast(err.message); } }));
$('#promoclear').addEventListener('click', () => { const n = native(); if (projExtra.promo && n) n.deleteProjectFile('promo/' + projExtra.promo.file); projExtra.promo = null; saveSoon(); syncPromoUI(); toast('Clip removed.'); });
$('#audiobtn').addEventListener('click', () => $('#audioin').click());
$('#audioin').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openAudioZip(f).catch((err) => toast(err.message)); e.target.value = ''; });
$('#vidrefresh').addEventListener('click', () => refreshVideos());
syncAudioUI();

function camera_summary() {
  const r = (a) => a.map((x) => +x.toFixed(3));
  return {
    axes: AXES_NOTE,
    keys: camKeys.map((k) => ({ time: k.t, position: r(uV(k.position)), ...(k.position_node ? { position_node: k.position_node } : {}), ...(k.look_at_node ? { look_at_node: k.look_at_node, look_offset: r(uV(k.look_offset)) } : { look_at: r(uV(k.look_at)) }), fov: k.fov, roll: k.roll, ease: k.ease, ...(k.cut ? { cut: true } : {}) })),
    length_seconds: +renderDuration().toFixed(3), settings: rcfg, clip: (renderClip() || {}).name || null,
  };
}

/* ------------------------------------------------------------------ commands from Claude */
/* ------------------------------------------------------------------ physics: collider shells + rigid bodies
   Every object gets slightly bigger transparent copies of its own meshes (the collider shell) and a rigid body.
   - Ordinary objects: one shell per mesh. The shell follows that mesh's live transform every frame, so if you move, rotate or scale an object
     or any part of it, the collider is always exactly where the mesh is.
   - Characters: body pieces (head, torso, pelvis, upper/lower arms and legs, hands, feet) fitted to the skin weights. They follow the bones every
     frame, so the collider always matches the character's CURRENT pose, not the T-pose.
   simulate_physics runs Rapier over the scene, rebuilding the collision shapes from the scene as it is at that moment, and writes the result
   into the keyframes (the keys you authored are kept in track.src so you can edit and simulate again, or undo with clear_physics_bake). */
const PH_KEYS = ['mode', 'collider', 'mass', 'friction', 'restitution', 'linear_damping', 'angular_damping', 'accel', 'release_at', 'velocity', 'margin', 'lock_rotation'];
const topName = (n) => { const o = find(n); const t = topOf(o); const r = rigs.find((x) => x.armature === t.name); return r ? r.object : t.name; };
const rigOf = (name) => rigs.find((r) => r.object === name);
const hipsOf = (name) => { const rg = rigOf(name); const b = rg && rg.bones.find((x) => x.standard === 'Hips'); return b ? nodes.get(b.node) || null : null; };
const physObjects = () => { const arm = new Set(rigs.map((r) => r.armature)); return root.children.filter((o) => !arm.has(o.name) && hasMesh(o) && lib.find((x) => x.node === o.name)); };
const ONE = new V3(1, 1, 1);

function disposeShell(name) {
  const s = shells.get(name);
  if (s) { for (const it of s.items) { scene.remove(it.mesh); it.mesh.geometry.dispose(); it.mesh.material.dispose(); } shells.delete(name); }
  colData.delete(name);
}
function disposeAllShells() { [...shells.keys()].forEach(disposeShell); colData.clear(); }

const LIMBS = new Set(['LeftArm', 'RightArm', 'LeftForeArm', 'RightForeArm', 'LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg']);
const nextStd = (std) => (/ForeArm$/.test(std) ? std.replace('ForeArm', 'Hand') : /Arm$/.test(std) ? std.replace('Arm', 'ForeArm') : /UpLeg$/.test(std) ? std.replace('UpLeg', 'Leg') : std.replace('Leg', 'Foot'));
const pct = (sorted, f) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(f * (sorted.length - 1))))];

/** Body pieces for a rigged character, fitted to the skin weights in the bind pose and stored in each bone's own frame. */
function rigPartsFor(o, margin) {
  const rg = rigOf(o.name); if (!rg) return null;
  const byNode = new Map(rg.bones.map((b) => [b.node, b]));
  const skinned = []; o.traverse((m) => { if (m.isSkinnedMesh && m.skeleton) skinned.push(m); });
  if (!skinned.length) return null;
  const acc = new Map(); const tmp = new V3();
  for (const m of skinned) {
    const sk = m.skeleton, g = m.geometry, pa = g.attributes.position, si = g.attributes.skinIndex, sw = g.attributes.skinWeight; if (!si || !sw) continue;
    const Ms = sk.bones.map((b, i) => new THREE.Matrix4().multiplyMatrices(sk.boneInverses[i], m.bindMatrix)); // bind-pose mesh space -> bone space
    for (let v = 0; v < pa.count; v++) {
      let bi = -1, bw = 0.4; for (let k = 0; k < 4; k++) { const w = sw.getComponent(v, k); if (w > bw) { bw = w; bi = si.getComponent(v, k); } }
      if (bi < 0) continue; const bone = sk.bones[bi]; if (!bone || !byNode.has(bone.name)) continue;
      let A = acc.get(bone.name); if (!A) acc.set(bone.name, A = { sk, bi, pts: [] });
      tmp.fromBufferAttribute(pa, v).applyMatrix4(Ms[bi]); A.pts.push(tmp.x, tmp.y, tmp.z);
    }
  }
  const parts = [];
  for (const [name, A] of acc) {
    const ent = byNode.get(name); const std = ent.standard || ''; const n = A.pts.length / 3;
    if (/Eye|Jaw/.test(std) || n < 12) continue;
    const sc = new V3().setFromMatrixScale(new THREE.Matrix4().copy(A.sk.boneInverses[A.bi]).invert()); const s = (sc.x + sc.y + sc.z) / 3 || 1; // bone units -> scene units
    const m = margin / s; const pts = A.pts;
    if (LIMBS.has(std)) {
      const cb = rg.bones.find((c) => c.standard === nextStd(std)); const ci = cb ? A.sk.bones.findIndex((b) => b.name === cb.node) : -1;
      if (ci >= 0) {
        const axis = new V3().setFromMatrixPosition(new THREE.Matrix4().copy(A.sk.boneInverses[ci]).invert()).applyMatrix4(A.sk.boneInverses[A.bi]); // child joint in this bone's frame
        const L = axis.length();
        if (L > 1e-6) {
          const dir = axis.clone().normalize(); const rad = []; const v = new V3();
          for (let i = 0; i < pts.length; i += 3) { v.set(pts[i], pts[i + 1], pts[i + 2]); const t = v.dot(dir); if (t < -0.15 * L || t > 1.15 * L) continue; rad.push(v.addScaledVector(dir, -t).length()); }
          if (rad.length >= 8) {
            rad.sort((a, b) => a - b); const r = pct(rad, 0.9) + m; const hh = Math.max(0, L / 2 - r);
            parts.push({ bone: name, kind: 'capsule', hh: hh * s, r: r * s, lp: axis.clone().multiplyScalar(0.5).toArray(), lq: new Q().setFromUnitVectors(new V3(0, 1, 0), dir).toArray() });
            continue;
          }
        }
      }
    }
    const lo = [], hi = [];
    for (let a = 0; a < 3; a++) { const c = []; for (let i = a; i < pts.length; i += 3) c.push(pts[i]); c.sort((x, y) => x - y); lo.push(pct(c, 0.02)); hi.push(pct(c, 0.98)); }
    parts.push({ bone: name, kind: 'cuboid', h: [0, 1, 2].map((a) => Math.max((hi[a] - lo[a]) / 2 + m, 1e-4) * s), lp: [0, 1, 2].map((a) => (hi[a] + lo[a]) / 2), lq: [0, 0, 0, 1] });
  }
  return parts.length ? parts : null;
}
const _lm = new THREE.Matrix4(), _wm = new THREE.Matrix4(), _lp = new V3(), _lq = new Q(), _ws = new V3();
/** World pose of a body piece = its bone's current world matrix x the piece's offset in the bone's frame. */
function partPose(part, bone, fresh) {
  if (!fresh) bone.updateWorldMatrix(true, false);
  _lm.compose(_lp.fromArray(part.lp), _lq.fromArray(part.lq), ONE); _wm.multiplyMatrices(bone.matrixWorld, _lm);
  const p = new V3(), q = new Q(); _wm.decompose(p, q, _ws); return { p, q };
}

const defaultMode = (name) => {
  const cfg = scn.physics[name] || {}; if (cfg.mode) return cfg.mode;
  const tracks = ownedTracks(name);
  if (tracks.some(([, tr]) => authored(tr, 'p').length > 1 || authored(tr, 'q').length > 1)) return 'driven';
  return tracks.some(([, tr]) => (tr.v || []).some((k) => k[1] === 0)) ? 'kinematic' : 'static';
};

/** Build the collider data and the visible transparent shells for one object. */
function buildShell(o) {
  disposeShell(o.name);
  const cfg = scn.physics[o.name] || {}; if (cfg.collider === false) return null;
  root.updateMatrixWorld(true);
  const upm = unitsPerMeter(); const box = new THREE.Box3().setFromObject(o); const size = box.getSize(new V3()).toArray(); const maxDim = Math.max(...size, 1e-6);
  const margin = cfg.margin != null ? cfg.margin : autoMargin(maxDim, upm) * (defaultMode(o.name) === 'static' ? 0.25 : 1);
  const meshes = [];
  o.traverse((m) => {
    if (!m.isMesh || m.isSkinnedMesh || !m.geometry || !m.geometry.attributes.position || !m.geometry.attributes.position.count) return;
    const pa = m.geometry.attributes.position; const ws = new V3(); m.matrixWorld.decompose(new V3(), new Q(), ws); const k = (Math.abs(ws.x) + Math.abs(ws.y) + Math.abs(ws.z)) / 3 || 1;
    const pos = new Float32Array(pa.count * 3); for (let i = 0; i < pa.count; i++) { pos[3 * i] = pa.getX(i); pos[3 * i + 1] = pa.getY(i); pos[3 * i + 2] = pa.getZ(i); }
    const sh = inflateMesh(pos, m.geometry.index ? m.geometry.index.array : null, margin / k);
    meshes.push({ mesh: m, positions: sh.positions, index: sh.index });
  });
  const rig = rigPartsFor(o, margin);
  if (!meshes.length && !rig) return null;
  const items = []; const mat = () => new THREE.MeshBasicMaterial({ color: 0x40c8ff, transparent: true, opacity: 0.16, depthWrite: false, side: THREE.DoubleSide });
  const add = (geo, extra) => { const mesh = new THREE.Mesh(geo, mat()); mesh.matrixAutoUpdate = false; mesh.frustumCulled = false; mesh.visible = showCol; mesh.name = '__collider_' + o.name; mesh.raycast = () => {}; scene.add(mesh); items.push({ mesh, ...extra }); };
  for (const M of meshes) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(M.positions, 3)); g.setIndex(new THREE.BufferAttribute(M.index, 1)); add(g, { src: M.mesh }); }
  if (rig) for (const P of rig) { const bone = nodes.get(P.bone); if (!bone) continue; add(P.kind === 'capsule' ? new THREE.CapsuleGeometry(P.r, P.hh * 2, 4, 12) : new THREE.BoxGeometry(P.h[0] * 2, P.h[1] * 2, P.h[2] * 2), { part: P, bone }); }
  shells.set(o.name, { items });
  const d = { meshes, rig, size, maxDim, margin, volume: size[0] * size[1] * size[2] }; colData.set(o.name, d); return d;
}
function ensureShells() { for (const o of physObjects()) if (!colData.has(o.name) && (scn.physics[o.name] || {}).collider !== false) { try { buildShell(o); } catch (err) { log('collider failed for ' + o.name + ': ' + err.message); } } }

/** Where the rigid body sits: an ordinary object's own pose, or a character's hips position (the body pieces carry the pose). */
function bodyFrame(o, name, out) {
  const d = colData.get(name); const h = hipsOf(name);
  if (h && d && d.rig) { h.updateWorldMatrix(true, false); out.p = h.getWorldPosition(new V3()); out.q = new Q(); return out; }
  const wp = new V3(), wq = new Q(), ws = new V3(); o.updateWorldMatrix(true, false); o.matrixWorld.decompose(wp, wq, ws); out.p = wp; out.q = wq; return out;
}
/** Every frame the shells snap to their meshes / bones, so they show exactly what the simulation will use. */
function syncShells() {
  if (!showCol || !shells.size) return; root.updateMatrixWorld(true);
  for (const [name, s] of shells) {
    const o = nodes.get(name); const vis = !!o && o.visible;
    for (const it of s.items) {
      it.mesh.visible = vis; if (!vis) continue;
      if (it.src) it.mesh.matrix.copy(it.src.matrixWorld); else { const pz = partPose(it.part, it.bone, true); it.mesh.matrix.compose(pz.p, pz.q, ONE); }
      it.mesh.matrixWorldNeedsUpdate = true;
    }
  }
}
$('#showcol').addEventListener('change', (e) => { showCol = e.target.checked; if (showCol && MEM.low) ensureShells(); shells.forEach((s) => s.items.forEach((it) => { it.mesh.visible = showCol; })); });

/* --- effective settings */
const ownedTracks = (name) => {
  const c = getClip(); const rg = rigOf(name); const out = []; const want = new Set();
  const o = nodes.get(name); if (o) o.traverse((n) => want.add(n.name));
  const arm = rg && nodes.get(rg.armature); if (arm) arm.traverse((n) => want.add(n.name));
  for (const n of want) if (c.tracks[n]) out.push([n, c.tracks[n]]);
  return out;
};
const authored = (tr, k) => (tr.src && tr.src[k]) || tr[k];
function effective(name) {
  const cfg = scn.physics[name] || {}; const d = colData.get(name); const rg = rigOf(name); const e = lib.find((x) => x.node === name);
  const mode = defaultMode(name); const isChar = !!rg || (e && e.kind === 'character'); const upm = unitsPerMeter();
  const vol = d ? d.volume / (upm * upm * upm) : 0.1;
  return {
    mode, collider: cfg.collider !== false, isChar,
    mass: cfg.mass ?? (isChar ? 75 : Math.min(5000, Math.max(0.5, +(300 * vol).toFixed(2)))),
    friction: cfg.friction ?? 0.6, restitution: cfg.restitution ?? 0.1,
    linear_damping: cfg.linear_damping ?? 0.05, angular_damping: cfg.angular_damping ?? 0.3,
    accel: cfg.accel ?? (isChar ? 40 : 60), release_at: cfg.release_at ?? 0, velocity: cfg.velocity || [0, 0, 0],
    margin: d ? d.margin : cfg.margin ?? null, lock_rotation: !!cfg.lock_rotation,
  };
}
function unitsPerMeter() {
  if (scn.world && scn.world.units_per_meter) return scn.world.units_per_meter;
  const chars = [...colData.entries()].filter(([n]) => { const e = lib.find((x) => x.node === n); return e && e.kind === 'character'; });
  const dims = (chars.length ? chars : [...colData.entries()]).map(([, d]) => (chars.length ? d.size[1] : d.maxDim)).sort((a, b) => a - b);
  if (!dims.length) return 1; const m = dims[Math.floor(dims.length / 2)];
  return m > (chars.length ? 20 : 30) ? 100 : 1; // a 1.8-high person measured in cm is ~180; in metres ~1.8
}

/* --- the simulation */
let lastSim = null;
/** Held object -> its box in its own frame (half sizes in scene units, centre in local coordinates) so it can be one more piece of its carrier's body. */
function heldPart(o, margin) {
  o.updateWorldMatrix(true, false); const inv = o.matrixWorld.clone().invert(); const box = new THREE.Box3(), tmp = new THREE.Box3();
  o.traverse((m) => { if (!m.isMesh || !m.geometry || !m.geometry.attributes.position) return; if (!m.geometry.boundingBox) m.geometry.computeBoundingBox(); tmp.copy(m.geometry.boundingBox).applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld)); box.union(tmp); });
  if (box.isEmpty()) return null; const ws = new V3(); o.matrixWorld.decompose(new V3(), new Q(), ws); const size = box.getSize(new V3());
  return { h: [Math.abs(size.x * ws.x) / 2 + margin, Math.abs(size.y * ws.y) / 2 + margin, Math.abs(size.z * ws.z) / 2 + margin], c: box.getCenter(new V3()) };
}
/* ---- where the physics runs: on a GitHub runner ("server") or in small slices on this phone, with progress and Cancel ---- */
const phys = { busy: false, cancel: false, last: null };
const physWhere = () => { try { return localStorage.getItem('physWhere') === 'phone' ? 'phone' : 'server'; } catch { return 'server'; } };
function physProgress(text, frac) {
  const box = $('#physprog'); if (!box) return; box.hidden = false; $('#physmsg').textContent = text; setStatus(text);
  const bar = $('#physbar'); if (frac == null) bar.classList.add('wait'); else { bar.classList.remove('wait'); bar.style.width = Math.max(2, Math.min(100, Math.round(frac * 100))) + '%'; }
}
function physEnd() { const box = $('#physprog'); if (box) box.hidden = true; ['#phys-server', '#phys-phone'].forEach((q) => { const b = $(q); if (b) b.disabled = false; }); }
const physStop = () => { if (phys.cancel) throw Object.assign(new Error('Physics cancelled.'), { name: 'Cancelled' }); };
const nextTurn = () => new Promise((r) => setTimeout(r, 0));
async function runPhysicsJob(cfg, where) {
  const want = where === 'phone' || where === 'server' ? where : physWhere(); let fellBack = null; const t0 = performance.now();
  if (want === 'server') {
    try {
      const { repo, token } = ghConfig(); if (!token) throw new Error('no GitHub token is set (Scenes tab)');
      const { res, seconds } = await runOnServer(cfg, {
        repo, relayApi, gh,
        putBytes: (url, bytes, onP) => putWithProgress(url, new Blob([bytes]), onP, 'application/octet-stream'),
        getBytes: async (url) => { const r = await fetch(url, { cache: 'no-store' }); if (r.status === 404) { try { await r.arrayBuffer(); } catch { /* ignore */ } return null; } if (!r.ok) throw new Error(`result download said ${r.status}`); return new Uint8Array(await r.arrayBuffer()); },
        onStatus: physProgress, cancelled: () => phys.cancel,
      });
      return { res, ran_on: 'server', seconds: +seconds.toFixed(1) };
    } catch (e) {
      if (e && e.name === 'Cancelled') throw e;
      fellBack = e.message || String(e); log('physics server run failed: ' + fellBack); toast('Server unavailable: running on this phone instead.');
    }
  }
  physProgress('Phone: loading the physics engine…', null); await nextTurn(); physStop();
  const R = await loadRapier(); physStop();
  const res = await simulateAsync(R, cfg, {
    sliceMs: MEM.light ? 30 : 50, cancelled: () => phys.cancel, tick: () => { kick(300); return nextTurn(); },
    onProgress: (p) => physProgress(p.phase === 'build' ? `Phone: building collision shapes ${p.done}/${p.total}` : `Phone: simulating ${Math.round((100 * p.done) / Math.max(1, p.total))}%`, p.phase === 'build' ? p.done / Math.max(1, p.total) * 0.1 : 0.1 + 0.9 * p.done / Math.max(1, p.total)),
  });
  return { res, ran_on: 'phone', seconds: +((performance.now() - t0) / 1000).toFixed(1), ...(fellBack ? { server_failed: fellBack } : {}) };
}
async function simulatePhysics(a = {}) {
  if (phys.busy) throw new Error('A physics run is already in progress. Wait for it or press Cancel in the app.');
  phys.busy = true; phys.cancel = false; ['#phys-server', '#phys-phone'].forEach((q) => { const b = $(q); if (b) b.disabled = true; }); physProgress('Physics: reading the scene…', null);
  const keepTime = curTime;
  try { return await simulatePhysicsRun(a); }
  catch (err) { try { restPose(); seek(Math.min(keepTime, (getClip() || { duration: keepTime }).duration)); } catch { /* the scene is as it was */ } if (err && err.name === 'Cancelled') toast('Physics cancelled.'); throw err; }
  finally { phys.busy = false; phys.cancel = false; physEnd(); }
}
async function simulatePhysicsRun(a = {}) {
  const c = getClip(); const fps = Math.max(1, rcfg.fps || 30);
  const from = Math.max(0, +a.from || 0); const to = Math.max(from + 1 / fps, a.to != null ? +a.to : Math.max(c.duration, from + 1 / fps));
  const F = Math.round((to - from) * fps); if (F > 60 * 600) throw new Error('That range is too long to simulate in one go (limit 10 minutes); use from/to.');
  ensureShells(); const linkedKids = new Set(scn.links.map((l) => l.child)); // a parented object follows its parent: its collider goes where the parent goes
  const objs = physObjects().filter((o) => colData.has(o.name));
  if (!objs.length) throw new Error('No objects with colliders.');
  const upm = unitsPerMeter(); const W = scn.world || {};
  // the animator's own keys drive the targets (never the previous bake)
  const author = { tracks: Object.fromEntries(Object.entries(c.tracks).map(([n, tr]) => [n, { ...tr, p: authored(tr, 'p'), q: authored(tr, 'q') }])) };
  restPose(); sample(author, from); root.updateMatrixWorld(true);
  const allInfo = objs.map((o) => {
    const eff = effective(o.name), d = colData.get(o.name), h = hipsOf(o.name); const rig = !!(h && d.rig && d.rig.length);
    return { o, eff, d, h, rig, name: o.name, tg: { p: new Float64Array(3 * (F + 1)), q: new Float64Array(4 * (F + 1)), vis: new Uint8Array(F + 1) },
      poses: null, hipsLocal: rig ? new Float64Array(3 * (F + 1)) : null, ref: {}, kids: [] };
  }).filter((x) => x.eff.collider);
  // Something held or attached (a gun parented to a hand, a box on a truck) never has a collider of its own to fight its carrier: it becomes part of the
  // carrier's body, so it moves with the carrier, blocks it and pushes loose things. On a rigged character it is one more body piece that follows the hand;
  // on any other object its shape is added to the carrier's rigid shape. A parented object whose carrier has no collider is a kinematic body.
  const carrierName = (name) => { const l = scn.links.find((q) => q.child === name); if (!l) return null; try { const c = topName(l.parent); return c !== name ? c : null; } catch { return null; } };
  for (const x of allInfo) {
    if (!linkedKids.has(x.name)) continue;
    const carrier = allInfo.find((y) => y.name === carrierName(x.name));
    if (carrier && carrier.rig) { const part = heldPart(x.o, x.d.margin || 0); if (part) { x.held = true; x.part = part; carrier.kids.push(x); continue; } }
    else if (carrier) { x.held = true; (carrier.glued ??= []).push(x); continue; }
    x.eff = { ...x.eff, mode: 'kinematic' };
  }
  const info = allInfo.filter((x) => !x.held);
  for (const x of info) if (x.rig) { x.nParts = x.d.rig.length + x.kids.length; x.poses = new Float64Array((F + 1) * x.nParts * 7); }
  // collision shapes come from the scene as it is at the start of the range (so they are wherever the meshes really are)
  for (const x of info) {
    if (x.rig) { x.shape = { type: 'rig', parts: [...x.d.rig.map((P) => ({ kind: P.kind, r: P.r, hh: P.hh, h: P.h })), ...x.kids.map((k) => ({ kind: 'cuboid', h: k.part.h }))], poses: x.poses }; continue; }
    bodyFrame(x.o, x.name, x.ref);
    const inv = new THREE.Matrix4().compose(x.ref.p, x.ref.q, ONE).invert(); const v = new V3();
    x.shape = { type: 'multi', items: [x, ...(x.glued || [])].flatMap((y) => y.d.meshes).map((M) => {
      const mt = new THREE.Matrix4().multiplyMatrices(inv, M.mesh.matrixWorld); const out = new Float32Array(M.positions.length);
      for (let i = 0; i < M.positions.length; i += 3) { v.set(M.positions[i], M.positions[i + 1], M.positions[i + 2]).applyMatrix4(mt); out[i] = v.x; out[i + 1] = v.y; out[i + 2] = v.z; }
      return x.eff.mode === 'static' ? { type: 'trimesh', positions: out, index: M.index } : { type: 'hull', points: out };
    }) };
  }
  let lastYield = performance.now();
  for (let f = 0; f <= F; f++) {
    sample(author, from + f / fps); root.updateMatrixWorld(true);
    for (const x of info) {
      bodyFrame(x.o, x.name, x.ref); x.ref.p.toArray(x.tg.p, 3 * f); x.ref.q.toArray(x.tg.q, 4 * f); x.tg.vis[f] = x.o.visible ? 1 : 0;
      if (x.rig) x.h.position.toArray(x.hipsLocal, 3 * f);
      if (x.rig) x.d.rig.forEach((P, i) => { const bone = nodes.get(P.bone); if (!bone) return; const pz = partPose(P, bone, true); const o7 = (f * x.nParts + i) * 7; pz.p.toArray(x.poses, o7); pz.q.toArray(x.poses, o7 + 3); });
      if (x.rig) x.kids.forEach((k, j) => { // a held object's piece follows the object; while it is not attached it is parked out of the way
        const o7 = (f * x.nParts + x.d.rig.length + j) * 7; const on = activeLink(scn.links, k.name, from + f / fps);
        if (!on || !k.o.visible) { x.poses.set([0, -1e5, 0, 0, 0, 0, 1], o7); return; }
        k.o.updateWorldMatrix(true, false); const wp = new V3(), wq = new Q(), ws2 = new V3(); k.o.matrixWorld.decompose(wp, wq, ws2); const c = k.part.c.clone().applyMatrix4(k.o.matrixWorld);
        x.poses.set([c.x, c.y, c.z, wq.x, wq.y, wq.z, wq.w], o7);
      });
      if (f === 0 && x.h) { x.h.parent.updateWorldMatrix(true, false); x.toLocal = new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().copy(x.h.parent.matrixWorld).invert()); }
    }
    if (performance.now() - lastYield > 40) { physStop(); physProgress(`Physics: reading poses ${Math.round((100 * f) / F)}%`, null); kick(300); await nextTurn(); lastYield = performance.now(); }
  }
  const bodies = info.map((x) => ({ name: x.name, mode: x.eff.mode, mass: x.eff.mass, friction: x.eff.friction, restitution: x.eff.restitution, linear_damping: x.eff.linear_damping, angular_damping: x.eff.angular_damping,
    accel: x.eff.accel, lock_rotation: x.eff.lock_rotation || x.rig, release_at: x.eff.release_at || 0, velocity: x.eff.velocity, shape: x.shape, targets: x.tg }));
  physStop();
  const job = await runPhysicsJob({ upm, gravity: W.gravity ?? 9.81, fps, from, to, substeps: 4, floor: W.floor_y ?? null, bodies }, a.where); const res = job.res; physStop();
  physProgress('Physics: writing the result…', 1);
  lastSim = { from, fps, upm, off: {}, moved: {}, contacts: res.contacts }; // for the performance layer: where were driven bodies held back, what did loose things do
  for (const x of info) {
    const out = res.bodies[x.name]; if (!out) continue;
    if (x.eff.mode === 'driven') { const off = new Float64Array(2 * (F + 1)); for (let f = 0; f <= F; f++) { off[2 * f] = out.p[3 * f] - x.tg.p[3 * f]; off[2 * f + 1] = out.p[3 * f + 2] - x.tg.p[3 * f + 2]; } lastSim.off[x.name] = off; }
    else if (x.eff.mode === 'dynamic') lastSim.moved[x.name] = uV([out.p[3 * F] - out.p[0], out.p[3 * F + 1] - out.p[1], out.p[3 * F + 2] - out.p[2]]).map((v) => +v.toFixed(3));
  }
  // write the result into the keyframes
  const tolP = 0.002 * upm, tolQ = 0.002; let written = 0;
  const put2 = (node, k, keys, tol) => {
    const tr = (c.tracks[node] ??= { p: [], q: [], s: [], v: [], m: {} }); tr.src ??= {}; if (!tr.src[k]) tr.src[k] = tr[k].map((x) => x.slice());
    const before = tr.src[k].filter((x) => x[0] < from - 1e-6), after = tr.src[k].filter((x) => x[0] > to + 1e-6);
    tr[k] = [...before, ...reduceKeys(keys, k === 'q' ? 'q' : 'p', tol), ...after]; written++;
  };
  for (const x of info) {
    if (x.eff.mode === 'static' || x.eff.mode === 'kinematic') continue;
    const out = res.bodies[x.name]; const kp = [], kq = [], kh = [];
    for (let f = 0; f <= F; f++) {
      const t = +(from + f / fps).toFixed(4);
      if (x.rig) { // a character: the push-back goes into the hips so the whole body is moved out of whatever it was inside
        const d = new V3(out.p[3 * f] - x.tg.p[3 * f], out.p[3 * f + 1] - x.tg.p[3 * f + 1], out.p[3 * f + 2] - x.tg.p[3 * f + 2]).applyMatrix3(x.toLocal);
        kh.push([t, x.hipsLocal[3 * f] + d.x, x.hipsLocal[3 * f + 1] + d.y, x.hipsLocal[3 * f + 2] + d.z]);
      } else {
        kp.push([t, out.p[3 * f], out.p[3 * f + 1], out.p[3 * f + 2]]); kq.push([t, out.q[4 * f], out.q[4 * f + 1], out.q[4 * f + 2], out.q[4 * f + 3]]);
      }
    }
    if (x.rig) put2(x.h.name, 'p', kh, tolP); else { put2(x.name, 'p', kp, tolP); put2(x.name, 'q', kq, tolQ); }
  }
  c.duration = Math.max(c.duration, to); scn.baked = true; scn.stale = false;
  restPose(); syncAnimUI(); seek(Math.min(curTime, c.duration)); saveSoon(); setStatus('Physics done');
  const bodiesOut = info.map((x) => ({ object: x.name, mode: x.eff.mode, mass: x.eff.mass, collider: x.rig ? `${x.d.rig.length} body pieces following the pose` : `${x.d.meshes.length} mesh collider(s)` }));
  phys.last = { ran_on: job.ran_on, seconds: job.seconds, server_failed: job.server_failed || null, frames: F };
  return { simulated: { from, to, frames: F, fps, units_per_meter: upm, ran_on: job.ran_on, seconds: job.seconds, ...(job.server_failed ? { server_failed: job.server_failed } : {}) }, bodies: bodiesOut, tracks_written: written, contacts: res.contacts.map((k) => ({ ...k })).slice(0, 200), contacts_total: res.contacts.length,
    note: 'Keys written into the animation. Authored keys are kept: edit and call simulate_physics again, or clear_physics_bake to go back.' };
}
function syncPhysUI() {
  const w = physWhere(); const sv = $('#phys-server'), ph = $('#phys-phone'); if (!sv || !ph) return;
  sv.classList.toggle('primary', w === 'server'); ph.classList.toggle('primary', w === 'phone');
  const n = $('#physnote'); if (n) n.textContent = `Claude's physics runs use: ${w === 'server' ? 'the server (falls back to the phone if it cannot be reached)' : 'this phone'}. The button you tap sets this.`
    + (phys.last ? ` Last run: ${phys.last.ran_on === 'server' ? 'server' : 'phone'}, ${phys.last.seconds} s${phys.last.server_failed ? ` (server failed: ${phys.last.server_failed})` : ''}.` : '');
}
async function physButton(where) {
  if (phys.busy) return toast('Physics is already running.');
  try { localStorage.setItem('physWhere', where); } catch { /* storage blocked: the choice lasts until restart */ }
  syncPhysUI();
  try {
    await perfBeforeCommand('simulate_physics'); const r = await simulatePhysics({ where }); syncPhysUI();
    const x = r.simulated; toast(`Physics done on the ${x.ran_on === 'server' ? 'server' : 'phone'} in ${x.seconds} s` + (x.server_failed ? ' (the server failed, so the phone did it)' : ''));
  } catch (err) { syncPhysUI(); if (!(err && err.name === 'Cancelled')) toast(err.message || String(err)); }
}
$('#phys-server').addEventListener('click', () => physButton('server'));
$('#phys-phone').addEventListener('click', () => physButton('phone'));
$('#physcancel').addEventListener('click', () => { phys.cancel = true; $('#physmsg').textContent = 'Cancelling…'; });
syncPhysUI();
function clearPhysicsBake() {
  let n = 0;
  for (const c of Object.values(clips)) for (const tr of Object.values(c.tracks)) if (tr.src) { for (const k of Object.keys(tr.src)) tr[k] = tr.src[k]; delete tr.src; n++; }
  scn.baked = false; scn.stale = false; restPose(); syncAnimUI(); seek(curTime); saveSoon();
  return { restored_tracks: n };
}
function getPhysics() {
  ensureShells();
  return { baked: scn.baked, stale: scn.stale, world: { gravity: (scn.world || {}).gravity ?? 9.81, units_per_meter: unitsPerMeter(), floor_y: (scn.world || {}).floor_y ?? null },
    objects: physObjects().map((o) => { const d = colData.get(o.name); return { object: o.name, has_collider: !!d, collider: d ? (d.rig ? `${d.rig.length} body pieces following the pose` : `${d.meshes.length} mesh collider(s)`) : null, ...effective(o.name), velocity: uV(effective(o.name).velocity), size: d ? uS(d.size).map((v) => +v.toFixed(3)) : null }; }) };
}
function setPhysics(a) {
  const name = topName(a.node); const cur = { ...(scn.physics[name] || {}) };
  for (const k of PH_KEYS) { const v = k === 'accel' ? a.drive_accel : a[k]; if (v !== undefined) cur[k] = k === 'velocity' ? uV(v) : v; }
  if (a.movable !== undefined && a.mode === undefined) cur.mode = a.movable ? 'dynamic' : 'static'; // movable: gets pushed and knocked (takes force from whatever hits it); immovable: scenery
  scn.physics[name] = cur;
  if (a.collider !== undefined || a.margin !== undefined || a.mode !== undefined || a.movable !== undefined) { const o = nodes.get(name); if (o) { try { buildShell(o); } catch (err) { log(err.message); } } }
  const e = effective(name); return { object: name, ...e, velocity: uV(e.velocity), note: 'Call simulate_physics to apply. Velocity uses the user axes (X right, Y forward, Z up).' };
}
function setPhysicsWorld(a) {
  scn.world = { ...(scn.world || {}) }; for (const k of ['gravity', 'units_per_meter', 'floor_y']) if (a[k] !== undefined) scn.world[k] = a[k];
  if (a.units_per_meter !== undefined) { for (const o of physObjects()) { try { buildShell(o); } catch { /* keep going */ } } }
  return { world: { gravity: scn.world.gravity ?? 9.81, units_per_meter: unitsPerMeter(), floor_y: scn.world.floor_y ?? null } };
}

/* ------------------------------------------------------------------ parenting (links), lip sync, subtitles, promo clip */
// Parenting: scn.links = [{child, parent, follow, inherit, start, end}] in clip time; parenting.js solves them after every sample (and the renderer does the same).
const nodeGet = (n) => nodes.get(n) || null;
const poseClipTime = () => { const c = renderClip() || (activeClip && clips[activeClip]); return c && camView ? clipTime(curTime, c) : curTime; };
const relativeChild = (name) => { const l = scn.links.length ? activeLink(scn.links, name, poseClipTime()) : null; return !!(l && (l.inherit.p || l.inherit.r || l.inherit.s)); };
const linkOut = (l) => ({ child: l.child, parent: l.parent, follow: l.follow, inherits: [l.inherit.p && 'position', l.inherit.r && 'rotation', l.inherit.s && 'scale'].filter(Boolean), start: l.start, end: l.end });
function cleanLinks(list) { const out = []; for (const l of Array.isArray(list) ? list : []) { try { out.push(normalizeLink({ ...l, follow: undefined, inherit: l.inherit })); } catch { /* skip a broken record */ } } return out; }
function dropLinksOf(name) { if (scn.links.some((l) => l.child === name || l.parent === name)) scn.links = scn.links.filter((l) => l.child !== name && l.parent !== name); }
function relinkPose() { if (!scn.links.length) return; try { applyLinks(scn.links, nodeGet, poseClipTime()); } catch (err) { log('parent links: ' + err.message); } root.updateMatrixWorld(true); }
/** Rest pose with linked children: a child whose link is active at 0 shows its first keys (they are relative to its parent). */
function linkedRestPose() {
  if (!scn.links.length) return;
  const c = renderClip() || (activeClip && clips[activeClip]);
  if (c) for (const l of scn.links) {
    if (!(l.start <= 1e-9)) continue; const tr = c.tracks[l.child], o = nodes.get(l.child); if (!tr || !o) continue;
    if (tr.p.length) o.position.fromArray(lerpKeys(tr.p, 0)); if (tr.q.length) o.quaternion.fromArray(slerpKeys(tr.q, 0)); if (tr.s.length) o.scale.fromArray(lerpKeys(tr.s, 0));
  }
  try { applyLinks(scn.links, nodeGet, 0); } catch (err) { log('parent links: ' + err.message); }
  root.updateMatrixWorld(true);
}
/** set_transform in world space on a parented child: convert the wanted world pose into values relative to the parent. */
function setLinkedWorld(o, lk, a) {
  const P = nodes.get(lk.parent); P.updateWorldMatrix(true, false); o.updateWorldMatrix(true, false);
  const cur = decompose(o.matrixWorld.elements.slice()); let wq = cur.q;
  if (a.quaternion) wq = a.quaternion; else if (a.rotation) wq = new Q().setFromEuler(eul(a.rotation)).toArray();
  const W = new THREE.Matrix4().compose(new V3(...(a.position || cur.p)), new Q(...wq), new V3(...(a.scale || cur.s)));
  const rel = worldToRel(P.matrixWorld.elements.slice(), W.elements.slice(), lk.inherit);
  o.position.fromArray(rel.p); o.quaternion.fromArray(rel.q); o.scale.fromArray(rel.s);
  o.updateMatrixWorld(true); relinkPose();
}
const idRel = () => ({ p: [0, 0, 0], q: [0, 0, 0, 1], s: [1, 1, 1] });
const ancestorsOf = (n) => { const out = []; for (let o = nodes.get(n); o && o !== root; o = o.parent) out.push(o.name); return out; };
const trackOf = (c, name) => (c.tracks[name] ??= { p: [], q: [], s: [], v: [], m: {} });
const valueAt = (tr, k, t, fallback) => (tr[k].length ? (k === 'q' ? slerpKeys(tr[k], t) : lerpKeys(tr[k], t)) : fallback);
/** From time t the child is free again: write its world pose as plain keys (and hold the relative values until then). */
function releaseKeys(c, name, t, local, heldRel) {
  const tr = trackOf(c, name);
  for (const k of ['p', 'q', 's']) {
    const add = []; if (heldRel && t > 2 * HOLD_EPS) add.push([t - HOLD_EPS, ...heldRel[k]]);
    add.push([t, ...local[k]]);
    tr[k] = spliceKeys(tr[k], t - HOLD_EPS, Infinity, add);
  }
}
function setParent(a) {
  const c = getClip(a.clip); const child = find(a.node);
  const none = a.parent == null || a.parent === '' || String(a.parent).toLowerCase() === 'none';
  const t0 = Math.max(0, +(a.start ?? a.time ?? (none ? poseClipTime() : 0)) || 0);
  const keepT = curTime;
  const finish = (extra) => { relinkPose(); seek(keepT); syncAnimUI(); saveSoon(); return extra; };
  if (none) { // detach from time t0
    const prev = activeLink(scn.links, a.node, t0); if (!prev) throw new Error(`"${a.node}" is not parented at ${t0} s.`);
    sample(c, t0); child.updateWorldMatrix(true, false); const G = child.parent; G.updateWorldMatrix(true, false);
    const local = decompose(new THREE.Matrix4().multiplyMatrices(new THREE.Matrix4().copy(G.matrixWorld).invert(), child.matrixWorld).elements.slice());
    const tr = trackOf(c, a.node); const held = {}; for (const k of ['p', 'q', 's']) held[k] = valueAt(tr, k, Math.max(0, t0 - HOLD_EPS), child[{ p: 'position', q: 'quaternion', s: 'scale' }[k]].toArray());
    releaseKeys(c, a.node, t0, local, held);
    scn.links = removeLinkFrom(scn.links, a.node, t0).links; c.duration = Math.max(c.duration, t0);
    return finish({ node: a.node, detached_from: prev.parent, at: t0, note: 'Now at the same world position, free of the parent. Keys of this node after that time were replaced.' });
  }
  find(a.parent);
  const link = normalizeLink({ child: a.node, parent: a.parent, follow: a.follow, inherit: a.inherit, start: t0, end: a.end });
  assertNoLoop(addLink(scn.links, link).links, ancestorsOf);
  // world matrices of both at the moment the link starts, with the links as they are now
  sample(c, t0); const P = nodes.get(a.parent); P.updateWorldMatrix(true, false); child.updateWorldMatrix(true, false);
  const inh = link.inherit; let rel = worldToRel(P.matrixWorld.elements.slice(), child.matrixWorld.elements.slice(), inh);
  if (a.keep_world === false) { const id = idRel(); if (inh.p) rel.p = id.p; if (inh.r) rel.q = id.q; if (inh.s) rel.s = id.s; }
  const conv = (inherited, userFn, v) => (inherited ? v : userFn(v)); // values of channels that are NOT inherited are world values: user axes
  if (a.position) rel.p = conv(inh.p, uV, a.position);
  if (a.quaternion) rel.q = conv(inh.r, uQ, a.quaternion); else if (a.rotation) { const q = new Q().setFromEuler(eul(a.rotation)).toArray(); rel.q = conv(inh.r, uQ, q); }
  if (a.scale) rel.s = conv(inh.s, uS, a.scale);
  const tr = trackOf(c, a.node); const cur = rest.get(a.node) || { p: child.position.toArray(), q: child.quaternion.toArray(), s: child.scale.toArray() };
  for (const k of ['p', 'q', 's']) {
    const add = []; const before = valueAt(tr, k, Math.max(0, t0 - HOLD_EPS), cur[k]);
    if (t0 > 2 * HOLD_EPS) add.push([t0 - HOLD_EPS, ...before]);
    add.push([t0, ...rel[k]]); if (link.end != null) add.push([link.end - HOLD_EPS, ...rel[k]]);
    tr[k] = spliceKeys(tr[k], t0 - HOLD_EPS, Infinity, add);
  }
  const prevLink = activeLink(scn.links, a.node, t0);
  scn.links = addLink(scn.links, link).links; c.duration = Math.max(c.duration, t0);
  if (link.end != null) { // timed link: at the end the child keeps the world pose it had, and is free
    sample(c, link.end); const Pe = nodes.get(a.parent); Pe.updateWorldMatrix(true, false); const G = child.parent; G.updateWorldMatrix(true, false);
    const Wc = relToWorld(Pe.matrixWorld.elements.slice(), rel, inh);
    const local = decompose(new THREE.Matrix4().multiplyMatrices(new THREE.Matrix4().copy(G.matrixWorld).invert(), new THREE.Matrix4().fromArray(Wc)).elements.slice());
    for (const k of ['p', 'q', 's']) tr[k] = spliceKeys(tr[k], link.end, link.end, [[link.end, ...local[k]]]);
    c.duration = Math.max(c.duration, link.end);
  }
  return finish({ ...linkOut(link), clip: c.name, replaced_link: prevLink ? linkOut(prevLink) : undefined, keep_world: a.keep_world !== false,
    note: link.follow === 'world' ? 'The child keeps its own world position while the parent moves. Its keys are world values.' : 'The child now moves with the parent. Its position/rotation/scale keys from here on are relative to the parent (set_transform / set_keyframe on it use the parent\'s axes). Keys of this node after the start time were replaced.' });
}
function getParents(a = {}) {
  const list = scn.links.filter((l) => !a.node || l.child === a.node || l.parent === a.node);
  return { links: list.map(linkOut), count: list.length, note: 'Times are clip seconds. follow: local = moves with the parent, world = keeps its world position, partial = only the listed channels follow.' };
}

// Lip sync: viseme blendshapes (viseme_sil, _PP, _FF, _TH, _DD, _kk, _CH, _SS, _nn, _RR, _aa, _E, _ih, _oh, _ou) driven from dialogue text (+ the audio's loudness).
function visemeMeshes(nodeName) {
  const o = find(nodeName); const out = [];
  o.traverse((m) => { if (m.morphTargetDictionary) { const res = resolveChannels(Object.keys(m.morphTargetDictionary)); if (res.has || res.jaw) out.push({ mesh: m, res }); } });
  return out;
}
function getVisemes(a) {
  const ms = visemeMeshes(a.node);
  return { node: a.node, visemes: VISEMES, meshes: ms.map(({ mesh, res }) => ({ mesh: mesh.name, viseme_shapes: res.has, mapped: Object.keys(res.map), missing: res.missing, substituted: res.substituted, jaw_open: res.jaw || null })),
    note: ms.length ? 'lip_sync writes mouth keys on every mesh listed here.' : 'No viseme or JawOpen morph targets under this node. Use a character with viseme blendshapes (get_hierarchy shows morph_targets).' };
}
const envCache = new Map();
window.__lowMemory = () => { envCache.clear(); toast('The phone is low on memory. Close other apps if the app slows down.'); }; // called by the Android shell
async function audioEnvelope(file) {
  if (envCache.has(file)) return envCache.get(file);
  const AC = window.AudioContext || window.webkitAudioContext; if (!AC) throw new Error('This device cannot decode audio for lip sync. Pass start and end instead of audio.');
  const bytes = await audioBytes(file); const ctx = new AC();
  try {
    const buf = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const mono = new Float32Array(buf.length); const n = buf.numberOfChannels;
    for (let ch = 0; ch < n; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < d.length; i++) mono[i] += d[i] / n; }
    const r = envelopeFromSamples(mono, buf.sampleRate, 0.01); r.duration = buf.duration; envCache.set(file, r); return r;
  } finally { try { ctx.close(); } catch { /* ignore */ } }
}
async function lipSync(a) {
  const c = getClip(a.clip); const ms = visemeMeshes(a.node);
  if (!ms.length) throw new Error(`"${a.node}" has no viseme/JawOpen morph targets. Call get_visemes to check, or use set_morph by hand.`);
  if (!a.text && !(Array.isArray(a.phones) && a.phones.length)) throw new Error('lip_sync needs the dialogue text (or phones).');
  let env = null, hop = 0.01, file = null;
  if (a.audio) { file = findAudio(a.audio); const e = await audioEnvelope(file); env = e.env; hop = e.hop; }
  let start = a.start != null ? +a.start : null;
  if (start == null) { const cue = file && scn.audio.find((q) => q.file === file); start = cue ? cue.start : 0; }
  const out = []; let last = null;
  for (const { mesh, res } of ms) {
    const useJaw = res.jaw && (!res.has || a.jaw === true) ? res.jaw : null;
    const r = buildLipSync({ text: a.text, phones: a.phones, start, end: a.end, env, envHop: hop, intensity: a.intensity, channels: res.map, jaw: useJaw, jawScale: a.jaw_scale, trimToVoice: a.trim_to_voice });
    last = r; const tr = trackOf(c, mesh.name); tr.m ??= {};
    const lo = r.from - 0.25, hi = r.to + 0.3;
    const names = new Set([...Object.values(res.map), ...(useJaw ? [useJaw] : [])]);
    for (const nm of names) { const arr = (tr.m[nm] ??= []); const keys = r.keys.get(nm) || []; tr.m[nm] = spliceKeys(arr, lo, hi, keys); }
    out.push({ mesh: mesh.name, channels: names.size, keys: [...r.keys.values()].reduce((s, k) => s + k.length, 0), jaw: useJaw || undefined, substituted: res.substituted.length ? res.substituted : undefined });
  }
  c.duration = Math.max(c.duration, last.to + 0.3); activeClip = c.name; syncAnimUI(); seek(Math.min(curTime, c.duration)); saveSoon();
  return { node: a.node, clip: c.name, from: +last.from.toFixed(3), to: +last.to.toFixed(3), audio: file || undefined, voiced: last.voiced || undefined, timing: last.voiced ? 'from the audio' : last.estimated ? 'estimated from the text' : 'from start/end',
    meshes: out, mouth_shapes: last.phones.filter((p) => p.kind !== 'pause').slice(0, 60).map((p) => `${p.v}@${p.start.toFixed(2)}`).join(' '), warnings: last.warnings.length ? last.warnings : undefined,
    note: 'Keys replace the mouth keys of this time window only. Re-run with other start/end/intensity to adjust, or clear_lipsync.' };
}
function clearLipSync(a) {
  const c = getClip(a.clip); const lo = a.from != null ? +a.from : 0, hi = a.to != null ? +a.to : Infinity; let n = 0;
  for (const { mesh, res } of visemeMeshes(a.node)) {
    const tr = c.tracks[mesh.name]; if (!tr || !tr.m) continue;
    for (const nm of new Set([...Object.values(res.map), ...(res.jaw ? [res.jaw] : [])])) if (tr.m[nm]) { const before = tr.m[nm].length; tr.m[nm] = tr.m[nm].filter((k) => k[0] < lo - 1e-6 || k[0] > hi + 1e-6); if (lo === 0 && hi === Infinity) delete tr.m[nm]; n += before - (tr.m[nm] ? tr.m[nm].length : 0); }
  }
  syncAnimUI(); seek(curTime); saveSoon(); return { node: a.node, removed_keys: n };
}

// Subtitles: cues are on the scene's timeline (seconds from the scene start); the render burns them into the frames, joined across scenes.
function cleanSubs(list) { try { return normalizeCues(list); } catch { return []; } }
let projExtra = { subStyle: {}, promo: null };
const subtitleOut = () => ({ cues: scn.subs, style: normalizeStyle(projExtra.subStyle), count: scn.subs.length });
function addSubtitles(a) {
  let list = Array.isArray(a.cues) ? a.cues : []; if (!list.length) throw new Error('cues must be a list of {speaker, text, start, end} (seconds on this scene\'s timeline).');
  let cues = normalizeCues(list); if (a.split_long) cues = cues.flatMap((q) => splitCue(q, +a.split_long > 10 ? +a.split_long : 84));
  const key = (q) => `${q.start.toFixed(2)}|${q.text}`;
  const keep = a.replace ? [] : scn.subs.filter((o) => !cues.some((q) => key(q) === key(o)));
  scn.subs = normalizeCues([...keep, ...cues]); saveSoon(); syncTime();
  const over = []; for (let i = 1; i < scn.subs.length; i++) if (scn.subs[i].start < scn.subs[i - 1].end - 1e-3) over.push(`${scn.subs[i - 1].text.slice(0, 18)}… / ${scn.subs[i].text.slice(0, 18)}…`);
  return { added: cues.length, total: scn.subs.length, scene_length: +renderDuration().toFixed(2), overlaps: over.length ? over : undefined, note: over.length ? 'Overlapping cues: the later one is shown while both are active.' : undefined };
}
function setSubtitleStyle(a) {
  const keys = ['fontSize', 'font', 'weight', 'color', 'outline', 'outlineWidth', 'background', 'position', 'margin', 'maxWidth', 'speakerNames', 'speakerColors', 'maxLines'];
  const map = { font_size: 'fontSize', outline_width: 'outlineWidth', max_width: 'maxWidth', speaker_names: 'speakerNames', speaker_colors: 'speakerColors', max_lines: 'maxLines', bold: null };
  const next = { ...projExtra.subStyle };
  for (const [k, v] of Object.entries(a)) { const kk = k in map ? map[k] : k; if (kk && keys.includes(kk) && v !== undefined) next[kk] = v; }
  if (a.reset) { projExtra.subStyle = {}; } else projExtra.subStyle = normalizeStyle(next);
  saveSoon(); syncTime(); return { style: normalizeStyle(projExtra.subStyle), note: 'Applies to every scene of the render and to the camera preview.' };
}
function clearSubtitles(a = {}) {
  const lo = a.from != null ? +a.from : 0, hi = a.to != null ? +a.to : Infinity; const before = scn.subs.length;
  scn.subs = scn.subs.filter((q) => q.end <= lo || q.start >= hi); saveSoon(); syncTime(); return { removed: before - scn.subs.length, remaining: scn.subs.length };
}
function subtitlesFile() { return { name: `${(proj && proj.group) || 'scene'}.srt`, srt: toSRT(scn.subs, projExtra.subStyle) }; }
const subPreview = () => document.getElementById('subpreview');
function updateSubPreview() {
  const el = subPreview(); if (!el) return;
  const cue = camView && scn.subs.length ? activeCue(scn.subs, curTime) : null;
  if (!cue) { el.style.display = 'none'; return; }
  const st = normalizeStyle(projExtra.subStyle); const h = view.clientHeight;
  el.textContent = st.speakerNames && cue.speaker ? `${cue.speaker.toUpperCase()}: ${cue.text}` : cue.text;
  const m = Math.round((st.margin + 0.04) * h); const pos = st.position === 'top' ? `top:${m}px` : st.position === 'middle' ? 'top:45%' : `bottom:${m}px`;
  el.style.cssText = `display:block;font-size:${Math.max(10, Math.round(st.fontSize * h))}px;color:${(cue.speaker && st.speakerColors[cue.speaker]) || st.color};background:${st.background || 'transparent'};${pos}`;
}
// A dialogue line in one go: audio cue (if the file is given and not placed yet) + lip sync + subtitle.
async function addDialogue(a) {
  if (!a.text) throw new Error('add_dialogue needs the line of dialogue as text.');
  const out = {}; const start = a.start != null ? +a.start : 0; let file = null;
  if (a.audio) { file = findAudio(a.audio); if (!scn.audio.some((q) => q.file === file && Math.abs(q.start - start) < 1e-3)) out.audio = (await setAudio({ file, start, volume: a.volume, label: a.speaker ? `${a.speaker}` : undefined })).cue; }
  let from = start, to = a.end != null ? +a.end : null;
  if (a.lipsync !== false && a.node) { const r = await lipSync({ node: a.node, text: a.text, audio: file, start, end: a.end, intensity: a.intensity, clip: a.clip }); out.lip_sync = { from: r.from, to: r.to, timing: r.timing, meshes: r.meshes.length, warnings: r.warnings }; from = r.from; to = r.to; }
  else if (file) { const e = await audioEnvelope(file); const vr = voicedRangeOf(e); if (vr) { from = start + vr.from; to = a.end != null ? +a.end : start + vr.to; } else to = to ?? start + (e.duration || 2); }
  if (to == null || !(to > from)) throw new Error('Give end (or audio / a character with visemes) so the subtitle has a length.');
  if (a.subtitle !== false) out.subtitle = addSubtitles({ cues: [{ speaker: a.speaker, text: a.text, start: Math.max(0, from - 0.05), end: to + 0.2 }], split_long: a.split_long });
  return { ...out, from: +from.toFixed(3), to: +to.toFixed(3) };
}
const voicedRangeOf = (e) => voicedRange(e.env, e.hop);

// "Like and subscribe" clip: stored in the project folder (promo/<file>), inserted at the start / middle / end of the rendered video.
const PROMO_RE = /\.(mp4|mov|m4v|webm|mkv)$/i;
function cleanPromo(p) { if (!p || !p.file || !/^[^/\\]+$/.test(p.file)) return null; return { file: p.file, size: p.size || 0, enabled: p.enabled !== false, positions: { start: !p.positions || p.positions.start !== false, middle: !p.positions || p.positions.middle !== false, end: !p.positions || p.positions.end !== false } }; }
function promoOut() { const p = projExtra.promo; return p ? { file: p.file, size_mb: +(p.size / 1048576).toFixed(2), enabled: p.enabled, positions: p.positions } : null; }
function syncPromoUI() {
  const el = $('#promosum'); if (!el) return; const p = projExtra.promo;
  el.textContent = p ? `${p.file} (${(p.size / 1048576).toFixed(1)} MB) · ${p.enabled ? ['start', 'middle', 'end'].filter((k) => p.positions[k]).join(' + ') || 'no position chosen' : 'off'}` : 'No clip stored yet.';
  const en = $('#promoon'); if (en) { en.checked = !!(p && p.enabled); en.disabled = !p; }
  for (const k of ['start', 'middle', 'end']) { const b = $('#promo-' + k); if (b) { b.checked = !p || p.positions[k]; b.disabled = !p; } }
  const rm = $('#promoclear'); if (rm) rm.disabled = !p;
}
async function storePromo(file) {
  const n = native(); if (!n || !proj || !n.writeProjectBinary) throw new Error('Open a project folder first: the clip is stored in it.');
  if (!PROMO_RE.test(file.name)) throw new Error('Choose a video file (mp4, mov, m4v, webm or mkv).');
  if (file.size > 25 * 1048576) throw new Error('That clip is over 25 MB (the phone runs out of memory above that). Use a shorter or more compressed clip.');
  const bytes = new Uint8Array(await file.arrayBuffer()); const base = 'like_and_subscribe.' + file.name.split('.').pop().toLowerCase();
  if (projExtra.promo && projExtra.promo.file !== base) n.deleteProjectFile('promo/' + projExtra.promo.file);
  const res = n.writeProjectBinary('promo/' + base, b64(bytes)); if (res !== 'ok') throw new Error('Could not save the clip: ' + res);
  projExtra.promo = cleanPromo({ file: base, size: bytes.length, enabled: true, positions: projExtra.promo && projExtra.promo.positions });
  saveSoon(); syncPromoUI(); toast('Clip stored. It will be added at the start, middle and end of rendered videos.');
}
function setPromo(a) {
  const p = projExtra.promo; if (!p) throw new Error('No like-and-subscribe clip is stored yet. The person adds it in the Scenes tab (Like & subscribe clip).');
  if (a.enabled != null) p.enabled = !!a.enabled;
  if (a.positions) for (const k of ['start', 'middle', 'end']) if (a.positions[k] != null) p.positions[k] = !!a.positions[k];
  saveSoon(); syncPromoUI(); return { promo: promoOut() };
}
async function packPromo(files, notes) {
  const p = projExtra.promo; if (!p || !p.enabled) return null;
  if (!['start', 'middle', 'end'].some((k) => p.positions[k])) return null;
  const r = await fetch('/project/promo/' + encodeURIComponent(p.file)); if (!r.ok) { notes.push('The like-and-subscribe clip could not be read, so it was left out.'); return null; }
  files['promo/' + p.file] = [new Uint8Array(await r.arrayBuffer()), { level: 0 }];
  return { file: 'promo/' + p.file, positions: { ...p.positions } };
}

/* ------------------------------------------------------------------ performance: act, one action timeline per character
   Claude sends high-level actions (act). The app keeps them per character (scn.perf.chars[name] = {blocks, custom, profile}), saved next to the
   character's animation as <Character>.perf.json. director.js chains the blocks in time, works out durations, headings, easing, clip speeds,
   emotion, dialogue and camera shots. Nothing is written into the clip until the performance is "flushed" (get_performance / solve_performance,
   a preview, a render or autosave), so a batch of 30 act calls costs one write and one collision check. The flush:
     1. solves every character, writes object keys + library clips (in place, the object carries the travel) + custom keyframe actions,
     2. writes emotions (face morphs), dialogue (audio + lip sync + subtitles) and camera shots,
     3. runs the physics over the whole scene (every collider, characters included). A walking character that is held back is stopped on the
        spot (the walk ends where it was stopped, the later actions chain from there); movable things it pushed get the force. Up to 5 passes. */
const perfOf = (name) => (scn.perf.chars[name] ??= { character: name, blocks: [], custom: {}, profile: {}, dirty: true, written: false });
const perfPlans = new Map(); // character -> latest solution (not saved)
const r3 = (a) => a.map((v) => +v.toFixed(3));
let libClipList = null;

function perfCharacter(raw) {
  const n = topName(raw); const o = nodes.get(n);
  if (!o || o.parent !== root) throw new Error(`"${raw}" is not a top-level object. Use a character or object name from get_hierarchy.`);
  return n;
}
function perfUpm() {
  if (scn.world && scn.world.units_per_meter) return scn.world.units_per_meter;
  const hs = Object.values(scn.perf.chars).map((c) => c.profile.height).filter((h) => h > 0).sort((a, b) => a - b);
  return hs.length ? (hs[hs.length >> 1] > 20 ? 100 : 1) : unitsPerMeter();
}
/** What the app knows about a character: height, rig, measured strides, where it starts (its rest pose, in the user's axes). */
function perfProfile(name) {
  const P = perfOf(name).profile; const o = nodes.get(name);
  if (!(P.height > 0)) { restPose(); const b = liveBoxIn(root, o); P.height = Math.max(1e-3, b.max.y - b.min.y); }
  P.rigged = !!rigOf(name); P.strides ??= {};
  const r = rest.get(name); P.initial = r ? { p: uV(r.p), yaw: eulDeg(new Q().fromArray(uQ(r.q)))[2] } : { p: [0, 0, 0], yaw: 0 };
  return P;
}
async function libClips() {
  if (libClipList && libClipList.key === lib.length) return libClipList;
  const r = await listAnimations(); const out = r.clips.map((c) => ({ name: c.name, duration: c.duration }));
  for (const n of r.single_file_clips) if (!out.some((c) => c.name === n)) out.push({ name: n, duration: null });
  out.key = lib.length; libClipList = out; return out;
}
const normName = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
async function resolveClipName(action) {
  const list = await libClips(); const a = normName(action); if (!a) return null;
  const shortest = (arr) => arr.sort((x, y) => x.name.length - y.name.length)[0] || null;
  return list.find((c) => normName(c.name) === a) || shortest(list.filter((c) => normName(c.name).startsWith(a))) || shortest(list.filter((c) => normName(c.name).includes(a)));
}
/** Library clip -> { name, duration, loop, stride } (stride = scene units per second of travel at speed 1, measured from the clip's hips, or null). */
async function perfClipMeta(key, name, P, upm) {
  const c = await resolveClipName(key); if (!c) return null;
  const { ac, s } = await findClipSource(c.name);
  let stride = P.strides[c.name];
  if (stride === undefined) {
    stride = null; const rig = rigOf(name);
    if (rig && ac.duration > 0) {
      try {
        const std = new Map(rig.bones.map((b) => [b.standard, b.node])); const hips = std.get('Hips'); const tr = convertClip(ac, (n) => std.get(n)).tracks[hips]; const rr = rest.get(hips);
        if (tr && tr.p.length > 1 && rr) { const a = tr.p[0], b = tr.p[tr.p.length - 1]; const ratio = s.hipsRest[1] ? rr.p[1] / s.hipsRest[1] : 1; const v = (Math.hypot(b[1] - a[1], b[3] - a[3]) * ratio) / ac.duration; stride = v > 0.15 * upm ? +v.toFixed(4) : null; }
      } catch { stride = null; }
    }
    P.strides[c.name] = stride;
  }
  return { name: c.name, duration: +ac.duration, loop: /(idle|walk|run|jog|loop|cycle)/i.test(c.name), stride };
}
function perfPoint(ref, t) { // a character (where it is at time t), or any node in the scene (where it is now), in the user's axes
  const pl = perfPlans.get(ref);
  if (pl && pl.segments.length) { const s = pl.segments.find((x) => t >= x.t0 && t < (x.limit ?? x.t1)) || pl.segments[pl.segments.length - 1]; return s.stateAt(t).p; }
  const pc = scn.perf.chars[ref]; if (pc && pc.profile.initial) return pc.profile.initial.p;
  const o = nodes.get(ref); if (!o) return null; o.updateWorldMatrix(true, false); return uV(o.getWorldPosition(new V3()).toArray());
}
async function perfEnv(name, blocks) {
  const P = perfProfile(name); const upm = perfUpm(); const rigged = !!rigOf(name); const metas = new Map(); const C = perfOf(name);
  if (rigged) for (const b of blocks) {
    const key = b.clip || b.action;
    if ((BUILTIN_ACTIONS.includes(b.action.toLowerCase()) && !b.clip) || C.custom[b.action] || metas.has(key)) continue;
    metas.set(key, await perfClipMeta(key, name, P, upm));
  }
  const idle = rigged ? await perfClipMeta('idle', name, P, upm) : null;
  return { upm, rigged, idle, custom: C.custom, clipFor: (k) => metas.get(k) || null, pointOf: perfPoint };
}
async function solveChar(name, blocks = perfOf(name).blocks) { const env = await perfEnv(name, blocks); return solveCharacter(blocks, perfOf(name).profile.initial, env); }
async function solveAll(names) {
  const out = new Map(); const refs = names.some((n) => perfOf(n).blocks.some((b) => typeof b.look_at === 'string' || (b.camera && b.camera.to)));
  for (let it = 0; it < (refs ? 2 : 1); it++) for (const n of names) { const sol = await solveChar(n); out.set(n, sol); perfPlans.set(n, sol); }
  return out;
}
const perfClip = () => { const pf = scn.perf; let c = pf.clip && clips[pf.clip]; if (!c) c = (activeClip && clips[activeClip]) || ensureClip('Main'); pf.clip = c.name; return c; };

/* --- writing a solved character into the clip */
function clearOwned(name, c) {
  const wipe = (n) => { const tr = c.tracks[n]; if (!tr) return; tr.p = []; tr.q = []; if (n !== name) tr.s = []; delete tr.src; };
  wipe(name); const rig = rigOf(name); const arm = rig && nodes.get(rig.armature); if (arm) arm.traverse((n) => wipe(n.name));
}
function applyCustom(name, pl, c) {
  const def = perfOf(name).custom[pl.name]; if (!def) return;
  const rig = rigOf(name); const std = new Map(rig ? rig.bones.map((b) => [b.standard, b.node]) : []); const one = def.duration / pl.speed;
  for (const [bone, tr] of Object.entries(def.tracks)) {
    const node = std.get(bone) || (nodes.has(bone) ? bone : null);
    if (!node) throw new Error(`Custom action "${pl.name}": ${name} has no bone or node "${bone}". Standard bone names: ${[...std.keys()].join(', ') || '(this object has no armature)'}.`);
    const top = nodes.get(node).parent === root; const track = trackOf(c, node); const r = rest.get(node) || { p: [0, 0, 0], q: [0, 0, 0, 1], s: [1, 1, 1] };
    const o = { start: pl.start, speed: pl.speed, blend: pl.blend, end: pl.start + one };
    if (tr.rot) track.q = mergeTrack(track.q, tr.rot.map(([t, x, y, z]) => { const q = new Q().setFromEuler(eul([x, y, z])).toArray(); return [t, ...(top ? uQ(q) : q)]; }), { ...o, isQuat: true, rest: r.q });
    if (tr.pos) track.p = mergeTrack(track.p, tr.pos.map(([t, x, y, z]) => [t, ...(top ? uV([x, y, z]) : [x, y, z])]), { ...o, rest: r.p });
    if (tr.scale) track.s = mergeTrack(track.s, tr.scale.map(([t, x, y, z]) => [t, ...(top ? uS([x, y, z]) : [x, y, z])]), { ...o, rest: r.s });
  }
}
async function writeChar(name, sol) {
  const c = perfClip(); const P = perfOf(name).profile; activeClip = c.name;
  clearOwned(name, c);
  const ok = objectKeys(sol, P.initial); const tr = trackOf(c, name);
  tr.p = ok.p.map(([t, x, y, z]) => [t, ...uV([x, y, z])]);
  tr.q = ok.yaw.map(([t, yaw]) => [t, ...uQ(new Q().setFromEuler(eul([0, 0, yaw])).toArray())]);
  for (const pl of expandPlacements(sol)) {
    if (pl.kind === 'clip') await applyClip({ character: name, clip: pl.name, as: c.name, start: pl.start, speed: pl.speed, blend: pl.blend, mode: 'merge', in_place: pl.inPlace, carry_position: !pl.inPlace });
    else applyCustom(name, pl, c);
  }
  c.duration = Math.max(c.duration, sol.end);
}
function writeEmotions(name, sol, warnings) {
  const c = perfClip(); const P = perfOf(name).profile; const o = nodes.get(name);
  for (const { mesh, ch } of P.emoCh || []) { const tr = c.tracks[mesh]; if (tr && tr.m) delete tr.m[ch]; }
  P.emoCh = [];
  const events = sol.segments.filter((s) => s.block && s.block.emotion).map((s) => ({ t: s.t0, emotion: s.block.emotion })); if (!events.length) return;
  const meshNames = {}; // lip sync owns the viseme and jaw channels: emotions never touch them
  o.traverse((m) => { if (!m.morphTargetDictionary) return; const names = Object.keys(m.morphTargetDictionary); const res = resolveChannels(names); const own = new Set([...Object.values(res.map), res.jaw].filter(Boolean)); meshNames[m.name] = names.filter((n) => !own.has(n)); });
  const keys = emotionKeys(events, meshNames);
  for (const [mesh, chans] of Object.entries(keys)) { const tr = trackOf(c, mesh); tr.m ??= {}; for (const [ch, arr] of Object.entries(chans)) { tr.m[ch] = arr; P.emoCh.push({ mesh, ch }); } }
  for (const ev of events) if (ev.emotion.name !== 'neutral' && !Object.keys(keys).length) { warnings.push(`${name} has no face morph targets for the emotion "${ev.emotion.name}". Pass emotion.weights {morph: value} with names from get_hierarchy.`); break; }
}
function removeDialogue(b) {
  const r = b.dlg; if (!r) return;
  if (r.file) scn.audio = scn.audio.filter((q) => !(q.file === r.file && Math.abs(q.start - r.start) < 1e-3));
  scn.subs = scn.subs.filter((q) => !(q.start >= r.from - 0.07 && q.end <= r.to + 0.25 && (!r.speaker || !q.speaker || q.speaker === r.speaker)));
  if (r.lip) { try { clearLipSync({ node: b.character, from: r.from - 0.25, to: r.to + 0.3, clip: perfClip().name }); } catch { /* the face may be gone */ } }
  b.dlg = null; b.dlgSig = null;
}
async function writeDialogues(name, sol, warnings) {
  for (const s of sol.segments) {
    const b = s.block; if (!b || !b.dialogue) continue; const d = b.dialogue; const t = +(s.t0 + d.offset).toFixed(3);
    const sig = JSON.stringify([t, name, d.text, d.audio, d.speaker, d.end, d.intensity, d.volume]);
    if (b.dlgSig === sig) continue;
    if (b.dlg) removeDialogue(b);
    try {
      const args = { node: name, text: d.text, speaker: d.speaker || name, start: t, intensity: d.intensity ?? undefined, volume: d.volume ?? undefined, clip: perfClip().name, lipsync: visemeMeshes(name).length > 0 };
      if (d.audio) args.audio = d.audio; else args.end = d.end ?? t + d.text.length * 0.065 + 0.3;
      const r = await addDialogue(args);
      b.dlg = { start: t, from: r.from, to: r.to, file: d.audio ? findAudio(d.audio) : null, lip: !!r.lip_sync, speaker: args.speaker }; b.dlgSig = sig;
    } catch (err) { warnings.push(`${b.id}: dialogue not added: ${err.message}`); b.dlgSig = null; }
  }
}
function writeCameras(sols) {
  const pf = scn.perf; const keys = []; const upm = perfUpm();
  const heightOf = (n) => (scn.perf.chars[n] && scn.perf.chars[n].profile.height) || 1.75 * upm;
  const stateOf = (n, t) => { const sol = sols.get(n); if (!sol || !sol.segments.length) return { p: [0, 0, 0], yaw: 0 }; const s = sol.segments.find((x) => t >= x.t0 && t < (x.limit ?? x.t1)) || sol.segments[sol.segments.length - 1]; return s.stateAt(t); };
  for (const [name, sol] of sols) for (const s of sol.segments) {
    const cam = s.block && s.block.camera; if (!cam) continue;
    const subject = (t) => ({ ...stateOf(name, t), h: heightOf(name) });
    const toName = cam.to || [...sols.keys()].find((k) => k !== name) || null; const other = toName && sols.has(toName) ? (t) => ({ ...stateOf(toName, t), h: heightOf(toName) }) : null;
    const t0 = s.t0 + cam.offset; const t1 = t0 + (cam.duration ?? Math.max(0.1, (s.limit ?? s.t1) - s.t0 - cam.offset));
    keys.push(...shotKeys(cam, t0, t1, subject, other));
  }
  const old = new Set(pf.camTimes.map((t) => Math.round(t * 1000)));
  const raw = camRaw.filter((k) => !old.has(Math.round(+k.time * 1000)));
  if (!keys.length) { if (raw.length !== camRaw.length) setCamera(raw); pf.camTimes = []; return 0; }
  setCamera(mergeRaw(raw, keys.map((k) => ({ ...k, position: uV(k.position), look_at: uV(k.look_at) })))); pf.camTimes = keys.map((k) => k.time); return keys.length;
}

/* --- collisions */
async function collisionPasses(live, solsIn) {
  const pf = scn.perf; let sols = solsIn; ensureShells();
  if (physObjects().filter((o) => (scn.physics[o.name] || {}).collider !== false && colData.has(o.name)).length < 2) return { checked: false, reason: 'fewer than two objects with colliders' };
  activeClip = perfClip().name; let passes = 0, contacts = 0;
  for (;;) {
    const end = Math.max(0.5, ...[...sols.values()].map((s) => s.end)); let sim;
    try { sim = await simulatePhysics({ from: 0, to: end }); } catch (err) { return { checked: false, reason: err.message }; }
    passes++; contacts = sim.contacts_total;
    const stops = passes < 5 ? findStops(sols, lastSim, 0.05 * (lastSim.upm || 1)) : [];
    if (!stops.length) break;
    for (const st of stops) { const b = pf.chars[st.character].blocks.find((x) => x.id === st.id); if (b) { b.stop = { t: st.t, p: st.p.map((v) => +v.toFixed(4)), by: st.by }; pf.chars[st.character].dirty = true; } }
    clearPhysicsBake(); sols = await solveAll(live);
    for (const n of live) if (pf.chars[n].dirty) { await writeChar(n, sols.get(n)); pf.chars[n].dirty = false; }
    writeCameras(sols);
  }
  const stopped = live.flatMap((n) => pf.chars[n].blocks.filter((b) => b.stop).map((b) => ({ character: n, action_id: b.id, action: b.action, stopped_at: b.stop.t, position: r3(b.stop.p), blocked_by: b.stop.by || null })));
  return { checked: true, passes, contacts, stopped, pushed: lastSim ? Object.entries(lastSim.moved).filter(([, v]) => Math.hypot(...v) > 0.02 * (lastSim.upm || 1)).map(([object, d]) => ({ object, moved_by: d })) : [] };
}

/* --- the flush */
let perfFlush = null;
function flushPerformance(opts = {}) {
  if (perfFlush) return perfFlush;
  perfFlush = (async () => { try { return await flushNow(opts); } catch (err) { log('performance: ' + err.message); scn.perf.pending = false; scn.perf.report = { error: err.message }; return { error: err.message, notice: 'The performance could not be solved: ' + err.message }; } finally { perfFlush = null; } })();
  return perfFlush;
}
async function flushNow({ force = false, collisions } = {}) {
  const pf = scn.perf; if (!pf.pending && !force) return null;
  pf.pending = false; const warnings = []; const t0 = performance.now(); setStatus('Solving the performance…');
  const names = Object.keys(pf.chars).filter((n) => nodes.has(n)); const live = names.filter((n) => pf.chars[n].blocks.length);
  const wantCol = collisions !== undefined ? collisions : pf.collisions;
  if (scn.baked) clearPhysicsBake();
  for (const n of names) { // characters that lost all their actions give their body back; earlier stops are re-found by the collision pass
    const C = pf.chars[n];
    if (!C.blocks.length && C.written) { clearOwned(n, perfClip()); C.written = false; }
    if (wantCol) for (const b of C.blocks) if (b.stop) { delete b.stop; C.dirty = true; }
  }
  let sols = await solveAll(live);
  for (const n of live) if (force || pf.chars[n].dirty) { await writeChar(n, sols.get(n)); pf.chars[n].dirty = false; pf.chars[n].written = true; }
  for (const n of live) { writeEmotions(n, sols.get(n), warnings); await writeDialogues(n, sols.get(n), warnings); }
  const camKeys0 = writeCameras(sols);
  const col = wantCol && live.length ? await collisionPasses(live, sols) : { checked: false, reason: wantCol ? 'no characters have actions' : 'collisions are turned off' };
  restPose(); syncAnimUI(); seek(Math.min(curTime, perfClip().duration)); saveSoon(); syncCamUI();
  const end = Math.max(0, ...live.map((n) => (perfPlans.get(n) || { end: 0 }).end));
  pf.report = { solved_in_s: +((performance.now() - t0) / 1000).toFixed(1), characters: live.length, length_seconds: +end.toFixed(2), camera_keys: camKeys0, collisions: col, ...(warnings.length ? { warnings } : {}) };
  const bits = [];
  if (col.stopped && col.stopped.length) bits.push('Stopped by a collision: ' + col.stopped.map((s) => `${s.character} (${s.action_id}) at ${s.stopped_at}s by ${s.blocked_by || 'an object'}`).join('; '));
  if (col.pushed && col.pushed.length) bits.push('Pushed by force: ' + col.pushed.map((p) => p.object).join(', '));
  if (warnings.length) bits.push(warnings.join(' | '));
  setStatus('Performance solved');
  return { report: pf.report, ...(bits.length ? { notice: bits.join('. ') } : {}) };
}
/** Run before commands that look at or save the scene; reports a collision stop or a problem on the command's own result. */
async function perfBeforeCommand(cmd) {
  if (!scn.perf.pending || PERF_LAZY.has(cmd)) return null;
  const r = await flushPerformance(); return r && r.notice ? r.notice : null;
}
const PERF_LAZY = new Set(['act', 'edit_action', 'remove_action', 'define_action', 'list_actions', 'get_performance', 'solve_performance', 'list_library', 'add_assets', 'remove_asset', 'auto_rig', 'suggest_rig', 'create_armature', 'get_hierarchy', 'get_mesh_info', 'list_animations', 'set_physics', 'set_physics_world', 'get_physics', 'set_parent', 'get_parents', 'list_audio', 'set_audio', 'clear_audio', 'get_scene_audio', 'add_subtitles', 'set_subtitle_style', 'list_subtitles', 'clear_subtitles', 'get_promo', 'set_promo', 'camera_set_keys', 'camera_orbit', 'camera_clear', 'camera_get', 'set_render_settings', 'render_status', 'set_visibility', 'show_between', 'get_visemes']);
function queuePerfFlush() { busyCmds++; cmdChain = cmdChain.then(() => flushPerformance()).catch(() => {}).finally(() => { busyCmds--; saveSoon(); }); }
function dropPerf(name) { if (scn.perf.chars[name]) { for (const b of scn.perf.chars[name].blocks) removeDialogue(b); delete scn.perf.chars[name]; scn.perf.pending = true; } perfPlans.delete(name); }

/* --- the commands */
function blockSummary(b, s) {
  return { id: b.id, character: b.character, action: b.action,
    ...(s ? { start: +s.t0.toFixed(3), end: +(s.limit ?? s.t1).toFixed(3), from_position: r3(s.from.p), to_position: r3(s.to.p), from_facing: +s.from.yaw.toFixed(1), to_facing: +s.to.yaw.toFixed(1) } : {}),
    ...(s && s.limit != null ? { interrupted_at: +s.limit.toFixed(3) } : {}),
    ...(b.stop ? { stopped: { at: b.stop.t, position: r3(b.stop.p), blocked_by: b.stop.by || null } } : {}),
    ...(s && s.notes.length ? { notes: s.notes } : {}),
    ...(b.emotion ? { emotion: b.emotion.name } : {}), ...(b.dialogue ? { dialogue: b.dialogue.text } : {}), ...(b.camera ? { camera: b.camera.shot } : {}) };
}
async function actOne(a) {
  const b = cleanAction(a); b.character = perfCharacter(b.character); const name = b.character; const C = perfOf(name); perfProfile(name);
  if (typeof b.look_at === 'string' && !nodes.has(b.look_at)) throw new Error(`look_at "${b.look_at}" is not in the scene (see get_hierarchy).`);
  if (b.camera && b.camera.to && !nodes.has(b.camera.to)) throw new Error(`camera.to "${b.camera.to}" is not in the scene (see get_hierarchy).`);
  const warnings = [];
  if (b.dialogue && b.dialogue.audio && b.dialogue.audio_len == null) { try { b.dialogue.audio_len = await audioDuration(findAudio(b.dialogue.audio)); } catch (err) { warnings.push(err.message); } }
  b.id = 'a' + (++scn.perf.seq);
  let sol; try { sol = await solveChar(name, [...C.blocks, b]); } catch (err) { scn.perf.seq--; throw err; }
  C.blocks.push(b); C.dirty = true; scn.perf.pending = true; perfPlans.set(name, sol);
  return { ...blockSummary(b, sol.segments.find((s) => s.id === b.id)), ...(warnings.length ? { warnings } : {}) };
}
async function actCmd(a) {
  if (Array.isArray(a.actions)) { const out = []; for (const x of a.actions) out.push(await actOne(x)); return { actions: out, note: PERF_NOTE }; }
  return { ...(await actOne(a)), note: PERF_NOTE };
}
const PERF_NOTE = 'Planned. Keys, emotion, dialogue, camera and the collision check are applied when you call get_performance or solve_performance (or preview / render / autosave).';
function findBlock(id) {
  for (const C of Object.values(scn.perf.chars)) { const i = C.blocks.findIndex((b) => b.id === id); if (i >= 0) return { C, i, b: C.blocks[i] }; }
  throw new Error(`No action "${id}". Call get_performance for the ids.`);
}
async function editActionCmd(a) {
  const { C, i, b } = findBlock(a.id); const patch = { ...a }; delete patch.id;
  if (patch.character && perfCharacter(patch.character) !== b.character) throw new Error('An action cannot change character: remove it and act again.');
  delete patch.character;
  const raw = { ...b, ...patch }; if ('start_time' in patch) { raw.start = patch.start_time; delete raw.start_time; }
  if ('dialogue' in patch && raw.dialogue && typeof raw.dialogue === 'object') raw.dialogue = { ...raw.dialogue, audio_len: undefined };
  const nb = cleanAction(raw); nb.id = b.id;
  const moved = ['start_time', 'action', 'target_position', 'distance', 'duration', 'speed', 'ease', 'facing', 'look_at'].some((k) => k in patch);
  if (b.stop && !moved) nb.stop = b.stop; nb.dlg = b.dlg; nb.dlgSig = b.dlgSig;
  if (nb.dialogue && nb.dialogue.audio && nb.dialogue.audio_len == null) { try { nb.dialogue.audio_len = await audioDuration(findAudio(nb.dialogue.audio)); } catch { /* reported when written */ } }
  const blocks = C.blocks.slice(); blocks[i] = nb; const sol = await solveChar(b.character, blocks);
  C.blocks = blocks; C.dirty = true; scn.perf.pending = true; perfPlans.set(b.character, sol);
  return { ...blockSummary(nb, sol.segments.find((s) => s.id === nb.id)), later_actions: C.blocks.length - 1 - i, note: PERF_NOTE };
}
async function removeActionCmd(a) {
  let C, gone;
  if (a.id) { const f = findBlock(a.id); C = f.C; gone = [f.b]; }
  else if (a.character) {
    C = perfOf(perfCharacter(a.character));
    if (a.from == null && a.to == null && a.all !== true) throw new Error('Give id, or character with all:true, or character with from/to (seconds) to remove the actions that start in that range.');
    const sol = perfPlans.get(C.character); const startOf = (b) => { const s = sol && sol.segments.find((x) => x.id === b.id); return s ? s.t0 : b.start ?? 0; };
    gone = C.blocks.filter((b) => a.all === true || (startOf(b) >= (a.from ?? 0) - 1e-6 && startOf(b) <= (a.to ?? Infinity) + 1e-6));
  } else throw new Error('Give id, or character with all:true or from/to.');
  const left = C.blocks.filter((b) => !gone.includes(b)); const sol = left.length ? await solveChar(C.character, left) : null;
  for (const b of gone) removeDialogue(b);
  C.blocks = left; C.dirty = true; scn.perf.pending = true; if (sol) perfPlans.set(C.character, sol); else perfPlans.delete(C.character);
  return { removed: gone.map((b) => b.id), remaining: left.length, note: left.length ? PERF_NOTE : 'No actions left: the character returns to its rest pose when the performance is next applied.' };
}
function defineActionCmd(a) {
  const names = Array.isArray(a.character) ? a.character : [a.character]; if (!names.filter(Boolean).length) throw new Error('define_action needs character (a name or a list of names).');
  const key = String(a.name || '').trim().replace(/[^A-Za-z0-9_-]/g, '_'); if (!key) throw new Error('define_action needs a name (letters, digits, _ or -).');
  if (BUILTIN_ACTIONS.includes(key.toLowerCase())) throw new Error(`"${key}" is a built-in action name.`);
  const def = cleanCustom(a); const done = [];
  for (const raw of names) { const n = perfCharacter(raw); const C = perfOf(n); C.custom[key] = def; if (C.blocks.some((b) => b.action === key)) { C.dirty = true; scn.perf.pending = true; } done.push(n); }
  return { action: key, duration: def.duration, loop: def.loop, bones: Object.keys(def.tracks), defined_for: done, note: 'Use it with act {character, action:"' + key + '"}. Keys are like set_keyframe on the bone (Euler degrees in the bone\'s own axes), times in seconds from the start of the action; it is blended in and out like a library clip.' };
}
async function listActionsCmd(a = {}) {
  const list = await libClips();
  const custom = Object.fromEntries(Object.entries(scn.perf.chars).filter(([n, C]) => (!a.character || n === a.character) && Object.keys(C.custom).length).map(([n, C]) => [n, Object.fromEntries(Object.entries(C.custom).map(([k, d]) => [k, { duration: d.duration, loop: d.loop, bones: Object.keys(d.tracks) }]))]));
  return { library_clips: list.map((c) => c.name), custom, built_in: { hold: 'keep the pose (dialogue, emotion or camera only)', idle: 'stand (idle clip)', turn: 'turn on the spot (facing, look_at or target_position)', place: 'jump to target_position / facing at start_time' },
    note: 'Any library clip name works as the action. Clips with walk/run/jog/sneak/... in the name travel when you give target_position (x right, y forward, z up) or distance; other clips play where the character stands.' };
}
const charSummary = (n) => {
  const C = scn.perf.chars[n]; const sol = perfPlans.get(n);
  return { character: n, height: C.profile.height ? +C.profile.height.toFixed(3) : null, rigged: !!C.profile.rigged, start_position: C.profile.initial ? r3(C.profile.initial.p) : null, custom_actions: Object.keys(C.custom),
    actions: C.blocks.map((b) => blockSummary(b, sol && sol.segments.find((s) => s.id === b.id))) };
};
async function getPerformanceCmd(a = {}, force = false) {
  const r = await flushPerformance({ force, collisions: a.collisions }); if (r && r.error) throw new Error(r.error);
  const names = a.character ? [perfCharacter(a.character)] : Object.keys(scn.perf.chars).filter((n) => scn.perf.chars[n].blocks.length || Object.keys(scn.perf.chars[n].custom).length);
  const need = names.filter((n) => scn.perf.chars[n].blocks.length && !perfPlans.has(n)); if (need.length) await solveAll(need);
  return { clip: scn.perf.clip, characters: names.map(charSummary), last_solve: scn.perf.report, camera_keys_from_actions: scn.perf.camTimes.length };
}
function perfFile(name) {
  const C = scn.perf.chars[name]; const { height, rigged, strides, emoCh } = C.profile;
  return { format: PERF_FORMAT, character: name, profile: { height, rigged, strides, emoCh }, custom: C.custom, blocks: C.blocks, saved: new Date().toISOString() };
}
function loadPerfFile(d) {
  if (!d || d.format !== PERF_FORMAT || !d.character || !Array.isArray(d.blocks)) return false;
  scn.perf.chars[d.character] = { character: d.character, blocks: d.blocks, custom: d.custom || {}, profile: d.profile || {}, dirty: false, written: true };
  return true;
}

const commands = {
  act: (a) => actCmd(a),
  edit_action: (a) => editActionCmd(a),
  remove_action: (a) => removeActionCmd(a),
  define_action: (a) => defineActionCmd(a),
  list_actions: (a) => listActionsCmd(a),
  get_performance: (a) => getPerformanceCmd(a),
  solve_performance: (a) => getPerformanceCmd(a, true),
  set_parent: (a) => setParent(a),
  get_parents: (a) => getParents(a),
  get_visemes: (a) => getVisemes(a),
  lip_sync: (a) => lipSync(a),
  clear_lipsync: (a) => clearLipSync(a),
  add_dialogue: (a) => addDialogue(a),
  add_subtitles: (a) => addSubtitles(a),
  set_subtitle_style: (a) => setSubtitleStyle(a),
  list_subtitles: () => ({ ...subtitleOut(), srt_file: subtitlesFile().name }),
  clear_subtitles: (a) => clearSubtitles(a),
  get_promo: () => ({ promo: promoOut(), note: promoOut() ? 'Inserted at the enabled positions of every rendered video.' : 'No clip stored. The person adds it in the Scenes tab.' }),
  set_promo: (a) => setPromo(a),
  set_physics: (a) => setPhysics(a),
  set_physics_world: (a) => setPhysicsWorld(a),
  simulate_physics: (a) => simulatePhysics(a),
  get_physics: () => getPhysics(),
  clear_physics_bake: () => clearPhysicsBake(),
  get_hierarchy: (a) => hierarchy(a),
  get_mesh_info: (a) => meshInfo(a.object, a.slices),
  list_library: (a) => {
    const by = {}; const q = (a.search || '').toLowerCase();
    lib.filter((e) => (!a.category || e.cat === a.category) && (!q || e.name.toLowerCase().includes(q))).forEach((e) => (by[e.cat] ??= []).push({ name: e.name, kind: e.kind, size_kb: Math.round(e.size / 1024), in_scene: e.node || false }));
    return { total_fbx_files: lib.length, categories: by, note: 'Characters are unrigged T-poses; animations are rig-only files used with apply_clip; composed_scenes are pre-assembled copies of the other assets.' };
  },
  add_assets: async (a) => {
    const entries = resolveEntries(a); if (!entries.length) throw new Error('Give category, names or paths.');
    if (entries.length > 40) throw new Error(`That is ${entries.length} files; add at most 40 at a time (phone memory).`);
    return { results: await addMany(entries, false) };
  },
  remove_asset: (a) => { removeAsset(a.name); return { removed: a.name }; },
  suggest_rig: (a) => suggestRigFor(a.object),
  auto_rig: (a) => autoRig(a.object),
  create_armature: (a) => createArmature(a.object, a.joints),
  list_animations: () => listAnimations(),
  apply_clip: (a) => applyClip(a),
  set_morph: (a) => setMorph(a),
  reset_pose: () => { restPose(); refreshFields(); return { ok: true }; },
  set_transform: (a) => {
    const o = find(a.node); setTransform(a.node, engineArgs(a, a.node));
    if (o.parent === root) rest.set(o.name, { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() }); // placing a top-level object moves its rest pose
    refreshFields(); return readTransform(o, true);
  },
  set_visibility: (a) => {
    const c = getClip(a.clip); const o = find(a.node); const t = a.time ?? curTime;
    const tr = (c.tracks[a.node] ??= { p: [], q: [], s: [], v: [], m: {} }); tr.v ??= [];
    put(tr.v, [t, a.visible ? 1 : 0]); c.duration = Math.max(c.duration, t); syncAnimUI();
    return { node: o.name, clip: c.name, visibility_keys: tr.v };
  },
  show_between: (a) => {
    const c = getClip(a.clip); const o = find(a.node);
    const tr = (c.tracks[a.node] ??= { p: [], q: [], s: [], v: [], m: {} }); tr.v ??= [];
    showBetween(tr.v, +a.start || 0, a.end == null ? null : +a.end); c.duration = Math.max(c.duration, +a.end || +a.start || 0); syncAnimUI();
    return { node: o.name, clip: c.name, visibility_keys: tr.v, note: 'Hidden before start' + (a.end != null ? ' and after end' : '') + '. Hidden objects are not drawn and have no collider.' };
  },
  begin_scene: (a) => beginScene(a.name),
  open_scene: (a) => openScene(a.name),
  list_scenes: () => listScenes(),
  delete_scene: (a) => deleteScene(a.name),
  reorder_scenes: (a) => reorderScenes(a.order),
  list_audio: (a) => listAudio(a),
  set_audio: (a) => setAudio(a),
  clear_audio: (a) => { const n = scn.audio.length; scn.audio = a.file ? scn.audio.filter((c) => c.file !== findAudio(a.file)) : []; syncCamUI(); saveSoon(); return { removed: n - scn.audio.length, cues: scn.audio }; },
  get_scene_audio: () => ({ cues: scn.audio, scene_length: +renderDuration().toFixed(2) }),
  set_keyframe: (a) => {
    const c = getClip(a.clip); if (c.name !== activeClip) { activeClip = c.name; syncAnimUI(); }
    const t = a.time ?? curTime; seek(t, c);
    const any = a.position || a.rotation || a.quaternion || a.scale;
    if (any) setTransform(a.node, engineArgs(a, a.node));
    const o = find(a.node);
    const r = rest.get(a.node);
    const scaleMoved = r && o.scale.toArray().some((x, i) => Math.abs(x - r.s[i]) > 1e-6);
    const ch = any ? [a.position && 'p', (a.rotation || a.quaternion) && 'q', a.scale && 's'].filter(Boolean) : ['p', 'q', ...(scaleMoved ? ['s'] : [])];
    recordKey(c, a.node, t, ch); refreshFields();
    return { clip: c.name, node: a.node, time: t, channels: ch };
  },
  clear_keyframes: (a) => { const c = getClip(a.clip); if (a.node) delete c.tracks[a.node]; else c.tracks = {}; syncAnimUI(); return clipSummary(); },
  set_clip: (a) => { ensureClip(san(a.name), a); return clipSummary(); },
  list_clips: () => clipSummary(),
  seek: (a) => { const c = getClip(a.clip); activeClip = c.name; seek(a.time, c); return { time: curTime }; },
  play: (a) => { const c = getClip(a.clip); activeClip = c.name; curTime = a.from ?? 0; playing = true; updPlay(); return { playing: c.name }; },
  stop: () => { playing = false; updPlay(); return { stopped: true }; },
  set_render_settings: (a) => {
    if (a.clip) getClip(a.clip);
    rcfg = cleanSettings(a, rcfg); lightsFor(); syncCamUI(); saveSoon();
    return { settings: rcfg, length_seconds: renderDuration(), frames: Math.round(renderDuration() * rcfg.fps) };
  },
  camera_set_keys: (a) => {
    const incoming = (a.keys || []).map((k) => ({ ...k, time: k.time ?? k.t, ...(k.position ? { position: uV(k.position) } : {}), ...(k.look_at ? { look_at: uV(k.look_at) } : {}), ...(k.look_offset ? { look_offset: uV(k.look_offset) } : {}) }));
    setCamera(a.replace ? incoming : mergeRaw(camRaw, incoming));
    return camera_summary();
  },
  camera_orbit: (a) => {
    const center = a.center ? uV(a.center) : (a.node ? resolveNode(a.node) : null); if (!center) throw new Error('Give center [x,y,z] or a node name that exists in the scene.');
    const keys = orbitKeys({ ...a, center, look_at_node: a.look_at_node || a.node, ...(a.look_offset ? { look_offset: uV(a.look_offset) } : {}) });
    setCamera(a.replace ? keys : mergeRaw(camRaw, keys));
    return camera_summary();
  },
  camera_clear: () => { camRaw = []; camKeys = []; if (camView) { camView = false; $('#camview').checked = false; camBackground(); } syncCamUI(); saveSoon(); return camera_summary(); },
  camera_get: () => camera_summary(),
  render_video: (a) => startRender({ name: a.name, scenes: a.scenes, backend: a.backend }),
  render_status: () => renderStatus(),
  name_scene: (a) => {
    const name = setSceneName(a.name);
    const files = [...proj.written].filter(([rel]) => rel.startsWith('animations/' + name + '/')).map(([rel]) => rel);
    return { scene: name, folder: 'animations/' + name, files };
  },
  get_screenshot: (a) => screenshot(a),
  export_animation: async () => exportZip(),
};

/* ------------------------------------------------------------------ relay link */
const EDITS = new Set(['act', 'edit_action', 'remove_action', 'define_action', 'add_assets', 'remove_asset', 'auto_rig', 'create_armature', 'apply_clip', 'set_morph', 'reset_pose', 'set_transform', 'set_keyframe', 'clear_keyframes', 'set_clip', 'set_visibility', 'show_between', 'set_physics']);
let ws = null, wanted = false;
const logEl = $('#log'); const logLines = [];
function log(msg) { logLines.push(new Date().toLocaleTimeString() + '  ' + msg); if (logLines.length > 40) logLines.shift(); logEl.textContent = logLines.slice().reverse().join('\n'); }
function setLink(on, text) { $('#dot').classList.toggle('on', on); $('#linkstate').textContent = text; }
function openSocket() {
  const base = $('#url').value.trim().replace(/\/+$/, ''); const tok = $('#token').value.trim();
  if (!base) return toast('Enter the relay address.');
  if (ws) { ws.onclose = null; ws.close(); }
  setLink(false, 'Connecting…');
  ws = new WebSocket(`${base}/app?token=${encodeURIComponent(tok)}`);
  ws.onopen = () => { setLink(true, 'Connected'); log('connected'); refreshVideos().catch(() => {}); };
  ws.onclose = () => { setLink(false, wanted ? 'Reconnecting…' : 'Not connected'); if (wanted) setTimeout(openSocket, 3000); };
  ws.onerror = () => log('connection error');
  // Commands run strictly one after another, so two requests can never touch the scene (or the autosave) at the same time.
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    busyCmds++;
    cmdChain = cmdChain.then(() => runCommand(m)).catch(() => {}).finally(() => { busyCmds--; });
  };
}
let cmdChain = Promise.resolve();
async function runCommand(m) {
  kick(1500);
  const sock = ws; const reply = (o) => { try { if (sock && sock.readyState === 1) sock.send(JSON.stringify({ id: m.id, ...o })); } catch { /* link dropped */ } };
  try {
    const fn = commands[m.cmd]; if (!fn) throw new Error('Unknown command ' + m.cmd);
    const perfNote = await perfBeforeCommand(m.cmd); // pending actions are applied (and collisions checked) before anything looks at or saves the scene
    let result = await fn(m.args || {}); log(m.cmd + ' ok');
    if (perfNote && result && typeof result === 'object' && !Array.isArray(result)) result = { ...result, performance_update: perfNote }; if (EDITS.has(m.cmd)) markDirty(); else saveSoon();
    if (m.cmd !== 'name_scene' && needsSceneName()) { // ask Claude for a scene name before the animations are filed into a folder
      const notice = 'ACTION REQUIRED: two or more objects are animated, so the animations will be saved in a scene folder. Call name_scene now with one short, descriptive name for the whole scene (letters, digits, _ or -, no spaces, e.g. Bank_Heist_Lobby). Until then the files stay in animations/.';
      result = (result && typeof result === 'object' && !Array.isArray(result)) ? { ...result, action_required: notice } : { result, action_required: notice };
    }
    reply({ ok: true, result });
  } catch (err) { log(m.cmd + ' failed: ' + (err && err.message)); reply({ ok: false, error: String((err && err.message) || err) }); }
  kick(1500); await sleep(MEM.gap); // a short gap so the screen can draw between commands
}
$('#connect').addEventListener('click', () => {
  wanted = true; try { localStorage.setItem('link', JSON.stringify({ url: $('#url').value, tok: $('#token').value })); } catch {}
  keepAlive(true);
  openSocket();
});
$('#disconnect').addEventListener('click', () => { wanted = false; if (ws) ws.close(); keepAlive(false); });
// Android shell: keep the app running in the background while linked (foreground service). No-op elsewhere.
function keepAlive(on) { try { if (window.Android && window.Android.setKeepAlive) window.Android.setKeepAlive(on); } catch {} }
try { const s = JSON.parse(localStorage.getItem('link') || 'null'); if (s) { $('#url').value = s.url || ''; $('#token').value = s.tok || ''; } } catch {}

/* ------------------------------------------------------------------ shell wiring */
for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'touchstart', 'touchmove', 'keydown', 'input', 'change', 'click']) document.addEventListener(ev, () => kick(), { passive: true, capture: true });
window.addEventListener('resize', () => kick());
{ const lm = document.getElementById('lightmode'); if (lm) { lm.checked = MEM.light; lm.addEventListener('change', () => { try { localStorage.setItem('lightMode', lm.checked ? 'on' : 'off'); } catch { /* ignore */ } toast('Light mode ' + (lm.checked ? 'on' : 'off') + '. Close and reopen the app to apply it.'); }); } }
$('#loadbtn').addEventListener('click', () => $('#zipin').click());
$('#libq').addEventListener('input', buildLibrary);
$('#autorig').addEventListener('click', (e) => runBusy(e.currentTarget, async () => {
  if (!selected) return toast('Select a character first.');
  let o = selected; while (o.parent && o.parent !== root) o = o.parent;
  const r = autoRig(o.name); toast(`${o.name} rigged (${r.bones.length} bones).`);
}));
$('#folderbtn').addEventListener('click', () => {
  const n = native(); if (!n || !n.pickProjectFolder) return toast('Opening folders needs the Android app or the Windows app.');
  const r = JSON.parse(n.pickProjectFolder()); if (!r.ok) toast(r.error);
});
if (native() && native().pickProjectFolder) $('#folderbtn').hidden = false;
setProjLabel();
$('#zipin').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openZip(f).catch((err) => { setStatus('Failed to load'); toast(err.message); }); e.target.value = ''; });
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === 'p-' + b.dataset.tab));
  if (b.dataset.tab === 'videos') refreshVideos().catch(() => {}); else if (b.dataset.tab === 'scenes') syncScenesUI();
});

buildTree(); buildLibrary(); syncAnimUI();
let last = performance.now();
renderer.setAnimationLoop((now) => {
  if (document.hidden || now - last < MEM.minFrameMs) return; // idle while hidden; 25 fps in light mode
  if (MEM.light && !playing && now > drawUntil && now - lastDraw < 1000) return; // light mode draws only while something changes (and once a second)
  lastDraw = now;
  const dt = (now - last) / 1000; last = now;
  if (playing && activeClip) {
    const c = clips[activeClip]; const cv = camView && camKeys.length; const end = cv ? renderDuration() : c.duration; curTime += dt;
    if (curTime > end) { if (!cv && c.loop) curTime = curTime % (c.duration || 1); else { curTime = end; playing = false; updPlay(); refreshFields(); } }
    sample(c, cv ? clipTime(curTime, c) : curTime); syncTime();
  }
  syncShells(); orbit.update(); drawFrame();
});
