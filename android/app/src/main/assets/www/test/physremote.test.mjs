import assert from 'node:assert/strict';
import { simulate, simulateSteps, simulateAsync } from '../physics.js';
import { pack, unpack, gzip, gunzip, packJob, unpackJob, packResult, unpackResult, isContainer } from '../physjob.js';
import { runOnServer, WORKFLOW } from '../physremote.js';
import { runJob } from '../../../../../../../physics-runner/run.mjs';
import { R } from './fake-rapier.mjs';

const F = 31;
const tg = (fn) => { const p = new Float64Array(3 * F), q = new Float64Array(4 * F); for (let f = 0; f < F; f++) { p.set(fn(f), 3 * f); q.set([0, 0, 0, 1], 4 * f); } return { p, q, vis: new Uint8Array(F).fill(1) }; };
const cube = Float32Array.from([-1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1]);
const mkCfg = () => ({ upm: 1, gravity: 9.81, fps: 30, from: 0, to: 1, substeps: 2, floor: null, bodies: [
  { name: 'walker', mode: 'driven', mass: 70, shape: { type: 'hull', points: cube }, targets: tg((f) => [f / 30, 0, 0]) },
  { name: 'wall', mode: 'static', shape: { type: 'trimesh', positions: cube, index: Uint32Array.from([0, 1, 2, 0, 2, 3]) }, targets: tg(() => [5, 0, 0]) },
] });

// ---- container: typed arrays survive, also from an unaligned view, also through gzip
{
  const o = { a: 1, s: 'x', n: null, list: [1, { f: Float32Array.from([1.5, -2]) }], big: new Float64Array([1e-9, 2, 3]), u8: Uint8Array.from([1, 2, 3]), idx: Uint32Array.from([7, 8, 9, 10]) };
  const b = pack(o); assert.ok(isContainer(b));
  const back = unpack(b);
  assert.deepEqual([...back.list[1].f], [1.5, -2]); assert.ok(back.big instanceof Float64Array && back.big[0] === 1e-9); assert.deepEqual([...back.u8], [1, 2, 3]); assert.ok(back.idx instanceof Uint32Array);
  assert.equal(back.a, 1); assert.equal(back.s, 'x'); assert.equal(back.n, null);
  const shifted = new Uint8Array(b.length + 3); shifted.set(b, 3); const back2 = unpack(shifted.subarray(3));
  assert.deepEqual([...back2.idx], [7, 8, 9, 10], 'works from an unaligned buffer');
  const z = await gzip(b); assert.ok(z.length < b.length + 64); assert.deepEqual([...unpack(await gunzip(z)).big], [...o.big]);
  assert.deepEqual([...await gunzip(b)], [...b], 'uncompressed bytes pass through gunzip');
  assert.throws(() => unpack(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9])), /Not a physics package/);
  assert.throws(() => unpack(b.subarray(0, b.length - 5)), /cut short/);
  assert.throws(() => pack({ x: new BigInt64Array(1) }), /unsupported/);
}

// ---- job and result containers
{
  const cfg = mkCfg(); const j = unpackJob(await gunzip(await gzip(packJob('phys-1', cfg))));
  assert.equal(j.id, 'phys-1'); assert.equal(j.cfg.bodies.length, 2); assert.deepEqual([...j.cfg.bodies[1].shape.index], [0, 1, 2, 0, 2, 3]); assert.equal(j.cfg.bodies[0].targets.vis.length, F);
  const direct = simulate(R, mkCfg()); const via = simulate(R, j.cfg);
  assert.deepEqual([...via.bodies.walker.p], [...direct.bodies.walker.p], 'the unpacked job simulates exactly like the original');
  const r = unpackResult(packResult('phys-1', direct, { seconds: 1.5 }));
  assert.equal(r.frames, direct.frames); assert.deepEqual([...r.bodies.walker.p], [...direct.bodies.walker.p]); assert.equal(r.seconds, 1.5);
  assert.throws(() => unpackResult(packResult('phys-1', { error: 'boom' })), /boom/);
  assert.throws(() => unpackJob(pack({ format: 'other' })), /Unknown physics package format/);
}

// ---- generator form: same numbers, progress, cancel, world freed
{
  const a = simulate(R, mkCfg()); const steps = []; const g = simulateSteps(R, mkCfg()); let r; while (!(r = g.next()).done) steps.push(r.value);
  assert.deepEqual([...r.value.bodies.walker.p], [...a.bodies.walker.p]);
  assert.equal(steps.filter((s) => s.phase === 'build').length, 2); assert.equal(steps.filter((s) => s.phase === 'step').length, 30); assert.deepEqual(steps.at(-1), { phase: 'step', done: 30, total: 30 });

  let freed = 0; const R2 = { ...R, World: class extends R.World { free() { freed++; } } };
  let turns = 0, seen = 0; const t = { v: 0 };
  const res = await simulateAsync(R2, mkCfg(), { sliceMs: 5, now: () => (t.v += 2), tick: async () => { turns++; }, onProgress: () => { seen++; } });
  assert.ok(turns > 3 && seen === turns, `gave the screen back ${turns} times`); assert.deepEqual([...res.bodies.walker.p], [...a.bodies.walker.p]); assert.equal(freed, 1);
  let calls = 0; freed = 0;
  await assert.rejects(simulateAsync(R2, mkCfg(), { sliceMs: 1, now: () => (t.v += 2), tick: async () => {}, cancelled: () => ++calls > 6 }), (e) => e.name === 'Cancelled');
  assert.equal(freed, 1, 'a cancelled run still frees the world');
}

// ---- the runner (what the GitHub job executes)
{
  const out = await runJob(await gzip(packJob('phys-2', mkCfg())), R);
  assert.ok(out.ok); assert.equal(out.frames, 31);
  const res = unpackResult(await gunzip(out.bytes)); assert.deepEqual(Object.keys(res.bodies), ['walker'], 'static bodies are not sent back'); assert.ok(res.seconds >= 0);
  const bad = await runJob(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), R); assert.equal(bad.ok, false);
  assert.throws(() => unpackResult(bad.bytes.length && null), /./); // a null package is not a container
  await assert.rejects(async () => unpackResult(await gunzip(bad.bytes)), /could not simulate/);
}

// ---- the phone-side server run, against mocks
const okResult = async () => { const a = simulate(R, mkCfg()); return gzip(packResult('x', a)); };
function mocks(over = {}) {
  const log = { gh: [], relay: [], put: 0, status: [], polls: 0, cancelledRun: 0 }; let t = 0; let result = null;
  const d = {
    repo: 'me/repo', now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 1000, timeoutMs: 120000, pingMs: 5000, newId: () => 'phys-test-1',
    relayApi: async (path, opt) => { log.relay.push(path); if (path === '/api/status') return { ok: true, r2: { configured: true } }; return { ok: true, package_put_url: 'https://b/put-pkg', package_get_url: 'https://b/get-pkg', result_put_url: 'https://b/put-res', result_get_url: 'https://b/get-res' }; },
    gh: async (path, opt = {}) => {
      log.gh.push({ path, body: opt.body && JSON.parse(opt.body) });
      if (path === '/repos/me/repo') return { default_branch: 'main' };
      if (path.endsWith('/dispatches')) return null;
      if (path.includes('/runs?')) return { workflow_runs: over.runs ? over.runs(t) : [] };
      if (path.endsWith('/cancel')) { log.cancelledRun++; return null; }
      throw new Error('unexpected ' + path);
    },
    putBytes: async (url, bytes, onP) => { assert.equal(url, 'https://b/put-pkg'); assert.ok(bytes.length > 50); log.put++; onP(1); },
    getBytes: async (url) => { log.polls++; assert.equal(url, 'https://b/get-res'); return over.ready && over.ready(t) ? (result ??= await okResult()) : null; },
    onStatus: (m) => log.status.push(m), cancelled: () => false, ...over.d,
  };
  return { d, log };
}
{ // success: waits for the runner, dispatches with the right inputs
  const { d, log } = mocks({ ready: (t) => t >= 30000, runs: (t) => [{ id: 77, display_title: 'Physics phys-test-1', status: 'in_progress', conclusion: null, html_url: 'u' }] });
  const r = await runOnServer(mkCfg(), d);
  assert.equal(r.id, 'phys-test-1'); assert.equal(r.res.frames, 31); assert.ok(r.res.bodies.walker.p instanceof Float64Array); assert.equal(log.put, 1);
  const disp = log.gh.find((c) => c.path.endsWith(`/workflows/${WORKFLOW}/dispatches`)); assert.deepEqual(disp.body, { ref: 'main', inputs: { job: 'phys-test-1', package_url: 'https://b/get-pkg', result_put_url: 'https://b/put-res' } });
  assert.ok(log.relay.includes('/api/status') && log.relay.includes('/api/jobs/physics-urls')); assert.ok(log.polls > 5);
  assert.ok(log.status.some((m) => /simulating/.test(m)) && log.status.some((m) => /sending/.test(m)) && log.status.some((m) => /downloading/.test(m)), log.status.join(' | '));
}
{ // the runner uploaded an error: surfaced as an Error (the app then falls back to the phone)
  const { d } = mocks({ ready: () => true }); d.getBytes = async () => gzip(packResult('x', { error: 'The server could not simulate: boom' }));
  await assert.rejects(runOnServer(mkCfg(), d), /could not simulate: boom/);
}
{ // the GitHub run died without a result
  const { d } = mocks({ runs: () => [{ id: 5, display_title: 'Physics phys-test-1', status: 'completed', conclusion: 'failure', html_url: 'https://gh/run/5' }] });
  await assert.rejects(runOnServer(mkCfg(), d), /ended with "failure"/);
}
{ // nobody ever starts: timeout
  const { d } = mocks({ d: { timeoutMs: 20000 } }); await assert.rejects(runOnServer(mkCfg(), d), /did not finish within/);
}
{ // relay asleep
  const { d } = mocks(); d.relayApi = () => new Promise(() => {}); await assert.rejects(runOnServer(mkCfg(), { ...d, pingMs: 30 }), /relay.*did not answer/);
}
{ // relay without a bucket, no repo
  const { d } = mocks(); const d2 = { ...d, relayApi: async () => ({ ok: true, r2: { configured: false } }) }; await assert.rejects(runOnServer(mkCfg(), d2), /no bucket/);
  await assert.rejects(runOnServer(mkCfg(), { ...d, repo: '' }), /No GitHub repository/);
}
{ // cancel while waiting: the GitHub run is cancelled too
  let polls = 0; const { d, log } = mocks({ runs: () => [{ id: 9, display_title: 'Physics phys-test-1', status: 'in_progress', conclusion: null }] });
  d.getBytes = async () => { polls++; return null; }; d.cancelled = () => polls > 15;
  await assert.rejects(runOnServer(mkCfg(), d), (e) => e.name === 'Cancelled'); assert.equal(log.cancelledRun, 1);
}
{ // cancel before anything is sent: nothing is uploaded
  const { d, log } = mocks(); d.cancelled = () => true; await assert.rejects(runOnServer(mkCfg(), d), (e) => e.name === 'Cancelled'); assert.equal(log.put, 0);
}
console.log('physremote tests ok');
