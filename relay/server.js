// Relay between Claude (MCP over HTTP) and the Android app (WebSocket).
//   Claude  --POST /mcp/<TOKEN>-->  relay  --WebSocket /app?token=<TOKEN>-->  phone
import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { registerApi } from './api.js';

const PORT = process.env.PORT || 8080;
const TOKEN = process.env.TOKEN;
if (!TOKEN || TOKEN.length < 16) { console.error('Set TOKEN to a random string of at least 16 characters.'); process.exit(1); }

/* ---------------------------------------------------------- phone link */
let phone = null; let nextId = 1; const pending = new Map();
const httpServer = createServer();
const wss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/app' || u.searchParams.get('token') !== TOKEN) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});
wss.on('connection', (ws) => {
  if (phone) phone.close();
  phone = ws; ws.alive = true; console.log('phone connected');
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id); clearTimeout(p.timer);
    m.ok ? p.resolve(m.result) : p.reject(new Error(m.error || 'App error'));
  });
  ws.on('close', () => { if (phone === ws) phone = null; console.log('phone disconnected'); });
});
setInterval(() => { if (phone) { if (!phone.alive) return phone.terminate(); phone.alive = false; phone.ping(); } }, 25000);

// Measures a WebSocket ping round trip to the phone. Resolves with milliseconds, or null on timeout.
function pingPhone(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const ws = phone;
    if (!ws || ws.readyState !== 1) return resolve(null);
    const t0 = process.hrtime.bigint();
    const timer = setTimeout(() => { ws.off('pong', onPong); resolve(null); }, timeoutMs);
    function onPong() { clearTimeout(timer); resolve(Number(process.hrtime.bigint() - t0) / 1e6); }
    ws.once('pong', onPong);
    try { ws.ping(); } catch { clearTimeout(timer); ws.off('pong', onPong); resolve(null); }
  });
}

function call(cmd, args = {}, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    if (!phone || phone.readyState !== 1) return reject(new Error('The Android app is not connected. Open the Link tab in the app and tap Connect.'));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out waiting for the app (${cmd}).`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    phone.send(JSON.stringify({ id, cmd, args }));
  });
}

/* ---------------------------------------------------------- MCP tools */
const SLOW = new Set(['add_assets', 'auto_rig', 'apply_clip', 'list_animations', 'suggest_rig', 'create_armature', 'open_scene', 'list_audio', 'set_audio', 'simulate_physics', 'lip_sync', 'add_dialogue', 'act', 'edit_action', 'remove_action', 'get_performance', 'solve_performance']); // loading FBX on a phone can take a while
// physics can take minutes (on a server job: upload, runner start, simulate, download), so these wait longer
const PHYS = new Set(['simulate_physics', 'get_performance', 'solve_performance', 'act', 'edit_action', 'remove_action']);
const waitMs = (n) => (PHYS.has(n) ? 900000 : SLOW.has(n) ? 300000 : 120000);
const vec3 = z.tuple([z.number(), z.number(), z.number()]);
const spaceEnum = z.enum(['local', 'world']).optional().describe('local = relative to the parent node (default). world = scene axes.');

function buildServer() {
  const server = new McpServer({ name: 'fbx-animator', version: '1.0.0' });
  const text = (r) => ({ content: [{ type: 'text', text: JSON.stringify(r) }] });
  const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.message }] });
  const tool = (name, desc, shape, cmd) => server.tool(name, desc, shape, async (args) => {
    try { return text(await call(cmd || name, args, waitMs(name))); } catch (e) { return fail(e); }
  });

  tool('list_library',
    'List the FBX files indexed from the zip the user opened, grouped by folder, with sizes and whether each is in the scene. Nothing is in the scene until you add it. Characters are unrigged T-poses, animations are rig-only clip files, composed_scenes are ready-assembled copies of the other assets.',
    { category: z.string().optional(), search: z.string().optional() });

  tool('add_assets',
    'Load assets from the library into the scene by file name (without .fbx), path, or whole category. At most 40 per call. Characters are lined up along X, 2.6 m apart. Props and vehicles may bring their own clips (for example siren_flash). Add only what the shot needs; the phone has limited memory.',
    { names: z.array(z.string()).optional(), paths: z.array(z.string()).optional(), category: z.string().optional() });

  tool('remove_asset', 'Remove a top-level object (and its armature) from the scene.', { name: z.string() });

  tool('get_hierarchy',
    'List objects in the loaded scene as trees of nodes (name, type, local transform, morph target names) plus clips. Use summary:true for a short overview of a big scene, then ask for one object with a deeper tree. AXES: X is sideways (+X = right of a character that faces +Y), Y is forward, Z is up; rotation is Euler XYZ degrees about those axes (turning a character left/right = rotation about Z). Applies to top-level objects and to world space; bones and other child nodes use their own local axes. Every object is added facing +Y.',
    { object: z.string().optional().describe('Only this top-level object'), depth: z.number().int().min(1).max(20).optional().describe('Tree depth, default 4'), summary: z.boolean().optional().describe('Names, kinds and bounding boxes only') });

  tool('get_mesh_info',
    'Geometry summary for one object: bounding box and a bottom-to-top height profile of its width (X) and depth (Z). Use with get_screenshot to decide where joints go on an unrigged T-pose character.',
    { object: z.string(), slices: z.number().int().min(8).max(64).optional() });

  tool('suggest_rig',
    'For an unrigged T-pose humanoid, measure its body mesh and return joint positions for the 25-bone skeleton (Hips, Spine, Spine1, Spine2, Neck, Head, Jaw, LeftEye, RightEye, Left/Right Shoulder, Arm, ForeArm, Hand, UpLeg, Leg, Foot, ToeBase). World coordinates. Review with get_screenshot, adjust any joint, then pass to create_armature.',
    { object: z.string() });

  tool('auto_rig',
    'Measure an unrigged T-pose humanoid, create the 25-bone armature and skin it automatically, keeping face morph targets. Check the result with get_screenshot (bones are drawn). If a joint is off, use suggest_rig and create_armature instead.',
    { object: z.string() });

  tool('list_animations',
    'List the animation clips available in the zip (rig-only files for the 25-bone humanoid). Use apply_clip to put one on a rigged character.',
    {});

  tool('apply_clip',
    'Retarget a library animation clip (for example idle, walk, run, sit, faint) onto a rigged character by bone name. Hips movement is scaled to the character. Characters can share one clip name, so apply the same clip to several characters, then edit with set_keyframe. To CHAIN several clips one after another in the same scene clip, give start: apply_clip(char, clip A, as "main", start 2), then clip B with start = A end + 0.2 (the result returns end), and so on. With start the clip is placed at that time (merge): only the bones the library clip animates are touched, their keys inside [start - blend, start + duration] are replaced, all other keys stay; a hold key at start - blend keeps the existing pose (a first clip at start 2 holds the rest pose until then, no drift) and a hold key at the end keeps the last pose. The target clip grows to at least start + duration and keeps its loop flag. Without start, mode or speed the old behaviour applies: the clip\'s own times, replacing the animated bones from t=0.',
    { character: z.string().describe('Top-level object name, e.g. Dennis'), clip: z.string(), source: z.string().optional().describe('Animation file name if the clip is not in HumanoidRig_AllClips'), as: z.string().optional().describe('Name of the clip to create or add to'),
      start: z.number().min(0).optional().describe('Seconds in the target clip where the library clip begins (default 0; giving it selects merge mode)'),
      blend: z.number().min(0).optional().describe('Seconds of blend from the current pose into the new clip (default 0.2; limited to start)'),
      mode: z.enum(['merge', 'replace']).optional().describe('merge (default when start is given) keeps existing keys outside the inserted range; replace swaps the animated bones\' tracks (the old behaviour, default without start)'),
      speed: z.number().min(0.1).max(4).optional().describe('Playback speed of the library clip (default 1; 2 = twice as fast, half the duration)'),
      carry_position: z.boolean().optional().describe('Hips: start the clip from where the hips are at start (X and Z shifted, height from the clip) instead of its own starting spot. Use for walk/run chains.'),
      in_place: z.boolean().optional().describe('Hips: keep the hips over the same spot (no travel; height and sway stay). Use it when the object itself is moved with keyframes or act. act does this for walk/run cycles.') });

  tool('set_morph',
    'Set face morph targets (blendshapes) on a mesh such as Dennis_Body: Blink_L, Blink_R, EyesClosed, JawOpen, Smile, Frown, BrowUp, BrowAngry, Surprise, and the 15 mouth visemes viseme_sil, _PP, _FF, _TH, _DD, _kk, _CH, _SS, _nn, _RR, _aa, _E, _ih, _oh, _ou (older characters: viseme_I, _O, _U, _FV, _MBP). Weights 0 to 1. Pass time to keyframe them in the active clip. For dialogue use lip_sync / add_dialogue instead of keying visemes by hand; use set_morph for expressions and single mouth poses.',
    { node: z.string(), weights: z.record(z.number().min(0).max(1)), time: z.number().min(0).optional(), clip: z.string().optional() });

  tool('create_armature',
    'Create a skeleton for an unrigged character and auto-skin it, from joints you specify (WORLD coordinates). List every parent before its children; one root (Hips). For the Cash & Carry characters use the 25-bone names from suggest_rig so library animations work. For other characters use standard names (Hips, Spine, Chest, Neck, Head, LeftShoulder, LeftUpperArm ...). Character left is +X. Optional tail marks where a bone ends; optional bias above 1 makes a bone grab fewer vertices.',
    { object: z.string(), joints: z.array(z.object({ name: z.string(), parent: z.string().nullable().optional(), position: vec3, tail: vec3.optional(), bias: z.number().min(0.5).max(10).optional() })).min(2) });

  tool('set_transform',
    'Set position, rotation (Euler XYZ degrees or quaternion xyzw) and/or scale of a node in local or world axes. Returns the node transform in both spaces. AXES: X is sideways (+X = right of a character that faces +Y), Y is forward, Z is up; rotation is Euler XYZ degrees about those axes (turning a character left/right = rotation about Z). Applies to top-level objects and to world space; bones and other child nodes use their own local axes. Every object is added facing +Y.',
    { node: z.string(), position: vec3.optional(), rotation: vec3.optional(), quaternion: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), scale: vec3.optional(), space: spaceEnum });

  tool('set_keyframe',
    'Pose a node at a time and record a keyframe. The scene is first posed to that time so world-space values are consistent. Any of position/rotation/scale you pass are keyed; with none, the node\'s current pose is keyed. A rest-pose key at t=0 is added automatically. Interpolation is linear (slerp for rotation), so add extra keys for easing. AXES: X is sideways (+X = right of a character that faces +Y), Y is forward, Z is up; rotation is Euler XYZ degrees about those axes (turning a character left/right = rotation about Z). Applies to top-level objects and to world space; bones and other child nodes use their own local axes. Every object is added facing +Y.',
    { node: z.string(), time: z.number().min(0).optional().describe('Seconds. Defaults to the app\'s current time.'), clip: z.string().optional(), position: vec3.optional(), rotation: vec3.optional(), quaternion: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), scale: vec3.optional(), space: spaceEnum });

  // ---- scenes: one per scene of the script; each is saved in its own folder in the project ----
  tool('begin_scene',
    'Start a new scene (one per scene of the script) and save the current one. The new scene is empty: add_assets what it needs, animate, direct the camera, add audio. Everything saves automatically into animations/<name>/. When all scenes are done the user presses Render video, which renders every scene in order into one video. Name: letters, digits, _ or -, max 40. If the project has work that is not in a scene yet, call name_scene first.',
    { name: z.string().min(1).max(60) });
  tool('open_scene', 'Open a saved scene to continue or fix it (the current scene is saved first). Assets are re-added from the project folder.', { name: z.string() });
  tool('list_scenes', 'List the scenes in order with object count, length, camera keys, audio cues, physics state, and the total length and frame count of the video.', {});
  tool('delete_scene', 'Delete a scene and its animation files.', { name: z.string() });
  tool('reorder_scenes', 'Set the order of the scenes (list every scene exactly once).', { order: z.array(z.string()).min(1) });
  tool('set_visibility',
    'Make an object appear or disappear at a time (visibility key; hidden objects are not drawn and have no collider). An object first hidden by a key at its start stays hidden until a visible key. Use this instead of remove_asset when something must come and go inside one scene.',
    { node: z.string(), visible: z.boolean(), time: z.number().min(0).optional().describe('Seconds on the scene timeline (default: current time)'), clip: z.string().optional() });
  tool('show_between', 'Show an object only between start and end seconds (hidden before start and after end). end is optional.', { node: z.string(), start: z.number().min(0), end: z.number().min(0).optional(), clip: z.string().optional() });
  // ---- parenting ----
  const followEnum = z.enum(['local', 'world']);
  tool('set_parent',
    'Parent one node to another, for example a gun to the hand bone: set_parent {node:"Gun", parent:"Vinnie__RightHand"}. follow "local" (default): the child moves, turns and scales with the parent (a prop held in a hand). follow "world": the child is linked but keeps its own world position while the parent moves (use with start/end, or inherit, for partial following). inherit lists which channels follow the parent: any of "position", "rotation", "scale" (overrides follow, e.g. ["position"] = follows the parent\'s position but keeps its world rotation). keep_world (default true): the child stays exactly where it is at the start time (no jump); false = it snaps to the parent (offsets position/rotation/scale are then relative to the parent, in the parent\'s own axes). start/end are seconds on the clip timeline: parented from start; with end the child is released there and keeps its world pose (pick up at 2 s, put down at 6 s: start 2, end 6). Several links per child can follow one another in time order (hand-over from one hand to the other: add the second link at the hand-over time). parent null or "none" detaches the node at start (default: the current time). The node\'s keys after the start time are replaced; while linked its position/rotation/scale keys are RELATIVE to the parent (set_keyframe / set_transform in local space use the parent\'s axes; world space still works). Works for any node, bones included, and the render uses the same links. Linked objects are not physics-simulated.',
    { node: z.string().describe('The child, e.g. Gun'), parent: z.string().nullable().describe('The parent node (an object or a bone such as Vinnie__RightHand); null/"none" detaches'), follow: followEnum.optional(), inherit: z.array(z.enum(['position', 'rotation', 'scale'])).optional(), keep_world: z.boolean().optional(),
      position: vec3.optional(), rotation: vec3.optional(), quaternion: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), scale: vec3.optional(), start: z.number().min(0).optional(), end: z.number().min(0).optional(), clip: z.string().optional() });
  tool('get_parents', 'List the parent links of the scene (child, parent, follow mode, start/end), optionally only those that involve one node.', { node: z.string().optional() });

  // ---- lip sync and dialogue ----
  tool('get_visemes', 'Show which meshes under a character have mouth viseme blendshapes (viseme_sil, _PP, _FF, _TH, _DD, _kk, _CH, _SS, _nn, _RR, _aa, _E, _ih, _oh, _ou) and how they map. Call before lip_sync on a new character.', { node: z.string().describe('Character or mesh name') });
  tool('lip_sync',
    'Make a character speak a line: converts the dialogue text into mouth shapes and writes viseme keys on every mesh of the character that has them (head, goatee, mask ...). With audio (a file of the audio pack, see list_audio) the line is timed to the real voice: it starts and ends where the voice is, the mouth skips pauses and opens wider on loud parts. The audio is only analysed; use set_audio or add_dialogue to also play it. start = seconds on the scene timeline where the audio plays (default: the start of an existing audio cue of that file, else 0). Without audio give start and end (seconds) or only start (length is estimated from the text). Replaces the mouth keys of that time window only, so lines can be added one after another. intensity 0..1.5 (mouth size). Explicit phones [{viseme, start, end}] can replace text for hand-tuned timing. Characters with only a JawOpen morph get jaw movement.',
    { node: z.string(), text: z.string().optional().describe('The words spoken'), audio: z.string().optional().describe('Audio file name (the voice line)'), start: z.number().min(0).optional(), end: z.number().min(0).optional(), intensity: z.number().min(0).max(1.5).optional(), jaw: z.boolean().optional().describe('also drive JawOpen'), jaw_scale: z.number().min(0).max(2).optional(),
      phones: z.array(z.object({ viseme: z.string(), start: z.number().min(0), end: z.number().min(0).optional(), weight: z.number().min(0).max(1.5).optional() })).optional(), clip: z.string().optional() });
  tool('clear_lipsync', 'Remove the lip-sync (viseme) keys of a character, optionally only between from and to seconds.', { node: z.string(), from: z.number().min(0).optional(), to: z.number().min(0).optional(), clip: z.string().optional() });
  tool('add_dialogue',
    'One call per line of the script: places the voice audio on the timeline (if audio is given), lip-syncs the character, and adds the subtitle, all timed together. Subtitle text = text, shown with the speaker name if the style asks for it. Use this for every spoken line, then call render_video. Pass node (the speaking character) unless the line has no visible speaker.',
    { node: z.string().optional(), speaker: z.string().optional().describe('Name shown in the subtitle, e.g. Vinnie'), text: z.string(), audio: z.string().optional(), start: z.number().min(0).optional(), end: z.number().min(0).optional(), volume: z.number().min(0).max(4).optional(), intensity: z.number().min(0).max(1.5).optional(), lipsync: z.boolean().optional(), subtitle: z.boolean().optional(), split_long: z.number().optional().describe('Split into several cues of at most this many characters (default 84)'), clip: z.string().optional() });

  // ---- subtitles ----
  tool('add_subtitles',
    'Add a package of subtitles to THIS scene: cues [{speaker, text, start, end}] in seconds on the scene timeline (the same time as set_audio). They are burned into the frames when the video is rendered, in sync with the audio, and shown in get_screenshot (camera view). Cues with the same start and text are replaced; replace:true clears the scene\'s subtitles first. split_long splits long lines. For the whole script, call once per scene (or use add_dialogue per line).',
    { cues: z.array(z.object({ speaker: z.string().optional(), text: z.string(), start: z.number().min(0), end: z.number().min(0) })).min(1), replace: z.boolean().optional(), split_long: z.number().optional() });
  tool('set_subtitle_style',
    'Set how subtitles look in every scene: font_size (fraction of the frame height, default 0.05), color, outline, outline_width, background (rgba or "" for none), position bottom|top|middle, margin, max_width (fraction of width), max_lines, speaker_names (prefix NAME:), speaker_colors {Vinnie:"#ffd24a"}, bold false. reset:true restores the defaults.',
    { font_size: z.number().optional(), color: z.string().optional(), outline: z.string().optional(), outline_width: z.number().optional(), background: z.string().optional(), position: z.enum(['bottom', 'top', 'middle']).optional(), margin: z.number().optional(), max_width: z.number().optional(), max_lines: z.number().int().optional(), speaker_names: z.boolean().optional(), speaker_colors: z.record(z.string()).optional(), weight: z.string().optional(), font: z.string().optional(), reset: z.boolean().optional() });
  tool('list_subtitles', 'List the subtitle cues of the current scene and the subtitle style.', {});
  tool('clear_subtitles', 'Remove the subtitles of the current scene (optionally only those between from and to seconds).', { from: z.number().min(0).optional(), to: z.number().min(0).optional() });

  // ---- like-and-subscribe clip ----
  tool('get_promo', 'Show the stored "like and subscribe" clip (the user adds the file in the Scenes tab) and where it will be inserted in rendered videos (start, middle, end).', {});
  tool('set_promo', 'Turn the like-and-subscribe clip on or off and choose where it is inserted: positions {start, middle, end} true/false. The middle copy goes at the scene change nearest the middle of the video.', { enabled: z.boolean().optional(), positions: z.object({ start: z.boolean().optional(), middle: z.boolean().optional(), end: z.boolean().optional() }).optional() });

  tool('list_audio', 'List the files of the audio pack the user opened (name, size, length in seconds).', { search: z.string().optional(), limit: z.number().int().optional(), probe: z.boolean().optional().describe('false = skip reading lengths (faster)') });
  tool('set_audio',
    'Put an audio file on THIS scene\'s timeline: start (seconds from the scene start), volume (0-4, default 1), fade_in/fade_out seconds, optional end (trim) and loop (needs end). The scene is lengthened to cover the audio unless the length is fixed. Cues mix into one soundtrack in the final video.',
    { file: z.string(), start: z.number().min(0), volume: z.number().min(0).max(4).optional(), fade_in: z.number().min(0).optional(), fade_out: z.number().min(0).optional(), end: z.number().min(0).optional(), loop: z.boolean().optional(), label: z.string().optional() });
  tool('clear_audio', 'Remove one file\'s cues from this scene, or all cues if file is omitted.', { file: z.string().optional() });
  tool('get_scene_audio', 'The audio cues of the current scene.', {});
  tool('set_physics',
    'Tune an object\'s collider/rigidbody (every object gets one automatically, shown as a slightly bigger transparent copy of its mesh). mode: static (scenery, never moves), driven (default for animated objects: follows your keyframes but is blocked by colliders and pushes dynamic bodies), dynamic (free physics with gravity: falls, gets knocked), kinematic (follows keys exactly, ignores collisions). Also mass, friction, restitution (bounciness), linear_damping, angular_damping, drive_accel (how hard a driven body can push, m/s2), release_at (a driven body becomes dynamic at this time: throw, drop), velocity (initial, for dynamic; X right / Y forward / Z up), collider (false = no collider), margin (shell thickness). The collider shell always follows its mesh live (move or rotate anything and it comes along); a character\'s collider is a set of body pieces (head, torso, pelvis, arms, legs, hands, feet) that follow its CURRENT pose, so check with get_physics and look at the shells in the app. Movable things (movable:true) are pushed by characters that walk into them; immovable things stop whatever hits them. Then call simulate_physics (act checks collisions by itself).',
    { node: z.string(), mode: z.enum(['static', 'driven', 'dynamic', 'kinematic']).optional(), collider: z.boolean().optional(), mass: z.number().positive().optional(), friction: z.number().min(0).optional(), restitution: z.number().min(0).max(1.5).optional(), linear_damping: z.number().min(0).optional(), angular_damping: z.number().min(0).optional(), drive_accel: z.number().positive().optional(), release_at: z.number().min(0).optional(), velocity: vec3.optional(), margin: z.number().min(0).optional(), lock_rotation: z.boolean().optional(), movable: z.boolean().optional().describe('true = this object can be pushed and knocked: it takes force from whatever hits it (mode dynamic); false = immovable scenery (mode static). Ignored if mode is given.') });
  tool('set_physics_world', 'Physics world settings for this scene: gravity (m/s2, default 9.81) and units_per_meter (1 if the scene is in metres, 100 if in cm; auto-detected from character height by default) and floor_y (height of an invisible ground plane so dynamic things do not fall forever; leave unset if the scene has its own floor object).', { gravity: z.number().optional(), units_per_meter: z.number().positive().optional(), floor_y: z.number().optional() });
  tool('simulate_physics',
    'Run the physics over the scene (or from/to seconds) and write the result into the animation keyframes. Colliders cannot pass through each other; dynamic bodies react to hits according to mass, friction and restitution. Returns the contacts (time, pair, speed) so you can time impact sounds with set_audio. Call it after animating and before the render; editing keys afterwards marks it stale. It runs where the user chose in the app (Animate tab: "Run on server" = a GitHub runner, fast and the phone stays free; "Run on this phone" = in small slices with a progress bar). Pass where to override for this call. If the server cannot be reached it falls back to the phone by itself. The user can cancel from the app.',
    { from: z.number().min(0).optional(), to: z.number().min(0).optional(), where: z.enum(['server', 'phone', 'auto']).optional().describe('server, phone, or auto (default: the app\'s current choice)') });
  tool('get_physics', 'Show the collider/rigidbody settings of the objects in the scene and whether the last bake is stale.', {});
  tool('clear_physics_bake', 'Undo a physics bake: restore the keyframes you authored.', {});

  tool('clear_keyframes', 'Remove keyframes for one node, or the whole clip if node is omitted.', { node: z.string().optional(), clip: z.string().optional() });
  tool('set_clip', 'Create or update an animation clip and make it active.', { name: z.string(), duration: z.number().positive().optional(), fps: z.number().int().positive().optional(), loop: z.boolean().optional() });
  tool('list_clips', 'List clips and which nodes have keys.', {});
  tool('seek', 'Pose the scene at a time in a clip.', { time: z.number().min(0), clip: z.string().optional() });
  tool('play', 'Play a clip on the phone.', { clip: z.string().optional(), from: z.number().optional() });
  tool('stop', 'Stop playback.', {});
  tool('reset_pose', 'Return every node to its rest pose.', {});


  // ---- performance: high-level actions, kept per character by the app ----
  const pt = z.array(z.number()).min(2).max(3);
  const emotionShape = z.union([z.string(), z.object({ name: z.string().optional(), intensity: z.number().min(0).max(1.5).optional(), weights: z.record(z.number()).optional(), hold: z.number().min(0).optional() })]);
  const dialogueShape = z.union([z.string(), z.object({ text: z.string(), audio: z.string().optional(), speaker: z.string().optional(), offset: z.number().min(0).optional(), end: z.number().optional(), intensity: z.number().optional(), volume: z.number().optional() })]);
  const shotNames = ['close_up', 'medium_shot', 'full_shot', 'wide', 'low_angle', 'high_angle', 'over_shoulder', 'two_shot', 'follow'];
  const cameraShape = z.union([z.enum(shotNames), z.object({ shot: z.enum(shotNames), angle: z.number().optional(), distance: z.number().positive().optional(), height: z.number().positive().optional(), fov: z.number().min(1).max(170).optional(), cut: z.boolean().optional(), to: z.string().optional(), duration: z.number().positive().optional(), offset: z.number().min(0).optional() })]);
  const actFields = {
    character: z.string().describe('The character (or any top-level object) to direct, e.g. Vinnie'),
    action: z.string().optional().describe('A library clip name (walk, run, idle, sit, ...; list_actions shows them), a custom action from define_action, or built in: turn, idle, hold (keep the pose: for dialogue/emotion/camera only), place (jump to target_position). Left out with dialogue/emotion/camera = hold.'),
    start_time: z.number().min(0).optional().describe('Seconds on the scene timeline. Left out = right after this character\'s previous action. Must not be earlier than the previous action\'s start; if it is earlier than its end, the previous action is cut there. A gap before it is filled with idle.'),
    duration: z.number().positive().optional().describe('Seconds. Left out = worked out: a walk lasts distance / the clip\'s own travel speed, a dialogue line as long as the line. With target_position the clip speed is fitted so the feet match the distance.'),
    target_position: pt.optional().describe('[x, y] or [x, y, z] in scene units, X right / Y forward / Z up (the app\'s axes). Leave z out to stay on the ground. Walk/run/sneak... travel there and end facing it; other actions ignore it.'),
    distance: z.number().optional().describe('Instead of target_position: travel this far along the current heading (or facing).'),
    facing: z.number().optional().describe('Heading in degrees: 0 faces +Y, +90 faces -X (a turn to the left), -90 faces +X. Before a move it is the direction; after a move the final facing.'),
    look_at: z.union([z.string(), z.array(z.number()).length(3)]).optional().describe('Turn to face a node/character name or a point [x, y, z].'),
    speed: z.number().min(0.1).max(4).optional().describe('Speed multiplier of the clip (and of travel).'),
    ease: z.enum(['ease', 'linear', 'in', 'out']).optional().describe('How a move accelerates: ease (default: speeds up and slows down), linear, in, out.'),
    blend: z.number().min(0).optional().describe('Seconds of blend from the previous pose (default 0.2)'),
    loop: z.boolean().optional().describe('Repeat the clip to fill the duration (default for walk/run/idle)'),
    in_place: z.boolean().optional().describe('Play the clip without its own travel (default for looping clips; the object carries the movement)'),
    clip: z.string().optional().describe('Use this library clip for the action when its name differs from the action'),
    emotion: emotionShape.optional().describe('Face at the start of this action: happy, sad, angry, surprised, scared, disgusted, worried, smug, confused, laugh, neutral, or {name, intensity 0-1.5, hold seconds, weights {morph: value}}. Stays until the next emotion.'),
    dialogue: dialogueShape.optional().describe('A spoken line at the start (or offset): text, or {text, audio, speaker, offset, end}. Does add_dialogue for you: voice cue, lip sync, subtitle.'),
    camera: cameraShape.optional().describe('A camera shot of this character at the start of the action: close_up, medium_shot, full_shot, wide, low_angle, high_angle, over_shoulder (needs another character: camera.to), two_shot, follow (tracks it through the action). Object form: {shot, angle degrees around the character (0 = in front, 180 = behind), distance and height multipliers, fov, cut (default true), to, duration, offset}.'),
  };
  tool('act',
    'Direct a character with ONE high-level action instead of keyframes. The app keeps an action timeline per character (saved with the character), chains your actions in time, fits clip speed to distance, turns the character to face where it goes, eases the movement, sets the face, adds the spoken line (audio, lip sync, subtitle) and the camera shot, and stores everything for that character. Example: {character:"Vinnie", action:"walk", start_time:2, duration:3, target_position:[3,5], emotion:"happy", dialogue:"Hello everyone!", camera:"medium_shot"}. Positions are in scene units, X right / Y forward / Z up. Library clips (walk, run, idle, sit, faint, ...) come from list_actions; use define_action for a new action made of your own keyframes. COLLISIONS are automatic: when a walking character is held back by anything with a collider (scenery, another character, a prop) it is stopped on the spot and its later actions chain from where it stopped; things marked movable (set_physics movable:true) get pushed with the force. act only PLANS: the keys, face, dialogue, camera and the collision check are applied when you call get_performance or solve_performance (also before a preview/screenshot, a render or autosave), so send all your acts (use batch) and then call get_performance once. The result gives the computed start, end and positions and any notes. Once a character has actions, its body animation belongs to them: change it with edit_action / remove_action, not set_keyframe. Pass actions:[...] to send several in one call.',
    { ...Object.fromEntries(Object.entries(actFields).map(([k, v]) => [k, k === 'character' ? v.optional() : v])), actions: z.array(z.object(actFields)).min(1).max(60).optional().describe('Several actions at once (each as above)') });
  const nul = (s) => s.nullable().optional();
  tool('edit_action',
    'Change one planned action by id (from act or get_performance); only the fields you pass change, null clears a field (for example emotion:null or camera:null). Later actions of that character re-chain automatically: changing a duration moves everything after it. Applied on the next get_performance / solve_performance.',
    { id: z.string(), ...Object.fromEntries(Object.entries(actFields).filter(([k]) => k !== 'character').map(([k, v]) => [k, nul(v)])) });
  tool('remove_action', 'Remove planned actions: one by id, or all of a character\'s (all:true), or those starting between from and to seconds (with character). Its dialogue and subtitle are removed too; later actions re-chain. A character with no actions left returns to its rest pose.', { id: z.string().optional(), character: z.string().optional(), all: z.boolean().optional(), from: z.number().min(0).optional(), to: z.number().min(0).optional() });
  tool('define_action',
    'Create a new action from your own keyframes for one character (or a list of characters) and use it with act. tracks maps a bone (standard names such as Hips, Spine, Head, RightArm, RightForeArm, LeftArm, ...; or a node name) to {rot: [[t, rx, ry, rz], ...], pos: [[t, x, y, z], ...], scale: [...]}: times in seconds from the start of the action, rotations in Euler degrees in the bone\'s own axes (like set_keyframe on a bone). Bones you leave out keep their current pose, and the action blends in and out like a library clip. Example: a pointing arm = {character:"Vinnie", name:"point", duration:1.5, tracks:{RightArm:{rot:[[0,0,0,0],[0.5,0,0,150],[1.5,0,0,0]]}}}. Library clips are the only thing apply_clip uses; this is for actions that are not in the library.',
    { character: z.union([z.string(), z.array(z.string())]), name: z.string(), duration: z.number().positive().optional(), loop: z.boolean().optional(), tracks: z.record(z.object({ rot: z.array(z.array(z.number())).optional(), pos: z.array(z.array(z.number())).optional(), scale: z.array(z.array(z.number())).optional() })) });
  tool('list_actions', 'List what act can do: the library clip names, the custom actions defined for each character, and the built-in actions (hold, idle, turn, place).', { character: z.string().optional() });
  tool('get_performance',
    'Apply everything planned with act / edit_action / remove_action, then return each character\'s action timeline: id, computed start and end, from/to position and facing, notes, any collision stop (stopped time, position, what blocked it) and the things that were pushed. This is the call that writes the keys, face, dialogue and camera shots and checks collisions over the whole scene, so call it after a batch of acts and read the result. Optional character filter; collisions:false skips the collision check.',
    { character: z.string().optional(), collisions: z.boolean().optional() });
  tool('solve_performance', 'Like get_performance but rewrites every character\'s keys from scratch (use after changing set_physics, colliders, the scene layout, or clips) and re-checks collisions.', { character: z.string().optional(), collisions: z.boolean().optional() });

  // ---- camera direction and rendering: the app is the render engine, GitHub Actions runs it headless ----
  const camKey = z.object({
    time: z.number().min(0).describe('Seconds on the timeline (the same clock as the animation clip)'),
    position: vec3.describe('Camera position, X right / Y forward / Z up. With position_node this is an offset from that node.'),
    position_node: z.string().optional().describe('Follow this node: the camera sits at the node plus position (chase and tracking shots)'),
    look_at: vec3.optional().describe('Point to aim at. Keep the previous key\'s target if you leave out both look_at and look_at_node.'),
    look_at_node: z.string().optional().describe('Aim at this animated node or object (a top-level object aims at its centre; use a bone such as Dennis__Head for a precise point)'),
    look_offset: vec3.optional().describe('Added to the aim point, for example [0,0,0.5] (X right, Y forward, Z up)'),
    fov: z.number().min(1).max(170).optional().describe('Vertical field of view in degrees, default 50; smaller = zoom in'),
    roll: z.number().optional().describe('Tilt in degrees'),
    ease: z.enum(['auto', 'linear', 'smooth', 'in', 'out']).optional().describe('How the camera moves from this key to the next. auto (default) = one smooth path through all keys; linear = straight at constant speed; smooth/in/out = ease'),
    cut: z.boolean().optional().describe('true = arrive at this key instantly (a hard cut) instead of moving from the previous key'),
  });
  tool('camera_set_keys',
    'Direct the camera of the current scene. You control only the camera: objects and lighting stay as they are. Give keys with a time, position, and a target (look_at or look_at_node); the camera moves between keys on a smooth path. A "cut" key makes a hard cut, so several shots are just keys with cut:true. Keys merge by time unless replace:true. Check shots with get_screenshot view:"camera" and a time. The timeline is the animation clip\'s clock. Units are scene units (FBX files are often in cm: check get_hierarchy bounding boxes).',
    { keys: z.array(camKey).min(1).max(200), replace: z.boolean().optional().describe('Replace the whole camera track instead of merging by time') });
  tool('camera_orbit',
    'Add a circular camera move around a point or an object: a 360 reveal, a half turn, a slow arc. Creates keys every ~30 degrees. Angle 0 is the +Y side (in front of a character that faces +Y), 90 the -X side (that character\'s left). Centre and offsets use X right / Y forward / Z up; height is above the centre. Merges into the track unless replace:true.',
    { center: vec3.optional(), node: z.string().optional().describe('Orbit this object instead of a fixed point (its centre now) and keep aiming at it'), radius: z.number().positive(), height: z.number().optional().describe('Camera height above the centre'), start_angle: z.number().optional(), end_angle: z.number().optional(), start_time: z.number().min(0), end_time: z.number().positive(), fov: z.number().min(1).max(170).optional(), look_at_node: z.string().optional(), look_offset: vec3.optional(), replace: z.boolean().optional() });
  tool('camera_clear', 'Remove the whole camera track.', {});
  tool('camera_get', 'Return the camera keys, the render settings and the render length.', {});
  tool('set_render_settings',
    'Set how the video is rendered: width, height (even numbers, capped at 1280x720: 720p is the maximum), fps (1-60; width/height/fps are project-wide), duration of THIS scene in seconds (0 = as long as the camera track, animation and audio), clip (which animation clip drives the scene; default the active one), background colour (hex), shadows (drawn only in the final render), cull_offscreen (default true: objects the camera never sees are left out of the render), and the fixed lighting (ambient_intensity, sun_intensity, sun_position).',
    { width: z.number().int().optional(), height: z.number().int().optional(), fps: z.number().int().optional(), duration: z.number().min(0).optional(), clip: z.string().optional(), background: z.string().optional().describe('#rrggbb'), shadows: z.boolean().optional(), cull_offscreen: z.boolean().optional(), ambient_intensity: z.number().min(0).optional(), sun_intensity: z.number().min(0).optional(), sun_position: vec3.optional() });
  tool('render_video',
    'Render the whole video: every saved scene in order (or only the scenes listed) is packed with the assets and audio it uses and sent to a render machine: GitHub Actions (renders in parallel chunks, about 20 at once) or Kaggle, as the user chose in the Scenes tab (or pass backend). The finished mp4 is stored in the user\'s Cloudflare bucket for 2 days and shows up in the app\'s Videos tab. Returns at once; poll render_status. Every scene needs objects and camera keys, and physics must not be stale. For a first test render only one short scene.',
    { name: z.string().optional().describe('Short name for the file'), scenes: z.array(z.string()).optional().describe('Only these scenes (default: all ticked)'), backend: z.enum(['github', 'kaggle']).optional() });
  tool('render_status', 'Progress of the last render_video: packaging, uploading, queued, planning, rendering (with parts done/total), joining, done or failed.', {});

  tool('name_scene',
    'Name the scene so its animations can be filed in a folder. When two or more objects are animated, the app saves their files in animations/<scene name>/ and any tool result then contains "action_required" asking you to call this. Choose one short, descriptive name for the whole scene (for example Bank_Heist_Lobby or Rooftop_Chase): letters, digits, _ or -, no spaces, at most 40 characters. The app creates the folder, moves the per-object .anim.json files into it and removes the old copies. Call it again to rename.',
    { name: z.string().min(1).max(60).describe('Short scene name, e.g. Bank_Heist_Lobby') });

  // One approval, many commands: Claude's app asks you to approve every tool call, so a walk cycle
  // of ~100 set_keyframe calls is impractical. batch runs them all in order inside a single call.
  const BATCHABLE = new Set([
    'list_library', 'add_assets', 'remove_asset', 'get_hierarchy', 'get_mesh_info', 'suggest_rig', 'auto_rig',
    'create_armature', 'list_animations', 'apply_clip', 'set_morph', 'reset_pose', 'set_transform', 'set_keyframe',
    'clear_keyframes', 'set_clip', 'list_clips', 'seek', 'play', 'stop', 'name_scene',
    'camera_set_keys', 'camera_orbit', 'camera_clear', 'camera_get', 'set_render_settings', 'render_status',
    'begin_scene', 'open_scene', 'list_scenes', 'delete_scene', 'reorder_scenes', 'set_visibility', 'show_between', 'list_audio', 'set_audio', 'clear_audio', 'get_scene_audio', 'set_parent', 'get_parents', 'get_visemes', 'lip_sync', 'clear_lipsync', 'add_dialogue', 'add_subtitles', 'set_subtitle_style', 'list_subtitles', 'clear_subtitles', 'get_promo', 'set_promo',
    'set_physics', 'set_physics_world', 'simulate_physics', 'get_physics', 'clear_physics_bake',
    'act', 'edit_action', 'remove_action', 'define_action', 'list_actions', 'get_performance', 'solve_performance',
  ]);
  server.tool('batch',
    'Run many commands in order in ONE call, so the user only has to approve once. Use this for animation work: for example set_clip followed by 100 set_keyframe commands. Each item is {tool, args} where tool is any app tool name except get_screenshot (call get_screenshot separately to check the result) and args is exactly what that tool takes. Stops at the first error unless stop_on_error is false. Returns a short per-command status; set return_results to true to get each command\'s full result.',
    {
      commands: z.array(z.object({ tool: z.string(), args: z.record(z.any()).optional() })).min(1).max(300),
      stop_on_error: z.boolean().optional().describe('Default true'),
      return_results: z.boolean().optional().describe('Include each command\'s full result (default false)'),
    },
    async ({ commands, stop_on_error = true, return_results = false }) => {
      const bad = commands.find((c) => !BATCHABLE.has(c.tool));
      if (bad) return fail(new Error(`"${bad.tool}" cannot be used in batch. Allowed: ${[...BATCHABLE].join(', ')}. Call get_screenshot separately.`));
      const results = []; let failed = 0; let notice = null;
      for (const [i, c] of commands.entries()) {
        try {
          const r = await call(c.tool, c.args || {}, waitMs(c.tool));
          if (r && r.action_required) notice = r.action_required;
          results.push(return_results ? { i, tool: c.tool, ok: true, result: r } : { i, tool: c.tool, ok: true });
        } catch (e) {
          failed++; results.push({ i, tool: c.tool, ok: false, error: e.message });
          if (stop_on_error) break;
        }
      }
      const out = { ran: results.length, of: commands.length, failed, results, ...(notice ? { action_required: notice } : {}) };
      return failed ? { isError: true, content: [{ type: 'text', text: JSON.stringify(out) }] } : text(out);
    });

  server.tool('get_screenshot',
    'Render the scene as an image so you can check rig placement, a pose or a shot. Use view "camera" with a time to see exactly what the final video shows at that moment. Other views use a fixed camera that frames the object where it is NOW. Front shows character left on the right of the image.',
    { view: z.enum(['front', 'side', 'back', 'top', 'persp', 'camera']).optional().describe('camera = what the directed camera sees at `time` (the framing of the final video, without shadows)'), time: z.number().min(0).optional().describe('Seconds, for view camera'), object: z.string().optional().describe('Frame this object only'), grid: z.boolean().optional() },
    async (args) => {
      try {
        const r = await call('get_screenshot', args);
        return { content: [{ type: 'image', data: r.image, mimeType: r.mime }, { type: 'text', text: `${r.view} view, ${r.width}x${r.height}` }] };
      } catch (e) { return fail(e); }
    });

  return server;
}

/* ---------------------------------------------------------- HTTP */
const app = express();
app.use(express.json({ limit: '10mb' }));
registerApi(app, { token: TOKEN, getPhoneConnected: () => !!phone && phone.readyState === 1, log: (...a) => console.log('[api]', ...a) });
app.get('/', (_req, res) => res.type('text').send(`fbx-animator relay. Phone ${phone ? 'connected' : 'not connected'}.`));
// Health check. Async: it probes the phone without blocking other requests, and gives up after 2 s.
// Public and minimal on purpose: no token, no scene data.
app.get('/health', async (_req, res) => {
  const latency = await pingPhone(2000);
  const connected = !!phone && phone.readyState === 1;
  res.status(200).json({
    status: 'ok',
    uptime_s: Math.round(process.uptime()),
    phone: { connected, responsive: latency !== null, ping_ms: latency === null ? null : +latency.toFixed(1) },
    pending_requests: pending.size,
  });
});
app.post(`/mcp/${TOKEN}`, async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
  catch (e) { console.error(e); if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }); }
});
app.all(`/mcp/${TOKEN}`, (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

httpServer.on('request', app);
httpServer.listen(PORT, () => console.log(`relay listening on :${PORT}`));
