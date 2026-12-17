// REST API for the app: R2 videos, job status, Kaggle trigger. Express-agnostic: registerApi mounts one plain handler.
import { timingSafeEqual, createHash } from 'node:crypto';
import { createR2 } from './r2.js';
import * as kaggleDefault from './kaggle.js';

const ACTIVE = new Set(['queued', 'planning', 'rendering', 'joining', 'uploading']);
const ID_RE = /^[A-Za-z0-9_-]{1,60}$/;
const HOUR = 3600e3;
const MAX_BODY = 1 << 20;

export function r2FromEnv(env) {
  const { R2_ACCOUNT_ID: accountId, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey, R2_BUCKET: bucket, R2_ENDPOINT: endpoint } = env;
  if (!bucket || !accessKeyId || !secretAccessKey || !(accountId || endpoint)) return null;
  return createR2({ accountId, accessKeyId, secretAccessKey, bucket, endpoint });
}
export const ttlHours = (env) => Number(env.VIDEO_TTL_HOURS) > 0 ? Number(env.VIDEO_TTL_HOURS) : 48;

// Delete videos older than the TTL, job packages and physics jobs older than 24 h and status files older than 72 h.
export async function sweep(r2, { ttl = 48, now = () => new Date(), log = () => {} } = {}) {
  let deleted = 0;
  for (const [prefix, hours] of [['videos/', ttl], ['jobs/', 24], ['phys/', 24], ['status/', 72]]) {
    const cutoff = now().getTime() - hours * HOUR;
    for (const o of await r2.list(prefix)) if (o.lastModified.getTime() < cutoff) { await r2.delete(o.key); deleted++; log(`sweep: deleted ${o.key}`); }
  }
  return deleted;
}

const safeEqual = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const httpError = (status, message) => Object.assign(new Error(message), { status });
const validVideoKey = (k) => typeof k === 'string' && k.startsWith('videos/') && k.length > 7 && !k.includes('..') && !k.includes('\\') && !k.includes('//');

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw httpError(413, 'Request body too large (max 1 MB).'); chunks.push(c); }
  if (!n) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw httpError(400, 'Body must be valid JSON.'); }
}

export function registerApi(app, { token, getPhoneConnected = () => false, log = () => {}, env = process.env, r2 = r2FromEnv(env), kaggle = kaggleDefault, now = () => new Date(), maintenance = true }) {
  const ttl = ttlHours(env);
  const needR2 = () => { if (!r2) throw httpError(503, 'Cloudflare R2 is not configured on the relay (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET).'); return r2; };
  const needId = (body) => { if (!ID_RE.test(body.id || '')) throw httpError(400, 'id must be 1-60 characters of A-Z a-z 0-9 _ -'); return body.id; };

  async function listJobs() {
    const objs = await needR2().list('status/');
    const markers = new Map(); const mains = [];
    for (const o of objs) {
      const m = /^status\/([^/]+)\/chunks\/[^/]+\.json$/.exec(o.key);
      if (m) markers.set(m[1], (markers.get(m[1]) || 0) + 1);
      else if (/^status\/[^/]+\.json$/.test(o.key)) mains.push(o);
    }
    mains.sort((a, b) => b.lastModified - a.lastModified);
    const jobs = (await Promise.all(mains.slice(0, 40).map(async (o) => {
      try {
        const buf = await r2.get(o.key); if (!buf) return null;
        const s = JSON.parse(buf.toString('utf8'));
        s.id = s.id || o.key.slice(7, -5);
        const done = Math.max(Number(s.chunks_done) || 0, markers.get(s.id) || 0);
        if (done || s.chunks_total) s.chunks_done = done;
        return s;
      } catch { return null; }
    }))).filter(Boolean);
    const stamp = (s) => Date.parse(s.updated) || 0;
    return jobs.sort((a, b) => stamp(b) - stamp(a));
  }

  const routes = {
    'GET /status': async () => ({ r2: { configured: !!r2, bucket: r2 ? r2.bucket : null, ttl_hours: ttl }, kaggle: { configured: kaggle.kaggleConfigured(env) }, phone_connected: !!getPhoneConnected() }),
    'GET /videos': async () => {
      const objs = (await needR2().list('videos/')).filter((o) => o.key.length > 7).sort((a, b) => b.lastModified - a.lastModified);
      return { videos: objs.map((o) => ({ key: o.key, name: o.key.slice(7), size: o.size, modified: o.lastModified.toISOString(), expires_at: new Date(o.lastModified.getTime() + ttl * HOUR).toISOString() })) };
    },
    'GET /videos/url': async ({ query }) => {
      const key = query.get('key'); if (!validVideoKey(key)) throw httpError(400, 'key must start with videos/ and contain no "..".');
      const filename = key.slice(7); const expires_in = 3600;
      return { url: needR2().presignGet(key, { expires: expires_in, filename, inline: query.get('inline') === '1' }), filename, expires_in };
    },
    'DELETE /videos': async ({ query }) => {
      const key = query.get('key'); if (!validVideoKey(key)) throw httpError(400, 'key must start with videos/ and contain no "..".');
      await needR2().delete(key); return { deleted: key };
    },
    'GET /jobs': async () => ({ jobs: await listJobs() }),
    'POST /jobs/upload-url': async ({ body }) => {
      const id = needId(body); const expires_in = 7200;
      return { key: `jobs/${id}/package.zip`, put_url: needR2().presignPut(`jobs/${id}/package.zip`, { expires: expires_in }), expires_in };
    },
    // Physics offload: links for one job. The phone PUTs the package, the GitHub runner GETs it and PUTs the result, the phone GETs the result.
    'POST /jobs/physics-urls': async ({ body }) => {
      const id = needId(body); const r = needR2(); const expires_in = 7200; const pk = `phys/${id}/package.bin`, rk = `phys/${id}/result.bin`;
      return { id, package_put_url: r.presignPut(pk, { expires: expires_in }), package_get_url: r.presignGet(pk, { expires: expires_in }), result_put_url: r.presignPut(rk, { expires: expires_in }), result_get_url: r.presignGet(rk, { expires: expires_in }), expires_in };
    },
    'POST /jobs/package-url': async ({ body }) => {
      const id = needId(body); const r = needR2(); const expires_in = 6 * 3600;
      if (!(await r.list(`jobs/${id}/package.zip`)).length) throw httpError(404, 'The package has not been uploaded yet.');
      return { url: r.presignGet(`jobs/${id}/package.zip`, { expires: expires_in }), expires_in };
    },
    'POST /jobs/kaggle': async ({ body }) => {
      const id = needId(body); needR2();
      if (!kaggle.kaggleConfigured(env)) throw httpError(503, 'Kaggle is not configured on the relay (KAGGLE_USERNAME, KAGGLE_KEY).');
      const last = (await listJobs()).find((j) => j.backend === 'kaggle');
      if (last && last.id !== id && ACTIVE.has(last.phase) && now().getTime() - Date.parse(last.updated) < 12 * HOUR) {
        // The notebook may have died without reporting (for example no internet inside it): ask Kaggle itself before refusing.
        let ks = ''; try { ks = await kaggle.kernelStatus(env); } catch { /* cannot tell: assume it is still running */ }
        if (/complete|error|cancel/.test(ks)) await r2.put(`status/${last.id}.json`, JSON.stringify({ ...last, phase: 'failed', message: `The Kaggle notebook ended (${ks}) without finishing the render. Open its log on Kaggle.`, updated: now().toISOString() }), { contentType: 'application/json' }).catch(() => {});
        else throw httpError(409, `Kaggle is still rendering "${last.id}" (${last.phase}). Only one Kaggle render can run at a time.`);
      }
      if (!(await r2.list(`jobs/${id}/package.zip`)).length) throw httpError(404, 'The package has not been uploaded yet (use /api/jobs/upload-url first).');
      const day = 86400; const job = { id, package_url: r2.presignGet(`jobs/${id}/package.zip`, { expires: day }), video_put_url: r2.presignPut(`videos/${id}.mp4`, { expires: day }), status_put_url: r2.presignPut(`status/${id}.json`, { expires: day }) };
      if (Number(body.fps_hint) > 0) job.fps_hint = Number(body.fps_hint);
      const status = (phase, message) => r2.put(`status/${id}.json`, JSON.stringify({ id, backend: 'kaggle', phase, message, updated: now().toISOString() }), { contentType: 'application/json' });
      await status('queued', 'Sent to Kaggle, waiting for the notebook to start.');
      try { const r = await kaggle.pushRender(job, env); log(`kaggle job ${id} pushed`); return r; }
      catch (e) { await status('failed', e.message).catch(() => {}); throw httpError(502, e.message); }
    },
    'GET /jobs/kaggle/status': async () => {
      if (!kaggle.kaggleConfigured(env)) throw httpError(503, 'Kaggle is not configured on the relay (KAGGLE_USERNAME, KAGGLE_KEY).');
      try { return { status: await kaggle.kernelStatus(env) }; } catch (e) { throw httpError(502, e.message); }
    },
  };

  async function handler(req, res, next) {
    const send = (status, obj) => { const s = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) }); res.end(s); };
    const origin = req.headers.origin;
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    try {
      const url = new URL(req.originalUrl || req.url, 'http://x');
      const path = (url.pathname.replace(/^\/api(?=\/|$)/, '') || '/').replace(/(.)\/$/, '$1');
      const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
      const supplied = bearer ? bearer[1] : url.searchParams.get('token') || '';
      if (!supplied || !safeEqual(supplied, token)) return send(401, { ok: false, error: 'Unauthorized: send the relay token as "Authorization: Bearer <TOKEN>".' });
      const route = routes[`${req.method} ${path}`];
      if (!route) return send(404, { ok: false, error: `No such endpoint: ${req.method} /api${path}` });
      const body = req.method === 'POST' || req.method === 'PUT' ? await readJson(req) : {};
      send(200, { ok: true, ...(await route({ query: url.searchParams, body })) });
    } catch (e) {
      if (!e.status) log(`api error: ${e.stack || e}`);
      if (!res.headersSent) send(e.status || 500, { ok: false, error: e.status ? e.message : `Internal error: ${e.message}` });
      else if (next) next(e);
    }
  }
  app.use('/api', handler);

  // Retention: bucket lifecycle rules + CORS (best effort), then a sweep at startup and hourly.
  let timers = [];
  if (r2 && maintenance) {
    (async () => {
      for (const [what, fn] of [['lifecycle rules', () => r2.putLifecycle([{ id: 'videos', prefix: 'videos/', days: 2 }, { id: 'jobs', prefix: 'jobs/', days: 1 }, { id: 'phys', prefix: 'phys/', days: 1 }, { id: 'status', prefix: 'status/', days: 3 }])], ['CORS rules', () => r2.putCors()]]) {
        try { await fn(); log(`R2 ${what} applied`); } catch (e) { log(`R2 ${what} not applied (${e.message}); the hourly sweep still enforces retention`); }
      }
    })();
    const run = () => sweep(r2, { ttl, now, log }).catch((e) => log(`R2 sweep failed: ${e.message}`));
    run(); timers = [setInterval(run, HOUR)]; timers.forEach((t) => t.unref());
  }
  return { stop: () => timers.forEach(clearInterval) };
}
