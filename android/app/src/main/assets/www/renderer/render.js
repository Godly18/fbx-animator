// Headless render page. It rebuilds each scene of a render package from its recipe (FBX assets + saved rig, clip and
// camera) with the SAME engine modules the app uses, and draws one frame at a time on request.
// render.mjs drives it: window.__load(start,end) prepares the scenes overlapping those global frames, then
// window.__frame(g) returns frame g as a base64 PNG.
import * as THREE from 'three';
import { cameraPoseAt, clipTime } from '../camtrack.js';
import { setupLighting, applyLighting, makeResolver, poseCamera, prepareShadows, fitLens, clipToThree, liveBox } from '../engine.js';
import { parseFbxBytes, assignNames, buildArmature } from '../scenebuild.js';
import { applyLinks } from '../parenting.js';
import { activeCue, drawCue, normalizeCues } from '../subtitles.js';

window.__ready = false;
const enc = (p) => '/' + p.split('/').map(encodeURIComponent).join('/');
const getJson = async (p) => { const r = await fetch(enc(p)); if (!r.ok) throw new Error(`Cannot load ${p} (${r.status})`); return r.json(); };

let M, renderer, cam, subCues = [], subStyle = null, overlay = null; const built = new Map();

// Burn the subtitle for global frame g into the frame. Frames without a subtitle are returned untouched (no extra work).
function withSubtitle(g) {
  const cue = subCues.length ? activeCue(subCues, (g + 0.5) / M.settings.fps) : null;
  const src = renderer.domElement;
  if (!cue) return src.toDataURL('image/png');
  if (!overlay) { overlay = document.createElement('canvas'); overlay.width = src.width; overlay.height = src.height; }
  const ctx = overlay.getContext('2d');
  ctx.drawImage(src, 0, 0); drawCue(ctx, cue, subStyle, overlay.width, overlay.height);
  return overlay.toDataURL('image/png');
}

async function buildScene(meta) {
  const sj = await getJson(meta.path);
  const st = { ...M.settings, ...(sj.settings || {}) };
  const scene = new THREE.Scene(); scene.background = new THREE.Color(st.background);
  const lights = setupLighting(scene); applyLighting(lights, st);
  const root = new THREE.Group(); root.name = 'SceneRoot'; scene.add(root);
  const warnings = [];
  for (const o of sj.objects || []) {
    const map = {}; for (const t of (M.textures || []).filter((x) => x.cat === o.cat)) map[t.base.toLowerCase()] = enc(t.path);
    const r = await fetch(enc('assets/' + o.asset)); if (!r.ok) throw new Error(`Asset missing in package: ${o.asset}`);
    const obj = await parseFbxBytes(new Uint8Array(await r.arrayBuffer()), o.asset.split('/').pop(), map);
    obj.name = o.name;
    if (!assignNames(obj, o.loadNames)) warnings.push(`${o.name}: node names do not match the saved ones`);
    obj.traverse((n) => { if (n.isMesh) n.frustumCulled = false; });
    obj.animations = [];
    if (o.transform) { obj.position.fromArray(o.transform.p); obj.quaternion.fromArray(o.transform.q); obj.scale.fromArray(o.transform.s); }
    root.add(obj); obj.updateMatrixWorld(true);
    if (o.rig && o.rig.joints && o.rig.joints.length) {
      buildArmature({ obj, root, joints: o.rig.joints, armatureName: o.rig.armature, boneName: (std) => o.rig.bones[std] || `${o.name}__${std}` });
    }
  }
  root.updateMatrixWorld(true);
  const clipData = sj.clip || null;
  const mixer = new THREE.AnimationMixer(root);
  if (clipData && Object.keys(clipData.tracks || {}).length) mixer.clipAction(clipToThree(clipData)).play();
  const resolve = makeResolver(root, (n) => root.getObjectByName(n));
  const nodeCache = new Map();
  const getNode = (n) => { if (!nodeCache.has(n)) nodeCache.set(n, root.getObjectByName(n) || null); return nodeCache.get(n); };
  const S = { meta, sj, scene, root, mixer, clipData, resolve, lights, bounds: new THREE.Box3(), warnings, links: Array.isArray(sj.links) ? sj.links : [], getNode };
  // shadow / lens bounds: everything visible, sampled across the scene
  const n = 12;
  for (let i = 0; i <= n; i++) { poseScene(S, (meta.duration * i) / n); for (const c of root.children) if (c.visible) S.bounds.union(liveBox(root, c)); }
  poseScene(S, 0);
  prepareShadows(renderer, lights.sun, root, S.bounds, M.settings.shadows);
  return S;
}
function poseScene(S, t) {
  const c = S.clipData; let ct = 0;
  if (c && c.duration > 0) { ct = Math.min(clipTime(t, c), c.duration - 1e-4); S.mixer.setTime(ct); } else S.mixer.setTime(0);
  S.root.updateMatrixWorld(true);
  // parent links (a gun held by a hand ...) are solved after the animation, in clip time like the app does
  if (S.links.length) { applyLinks(S.links, S.getNode, ct); S.root.updateMatrixWorld(true); }
}
const sceneAt = (g) => { let s = M.scenes[0]; for (const x of M.scenes) if (g >= x.start_frame) s = x; return s; };

(async () => {
  try {
    M = await getJson('manifest.json');
    if (M.format !== 'fbx-animator-render/2') throw new Error('Unknown render package format: ' + M.format);
    const S0 = M.settings;
    if (M.subtitles) { subCues = normalizeCues(M.subtitles.cues); subStyle = M.subtitles.style || null; }
    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1); renderer.setSize(S0.width, S0.height, false);
    document.body.appendChild(renderer.domElement);
    cam = new THREE.PerspectiveCamera(50, S0.width / S0.height, 0.1, 1000);
    const gl = renderer.getContext(); const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const name = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.VERSION);
    window.__info = { width: S0.width, height: S0.height, fps: S0.fps, total_frames: M.total_frames, gl: String(name), software: /swiftshader|llvmpipe|software/i.test(String(name)) };

    window.__load = async (a, b) => {
      const need = M.scenes.filter((s) => s.start_frame < b && s.start_frame + s.frames > a);
      for (const id of [...built.keys()]) if (!need.some((s) => s.id === id)) { built.get(id).scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); }); built.delete(id); }
      for (const s of need) if (!built.has(s.id)) built.set(s.id, await buildScene(s));
      return { scenes: need.map((s) => s.id), warnings: need.flatMap((s) => built.get(s.id).warnings) };
    };
    window.__frame = (g) => {
      const meta = sceneAt(g); const S = built.get(meta.id); if (!S) throw new Error(`Frame ${g}: scene ${meta.id} is not loaded (call __load first).`);
      const t = (g - meta.start_frame) / M.settings.fps;
      poseScene(S, t);
      const pose = cameraPoseAt(S.sj.camera, t, S.resolve); if (!pose) throw new Error(`Scene ${meta.id} has no camera keys.`);
      poseCamera(cam, pose); fitLens(cam, S.bounds);
      renderer.render(S.scene, cam);
      return withSubtitle(g).slice('data:image/png;base64,'.length);
    };
    window.__ready = true;
  } catch (err) { window.__error = String((err && err.stack) || err); }
})();
