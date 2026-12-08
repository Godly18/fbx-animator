#!/usr/bin/env python3
"""FBX Animator render job for a Kaggle script kernel (root, Debian/Ubuntu, internet on).

The relay (kaggle.js) replaces __JOB_B64__ with base64 of the JSON job
{id, package_url, video_put_url, status_put_url, fps_hint?}. The Kaggle log is the user's only window, so log a lot.
"""
import base64, concurrent.futures, datetime, http.client, json, os, re, shutil, subprocess, sys, tarfile, time
import urllib.error, urllib.parse, urllib.request, zipfile

_RAW = "__JOB_B64__"
try:
    JOB = json.loads(base64.b64decode(_RAW))
except Exception:  # placeholder not replaced (unit tests import this module)
    JOB = {}

WORK = os.environ.get("RENDER_WORK", "/kaggle/working")
PKG = os.path.join(WORK, "pkg")
NODE_VERSION = "20.18.1"
STATE = {"total_frames": None, "chunks_total": None, "chunks_done": 0}


def log(*a):
    print(time.strftime("[%H:%M:%S]"), *a, flush=True)


def retry(fn, tries=4, delay=3, what="request"):
    last = None
    for i in range(1, tries + 1):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001
            last = e
            log(f"{what} failed (attempt {i}/{tries}): {e}")
            if i < tries:
                time.sleep(delay * i)
    raise last


def http_put_file(url, path, content_type="video/mp4"):
    """PUT a file by streaming it from disk (no full read into memory)."""
    u = urllib.parse.urlsplit(url)
    cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    conn = cls(u.netloc, timeout=600)
    size = os.path.getsize(path)
    try:
        conn.putrequest("PUT", u.path + ("?" + u.query if u.query else ""))
        conn.putheader("Content-Type", content_type)
        conn.putheader("Content-Length", str(size))
        conn.endheaders()
        with open(path, "rb") as f:
            while True:
                b = f.read(1 << 20)
                if not b:
                    break
                conn.send(b)
        r = conn.getresponse()
        body = r.read()[:300]
        if r.status >= 300:
            raise RuntimeError(f"PUT returned {r.status}: {body!r}")
    finally:
        conn.close()


def http_put_bytes(url, data, content_type="application/json"):
    req = urllib.request.Request(url, data=data, method="PUT", headers={"Content-Type": content_type})
    with urllib.request.urlopen(req, timeout=60) as r:
        r.read()


def put_status(phase, message, **extra):
    """Best-effort status JSON PUT (never raises)."""
    s = {"id": JOB.get("id"), "backend": "kaggle", "phase": phase, "message": message,
         "updated": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")}
    if STATE["total_frames"] is not None:
        s["total_frames"] = STATE["total_frames"]
    if STATE["chunks_total"] is not None:
        s["chunks_total"] = STATE["chunks_total"]
        s["chunks_done"] = STATE["chunks_done"]
    s.update(extra)
    log(f"status: {phase} - {message}")
    url = JOB.get("status_put_url")
    if not url:
        return False
    try:
        http_put_bytes(url, json.dumps(s).encode())
        return True
    except Exception as e:  # noqa: BLE001
        log(f"(status upload failed: {e})")
        return False


def download(url, dest):
    def go():
        with urllib.request.urlopen(url, timeout=120) as r, open(dest, "wb") as f:
            shutil.copyfileobj(r, f, 1 << 20)
    retry(go, what="download")
    log(f"downloaded {os.path.getsize(dest) / 1048576:.1f} MB")


def safe_unzip(zip_path, dest):
    os.makedirs(dest, exist_ok=True)
    root = os.path.realpath(dest)
    with zipfile.ZipFile(zip_path) as z:
        for n in z.namelist():
            if not os.path.realpath(os.path.join(root, n)).startswith(root + os.sep) and n.rstrip("/"):
                raise RuntimeError(f"unsafe path in zip: {n}")
        z.extractall(dest)


def node_major(version_text):
    m = re.search(r"v?(\d+)\.\d+", version_text or "")
    return int(m.group(1)) if m else 0


def pick_workers(cpus):
    return max(1, min(4, (cpus or 2) // 2))


def chunk_cmd(node, renderer, pkg, c, out, chrome=None, gl="auto"):
    cmd = [node, os.path.join(renderer, "render.mjs"), "--package", pkg, "--start", str(c["start"]), "--end", str(c["end"]),
           "--out", out, "--gl", gl]
    if chrome:
        cmd += ["--chrome-path", chrome]
    return cmd


def parse_plan(text):
    """plan.mjs prints one JSON line; tolerate noise lines before it."""
    for line in reversed([l for l in text.splitlines() if l.strip()]):
        if line.lstrip().startswith("{"):
            p = json.loads(line)
            if p.get("chunks"):
                return p
    raise RuntimeError("plan.mjs produced no plan")


def run(cmd, **kw):
    log("$ " + " ".join(str(c) for c in cmd))
    return subprocess.run(cmd, check=True, **kw)


def find_exe(*names):
    for n in names:
        p = shutil.which(n)
        if p:
            return p
    return None


def ensure_node():
    node = shutil.which("node")
    if node:
        try:
            v = subprocess.run([node, "--version"], capture_output=True, text=True).stdout.strip()
            if node_major(v) >= 18:
                log(f"using existing node {v}")
                return node, shutil.which("npm") or "npm"
        except Exception:  # noqa: BLE001
            pass
    log(f"installing Node {NODE_VERSION}")
    url = f"https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-linux-x64.tar.xz"
    tgz = os.path.join(WORK, "node.tar.xz")
    download(url, tgz)
    dest = os.path.join(WORK, "node")
    with tarfile.open(tgz) as t:
        t.extractall(dest)
    bindir = os.path.join(dest, f"node-v{NODE_VERSION}-linux-x64", "bin")
    os.environ["PATH"] = bindir + os.pathsep + os.environ["PATH"]
    return os.path.join(bindir, "node"), os.path.join(bindir, "npm")


def ensure_ffmpeg():
    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        log("ffmpeg: " + subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True).stdout.splitlines()[0])
        return
    log("installing ffmpeg with apt-get")
    subprocess.run(["apt-get", "update", "-qq"], check=False)
    run(["apt-get", "install", "-y", "-qq", "ffmpeg"])


def ensure_chrome(renderer):
    """Returns a chrome executable path to pass to render.mjs, or None to use Playwright's own Chromium."""
    c = find_exe("google-chrome", "google-chrome-stable", "chromium", "chromium-browser")
    if c:
        log(f"using system browser {c}")
        return c
    log("no system Chrome; installing Playwright Chromium")
    try:
        run(["npx", "playwright-core", "install", "--with-deps", "chromium"], cwd=renderer)
        log("browser: Playwright Chromium")
        return None
    except Exception as e:  # noqa: BLE001
        log(f"playwright install failed ({e}); trying apt chromium")
        subprocess.run(["apt-get", "update", "-qq"], check=False)
        run(["apt-get", "install", "-y", "-qq", "chromium"])
        c = find_exe("chromium", "chromium-browser")
        log(f"browser: apt chromium {c}")
        return c


def render_chunks(node, renderer, chunks, chrome, workers):
    parts = {}

    def one(c):
        out = os.path.join(WORK, "parts", f"part-{c['index']}.mp4")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        log(f"chunk {c['index']}: frames [{c['start']}, {c['end']})")
        logf = os.path.join(WORK, "parts", f"chunk-{c['index']}.log")
        with open(logf, "w") as lf:
            p = subprocess.run(chunk_cmd(node, renderer, PKG, c, out, chrome), stdout=lf, stderr=subprocess.STDOUT)
        with open(logf, errors="replace") as lf2:
            tail = lf2.read()[-1500:]
        if p.returncode != 0:
            raise RuntimeError(f"chunk {c['index']} failed (exit {p.returncode}):\n{tail}")
        wrote = [l for l in tail.splitlines() if l.startswith("Wrote")]
        log(f"chunk {c['index']} done: " + (wrote[-1] if wrote else "ok"))
        return c["index"], out

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(one, c) for c in chunks]
        for f in concurrent.futures.as_completed(futs):
            i, out = f.result()  # first failure raises
            parts[i] = out
            STATE["chunks_done"] = len(parts)
            put_status("rendering", f"Rendered {len(parts)} of {len(chunks)} chunk(s)")
    return [parts[c["index"]] for c in chunks]


def check_internet():
    """Kaggle notebooks only get internet when the account is phone-verified and the notebook's Internet switch is on."""
    import socket
    host = urllib.parse.urlparse(JOB["package_url"]).hostname
    for i in range(3):
        try:
            socket.getaddrinfo(host, 443)
            return
        except OSError as e:
            log(f"no internet yet ({e}), retry {i + 1}/3")
            time.sleep(4)
    raise SystemExit("This Kaggle notebook has no internet access, so it cannot download the package. Fix: on kaggle.com verify your phone number "
                     "(Settings > Phone verification), then open the notebook (Code > fbx-animator-render) > right side panel > Session options > "
                     "turn Internet ON, and render again.")


def main():
    if not JOB.get("id"):
        raise SystemExit("no job: __JOB_B64__ was not replaced")
    log(f"FBX Animator render job {JOB['id']}")
    try:
        os.makedirs(WORK, exist_ok=True)
        check_internet()
        put_status("planning", "Kaggle kernel started, downloading the package")
        zp = os.path.join(WORK, "package.zip")
        download(JOB["package_url"], zp)
        shutil.rmtree(PKG, ignore_errors=True)
        safe_unzip(zp, PKG)
        os.remove(zp)
        manifest = os.path.join(PKG, "manifest.json")
        renderer = os.path.join(PKG, "engine", "renderer")
        node, _npm = ensure_node()
        ensure_ffmpeg()
        run(["npm", "install", "--no-audit", "--no-fund", "--loglevel=error"], cwd=renderer, env={**os.environ, "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1"})
        chrome = ensure_chrome(renderer)
        r = subprocess.run([node, os.path.join(renderer, "plan.mjs"), "--manifest", manifest], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("plan failed: " + (r.stderr or r.stdout)[-800:])
        plan = parse_plan(r.stdout)
        STATE.update(total_frames=plan["total_frames"], chunks_total=len(plan["chunks"]), chunks_done=0)
        workers = min(pick_workers(os.cpu_count()), len(plan["chunks"]))
        log(f"{plan['total_frames']} frames at {plan['fps']} fps in {len(plan['chunks'])} chunk(s), {workers} in parallel")
        put_status("rendering", f"Rendering {len(plan['chunks'])} chunk(s)")
        parts = render_chunks(node, renderer, plan["chunks"], chrome, workers)

        put_status("joining", "Joining parts and mixing audio")
        final = os.path.join(WORK, "final.mp4")
        run([node, os.path.join(renderer, "mux.mjs"), "--manifest", manifest, "--package", PKG, "--out", final, "--parts", *parts])
        put_status("uploading", "Uploading the video")
        retry(lambda: http_put_file(JOB["video_put_url"], final), what="video upload")
        STATE["chunks_done"] = STATE["chunks_total"]
        put_status("done", "Video ready", video_key=f"videos/{JOB['id']}.mp4")
        log("all done")
    except BaseException as e:  # noqa: BLE001
        log("FAILED: " + str(e))
        put_status("failed", "Render failed: " + str(e)[-500:])
        raise


if __name__ == "__main__":
    main()
