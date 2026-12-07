"""Unit + simulated end-to-end tests for relay/kaggle/render_kaggle.py (no network, no Kaggle).
Run: NODE_PATH=/opt/npm-tools/node_modules python3 -I test/test_kaggle.py   (from the renderer folder)"""
import importlib.util, json, os, shutil, subprocess, sys, tempfile, threading, unittest, zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
RENDERER = os.path.dirname(HERE)
ROOT = os.path.abspath(os.path.join(RENDERER, *[".."] * 7))
SCRIPT = os.path.join(ROOT, "relay", "kaggle", "render_kaggle.py")


def load():
    spec = importlib.util.spec_from_file_location("render_kaggle", SCRIPT)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class Store(BaseHTTPRequestHandler):
    puts, gets = {}, {}

    def do_GET(self):
        data = self.gets.get(self.path)
        if data is None:
            self.send_response(404); self.end_headers(); return
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)

    def do_PUT(self):
        n = int(self.headers["Content-Length"]); self.puts[self.path] = (self.rfile.read(n), self.headers.get("Content-Type"))
        self.send_response(200); self.send_header("Content-Length", "0"); self.end_headers()

    def log_message(self, *a):
        pass


class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load()
        cls.srv = HTTPServer(("127.0.0.1", 0), Store)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def test_unreplaced_placeholder_is_tolerated(self):
        self.assertEqual(self.m.JOB, {})

    def test_helpers(self):
        m = self.m
        self.assertEqual(m.node_major("v20.11.0"), 20); self.assertEqual(m.node_major("v16.1.0"), 16); self.assertEqual(m.node_major(""), 0)
        self.assertEqual([m.pick_workers(c) for c in (None, 1, 2, 4, 8, 64)], [1, 1, 1, 2, 4, 4])
        p = m.parse_plan('noise\n{"total_frames":5,"fps":24,"chunks":[{"index":0,"start":0,"end":5}]}\n')
        self.assertEqual(p["chunks"][0]["end"], 5)
        with self.assertRaises(RuntimeError): m.parse_plan("nothing")
        cmd = m.chunk_cmd("node", "/r", "/p", {"index": 1, "start": 3, "end": 9}, "/o.mp4", chrome="/c")
        self.assertEqual(cmd[cmd.index("--start") + 1], "3"); self.assertIn("--chrome-path", cmd); self.assertEqual(cmd[cmd.index("--gl") + 1], "auto")

    def test_retry(self):
        m = self.m; calls = []
        def f():
            calls.append(1)
            if len(calls) < 3: raise OSError("x")
            return "ok"
        orig = m.time.sleep; m.time.sleep = lambda s: None
        try: self.assertEqual(m.retry(f), "ok")
        finally: m.time.sleep = orig

    def test_streaming_put_and_status(self):
        m = self.m
        f = os.path.join(tempfile.mkdtemp(), "v.mp4"); open(f, "wb").write(os.urandom(3 * 1048576 + 17))
        m.http_put_file(self.base + "/video?sig=1", f)
        data, ct = Store.puts["/video?sig=1"]
        self.assertEqual(data, open(f, "rb").read()); self.assertEqual(ct, "video/mp4")
        m.JOB = {"id": "j", "status_put_url": self.base + "/status"}
        m.STATE.update(total_frames=10, chunks_total=2, chunks_done=1)
        self.assertTrue(m.put_status("rendering", "hi"))
        s = json.loads(Store.puts["/status"][0])
        self.assertEqual((s["backend"], s["phase"], s["chunks_done"], s["id"]), ("kaggle", "rendering", 1, "j"))
        m.JOB = {"id": "j", "status_put_url": "http://127.0.0.1:1/none"}
        self.assertFalse(m.put_status("x", "y"))  # never raises
        m.JOB = {}

    def test_safe_unzip_rejects_traversal(self):
        d = tempfile.mkdtemp(); z = os.path.join(d, "a.zip")
        with zipfile.ZipFile(z, "w") as zf: zf.writestr("../evil.txt", "x")
        with self.assertRaises(RuntimeError): self.m.safe_unzip(z, os.path.join(d, "out"))

    def test_full_flow_simulated(self):
        """Runs main() against local HTTP with the real node/ffmpeg/chrome here; only `npm install` is skipped (no network)."""
        m = self.m
        tmp = tempfile.mkdtemp()
        pkg = os.path.join(tmp, "src"); os.makedirs(os.path.join(pkg, "engine", "renderer"))
        for f in ("render.mjs", "plan.mjs", "mux.mjs", "status.mjs", "package.json"):
            shutil.copy(os.path.join(RENDERER, f), os.path.join(pkg, "engine", "renderer", f))
        shutil.copy(os.path.join(HERE, "stub", "render.html"), os.path.join(pkg, "engine", "renderer", "render.html"))
        os.makedirs(os.path.join(pkg, "audio"))
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=2", os.path.join(pkg, "audio", "t.wav")], check=True)
        man = {"settings": {"width": 320, "height": 180, "fps": 24}, "scenes": [{"id": "a", "start_frame": 0, "frames": 60}], "total_frames": 60,
               "audio": [{"file": "audio/t.wav", "start": 0.5, "volume": 1, "fade_in": 0.1, "fade_out": 0.1, "end": None, "loop": False}]}
        json.dump(man, open(os.path.join(pkg, "manifest.json"), "w"))
        zp = os.path.join(tmp, "p.zip")
        with zipfile.ZipFile(zp, "w") as z:
            for r, _, fs in os.walk(pkg):
                for f in fs: z.write(os.path.join(r, f), os.path.relpath(os.path.join(r, f), pkg))
        Store.gets["/pkg.zip"] = open(zp, "rb").read()
        m.WORK = os.path.join(tmp, "work"); m.PKG = os.path.join(m.WORK, "pkg")
        m.JOB = {"id": "20260101000000-t", "package_url": self.base + "/pkg.zip", "video_put_url": self.base + "/video2", "status_put_url": self.base + "/status2"}
        m.STATE.update(total_frames=None, chunks_total=None, chunks_done=0)
        real_run = m.run
        m.run = lambda cmd, **kw: (log_skip(m, cmd) if cmd[0] == "npm" else real_run(cmd, **kw))
        os.environ["PLAN_CHUNK_FRAMES"] = "25"
        try: m.main()
        finally: m.run = real_run; m.JOB = {}
        data, ct = Store.puts["/video2"]
        self.assertEqual(ct, "video/mp4"); self.assertGreater(len(data), 1000)
        out = os.path.join(tmp, "got.mp4"); open(out, "wb").write(data)
        n = subprocess.run(["ffprobe", "-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", out], capture_output=True, text=True).stdout.strip()
        self.assertEqual(n, "60")
        last = json.loads(Store.puts["/status2"][0])
        self.assertEqual((last["phase"], last["chunks_done"], last["chunks_total"]), ("done", 3, 3))


def log_skip(m, cmd):
    m.log("(test) skipped: " + " ".join(cmd))


if __name__ == "__main__":
    unittest.main(verbosity=2)
