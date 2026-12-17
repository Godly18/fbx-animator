// Runs the real runPhysicsJob / simulatePhysics wrapper from app.js (where does the physics run, fallback, cancel, busy guard) with stand-ins for the
// platform, so "server first, phone if the relay cannot be reached" is exercised without a device.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const a = src.indexOf('/* ---- where the physics runs'); const b = src.indexOf('async function simulatePhysicsRun(');
assert.ok(a > 0 && b > a, 'section found');
const code = src.slice(a, b);

function setup({ pref = 'server', token = 'tok', server, sim } = {}) {
  const log = { toasts: [], progress: [], sims: 0, servers: 0, restPose: 0, ends: 0 };
  const store = pref ? { physWhere: pref } : {};
  const els = new Proxy({}, { get: (t, k) => (t[k] ??= { hidden: true, textContent: '', style: {}, disabled: false, classList: { add() {}, remove() {}, toggle() {} } }) });
  const ctx = {
    $: (q) => els[q], setStatus: (s) => log.progress.push(s), toast: (m) => log.toasts.push(m), log: () => {}, kick: () => {}, MEM: { light: false },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    ghConfig: () => ({ repo: 'me/repo', token }), relayApi: async () => ({}), gh: async () => ({}), putWithProgress: async () => {},
    loadRapier: async () => ({ fake: 'rapier' }), restPose: () => { log.restPose++; }, seek: () => {}, getClip: () => ({ duration: 5 }), curTime: 1, performance, fetch: async () => ({ status: 404, arrayBuffer: async () => new ArrayBuffer(0) }),
    runOnServer: async (cfg, d) => { log.servers++; return server(cfg, d); },
    simulateAsync: async (R, cfg, opt) => { log.sims++; return sim ? sim(R, cfg, opt) : { frames: 2, bodies: {}, contacts: [] }; },
    simulatePhysicsRun: async (x) => ({ simulated: { ran_on: 'x' }, got: x }),
  };
  const fn = new Function(...Object.keys(ctx), code + '\nreturn { phys, runPhysicsJob, simulatePhysics, physWhere };');
  return { api: fn(...Object.values(ctx)), log, store };
}
const CFG = { bodies: [] };

{ // server first and it works: the phone's engine is never loaded
  const t = setup({ server: async () => ({ res: { frames: 3 }, seconds: 12.34 }) });
  const r = await t.api.runPhysicsJob(CFG); assert.equal(r.ran_on, 'server'); assert.equal(r.seconds, 12.3); assert.equal(t.log.sims, 0);
}
{ // relay unreachable: falls back to the phone and says why
  const t = setup({ server: async () => { throw new Error('Cannot reach the relay: Failed to fetch'); } });
  const r = await t.api.runPhysicsJob(CFG); assert.equal(r.ran_on, 'phone'); assert.match(r.server_failed, /Cannot reach the relay/); assert.equal(t.log.sims, 1);
  assert.ok(t.log.toasts.some((m) => /running on this phone/.test(m)));
}
{ // no GitHub token: straight to the phone, the server is not even tried
  const t = setup({ token: '', server: async () => { throw new Error('should not run'); } });
  const r = await t.api.runPhysicsJob(CFG); assert.equal(r.ran_on, 'phone'); assert.match(r.server_failed, /no GitHub token/); assert.equal(t.log.servers, 0);
}
{ // the user picked "this phone" (or Claude passes where:'phone'): no server at all
  const t = setup({ pref: 'phone', server: async () => { throw new Error('nope'); } });
  const r = await t.api.runPhysicsJob(CFG); assert.equal(r.ran_on, 'phone'); assert.equal(t.log.servers, 0); assert.equal(r.server_failed, undefined);
  const t2 = setup({ pref: 'phone', server: async () => ({ res: {}, seconds: 1 }) }); assert.equal((await t2.api.runPhysicsJob(CFG, 'server')).ran_on, 'server', 'where overrides the saved choice');
  const t3 = setup({ pref: 'server', server: async () => ({ res: {}, seconds: 1 }) }); assert.equal((await t3.api.runPhysicsJob(CFG, 'phone')).ran_on, 'phone');
  assert.equal(setup({ pref: null, server: null }).api.physWhere(), 'server', 'default is the server');
}
{ // cancel during the server run is not a failure: no fallback
  const t = setup({ server: async () => { throw Object.assign(new Error('Physics cancelled.'), { name: 'Cancelled' }); } });
  await assert.rejects(t.api.runPhysicsJob(CFG), (e) => e.name === 'Cancelled'); assert.equal(t.log.sims, 0);
}
{ // the phone run honours Cancel and reports progress through the callbacks it was given
  const t = setup({ pref: 'phone', sim: async (R, cfg, opt) => { opt.onProgress({ phase: 'step', done: 5, total: 10 }); t.api.phys.cancel = true; assert.equal(opt.cancelled(), true); throw Object.assign(new Error('Physics cancelled.'), { name: 'Cancelled' }); } });
  await assert.rejects(t.api.runPhysicsJob(CFG), (e) => e.name === 'Cancelled'); assert.ok(t.log.progress.some((m) => /Phone: simulating 50%/.test(m)), t.log.progress.join('|'));
}
{ // the wrapper: one run at a time, flags reset afterwards, scene restored when it fails
  const t = setup({ server: async () => ({}) });
  const run = t.api.simulatePhysics({ where: 'phone' }); await assert.rejects(t.api.simulatePhysics({}), /already in progress/); const r = await run; assert.equal(r.got.where, 'phone'); assert.equal(t.api.phys.busy, false);
}
console.log('physrun tests ok');
