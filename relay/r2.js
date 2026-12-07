// Zero-dependency S3/Cloudflare R2 client: AWS Signature V4 (header auth + presigned URLs).
import { createHash, createHmac } from 'node:crypto';

const sha256 = (d) => createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => createHmac('sha256', k).update(d).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (key) => key.split('/').map(enc).join('/');
const canonQuery = (q) => Object.entries(q).map(([k, v]) => [enc(k), enc(String(v))]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map((p) => p.join('=')).join('&');
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tag = (xml, name) => { const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml); return m ? unxml(m[1]) : undefined; };

export function createR2({ accountId, accessKeyId, secretAccessKey, bucket, endpoint, region = 'auto', virtualHosted = false, now = () => new Date(), fetch: fetchImpl = globalThis.fetch }) {
  const base = new URL(endpoint || `https://${accountId}.r2.cloudflarestorage.com`);
  const stamp = () => { const amzDate = now().toISOString().replace(/[-:]|\.\d{3}/g, ''); return { amzDate, day: amzDate.slice(0, 8) }; };
  const scopeOf = (day) => `${day}/${region}/s3/aws4_request`;
  const keyFor = (day) => hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, day), region), 's3'), 'aws4_request');
  const locate = (key = '') => virtualHosted
    ? { host: `${bucket}.${base.host}`, path: '/' + encPath(key) }
    : { host: base.host, path: `/${enc(bucket)}` + (key ? '/' + encPath(key) : '') };
  const sign = (amzDate, day, canonical) => createHmac('sha256', keyFor(day)).update(`AWS4-HMAC-SHA256\n${amzDate}\n${scopeOf(day)}\n${sha256(canonical)}`).digest('hex');

  function presign(method, key, expires, extra = {}) {
    const { amzDate, day } = stamp(); const { host, path } = locate(key);
    const q = canonQuery({ ...extra, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${accessKeyId}/${scopeOf(day)}`, 'X-Amz-Date': amzDate, 'X-Amz-Expires': expires, 'X-Amz-SignedHeaders': 'host' });
    const sig = sign(amzDate, day, `${method}\n${path}\n${q}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`);
    return `${base.protocol}//${host}${path}?${q}&X-Amz-Signature=${sig}`;
  }

  async function request(method, key, { query = {}, body, headers = {}, okStatus = [] } = {}) {
    const { amzDate, day } = stamp(); const { host, path } = locate(key);
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
    const h = { ...headers, host, 'x-amz-content-sha256': sha256(payload), 'x-amz-date': amzDate };
    const names = Object.keys(h).map((n) => n.toLowerCase()).sort();
    const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    const q = canonQuery(query);
    const canonical = `${method}\n${path}\n${q}\n${names.map((n) => `${n}:${lower[n]}\n`).join('')}\n${names.join(';')}\n${lower['x-amz-content-sha256']}`;
    const auth = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scopeOf(day)}, SignedHeaders=${names.join(';')}, Signature=${sign(amzDate, day, canonical)}`;
    delete lower.host;
    const res = await fetchImpl(`${base.protocol}//${host}${path}${q ? '?' + q : ''}`, { method, headers: { ...lower, authorization: auth }, body: payload.length ? payload : undefined });
    if (res.ok || okStatus.includes(res.status)) return res;
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`R2 ${method} ${key || bucket} failed: HTTP ${res.status} ${tag(text, 'Code') || ''} ${tag(text, 'Message') || ''}`.trim()), { status: res.status, code: tag(text, 'Code') });
  }

  const withMd5 = (xml) => ({ body: xml, headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(xml).digest('base64') } });

  return {
    bucket,
    presignGet(key, { expires = 3600, filename, inline = false } = {}) {
      const extra = {};
      if (filename || inline) {
        const safe = (filename || key.split('/').pop()).replace(/["\\\r\n]/g, '_');
        extra['response-content-disposition'] = `${inline ? 'inline' : 'attachment'}; filename="${safe.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${enc(safe)}`;
      }
      return presign('GET', key, expires, extra);
    },
    presignPut: (key, { expires = 3600 } = {}) => presign('PUT', key, expires),
    async list(prefix = '') {
      const out = []; let token;
      do {
        const res = await request('GET', '', { query: { 'list-type': 2, prefix, ...(token ? { 'continuation-token': token } : {}) } });
        const xml = await res.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = tag(m[1], 'Key'); if (key === undefined) continue;
          out.push({ key, size: Number(tag(m[1], 'Size')) || 0, lastModified: new Date(tag(m[1], 'LastModified') || 0) });
        }
        token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : undefined;
      } while (token);
      return out;
    },
    async get(key) {
      const res = await request('GET', key, { okStatus: [404] });
      if (res.status === 404) { await res.arrayBuffer().catch(() => {}); return null; }
      return Buffer.from(await res.arrayBuffer());
    },
    async put(key, body, { contentType = 'application/octet-stream' } = {}) { await request('PUT', key, { body, headers: { 'content-type': contentType } }); },
    async delete(key) { const res = await request('DELETE', key, { okStatus: [404] }); await res.arrayBuffer().catch(() => {}); },
    // rules: [{ id, prefix, days }]
    async putLifecycle(rules) {
      const xml = '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration>' + rules.map((r) => `<Rule><ID>${xmlEsc(r.id)}</ID><Status>Enabled</Status><Filter><Prefix>${xmlEsc(r.prefix)}</Prefix></Filter><Expiration><Days>${r.days}</Days></Expiration></Rule>`).join('') + '</LifecycleConfiguration>';
      await request('PUT', '', { query: { lifecycle: '' }, ...withMd5(xml) });
    },
    async putCors() {
      const xml = '<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>';
      await request('PUT', '', { query: { cors: '' }, ...withMd5(xml) });
    },
  };
}
