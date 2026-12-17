import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { createR2 } from '../r2.js';
import { registerApi, sweep } from '../api.js';
import { startFakeS3, put } from './fake-s3.mjs';

const TOKEN = 'test-token-0123456789';
const NOW = new Date('2026-01-10T12:00:00Z');
const ago = (h) => new Date(NOW.getTime() - h * 3600e3);
const ENV = { R2_BUCKET: 'bkt', VIDEO_TTL_HOURS: '48', KAGGLE_USERNAME: 'alice', KAGGLE_KEY: 'secret-key' };

// Plain node:http host that mimics express' app.use('/api', fn): strips the prefix from req.url, keeps req.originalUrl.
async function setup({ expressLike = true, env = ENV, withR2 = true, pageSize = 100 } = {}) {
  const s3 = await startFakeS3({ pageSize });
  const r2 = withR2 ? createR2({ endpoint: s3.endpoint, accessKeyId: 'AK', secretAccessKey: 'SK', bucket: 'bkt', now: () => NOW }) : null;
  let mounted;
  const app = { use: (prefix, h) => { assert.equal(prefix, '/api'); mounted = h; } };
  registerApi(app, { token: TOKEN, getPhoneConnected: () => true, log: () => {}, env, r2, now: () => NOW, maintenance: false });
  const server = createServer((req, res) => {
    if (!req.url.startsWith('/api')) { res.writeHead(404).end('not api'); return; }
    if (expressLike) { req.originalUrl = req.url; req.url = req.url.slice(4) || '/'; }
    mounted(req, res, () => { res.writeHead(500).end('next'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { body, auth = true, headers = {} } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: res.status === 204 ? null : await res.json() };
  };
  return { s3, call, base, close: async () => { await s3.close(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); } };
}

test('auth, CORS preflight and status', async () => {
  const t = await setup();
  try {
    assert.equal((await t.call('GET', '/api/status', { auth: false })).status, 401);
    assert.equal((await t.call('GET', '/api/status', { headers: { authorization: 'Bearer wrong-token-0123456789' }, auth: false })).status, 401);
    const pre = await t.call('OPTIONS', '/api/videos', { auth: false, headers: { origin: 'https://app.example', 'access-control-request-method': 'DELETE' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.example');
    assert.match(pre.headers.get('access-control-allow-methods'), /DELETE/);
    assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
    const st = await t.call('GET', '/api/status', { headers: { origin: 'https://x.y' } });
    assert.equal(st.headers.get('access-control-allow-origin'), 'https://x.y');
    assert.deepEqual(st.json, { ok: true, r2: { configured: true, bucket: 'bkt', ttl_hours: 48 }, kaggle: { configured: true }, phone_connected: true });
    assert.equal((await t.call('GET', `/api/status?token=${TOKEN}`, { auth: false })).status, 200, 'query token');
    const nf = await t.call('GET', '/api/nope'); assert.equal(nf.status, 404); assert.equal(nf.json.ok, false);
  } finally { await t.close(); }
});

test('works when the mount prefix is not stripped (no originalUrl)', async () => {
  const t = await setup({ expressLike: false });
  try { assert.equal((await t.call('GET', '/api/status')).json.ok, true); } finally { await t.close(); }
});

test('without R2 configured: status reports it, storage routes return 503', async () => {
  const t = await setup({ withR2: false, env: {} });
  try {
    const st = await t.call('GET', '/api/status');
    assert.deepEqual([st.json.r2.configured, st.json.kaggle.configured], [false, false]);
    assert.equal((await t.call('GET', '/api/videos')).status, 503);
  } finally { await t.close(); }
});

test('videos: list newest first, presigned url, delete guards', async () => {
  const t = await setup({ pageSize: 2 });
  try {
    put(t.s3, 'videos/old.mp4', 'aaaa', ago(30)); put(t.s3, 'videos/new one.mp4', 'bb', ago(2)); put(t.s3, 'videos/mid.mp4', 'c', ago(10)); put(t.s3, 'status/x.json', '{}', ago(1));
    const l = (await t.call('GET', '/api/videos')).json;
    assert.deepEqual(l.videos.map((v) => v.key), ['videos/new one.mp4', 'videos/mid.mp4', 'videos/old.mp4']);
    assert.equal(l.videos[0].name, 'new one.mp4'); assert.equal(l.videos[0].size, 2);
    assert.equal(l.videos[0].modified, ago(2).toISOString());
    assert.equal(l.videos[0].expires_at, new Date(ago(2).getTime() + 48 * 3600e3).toISOString());

    const u = (await t.call('GET', '/api/videos/url?key=' + encodeURIComponent('videos/new one.mp4'))).json;
    assert.equal(u.ok, true); assert.equal(u.filename, 'new one.mp4'); assert.ok(u.expires_in > 0);
    const pu = new URL(u.url);
    assert.equal(pu.pathname, '/bkt/videos/new%20one.mp4');
    assert.match(pu.searchParams.get('response-content-disposition'), /^attachment; filename="new one\.mp4"/);
    const inl = (await t.call('GET', '/api/videos/url?inline=1&key=videos/mid.mp4')).json;
    assert.match(new URL(inl.url).searchParams.get('response-content-disposition'), /^inline/);
    assert.equal((await t.call('GET', '/api/videos/url?key=status/x.json')).status, 400);

    for (const k of ['status/x.json', 'videos/../status/x.json', 'videos/', 'jobs/a/package.zip', '']) {
      assert.equal((await t.call('DELETE', '/api/videos?key=' + encodeURIComponent(k))).status, 400, k);
    }
    assert.ok(t.s3.objects.has('status/x.json'));
    assert.deepEqual((await t.call('DELETE', '/api/videos?key=videos/old.mp4')).json, { ok: true, deleted: 'videos/old.mp4' });
    assert.ok(!t.s3.objects.has('videos/old.mp4'));
  } finally { await t.close(); }
});

test('jobs: aggregation with chunk markers, newest first', async () => {
  const t = await setup({ pageSize: 3 });
  const st = (o) => JSON.stringify({ backend: 'github', phase: 'rendering', message: 'm', ...o });
  try {
    put(t.s3, 'status/20260110100000-a.json', st({ id: '20260110100000-a', updated: ago(2).toISOString(), chunks_total: 5 }), ago(2));
    for (const k of [0, 1, 2]) put(t.s3, `status/20260110100000-a/chunks/${k}.json`, JSON.stringify({ k, frames: 10, seconds: 1 }), ago(2));
    put(t.s3, 'status/20260110110000-b.json', st({ id: '20260110110000-b', phase: 'done', updated: ago(1).toISOString(), chunks_total: 4, chunks_done: 4, video_key: 'videos/20260110110000-b.mp4' }), ago(1));
    put(t.s3, 'status/20260109000000-c.json', st({ id: '20260109000000-c', phase: 'planning', updated: ago(20).toISOString(), chunks_done: 3 }), ago(20));
    put(t.s3, 'status/bad.json', 'not json', ago(5));
    const { jobs } = (await t.call('GET', '/api/jobs')).json;
    assert.deepEqual(jobs.map((j) => j.id), ['20260110110000-b', '20260110100000-a', '20260109000000-c']);
    assert.equal(jobs[1].chunks_done, 3, 'markers counted');
    assert.equal(jobs[0].chunks_done, 4);
    assert.equal(jobs[2].chunks_done, 3, 'max(status, markers)');
    assert.equal(jobs[0].video_key, 'videos/20260110110000-b.mp4');
  } finally { await t.close(); }
});

test('jobs/upload-url validates id and presigns a PUT', async () => {
  const t = await setup();
  try {
    const r = (await t.call('POST', '/api/jobs/upload-url', { body: { id: '20260110120000-my_clip' } })).json;
    assert.equal(r.key, 'jobs/20260110120000-my_clip/package.zip');
    const u = new URL(r.put_url); assert.equal(u.pathname, '/bkt/jobs/20260110120000-my_clip/package.zip');
    assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'host');
    for (const id of ['../x', 'a b', '', 'x'.repeat(61), undefined]) assert.equal((await t.call('POST', '/api/jobs/upload-url', { body: { id } })).status, 400);
    const bad = await fetch(t.base + '/api/jobs/upload-url', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{oops' });
    assert.equal(bad.status, 400);
    const big = await fetch(t.base + '/api/jobs/upload-url', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'a', pad: 'x'.repeat(1 << 20) }) });
    assert.equal(big.status, 413);
  } finally { await t.close(); }
});

test('jobs/kaggle: pushes the kernel via the kaggle CLI, 409 while another job is active', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fake-kaggle-'));
  const rec = join(dir, 'rec'); const bin = join(dir, 'bin');
  await import('node:fs/promises').then(({ mkdir }) => Promise.all([mkdir(rec), mkdir(bin)]));
  await writeFile(join(bin, 'kaggle'), `#!/bin/sh
echo "$@" >> "$REC/args.txt"
echo "$KAGGLE_USERNAME:$KAGGLE_KEY" > "$REC/env.txt"
if [ "$1 $2" = "kernels push" ]; then cp -r "$4" "$REC/kernel"; echo "Kernel version 1 successfully pushed"; fi
if [ "$2" = "status" ]; then echo "$3 has status \\"KernelWorkerStatus.RUNNING\\""; fi
`);
  await chmod(join(bin, 'kaggle'), 0o755);
  const saved = { PATH: process.env.PATH, REC: process.env.REC };
  process.env.PATH = bin + delimiter + saved.PATH; process.env.REC = rec;
  const t = await setup(); const id = '20260110120000-clip';
  try {
    assert.equal((await t.call('POST', '/api/jobs/kaggle', { body: { id } })).status, 404, 'package missing');
    put(t.s3, `jobs/${id}/package.zip`, 'zip');
    const r = await t.call('POST', '/api/jobs/kaggle', { body: { id, fps_hint: 30 } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { ok: true, kernel: 'alice/fbx-animator-render', url: 'https://www.kaggle.com/code/alice/fbx-animator-render' });
    assert.match(await readFile(join(rec, 'args.txt'), 'utf8'), /^kernels push -p .*fbx-kaggle-/);
    assert.equal((await readFile(join(rec, 'env.txt'), 'utf8')).trim(), 'alice:secret-key');
    const meta = JSON.parse(await readFile(join(rec, 'kernel/kernel-metadata.json'), 'utf8'));
    assert.deepEqual([meta.id, meta.title, meta.kernel_type, meta.language, meta.code_file], ['alice/fbx-animator-render', 'FBX Animator render', 'script', 'python', 'render_kaggle.py']);
    assert.equal(String(meta.enable_internet), 'true'); assert.equal(String(meta.enable_gpu), 'true'); assert.equal(String(meta.is_private), 'true');
    const py = await readFile(join(rec, 'kernel/render_kaggle.py'), 'utf8');
    assert.ok(!py.includes('__JOB_B64__'));
    const b64 = /"([A-Za-z0-9+/=]{100,})"/.exec(py)[1];
    const job = JSON.parse(Buffer.from(b64, 'base64').toString());
    assert.equal(job.id, id); assert.equal(job.fps_hint, 30);
    assert.equal(new URL(job.package_url).pathname, `/bkt/jobs/${id}/package.zip`);
    assert.equal(new URL(job.video_put_url).pathname, `/bkt/videos/${id}.mp4`);
    assert.equal(new URL(job.status_put_url).pathname, `/bkt/status/${id}.json`);
    for (const u of [job.package_url, job.video_put_url, job.status_put_url]) assert.match(new URL(u).searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
    const s = JSON.parse(t.s3.objects.get(`status/${id}.json`).body);
    assert.deepEqual([s.id, s.backend, s.phase], [id, 'kaggle', 'queued']);

    // the status file now says queued and is fresh: a second job is refused
    put(t.s3, 'jobs/other/package.zip', 'zip');
    const again = await t.call('POST', '/api/jobs/kaggle', { body: { id: 'other' } });
    assert.equal(again.status, 409); assert.match(again.json.error, new RegExp(id));
    // once the active job finished, it is accepted again
    put(t.s3, `status/${id}.json`, JSON.stringify({ id, backend: 'kaggle', phase: 'done', updated: NOW.toISOString() }), NOW);
    assert.equal((await t.call('POST', '/api/jobs/kaggle', { body: { id: 'other' } })).status, 200);
    // a stale active status (> 12 h) does not block
    put(t.s3, 'status/other.json', JSON.stringify({ id: 'other', backend: 'kaggle', phase: 'rendering', updated: ago(13).toISOString() }), ago(13));
    put(t.s3, 'jobs/third/package.zip', 'zip');
    assert.equal((await t.call('POST', '/api/jobs/kaggle', { body: { id: 'third' } })).status, 200);

    const ks = (await t.call('GET', '/api/jobs/kaggle/status')).json;
    assert.deepEqual(ks, { ok: true, status: 'running' });
    assert.match(await readFile(join(rec, 'args.txt'), 'utf8'), /kernels status alice\/fbx-animator-render/);
  } finally {
    process.env.PATH = saved.PATH; if (saved.REC === undefined) delete process.env.REC; else process.env.REC = saved.REC;
    await t.close();
  }
});

test('jobs/kaggle: friendly error and failed status when the CLI is missing', async () => {
  const saved = process.env.PATH; process.env.PATH = await mkdtemp(join(tmpdir(), 'empty-path-'));
  const t = await setup(); put(t.s3, 'jobs/x1/package.zip', 'zip');
  try {
    const r = await t.call('POST', '/api/jobs/kaggle', { body: { id: 'x1' } });
    assert.equal(r.status, 502); assert.match(r.json.error, /pip install kaggle/);
    assert.equal(JSON.parse(t.s3.objects.get('status/x1.json').body).phase, 'failed');
  } finally { process.env.PATH = saved; await t.close(); }
});

test('jobs/physics-urls: package and result links for the GitHub runner; stale physics jobs are swept', async () => {
  const t = await setup();
  try {
    const r = (await t.call('POST', '/api/jobs/physics-urls', { body: { id: 'phys-20260110120000-ab12' } })).json;
    const path = (u) => new URL(u).pathname;
    assert.equal(path(r.package_put_url), '/bkt/phys/phys-20260110120000-ab12/package.bin'); assert.equal(path(r.package_get_url), '/bkt/phys/phys-20260110120000-ab12/package.bin');
    assert.equal(path(r.result_put_url), '/bkt/phys/phys-20260110120000-ab12/result.bin'); assert.equal(path(r.result_get_url), '/bkt/phys/phys-20260110120000-ab12/result.bin');
    for (const u of [r.package_put_url, r.result_put_url, r.package_get_url, r.result_get_url]) assert.equal(new URL(u).searchParams.get('X-Amz-SignedHeaders'), 'host');
    // the whole round trip through the bucket: phone PUTs the package, runner GETs it and PUTs the result, the phone polls (404 until it is there)
    assert.equal((await fetch(r.result_get_url)).status, 404);
    assert.equal((await fetch(r.package_put_url, { method: 'PUT', body: 'pkg-bytes' })).status, 200);
    assert.equal(await (await fetch(r.package_get_url)).text(), 'pkg-bytes');
    assert.equal((await fetch(r.result_put_url, { method: 'PUT', body: 'result-bytes' })).status, 200);
    assert.equal(await (await fetch(r.result_get_url)).text(), 'result-bytes');
    for (const id of ['../x', 'a b', '', undefined]) assert.equal((await t.call('POST', '/api/jobs/physics-urls', { body: { id } })).status, 400);
    assert.equal((await t.call('POST', '/api/jobs/physics-urls', { body: { id: 'x' }, auth: false })).status, 401);
    // sweep: physics jobs older than 24 h go, fresh ones stay
    put(t.s3, 'phys/old/package.bin', 'x', ago(30)); put(t.s3, 'phys/new/package.bin', 'x', ago(2));
    const r2 = createR2({ endpoint: t.s3.endpoint, accessKeyId: 'AK', secretAccessKey: 'SK', bucket: 'bkt', now: () => NOW });
    await sweep(r2, { ttl: 48, now: () => NOW });
    assert.ok(!t.s3.objects.has('phys/old/package.bin')); assert.ok(t.s3.objects.has('phys/new/package.bin'));
  } finally { await t.close(); }
});

test('jobs/physics-urls without R2 is a 503', async () => {
  const t = await setup({ withR2: false });
  try { assert.equal((await t.call('POST', '/api/jobs/physics-urls', { body: { id: 'a' } })).status, 503); } finally { await t.close(); }
});
