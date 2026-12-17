// Runs one physics job: node run.mjs --in package.bin[.gz] --out result.bin.gz [--job id]
// The package is what the phone built (see www/physjob.js); the result goes back in the same container. It always writes --out:
// on failure it holds { error }, so the phone learns about it at once instead of waiting for a timeout; the exit code is then 1.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { simulate } from '../android/app/src/main/assets/www/physics.js';
import { unpackJob, packResult, gzip, gunzip } from '../android/app/src/main/assets/www/physjob.js';

async function loadRapier() {
  const m = await import('@dimforge/rapier3d-compat'); const R = m.default || m; await R.init(); return R;
}

/** Pure part (tests call it with a stand-in engine): package bytes in, result bytes out. */
export async function runJob(inBytes, R, { now = () => Date.now() } = {}) {
  const t0 = now(); let id = '';
  try {
    const job = unpackJob(await gunzip(inBytes)); id = job.id;
    const res = simulate(R, job.cfg);
    const bodies = {}; const mode = Object.fromEntries(job.cfg.bodies.map((b) => [b.name, b.mode]));
    for (const [k, v] of Object.entries(res.bodies)) if (mode[k] !== 'static') bodies[k] = v;
    return { ok: true, id, bytes: await gzip(packResult(id, { ...res, bodies }, { seconds: +((now() - t0) / 1000).toFixed(2), engine: 'rapier3d-compat 0.14.0 (node)' })), frames: res.frames, contacts: res.contacts.length };
  } catch (e) {
    return { ok: false, id, error: e.message, bytes: await gzip(packResult(id, { error: `The server could not simulate: ${e.message}` })) };
  }
}

async function main() {
  const a = process.argv.slice(2); const arg = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  const inPath = arg('--in'), outPath = arg('--out'); if (!inPath || !outPath) { console.error('usage: node run.mjs --in package --out result'); process.exit(2); }
  let r;
  try { r = await runJob(new Uint8Array(await readFile(inPath)), await loadRapier()); }
  catch (e) { r = { ok: false, error: e.message, bytes: await gzip(packResult('', { error: `The server could not start the engine: ${e.message}` })) }; }
  await writeFile(outPath, r.bytes);
  if (r.ok) console.log(`simulated ${r.frames} frames, ${r.contacts} contacts, result ${r.bytes.length} bytes`);
  else { console.error('FAILED: ' + r.error); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
