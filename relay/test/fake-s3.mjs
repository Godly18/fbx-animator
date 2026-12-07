// Minimal in-memory S3 server (path style, bucket "bkt") for tests. Records every request.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function startFakeS3({ pageSize = 2 } = {}) {
  const objects = new Map(); const requests = []; const subresources = {};
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks); const url = new URL(req.url, 'http://x');
    requests.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers, body });
    const m = /^\/bkt\/?(.*)$/.exec(decodeURIComponent(url.pathname)); if (!m) { res.writeHead(400).end(); return; }
    const key = m[1];
    if (!key) {
      if (req.method === 'PUT' && (url.searchParams.has('lifecycle') || url.searchParams.has('cors'))) {
        const name = url.searchParams.has('lifecycle') ? 'lifecycle' : 'cors';
        if (req.headers['content-md5'] !== createHash('md5').update(body).digest('base64')) { res.writeHead(400).end('<Error><Code>BadDigest</Code></Error>'); return; }
        subresources[name] = body.toString(); res.writeHead(200).end(); return;
      }
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') || ''; const start = Number(url.searchParams.get('continuation-token') || 0);
        const all = [...objects].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
        const page = all.slice(start, start + pageSize); const more = start + pageSize < all.length;
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bkt</Name><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ''}${page.map(([k, o]) => `<Contents><Key>${esc(k)}</Key><LastModified>${o.lastModified.toISOString()}</LastModified><Size>${o.body.length}</Size></Contents>`).join('')}</ListBucketResult>`);
        return;
      }
    } else if (req.method === 'PUT') { objects.set(key, { body, lastModified: new Date() }); res.writeHead(200).end(); return; }
    else if (req.method === 'GET') {
      const o = objects.get(key);
      if (!o) { res.writeHead(404).end('<Error><Code>NoSuchKey</Code><Message>nope</Message></Error>'); return; }
      res.writeHead(200).end(o.body); return;
    } else if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); return; }
    res.writeHead(400).end('<Error><Code>BadRequest</Code></Error>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, objects, requests, subresources, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

export const put = (s3, key, body, lastModified = new Date()) => s3.objects.set(key, { body: Buffer.from(body), lastModified });
