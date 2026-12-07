// Headless render page. It loads a render package (scene.glb + render.json from the app) and draws one frame at a time
// with the SAME engine code the app uses (www/engine.js, www/camtrack.js): same lights, same camera maths.
// render.mjs drives it: it calls window.__frame(i) for every frame and pipes the pictures into ffmpeg.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { cameraPoseAt, clipTime } from '/www/camtrack.js';
import { setupLighting, applyLighting, makeResolver, poseCamera, prepareShadows, fitLens } from '/www/engine.js';

window.__ready = false;
(async () => {
  try {
    const meta = await (await fetch('/pkg/render.json')).json();
    if (meta.format !== 'fbx-animator-render/1') throw new Error('Unknown render package format: ' + meta.format);
    const gltf = await new GLTFLoader().parseAsync(await (await fetch('/pkg/scene.glb')).arrayBuffer(), '');
    const S = meta.settings;

    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1); renderer.setSize(S.width, S.height, false);
    document.body.appendChild(renderer.domElement);
    const scene = new THREE.Scene(); scene.background = new THREE.Color(S.background);
    const lights = setupLighting(scene); applyLighting(lights, S);
    const root = gltf.scene; scene.add(root);
    const sceneRoot = root.getObjectByName('SceneRoot') || root;
    root.traverse((o) => { if (o.isMesh) o.frustumCulled = false; }); // skinned meshes move away from their load-pose bounds
    root.updateMatrixWorld(true);
    const bounds = new THREE.Box3(new THREE.Vector3(...meta.bounds.min), new THREE.Vector3(...meta.bounds.max));
    prepareShadows(renderer, lights.sun, root, bounds, S.shadows);

    const cam = new THREE.PerspectiveCamera(50, S.width / S.height, 0.1, 1000);
    const resolve = makeResolver(sceneRoot, (n) => root.getObjectByName(n));
    const mixer = new THREE.AnimationMixer(root);
    const clip = gltf.animations[0] || null;
    if (clip) mixer.clipAction(clip).play();

    window.__frame = (i) => {
      const t = i / S.fps;
      if (clip && clip.duration > 0) mixer.setTime(Math.min(clipTime(t, meta.clip), clip.duration - 1e-4));
      root.updateMatrixWorld(true);
      const pose = cameraPoseAt(meta.camera, t, resolve);
      poseCamera(cam, pose); fitLens(cam, bounds);
      renderer.render(scene, cam);
      return renderer.domElement.toDataURL('image/png').slice('data:image/png;base64,'.length);
    };
    window.__info = { width: S.width, height: S.height, fps: S.fps, frames: meta.frames, objects: meta.objects, glVersion: renderer.getContext().getParameter(renderer.getContext().VERSION) };
    window.__ready = true;
  } catch (err) { window.__error = String(err && err.stack || err); }
})();
