// Run a physics job on a GitHub Actions runner: the phone packs the job, the relay hands out presigned bucket links, the workflow
// "Physics simulate" (.github/workflows/physics-sim.yml) runs the same simulate() with Rapier in Node and uploads the result, the phone downloads it.
// Everything the platform provides is passed in (relayApi, gh, putBytes, getBytes, sleep, now), so this runs under Node tests with mocks.
import { packJob, unpackResult, gzip, gunzip } from './physjob.js';

export const WORKFLOW = 'physics-sim.yml';
export const cancelledError = () => Object.assign(new Error('Physics cancelled.'), { name: 'Cancelled' });
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function withTimeout(p, ms, what) {
  let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} did not answer within ${Math.round(ms / 1000)} s.`)), ms); })]).finally(() => clearTimeout(t));
}

/**
 * d: { relayApi(path, opt), gh(path, opt), repo, putBytes(url, bytes, onProgress), getBytes(url) -> Uint8Array|null (null = not there yet),
 *      onStatus(text, fraction|null), cancelled(), sleep, now, newId, pollMs, timeoutMs, pingMs }
 * Resolves { res, id, seconds }. Rejects with name 'Cancelled' when stopped; any other error means "the server could not do it" (the caller falls back to the phone).
 */
export async function runOnServer(cfg, d) {
  const sleep = d.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))); const now = d.now || (() => Date.now());
  const say = d.onStatus || (() => {}); const stop = () => { if (d.cancelled && d.cancelled()) throw cancelledError(); };
  const pollMs = d.pollMs ?? 4000, timeoutMs = d.timeoutMs ?? 15 * 60e3, pingMs = d.pingMs ?? 45000;
  const t0 = now(); const json = { 'Content-Type': 'application/json' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(d.repo || '')) throw new Error('No GitHub repository is set (Scenes tab).');

  say('Server: contacting the relay…', null); stop();
  const st = await withTimeout(d.relayApi('/api/status'), pingMs, 'The relay (it may be waking up)');
  if (!st.r2 || !st.r2.configured) throw new Error('The relay has no bucket configured (R2), so it cannot carry the job.');
  stop();

  const id = (d.newId ? d.newId() : 'phys-' + new Date(now()).toISOString().replace(/\D/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 6));
  say('Server: packing the job…', null); await sleep(0);
  const bytes = await gzip(packJob(id, cfg)); stop();

  const urls = await d.relayApi('/api/jobs/physics-urls', { method: 'POST', headers: json, body: JSON.stringify({ id }) }); stop();
  say(`Server: sending ${mb(bytes.length)}…`, 0);
  await d.putBytes(urls.package_put_url, bytes, (f) => say(`Server: sending ${mb(bytes.length)} (${Math.round(f * 100)}%)`, f)); stop();

  say('Server: starting the GitHub job…', null);
  const info = await d.gh(`/repos/${d.repo}`);
  await d.gh(`/repos/${d.repo}/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', headers: json, body: JSON.stringify({ ref: info.default_branch, inputs: { job: id, package_url: urls.package_get_url, result_put_url: urls.result_put_url } }) });
  const started = now(); let runId = null, checkedRun = 0;

  const cancelRun = async () => { if (runId) { try { await d.gh(`/repos/${d.repo}/actions/runs/${runId}/cancel`, { method: 'POST' }); } catch { /* it may have ended already */ } } };
  try {
    for (;;) {
      stop();
      const waited = (now() - started) / 1000;
      if (now() - started > timeoutMs) throw new Error(`The server did not finish within ${Math.round(timeoutMs / 60e3)} minutes.`);
      const got = await d.getBytes(urls.result_get_url);
      if (got) {
        say('Server: downloading the result…', 1);
        const res = unpackResult(await gunzip(got));
        return { res, id, seconds: (now() - t0) / 1000 };
      }
      // every ~12 s ask GitHub whether the run died (a broken workflow never uploads anything)
      if (now() - checkedRun > 12000) {
        checkedRun = now();
        try {
          const runs = await d.gh(`/repos/${d.repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`);
          const mine = (runs.workflow_runs || []).find((r) => r.display_title === `Physics ${id}` || (r.name === `Physics ${id}`));
          if (mine) {
            runId = mine.id;
            if (mine.status === 'completed' && mine.conclusion !== 'success') throw new Error(`The GitHub run ended with "${mine.conclusion}" (${mine.html_url}).`);
            if (mine.status === 'completed' && mine.conclusion === 'success') { const late = await d.getBytes(urls.result_get_url); if (!late) throw new Error('The GitHub run finished but left no result.'); continue; }
          }
        } catch (e) { if (/GitHub run ended|left no result/.test(e.message)) throw e; /* a failed lookup alone is not fatal */ }
      }
      say(runId ? `Server: simulating… ${mmss(waited)}` : `Server: waiting for a GitHub runner… ${mmss(waited)}`, null);
      await sleep(pollMs);
    }
  } catch (e) { if (e && e.name === 'Cancelled') await cancelRun(); throw e; }
}
