// Best-effort status writer for the render pipeline. NEVER fails (always exits 0 unless --strict).
//   node status.mjs --job <id> --backend github --phase rendering --message "..."
//        [--total-frames N --chunks-total N --chunks-done N --run-url U --video-key K]
//   node status.mjs --job <id> --chunk K --frames n --seconds s          (chunk marker)
// Targets (first that applies):
//   STATUS_LOCAL_DIR            write the JSON under that folder (tests)
//   --put-url U / STATUS_PUT_URL  HTTP PUT of the JSON to a presigned URL (Kaggle)
//   R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_BUCKET  -> `aws s3 cp` to R2 (S3 API)
//   otherwise: print the JSON and exit 0.
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    o[k] = v;
  }
  return o;
}

export function r2Env(env = process.env) {
  const { R2_ACCOUNT_ID: acct, R2_ACCESS_KEY_ID: key, R2_SECRET_ACCESS_KEY: secret, R2_BUCKET: bucket } = env;
  if (!key || !secret || !bucket || !(acct || env.R2_ENDPOINT)) return null;
  const endpoint = env.R2_ENDPOINT || `https://${acct}.r2.cloudflarestorage.com`;
  return { bucket, endpoint, env: {
    ...env, AWS_ACCESS_KEY_ID: key, AWS_SECRET_ACCESS_KEY: secret, AWS_DEFAULT_REGION: 'auto', AWS_EC2_METADATA_DISABLED: 'true',
    AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required', AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required' } };
}

const num = (v) => (v === undefined ? undefined : Number(v));

export function buildStatus(a, now = new Date()) {
  const s = { id: a.job, backend: a.backend || 'github', phase: a.phase || 'rendering', message: a.message || '' };
  const t = num(a['total-frames']), ct = num(a['chunks-total']), cd = num(a['chunks-done']);
  if (t !== undefined) s.total_frames = t;
  if (ct !== undefined) s.chunks_total = ct;
  if (cd !== undefined) s.chunks_done = cd;
  s.updated = now.toISOString();
  if (a['video-key']) s.video_key = a['video-key'];
  if (a['run-url']) s.run_url = a['run-url'];
  return s;
}

export function buildMarker(a) { return { k: Number(a.chunk), frames: Number(a.frames || 0), seconds: Number(a.seconds || 0) }; }

// Returns true when the JSON was stored somewhere, false otherwise (never throws).
export async function putJson(key, obj, opts = {}) {
  const body = JSON.stringify(obj);
  try {
    const local = opts.localDir || process.env.STATUS_LOCAL_DIR;
    if (local) { const f = path.join(local, key); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return true; }
    const url = opts.putUrl || process.env.STATUS_PUT_URL;
    if (url && key.startsWith('status/') && !key.includes('/chunks/')) {
      const r = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body });
      if (!r.ok) throw new Error('PUT ' + r.status);
      return true;
    }
    const r2 = r2Env();
    if (!r2) { console.log(`[status] (no R2 configured) ${key} ${body}`); return false; }
    const res = spawnSync('aws', ['s3', 'cp', '-', `s3://${r2.bucket}/${key}`, '--endpoint-url', r2.endpoint, '--content-type', 'application/json', '--only-show-errors'],
      { input: body, env: r2.env, encoding: 'utf8', timeout: 60000 });
    if (res.error || res.status !== 0) throw new Error(res.error ? String(res.error.message) : (res.stderr || 'aws exit ' + res.status).trim());
    return true;
  } catch (e) {
    console.log(`[status] warning: could not write ${key}: ${e.message}`);
    return false;
  }
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.job) { console.log('[status] missing --job'); return; }
  if (a.chunk !== undefined) await putJson(`status/${a.job}/chunks/${a.chunk}.json`, buildMarker(a));
  else await putJson(`status/${a.job}.json`, buildStatus(a), { putUrl: a['put-url'] });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().then(() => process.exit(0), (e) => { console.log('[status] warning: ' + e.message); process.exit(0); });
}
