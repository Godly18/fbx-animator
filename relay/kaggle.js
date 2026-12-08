// Kaggle trigger: pushes the render script kernel with the `kaggle` CLI (pip install kaggle on the relay host).
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEMPLATE = new URL('./kaggle/render_kaggle.py', import.meta.url);
export const KERNEL_SLUG = 'fbx-animator-render';

export const kaggleConfigured = (env = process.env) => !!(env.KAGGLE_USERNAME && env.KAGGLE_KEY);
export const kernelRef = (env = process.env) => `${env.KAGGLE_USERNAME}/${KERNEL_SLUG}`;

function runKaggle(args, env, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn('kaggle', args, { env: { ...process.env, KAGGLE_USERNAME: env.KAGGLE_USERNAME, KAGGLE_KEY: env.KAGGLE_KEY }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(reject, new Error(`The kaggle CLI did not finish within ${timeoutMs / 1000} s.`)); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => finish(reject, e.code === 'ENOENT' ? new Error('The kaggle CLI is not installed on the relay host. Run: pip install kaggle') : e));
    child.on('close', (code) => {
      if (code === 0) return finish(resolve, out.trim());
      const miss = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(out);
      const hint = miss ? ` The kaggle CLI on the relay is missing the Python package "${miss[1]}". Run: pip install -r relay/requirements.txt (or: pip install ${miss[1]}) and redeploy.` : '';
      finish(reject, new Error(`kaggle ${args.slice(0, 2).join(' ')} failed (exit ${code}): ${out.trim().slice(-300)}${hint}`));
    });
  });
}

// job: { id, package_url, video_put_url, status_put_url, fps_hint? }
export async function pushRender(job, env = process.env) {
  if (!kaggleConfigured(env)) throw new Error('Set KAGGLE_USERNAME and KAGGLE_KEY on the relay.');
  let script;
  try { script = await readFile(TEMPLATE, 'utf8'); }
  catch { throw new Error('relay/kaggle/render_kaggle.py is missing from the relay installation.'); }
  if (!script.includes('__JOB_B64__')) throw new Error('render_kaggle.py has no __JOB_B64__ placeholder.');
  const dir = await mkdtemp(join(tmpdir(), 'fbx-kaggle-'));
  try {
    const kernel = kernelRef(env);
    await writeFile(join(dir, 'render_kaggle.py'), script.split('__JOB_B64__').join(Buffer.from(JSON.stringify(job)).toString('base64')));
    await writeFile(join(dir, 'kernel-metadata.json'), JSON.stringify({
      id: kernel, title: 'FBX Animator render', code_file: 'render_kaggle.py', language: 'python', kernel_type: 'script',
      is_private: 'true', enable_gpu: 'true', enable_internet: 'true', dataset_sources: [], competition_sources: [], kernel_sources: [],
    }, null, 2));
    await runKaggle(['kernels', 'push', '-p', dir], env);
    return { kernel, url: `https://www.kaggle.com/code/${kernel}` };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// The CLI prints: <ref> has status "KernelWorkerStatus.RUNNING"
export async function kernelStatus(env = process.env) {
  if (!kaggleConfigured(env)) throw new Error('Set KAGGLE_USERNAME and KAGGLE_KEY on the relay.');
  const text = await runKaggle(['kernels', 'status', kernelRef(env)], env, 60000);
  const m = /"(?:KernelWorkerStatus\.)?([^"]+)"/.exec(text);
  return m ? m[1].toLowerCase() : text;
}
