// Relay between Claude (MCP over HTTP) and the Android app (WebSocket).
//   Claude  --POST /mcp/<TOKEN>-->  relay  --WebSocket /app?token=<TOKEN>-->  phone
import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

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

function call(cmd, args = {}, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (!phone || phone.readyState !== 1) return reject(new Error('The Android app is not connected. Open the Link tab in the app and tap Connect.'));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out waiting for the app (${cmd}).`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    phone.send(JSON.stringify({ id, cmd, args }));
  });
}

/* ---------------------------------------------------------- MCP tools */
const SLOW = new Set(['add_assets', 'auto_rig', 'apply_clip', 'list_animations', 'suggest_rig', 'create_armature']); // loading FBX on a phone can take a while
const vec3 = z.tuple([z.number(), z.number(), z.number()]);
const spaceEnum = z.enum(['local', 'world']).optional().describe('local = relative to the parent node (default). world = scene axes.');

function buildServer() {
  const server = new McpServer({ name: 'fbx-animator', version: '1.0.0' });
  const text = (r) => ({ content: [{ type: 'text', text: JSON.stringify(r) }] });
  const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.message }] });
  const tool = (name, desc, shape, cmd) => server.tool(name, desc, shape, async (args) => {
    try { return text(await call(cmd || name, args, SLOW.has(name) ? 240000 : 60000)); } catch (e) { return fail(e); }
  });

  tool('list_library',
    'List the FBX files indexed from the zip the user opened, grouped by folder, with sizes and whether each is in the scene. Nothing is in the scene until you add it. Characters are unrigged T-poses, animations are rig-only clip files, composed_scenes are ready-assembled copies of the other assets.',
    { category: z.string().optional(), search: z.string().optional() });

  tool('add_assets',
    'Load assets from the library into the scene by file name (without .fbx), path, or whole category. At most 40 per call. Characters are lined up along X, 2.6 m apart. Props and vehicles may bring their own clips (for example siren_flash). Add only what the shot needs; the phone has limited memory.',
    { names: z.array(z.string()).optional(), paths: z.array(z.string()).optional(), category: z.string().optional() });

  tool('remove_asset', 'Remove a top-level object (and its armature) from the scene.', { name: z.string() });

  tool('get_hierarchy',
    'List objects in the loaded scene as trees of nodes (name, type, local transform, morph target names) plus clips. Use summary:true for a short overview of a big scene, then ask for one object with a deeper tree. Conventions: +Y up, characters face +Z, character left is +X, rotations are Euler XYZ degrees.',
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
    'Retarget a library animation clip (for example idle, walk, run, sit, faint) onto a rigged character by bone name. Hips movement is scaled to the character. Characters can share one clip name, so apply the same clip to several characters, then edit with set_keyframe.',
    { character: z.string().describe('Top-level object name, e.g. Dennis'), clip: z.string(), source: z.string().optional().describe('Animation file name if the clip is not in HumanoidRig_AllClips'), as: z.string().optional().describe('Name of the clip to create or add to') });

  tool('set_morph',
    'Set face morph targets (blendshapes) on a mesh such as Dennis_Body: Blink_L, Blink_R, EyesClosed, JawOpen, Smile, Frown, BrowUp, BrowAngry, Surprise, and visemes viseme_aa, _E, _I, _O, _U, _FV, _MBP. Weights 0 to 1. Pass time to keyframe them in the active clip (use this for lip sync and expressions).',
    { node: z.string(), weights: z.record(z.number().min(0).max(1)), time: z.number().min(0).optional(), clip: z.string().optional() });

  tool('create_armature',
    'Create a skeleton for an unrigged character and auto-skin it, from joints you specify (WORLD coordinates). List every parent before its children; one root (Hips). For the Cash & Carry characters use the 25-bone names from suggest_rig so library animations work. For other characters use standard names (Hips, Spine, Chest, Neck, Head, LeftShoulder, LeftUpperArm ...). Character left is +X. Optional tail marks where a bone ends; optional bias above 1 makes a bone grab fewer vertices.',
    { object: z.string(), joints: z.array(z.object({ name: z.string(), parent: z.string().nullable().optional(), position: vec3, tail: vec3.optional(), bias: z.number().min(0.5).max(10).optional() })).min(2) });

  tool('set_transform',
    'Set position, rotation (Euler XYZ degrees or quaternion xyzw) and/or scale of a node in local or world axes. Returns the node transform in both spaces.',
    { node: z.string(), position: vec3.optional(), rotation: vec3.optional(), quaternion: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), scale: vec3.optional(), space: spaceEnum });

  tool('set_keyframe',
    'Pose a node at a time and record a keyframe. The scene is first posed to that time so world-space values are consistent. Any of position/rotation/scale you pass are keyed; with none, the node\'s current pose is keyed. A rest-pose key at t=0 is added automatically. Interpolation is linear (slerp for rotation), so add extra keys for easing.',
    { node: z.string(), time: z.number().min(0).optional().describe('Seconds. Defaults to the app\'s current time.'), clip: z.string().optional(), position: vec3.optional(), rotation: vec3.optional(), quaternion: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), scale: vec3.optional(), space: spaceEnum });

  tool('clear_keyframes', 'Remove keyframes for one node, or the whole clip if node is omitted.', { node: z.string().optional(), clip: z.string().optional() });
  tool('set_clip', 'Create or update an animation clip and make it active.', { name: z.string(), duration: z.number().positive().optional(), fps: z.number().int().positive().optional(), loop: z.boolean().optional() });
  tool('list_clips', 'List clips and which nodes have keys.', {});
  tool('seek', 'Pose the scene at a time in a clip.', { time: z.number().min(0), clip: z.string().optional() });
  tool('play', 'Play a clip on the phone.', { clip: z.string().optional(), from: z.number().optional() });
  tool('stop', 'Stop playback.', {});
  tool('reset_pose', 'Return every node to its rest pose.', {});

  // One approval, many commands: Claude's app asks you to approve every tool call, so a walk cycle
  // of ~100 set_keyframe calls is impractical. batch runs them all in order inside a single call.
  const BATCHABLE = new Set([
    'list_library', 'add_assets', 'remove_asset', 'get_hierarchy', 'get_mesh_info', 'suggest_rig', 'auto_rig',
    'create_armature', 'list_animations', 'apply_clip', 'set_morph', 'reset_pose', 'set_transform', 'set_keyframe',
    'clear_keyframes', 'set_clip', 'list_clips', 'seek', 'play', 'stop',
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
      const results = []; let failed = 0;
      for (const [i, c] of commands.entries()) {
        try {
          const r = await call(c.tool, c.args || {}, SLOW.has(c.tool) ? 240000 : 60000);
          results.push(return_results ? { i, tool: c.tool, ok: true, result: r } : { i, tool: c.tool, ok: true });
        } catch (e) {
          failed++; results.push({ i, tool: c.tool, ok: false, error: e.message });
          if (stop_on_error) break;
        }
      }
      const out = { ran: results.length, of: commands.length, failed, results };
      return failed ? { isError: true, content: [{ type: 'text', text: JSON.stringify(out) }] } : text(out);
    });

  server.tool('get_screenshot',
    'Render the scene from a fixed camera and return it as an image so you can check rig placement or a pose. Front shows character left on the right of the image.',
    { view: z.enum(['front', 'side', 'back', 'top', 'persp']).optional(), object: z.string().optional().describe('Frame this object only'), grid: z.boolean().optional() },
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
