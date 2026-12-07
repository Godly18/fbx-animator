import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createR2 } from '../r2.js';
import { sweep } from '../api.js';
import { startFakeS3, put } from './fake-s3.mjs';

const NOW = new Date('2026-01-10T12:00:00Z');
const AWS = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };

test('SigV4 presigned GET matches the AWS documentation example', () => {
  const r2 = createR2({ ...AWS, bucket: 'examplebucket', endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', virtualHosted: true, now: () => new Date('2013-05-24T00:00:00Z') });
  const url = new URL(r2.presignGet('test.txt', { expires: 86400 }));
  assert.equal(url.host, 'examplebucket.s3.amazonaws.com');
  assert.equal(url.pathname, '/test.txt');
  assert.equal(url.searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  assert.equal(url.searchParams.get('X-Amz-Credential'), 'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
});

test('presigned URLs: R2 path style, per-segment encoding, content disposition', () => {
  const r2 = createR2({ accountId: 'acct', ...AWS, bucket: 'bkt', now: () => NOW });
  const u = new URL(r2.presignGet('videos/my clip+é.mp4', { filename: 'my clip.mp4' }));
  assert.equal(u.host, 'acct.r2.cloudflarestorage.com');
  assert.equal(u.pathname, '/bkt/videos/my%20clip%2B%C3%A9.mp4');
  assert.match(u.searchParams.get('response-content-disposition'), /^attachment; filename="my clip\.mp4"/);
  assert.match(new URL(r2.presignGet('a.mp4', { inline: true })).searchParams.get('response-content-disposition'), /^inline/);
  assert.match(u.searchParams.get('X-Amz-Credential'), /\/20260110\/auto\/s3\/aws4_request$/);
  const p = new URL(r2.presignPut('jobs/x/package.zip', { expires: 60 }));
  assert.equal(p.searchParams.get('X-Amz-Expires'), '60');
  assert.match(p.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
});

test('client against a fake S3: auth header, list pagination, put/get/delete', async () => {
  const s3 = await startFakeS3(); const r2 = createR2({ endpoint: s3.endpoint, ...AWS, bucket: 'bkt', now: () => NOW });
  try {
    for (const k of ['videos/a b.mp4', 'videos/c&d.mp4', 'videos/e.mp4', 'other/x']) await r2.put(k, 'data-' + k, { contentType: 'video/mp4' });
    const list = await r2.list('videos/');
    assert.deepEqual(list.map((o) => o.key), ['videos/a b.mp4', 'videos/c&d.mp4', 'videos/e.mp4']);
    assert.ok(list[0].lastModified instanceof Date && list[0].size === 'data-videos/a b.mp4'.length);
    assert.equal(s3.requests.filter((r) => r.query.includes('list-type=2')).length, 2, 'two pages');
    assert.ok(s3.requests.some((r) => r.query.includes('continuation-token=2')));
    const h = s3.requests.at(-1).headers;
    assert.match(h.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20260110\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(h['x-amz-date'], '20260110T120000Z');
    assert.equal((await r2.get('videos/e.mp4')).toString(), 'data-videos/e.mp4');
    assert.equal(await r2.get('missing'), null);
    await r2.delete('videos/e.mp4'); await r2.delete('videos/e.mp4');
    assert.equal(await r2.get('videos/e.mp4'), null);
  } finally { await s3.close(); }
});

test('lifecycle and CORS PUT carry a Content-MD5 that matches the signed body', async () => {
  const s3 = await startFakeS3(); const r2 = createR2({ endpoint: s3.endpoint, ...AWS, bucket: 'bkt', now: () => NOW });
  try {
    await r2.putLifecycle([{ id: 'videos', prefix: 'videos/', days: 2 }, { id: 'jobs', prefix: 'jobs/', days: 1 }]);
    await r2.putCors();
    const lc = s3.requests.find((r) => r.query === '?lifecycle=');
    assert.equal(lc.headers['content-md5'], createHash('md5').update(lc.body).digest('base64'));
    assert.match(lc.headers.authorization, /SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date/);
    assert.match(s3.subresources.lifecycle, /<Prefix>videos\/<\/Prefix><\/Filter><Expiration><Days>2<\/Days>/);
    assert.match(s3.subresources.cors, /<AllowedOrigin>\*<\/AllowedOrigin>/);
  } finally { await s3.close(); }
});

test('sweep deletes expired videos, jobs and status only (fake clock)', async () => {
  const s3 = await startFakeS3(); const r2 = createR2({ endpoint: s3.endpoint, ...AWS, bucket: 'bkt', now: () => NOW });
  const ago = (h) => new Date(NOW.getTime() - h * 3600e3);
  try {
    put(s3, 'videos/old.mp4', 'x', ago(49)); put(s3, 'videos/new.mp4', 'x', ago(47));
    put(s3, 'jobs/a/package.zip', 'x', ago(25)); put(s3, 'jobs/b/package.zip', 'x', ago(23));
    put(s3, 'status/a.json', '{}', ago(73)); put(s3, 'status/b.json', '{}', ago(71)); put(s3, 'keep/z', 'x', ago(999));
    assert.equal(await sweep(r2, { ttl: 48, now: () => NOW }), 3);
    assert.deepEqual([...s3.objects.keys()].sort(), ['jobs/b/package.zip', 'keep/z', 'status/b.json', 'videos/new.mp4']);
    assert.equal(await sweep(r2, { ttl: 24, now: () => NOW }), 1, 'shorter TTL removes the 47 h video');
  } finally { await s3.close(); }
});
