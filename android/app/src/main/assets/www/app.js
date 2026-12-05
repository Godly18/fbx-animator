import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { unzipSync, zipSync, strToU8 } from 'three/addons/libs/fflate.module.js';
import { suggestJoints, skinWeights } from './rigmath.js';

/* ------------------------------------------------------------------ helpers */
const V3 = THREE.Vector3, Q = THREE.Quaternion;
const $ = (s) => document.querySelector(s);
const rnd = (a, n = 4) => a.map((x) => +x.toFixed(n));
const san = (s) => String(s || 'node').replace(/[^A-Za-z0-9_-]/g, '_');
const stem = (s) => san(String(s).replace(/\.[^.]+$/, ''));
const eul = (a) => new THREE.Euler(...a.map(THREE.MathUtils.degToRad), 'XYZ');
const eulDeg = (q) => { const e = new THREE.Euler().setFromQuaternion(q, 'XYZ'); return [e.x, e.y, e.z].map(THREE.MathUtils.radToDeg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15171b);
scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3f4b, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(4, 8, 6); scene.add(sun);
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
const helpers = [];         // skeleton line helpers
let selected = null;

function uniq(base) { let k = base, i = 2; while (used.has(k)) k = `${base}_${i++}`; used.add(k); return k; }
function register(obj) { obj.traverse((o) => { o.name = uniq(san(o.name || o.type)); }); }
function indexNodes() { nodes = new Map(); root.traverse((o) => { if (o !== root) nodes.set(o.name, o); }); }
function snapshotRest() {
  root.traverse((o) => { if (o !== root && !rest.has(o.name)) rest.set(o.name, { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() }); });
}
function refresh() { indexNodes(); snapshotRest(); buildTree(); }
function find(n) { const o = nodes.get(n); if (!o) throw new Error(`No node named "${n}". Call get_hierarchy to see valid names.`); return o; }
function hasRig(o) { let r = false; o.traverse((c) => { if (c.isSkinnedMesh) r = true; }); return r; }
function restPose() {
  for (const [n, r] of rest) { const o = nodes.get(n); if (!o) continue; o.position.fromArray(r.p); o.quaternion.fromArray(r.q); o.scale.fromArray(r.s); }
  root.updateMatrixWorld(true);
}

function clearScene() {
  tc.detach(); selected = null;
  [...root.children].forEach((c) => root.remove(c));
  helpers.splice(0).forEach((h) => scene.remove(h));
  used.clear(); rest.clear(); rigs.length = 0; nodes = new Map(); lib.forEach((e) => { e.node = null; });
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

function indexZip(data) {
  const files = [];
  // returning false skips decompression, so this only reads the zip's file list
  unzipSync(data, { filter: (f) => { if (!f.name.endsWith('/') && !f.name.includes('__MACOSX')) files.push({ path: f.name, size: f.originalSize }); return false; } });
  const split = files.map((f) => f.path.split('/'));
  const strip = split.length && split.every((p) => p.length > 1 && p[0] === split[0][0]) ? 1 : 0;
  lib = []; texFiles = [];
  files.forEach((f, i) => {
    const parts = split[i].slice(strip); const base = parts[parts.length - 1]; const ext = base.split('.').pop().toLowerCase();
    const cat = parts.length > 1 ? parts[0] : '(top level)';
    if (ext === 'fbx') lib.push({ path: f.path, cat, name: stem(base), size: f.size, node: null, kind: cat === 'characters' ? 'character' : cat === 'animations' ? 'animation' : cat === 'composed_scenes' ? 'composed' : 'asset' });
    else if (IMG.has(ext) && cat !== 'previews' && parts.length > 1) texFiles.push({ path: f.path, cat, base });
  });
  const rank = (c) => { const i = CAT_ORDER.indexOf(c); return i < 0 ? 99 : i; };
  lib.sort((a, b) => rank(a.cat) - rank(b.cat) || a.cat.localeCompare(b.cat) || a.name.localeCompare(b.name));
}
const extract = (path) => unzipSync(zipData, { filter: (f) => f.name === path })[path];

function textureMap(e) {
  const map = {};
  for (const t of texFiles.filter((x) => x.cat === e.cat)) {
    if (!texCache.has(t.path)) texCache.set(t.path, URL.createObjectURL(new Blob([extract(t.path)])) + '#' + t.base);
    map[t.base.toLowerCase()] = texCache.get(t.path);
  }
  return map;
}
function loadManager(map) {
  const mgr = new THREE.LoadingManager();
  mgr.setURLModifier((u) => { const b = decodeURIComponent(u.split(/[\\/]/).pop().split('#')[0].split('?')[0]).toLowerCase(); return map[b] || u; });
  mgr.addHandler(/\.tga$/i, new TGALoader(mgr));
  return mgr;
}
async function parseFbx(e) {
  const url = URL.createObjectURL(new Blob([extract(e.path)]));
  try { return await new FBXLoader(loadManager(textureMap(e))).loadAsync(url + '#' + e.path.split('/').pop()); }
  finally { URL.revokeObjectURL(url); }
}

function convertClip(ac, mapName) {
  const c = { name: ac.name, duration: ac.duration, fps: 30, loop: true, tracks: {} };
  const keyOf = { position: 'p', quaternion: 'q', scale: 's' };
  for (const t of ac.tracks) {
    const i = t.name.lastIndexOf('.'); const node = mapName(t.name.slice(0, i)); const k = keyOf[t.name.slice(i + 1)];
    if (!node || !k) continue;
    const w = k === 'q' ? 4 : 3; const tr = (c.tracks[node] ??= { p: [], q: [], s: [], m: {} });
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

async function addAsset(path) {
  const e = lib.find((x) => x.path === path); if (!e) throw new Error('Not in the library: ' + path);
  if (e.kind === 'animation') return loadAnimSource(e);
  if (e.node && nodes.has(e.node)) return { name: e.node, already_in_scene: true };
  const obj = await parseFbx(e);
  obj.name = e.name;
  const orig = []; obj.traverse((o) => orig.push([o.name, o]));
  register(obj);
  const map = new Map(); orig.forEach(([n, o]) => { if (!map.has(n)) map.set(n, o.name); });
  obj.traverse((o) => { if (o.isMesh) o.frustumCulled = false; });
  const first = !root.children.length;
  if (e.kind === 'character') obj.position.x = lib.filter((x) => x.kind === 'character' && x.node).length * 2.6; // line characters up so T-poses do not overlap
  root.add(obj); e.node = obj.name;
  const imported = importEmbedded(obj, map);
  refresh(); if (first) frameAll(); syncAnimUI();
  const morphs = []; obj.traverse((o) => { if (o.morphTargetDictionary && !morphs.length) morphs.push(...Object.keys(o.morphTargetDictionary)); });
  return { name: obj.name, kind: e.kind, rigged: hasRig(obj), embedded_clips: imported, morph_targets: morphs.length };
}

function removeAsset(name) {
  const o = find(name); if (o.parent !== root) throw new Error('Only top-level objects can be removed.');
  const drop = (obj) => {
    obj.traverse((n) => { used.delete(n.name); rest.delete(n.name); for (const c of Object.values(clips)) delete c.tracks[n.name]; if (n.geometry) n.geometry.dispose(); });
    root.remove(obj);
  };
  const ri = rigs.findIndex((r) => r.object === o.name);
  if (ri >= 0) {
    const r = rigs[ri]; const arm = nodes.get(r.armature); if (arm) drop(arm);
    const h = helperFor.get(r.armature); if (h) { scene.remove(h); helpers.splice(helpers.indexOf(h), 1); helperFor.delete(r.armature); }
    rigs.splice(ri, 1);
  }
  drop(o);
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
    await sleep(0);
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
  const cands = source
    ? anims.filter((x) => x.name.toLowerCase() === String(source).toLowerCase() || x.path === source)
    : [...anims.filter((x) => x.name === `anim_${clip}`), ...anims.filter((x) => /allclips/i.test(x.name))];
  for (const e of cands) { await loadAnimSource(e); const ac = animSrc.get(e.path).clips.find((c) => c.name === clip); if (ac) return { ac, s: animSrc.get(e.path) }; }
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
  for (const [node, tr] of Object.entries(conv.tracks)) {
    if (node === hipsName) tr.p = tr.p.map(([t, x, y, z]) => [t, tRest[0] + (x - sRest[0]) * ratio, tRest[1] + (y - sRest[1]) * ratio, tRest[2] + (z - sRest[2]) * ratio]);
    c.tracks[node] = { p: tr.p, q: tr.q, s: [], m: {} };
  }
  c.duration = Math.max(c.duration, ac.duration);
  activeClip = name; syncAnimUI(); seek(0, c);
  return { clip: name, character: rig.object, bones_animated: Object.keys(conv.tracks).length, duration: +c.duration.toFixed(3) };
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
  clearScene(); texCache.clear(); animSrc.clear(); helperFor.clear();
  indexZip(zipData);
  refresh(); buildLibrary(); syncAnimUI();
  setStatus(`${lib.length} FBX file${lib.length === 1 ? '' : 's'} indexed`);
  toast(lib.length ? 'Zip indexed. Add what you need from the Library tab.' : 'No .fbx files found in that zip.');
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
}
function readTransform(o) {
  o.updateWorldMatrix(true, false);
  const wp = new V3(), wq = new Q(), ws = new V3(); o.matrixWorld.decompose(wp, wq, ws);
  return {
    node: o.name,
    local: { position: rnd(o.position.toArray()), rotation_deg: rnd(eulDeg(o.quaternion), 2), quaternion: rnd(o.quaternion.toArray(), 5), scale: rnd(o.scale.toArray()) },
    world: { position: rnd(wp.toArray()), rotation_deg: rnd(eulDeg(wq), 2), scale: rnd(ws.toArray()) },
  };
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
  const t = readTransform(selected)[space];
  const vals = { p: t.position, r: t.rotation_deg, s: t.scale };
  inputs.forEach((i) => { if (document.activeElement !== i) i.value = vals[i.dataset.k][+i.dataset.ax]; });
}
inputs.forEach((i) => i.addEventListener('change', () => {
  if (!selected) return;
  const get = (k) => inputs.filter((x) => x.dataset.k === k).map((x) => parseFloat(x.value) || 0);
  setTransform(selected.name, { position: get('p'), rotation: get('r'), scale: get('s'), space });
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
    position: rnd(o.position.toArray(), 3), rotation_deg: rnd(eulDeg(o.quaternion), 1), scale: rnd(o.scale.toArray(), 3),
  };
  if (o.userData && o.userData.std) info.standard_bone = o.userData.std;
  if (o.morphTargetDictionary) info.morph_targets = Object.keys(o.morphTargetDictionary);
  const kids = o.children.filter((c) => !c.isLight);
  if (kids.length) {
    if (depth >= max) info.children_hidden = kids.length;
    else info.children = kids.map((k) => nodeInfo(k, depth + 1, max));
  }
  return info;
}
function countNodes(o) { let n = 0; o.traverse(() => n++); return n; }

function hierarchy(a = {}) {
  const list = a.object ? [find(a.object)] : root.children;
  const max = a.depth ?? 4;
  return {
    conventions: { up: '+Y', character_faces: '+Z', character_left: '+X', rotation: 'Euler XYZ in degrees, local rotation relative to parent', units: 'scene units as imported (FBX files are often in centimetres)' },
    objects: list.map((o) => {
      const b = new THREE.Box3().setFromObject(o);
      const e = lib.find((x) => x.node === o.name);
      return { name: o.name, kind: /__Armature$/.test(o.name) ? 'armature' : e ? e.kind : 'object', rigged: hasRig(o), has_mesh: hasMesh(o), node_count: countNodes(o), world_bbox: { min: rnd(b.min.toArray(), 3), max: rnd(b.max.toArray(), 3) }, ...(a.summary ? {} : { tree: nodeInfo(o, 0, max) }) };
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
    world_bbox: { min: rnd(box.min.toArray(), 3), max: rnd(box.max.toArray(), 3), size: rnd(size.toArray(), 3) },
    note: 'Slices run bottom to top. Each row gives the extent of vertices in that height band (world space). In a T-pose the widest X rows are the arms.',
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

function createArmature(objName, joints) {
  const obj = find(objName);
  if (!Array.isArray(joints) || joints.length < 2) throw new Error('Provide at least 2 joints.');
  const meshes = []; obj.traverse((m) => { if (m.isMesh && !m.isSkinnedMesh) meshes.push(m); });
  if (!meshes.length) throw new Error(hasRig(obj) ? `"${objName}" is already rigged.` : `"${objName}" has no meshes to skin.`);
  const id = san(objName);
  const box = new THREE.Box3().setFromObject(obj); const height = box.getSize(new V3()).y || 1;
  const armature = new THREE.Group(); armature.name = uniq(`${id}__Armature`); root.add(armature);
  const byStd = new Map(); const list = [];
  try {
    for (const j of joints) {
      if (byStd.has(j.name)) throw new Error(`Duplicate joint "${j.name}".`);
      if (j.parent && !byStd.has(j.parent)) throw new Error(`Joint "${j.name}": parent "${j.parent}" must be listed before it.`);
      const b = new THREE.Bone(); b.name = uniq(`${id}__${j.name}`); b.userData.std = j.name;
      const wp = new V3(...j.position);
      const rec = { std: j.name, bone: b, world: wp, parent: j.parent || null };
      if (j.parent) { const p = byStd.get(j.parent); p.bone.add(b); b.position.copy(wp).sub(p.world); }
      else { armature.add(b); b.position.copy(wp); }
      byStd.set(j.name, rec); list.push(rec);
    }
  } catch (err) { root.remove(armature); list.forEach((r) => used.delete(r.bone.name)); used.delete(armature.name); throw err; }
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
  const h = new THREE.SkeletonHelper(armature); h.visible = $('#skel').checked; scene.add(h); helpers.push(h); helperFor.set(armature.name, h);
  rigs.push({ id, object: objName, armature: armature.name, bones: list.map((r) => ({ node: r.bone.name, standard: r.std, parent: r.parent ? byStd.get(r.parent).bone.name : null })) });
  refresh();
  return { armature: armature.name, bones: list.map((r) => r.bone.name), skinned_meshes: meshes.length, weighting: 'automatic, nearest bone segment (up to 4 influences per vertex); face morph targets kept' };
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
function lerpKeys(keys, t) {
  const [a, b, f] = seg(keys, t); const out = [];
  for (let i = 1; i < a.length; i++) out.push(a[i] + (b[i] - a[i]) * f); return out;
}
function slerpKeys(keys, t) {
  const [a, b, f] = seg(keys, t);
  return new Q().fromArray(a, 1).slerp(new Q().fromArray(b, 1), f).toArray();
}
function seg(keys, t) {
  if (t <= keys[0][0]) return [keys[0], keys[0], 0];
  const L = keys[keys.length - 1]; if (t >= L[0]) return [L, L, 0];
  let i = 0; while (keys[i + 1][0] < t) i++;
  const a = keys[i], b = keys[i + 1]; return [a, b, (t - a[0]) / (b[0] - a[0])];
}
function sample(c, t) {
  for (const [n, tr] of Object.entries(c.tracks)) {
    const o = nodes.get(n); if (!o) continue;
    if (tr.p.length) o.position.fromArray(lerpKeys(tr.p, t));
    if (tr.q.length) o.quaternion.fromArray(slerpKeys(tr.q, t));
    if (tr.s.length) o.scale.fromArray(lerpKeys(tr.s, t));
    for (const [mn, arr] of Object.entries(tr.m || {})) { const i = o.morphTargetDictionary && o.morphTargetDictionary[mn]; if (i !== undefined && arr.length) o.morphTargetInfluences[i] = lerpKeys(arr, t)[0]; }
  }
  root.updateMatrixWorld(true);
}
function put(arr, key) {
  const i = arr.findIndex((k) => Math.abs(k[0] - key[0]) < 1e-4);
  if (i >= 0) arr[i] = key; else { arr.push(key); arr.sort((x, y) => x[0] - y[0]); }
}
function recordKey(c, node, t, ch) {
  const o = find(node); const tr = (c.tracks[node] ??= { p: [], q: [], s: [], m: {} }); const r = rest.get(node);
  const cur = { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() };
  for (const k of ch) { if (t > 1e-4 && !tr[k].length && r) put(tr[k], [0, ...r[k]]); put(tr[k], [t, ...cur[k]]); }
  c.duration = Math.max(c.duration, t); syncAnimUI();
}
function seek(t, c = getClip()) { curTime = Math.max(0, t); sample(c, curTime); syncTime(); refreshFields(); }

function toThree(c) {
  const tr = []; const flat = (k) => k.flatMap((x) => x.slice(1)), times = (k) => k.map((x) => x[0]);
  for (const [n, t] of Object.entries(c.tracks)) {
    if (t.p.length) tr.push(new THREE.VectorKeyframeTrack(n + '.position', times(t.p), flat(t.p)));
    if (t.q.length) tr.push(new THREE.QuaternionKeyframeTrack(n + '.quaternion', times(t.q), flat(t.q)));
    if (t.s.length) tr.push(new THREE.VectorKeyframeTrack(n + '.scale', times(t.s), flat(t.s)));
    for (const [mn, arr] of Object.entries(t.m || {})) if (arr.length) tr.push(new THREE.NumberKeyframeTrack(`${n}.morphTargetInfluences[${mn}]`, times(arr), arr.map((x) => x[1])));
  }
  return new THREE.AnimationClip(c.name, c.duration, tr);
}
function clipSummary() {
  return Object.values(clips).map((c) => ({
    name: c.name, duration: c.duration, fps: c.fps, loop: c.loop, active: c.name === activeClip,
    animated_nodes: Object.fromEntries(Object.entries(c.tracks).map(([n, t]) => [n, { position_keys: t.p.length, rotation_keys: t.q.length, scale_keys: t.s.length, morph_channels: Object.keys(t.m || {}).length }])),
  }));
}

// animate UI
function syncAnimUI() {
  const sel = $('#clip'); sel.textContent = '';
  Object.keys(clips).forEach((n) => { const o = document.createElement('option'); o.value = n; o.textContent = n; o.selected = n === activeClip; sel.appendChild(o); });
  const c = activeClip && clips[activeClip];
  if (c) { $('#dur').value = c.duration; $('#fps').value = c.fps; $('#loop').checked = c.loop; $('#time').max = c.duration; }
  syncTime(); renderKeys();
}
function syncTime() { $('#time').value = curTime; $('#timeval').textContent = curTime.toFixed(2) + ' s'; }
function renderKeys() {
  const el = $('#keys'); el.textContent = '';
  const c = activeClip && clips[activeClip]; if (!c || !selected || !c.tracks[selected.name]) return;
  const tr = c.tracks[selected.name]; const ts = [...new Set([...tr.p, ...tr.q, ...tr.s, ...Object.values(tr.m || {}).flat()].map((k) => +k[0].toFixed(3)))].sort((a, b) => a - b);
  ts.forEach((t) => { const b = document.createElement('button'); b.textContent = t.toFixed(2); b.onclick = () => seek(t); el.appendChild(b); });
}
$('#clip').addEventListener('change', (e) => { activeClip = e.target.value; syncAnimUI(); seek(0); });
$('#addclip').addEventListener('click', () => { const n = san($('#newclip').value.trim()); if (!n || n === 'node') return toast('Enter a clip name.'); $('#newclip').value = ''; ensureClip(n); });
['dur', 'fps'].forEach((id) => $('#' + id).addEventListener('change', () => { const c = getClip(); c.duration = Math.max(0.1, parseFloat($('#dur').value) || 2); c.fps = Math.max(1, parseInt($('#fps').value) || 30); syncAnimUI(); }));
$('#loop').addEventListener('change', (e) => { getClip().loop = e.target.checked; });
$('#time').addEventListener('input', (e) => { playing = false; updPlay(); seek(parseFloat(e.target.value)); });
function updPlay() { $('#play').textContent = playing ? 'Pause' : 'Play'; }
$('#play').addEventListener('click', () => { const c = getClip(); if (!playing && curTime >= c.duration) curTime = 0; playing = !playing; updPlay(); });
document.querySelectorAll('[data-key]').forEach((b) => b.addEventListener('click', () => {
  if (!selected) return toast('Select a node first.');
  const ch = b.dataset.key.split(''); recordKey(getClip(), selected.name, curTime, ch); toast(`Key set at ${curTime.toFixed(2)} s`);
}));
$('#delkey').addEventListener('click', () => {
  if (!selected) return; const c = getClip(); const tr = c.tracks[selected.name]; if (!tr) return;
  ['p', 'q', 's'].forEach((k) => { tr[k] = tr[k].filter((x) => Math.abs(x[0] - curTime) > 1e-3); }); renderKeys();
});

function recordMorph(c, node, name, t, v) {
  const tr = (c.tracks[node] ??= { p: [], q: [], s: [], m: {} }); tr.m ??= {};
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
function screenshot(a = {}) {
  const target = a.object ? find(a.object) : root;
  const box = new THREE.Box3().setFromObject(target); if (box.isEmpty()) throw new Error('Nothing to show.');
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
  const objects = root.children.map((o) => { const b = new THREE.Box3().setFromObject(o); return { name: o.name, rigged: hasRig(o), bbox: { min: rnd(b.min.toArray(), 3), max: rnd(b.max.toArray(), 3) } }; });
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

/* ------------------------------------------------------------------ commands from Claude */
const commands = {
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
  set_transform: (a) => { setTransform(a.node, a); refreshFields(); return readTransform(find(a.node)); },
  set_keyframe: (a) => {
    const c = getClip(a.clip); if (c.name !== activeClip) { activeClip = c.name; syncAnimUI(); }
    const t = a.time ?? curTime; seek(t, c);
    const any = a.position || a.rotation || a.quaternion || a.scale;
    if (any) setTransform(a.node, a);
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
  get_screenshot: (a) => screenshot(a),
  export_animation: async () => exportZip(),
};

/* ------------------------------------------------------------------ relay link */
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
  ws.onopen = () => { setLink(true, 'Connected'); log('connected'); };
  ws.onclose = () => { setLink(false, wanted ? 'Reconnecting…' : 'Not connected'); if (wanted) setTimeout(openSocket, 3000); };
  ws.onerror = () => log('connection error');
  ws.onmessage = async (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    try {
      const fn = commands[m.cmd]; if (!fn) throw new Error('Unknown command ' + m.cmd);
      const result = await fn(m.args || {}); log(m.cmd + ' ok');
      ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    } catch (err) { log(m.cmd + ' failed: ' + err.message); ws.send(JSON.stringify({ id: m.id, ok: false, error: err.message })); }
  };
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
$('#loadbtn').addEventListener('click', () => $('#zipin').click());
$('#libq').addEventListener('input', buildLibrary);
$('#autorig').addEventListener('click', (e) => runBusy(e.currentTarget, async () => {
  if (!selected) return toast('Select a character first.');
  let o = selected; while (o.parent && o.parent !== root) o = o.parent;
  const r = autoRig(o.name); toast(`${o.name} rigged (${r.bones.length} bones).`);
}));
$('#zipin').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openZip(f).catch((err) => { setStatus('Failed to load'); toast(err.message); }); e.target.value = ''; });
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === 'p-' + b.dataset.tab));
});

buildTree(); buildLibrary(); syncAnimUI();
let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - last) / 1000; last = now;
  if (playing && activeClip) {
    const c = clips[activeClip]; curTime += dt;
    if (curTime > c.duration) { if (c.loop) curTime = curTime % (c.duration || 1); else { curTime = c.duration; playing = false; updPlay(); refreshFields(); } }
    sample(c, curTime); syncTime();
  }
  orbit.update(); renderer.render(scene, camera);
});
