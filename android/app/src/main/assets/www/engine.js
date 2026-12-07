// Rendering pieces shared by the app (viewport, camera preview, screenshots) and the headless renderer that
// GitHub Actions runs, so a frame looks the same in both places. Everything here uses three.js only.
import * as THREE from 'three';
import { cameraPoseAt } from './camtrack.js';

export const RENDER_DEFAULTS = {
  width: 1280, height: 720, fps: 30,
  duration: 0,            // 0 = as long as the camera track / clip
  clip: null,             // clip that drives the animation (null = the active clip)
  background: '#15171b',
  shadows: true,          // shadows are only drawn in the final render (the phone preview skips them)
  cull_offscreen: true,   // leave objects the camera never sees out of the render package
  ambient_intensity: 1.4, sun_intensity: 2, sun_position: [4, 8, 6],
};

/** Renders are capped at 720p: long side <= 1280, short side <= 720 (keeps the aspect ratio, even sizes). */
export const MAX_LONG = 1280, MAX_SHORT = 720;
export function capSize(w, h) {
  const landscape = w >= h; let L = Math.max(w, h), S = Math.min(w, h);
  const k = Math.min(1, MAX_LONG / L, MAX_SHORT / S); L = Math.max(64, Math.floor(L * k)) & ~1; S = Math.max(64, Math.floor(S * k)) & ~1;
  return landscape ? [L, S] : [S, L];
}

export function cleanSettings(s = {}, base = RENDER_DEFAULTS) {
  const o = { ...base };
  const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const flt = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  if (s.width != null) o.width = int(s.width, 64, 3840, o.width) & ~1;       // even sizes: H.264 needs them
  if (s.height != null) o.height = int(s.height, 64, 2160, o.height) & ~1;
  [o.width, o.height] = capSize(o.width, o.height);                           // 720p maximum
  if (s.fps != null) o.fps = int(s.fps, 1, 60, o.fps);
  if (s.duration != null) o.duration = flt(s.duration, 0, 600, o.duration);
  if (s.clip !== undefined) o.clip = s.clip || null;
  if (s.background != null) { if (!/^#[0-9a-f]{6}$/i.test(String(s.background))) throw new Error('background must be a hex colour like #87ceeb.'); o.background = String(s.background); }
  if (s.shadows != null) o.shadows = !!s.shadows;
  if (s.cull_offscreen != null) o.cull_offscreen = !!s.cull_offscreen;
  if (s.ambient_intensity != null) o.ambient_intensity = flt(s.ambient_intensity, 0, 10, o.ambient_intensity);
  if (s.sun_intensity != null) o.sun_intensity = flt(s.sun_intensity, 0, 20, o.sun_intensity);
  if (s.sun_position != null) {
    if (!Array.isArray(s.sun_position) || s.sun_position.length !== 3 || s.sun_position.some((x) => !Number.isFinite(+x))) throw new Error('sun_position must be [x, y, z].');
    o.sun_position = s.sun_position.map(Number);
  }
  return o;
}

/** The scene's light rig: one hemisphere (ambient) light and one sun. Identical in the viewport and the render. */
export function setupLighting(scene) {
  const hemi = new THREE.HemisphereLight(0xffffff, 0x3a3f4b, RENDER_DEFAULTS.ambient_intensity); scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffffff, RENDER_DEFAULTS.sun_intensity);
  sun.position.set(...RENDER_DEFAULTS.sun_position); scene.add(sun); scene.add(sun.target);
  return { hemi, sun };
}
export function applyLighting(lights, s) {
  lights.hemi.intensity = s.ambient_intensity; lights.sun.intensity = s.sun_intensity;
  lights.sun.position.set(...s.sun_position);
}

/**
 * World bounding box of what is on screen NOW. three.js caches a skinned mesh's bounding box the first time it is
 * asked for (the load pose), so after a character moves the cached box is stale. Refresh matrices and skeletons,
 * drop the cache, then measure.
 */
export function liveBox(rootGroup, obj) {
  rootGroup.updateMatrixWorld(true); // bones live under the armature group, not under the character object
  obj.traverse((m) => { if (m.isSkinnedMesh) { m.skeleton.update(); m.boundingBox = null; m.boundingSphere = null; } });
  return new THREE.Box3().setFromObject(obj);
}

/** Resolves an animated node's world position for the camera: a top-level object gives its centre, any other node its origin. */
export function makeResolver(rootGroup, findNode) {
  const v = new THREE.Vector3();
  return (name) => {
    const o = findNode(name); if (!o) return null;
    if (o.parent === rootGroup) { const b = liveBox(rootGroup, o); if (!b.isEmpty()) return b.getCenter(v).toArray(); }
    o.updateWorldMatrix(true, false); o.getWorldPosition(v); return v.toArray();
  };
}

export function poseCamera(cam, pose) {
  cam.position.fromArray(pose.position); cam.up.set(0, 1, 0);
  cam.lookAt(new THREE.Vector3().fromArray(pose.target));
  if (pose.roll) cam.rotateZ(THREE.MathUtils.degToRad(pose.roll));
  if (cam.fov !== pose.fov) cam.fov = pose.fov;
  cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);
}

/** Near/far planes that suit the scene's size (cm or m) and how far away the camera is, so depth stays precise. */
export function fitLens(cam, box) {
  const c = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
  const diag = box.isEmpty() ? 10 : box.getSize(new THREE.Vector3()).length();
  cam.far = Math.max((diag + cam.position.distanceTo(c)) * 3, 10);
  cam.near = cam.far / 50000; cam.updateProjectionMatrix();
}

/** Camera pose for a time on the track, applied to a three.js camera. Returns false if the track is empty. */
export function applyTrack(cam, keys, t, resolve, aspect) {
  const pose = cameraPoseAt(keys, t, resolve); if (!pose) return false;
  if (aspect) cam.aspect = aspect;
  poseCamera(cam, pose); return true;
}

/** Frustum of the shot, a little wider than the real lens, to decide what the camera can see. */
export function shotFrustum(pose, aspect, margin = 1.3) {
  const cam = new THREE.PerspectiveCamera(2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(THREE.MathUtils.degToRad(pose.fov) / 2) * margin)), aspect, 0.01, 1e6);
  poseCamera(cam, { ...pose, fov: cam.fov });
  const m = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  return new THREE.Frustum().setFromProjectionMatrix(m);
}

/** Switch shadows on for a render: every mesh casts and receives, and the sun's shadow box covers `bounds`. */
export function prepareShadows(renderer, sun, rootGroup, bounds, on) {
  renderer.shadowMap.enabled = !!on; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  rootGroup.traverse((o) => { if (o.isMesh) { o.castShadow = !!on; o.receiveShadow = !!on; } });
  sun.castShadow = !!on;
  if (!on || !bounds || bounds.isEmpty()) return;
  const c = bounds.getCenter(new THREE.Vector3()), r = Math.max(bounds.getSize(new THREE.Vector3()).length() / 2, 1);
  sun.target.position.copy(c); sun.target.updateMatrixWorld();
  const dir = new THREE.Vector3(...sun.position.toArray()).normalize();
  sun.position.copy(c).addScaledVector(dir, r * 2);
  const sc = sun.shadow.camera; sc.left = -r; sc.right = r; sc.top = r; sc.bottom = -r; sc.near = 0.1; sc.far = r * 4.5;
  sc.updateProjectionMatrix(); sun.shadow.mapSize.set(4096, 4096); sun.shadow.bias = -0.0004; sun.shadow.normalBias = r / 2000;
  if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
}

/** Animation clip in the app's own format -> THREE.AnimationClip. Visibility (`v`) becomes a boolean track. */
export function clipToThree(c) {
  const tr = []; const flat = (k) => k.flatMap((x) => x.slice(1)), times = (k) => k.map((x) => x[0]);
  for (const [n, t] of Object.entries(c.tracks)) {
    if (t.p && t.p.length) tr.push(new THREE.VectorKeyframeTrack(n + '.position', times(t.p), flat(t.p)));
    if (t.q && t.q.length) tr.push(new THREE.QuaternionKeyframeTrack(n + '.quaternion', times(t.q), flat(t.q)));
    if (t.s && t.s.length) tr.push(new THREE.VectorKeyframeTrack(n + '.scale', times(t.s), flat(t.s)));
    if (t.v && t.v.length) tr.push(new THREE.BooleanKeyframeTrack(n + '.visible', times(t.v), t.v.map((x) => x[1] > 0.5)));
    for (const [mn, arr] of Object.entries(t.m || {})) if (arr.length) tr.push(new THREE.NumberKeyframeTrack(`${n}.morphTargetInfluences[${mn}]`, times(arr), arr.map((x) => x[1])));
  }
  return new THREE.AnimationClip(c.name, c.duration, tr);
}
