// FBX Animator for Windows: runs the same web app as the Android app (android/app/src/main/assets/www)
// in an Electron window. preload.js gives the page the same "Android" bridge the phone app provides, so
// project folders (a folder you pick, with an animations folder inside), Open folder, autosave and Export work the same way.
const { app, BrowserWindow, protocol, dialog, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');

const WWW = app.isPackaged
  ? path.join(process.resourcesPath, 'www')
  : path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'www');

// Not "secure" on purpose: a secure origin would block ws:// connections to a relay on your home network.
protocol.registerSchemesAsPrivileged([
  { scheme: 'fbx', privileges: { standard: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
};

let win = null;
let projectRoot = null; // canonical absolute path of the open project folder
let lastZip = null;     // path of the zip the user just opened

const send = (ev) => { if (win && !win.isDestroyed()) win.webContents.send('project-event', ev); };

// Resolve a relative path inside a base folder; null if it would escape it.
function within(base, rel) {
  if (!base) return null;
  const b = path.resolve(base);
  const f = path.resolve(b, rel);
  return f === b || f.startsWith(b + path.sep) ? f : null;
}

function listProject() {
  if (!projectRoot) return [];
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push({ path: path.relative(projectRoot, p).split(path.sep).join('/'), size: fs.statSync(p).size });
    }
  })(projectRoot);
  return out;
}

// Unpack a zip into dest, dropping `strip` leading path parts. Keeps existing files of the same size.
function extractZip(zipPath, dest, strip, onProgress) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zf) => {
      if (err) return reject(err);
      let done = 0;
      zf.on('error', reject);
      zf.on('end', () => { onProgress(done); resolve(done); });
      zf.on('entry', (entry) => {
        const name = entry.fileName;
        if (/\/$/.test(name) || name.includes('__MACOSX')) return zf.readEntry();
        const rel = name.split('/').filter(Boolean).slice(strip).join('/');
        const out = rel && within(dest, rel);
        if (!out) return zf.readEntry();
        try { if (fs.statSync(out).size === entry.uncompressedSize) { done++; return zf.readEntry(); } } catch { /* not there yet */ }
        zf.openReadStream(entry, (e, rs) => {
          if (e) return reject(e);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          const ws = fs.createWriteStream(out);
          rs.on('error', reject); ws.on('error', reject);
          ws.on('finish', () => { done++; if (done % 20 === 0) onProgress(done); zf.readEntry(); });
          rs.pipe(ws);
        });
      });
      zf.readEntry();
    });
  });
}

/* ---- bridge used by preload.js (same functions as the Android app) ---- */
ipcMain.on('last-zip', (_e, p) => { if (typeof p === 'string' && p) lastZip = p; });

// A zip was just opened: show the system file manager so the user picks (or creates) the folder to unpack it into.
// The result arrives as "projectStarted" (then "extracted") events, or "cancelled".
ipcMain.on('project:start', (e, _name, strip) => {
  if (!lastZip) { e.returnValue = JSON.stringify({ ok: false, error: 'No zip was picked.' }); return; }
  const zip = lastZip;
  dialog.showOpenDialog(win, { title: 'Choose the folder to unpack the zip into', defaultPath: app.getPath('downloads'), buttonLabel: 'Use this folder', properties: ['openDirectory', 'createDirectory'] })
    .then((r) => {
      if (r.canceled || !r.filePaths[0]) return send({ type: 'cancelled' });
      const dir = r.filePaths[0];
      if (path.parse(dir).root === dir || dir === app.getPath('downloads') || dir === app.getPath('home')) {
        return send({ type: 'cancelled', message: 'Pick or create a folder for the project, not a drive, Downloads or your home folder itself.' });
      }
      const existed = fs.existsSync(path.join(dir, 'animations'));
      fs.mkdirSync(path.join(dir, 'animations'), { recursive: true });
      projectRoot = fs.realpathSync(dir);
      send({ type: 'projectStarted', name: path.basename(dir), root: dir, existed });
      extractZip(zip, projectRoot, Number(strip) || 0, (n) => send({ type: 'progress', done: n }))
        .then((n) => send({ type: 'extracted', files: n, root: projectRoot }))
        .catch((err) => send({ type: 'error', message: 'Unpacking failed: ' + err.message }));
    })
    .catch((err) => send({ type: 'error', message: err.message }));
  e.returnValue = JSON.stringify({ ok: true, pending: true });
});

ipcMain.on('project:pick', (e) => {
  dialog.showOpenDialog(win, { title: 'Open project folder', defaultPath: app.getPath('downloads'), properties: ['openDirectory'] })
    .then((r) => {
      if (r.canceled || !r.filePaths[0]) return;
      const dir = r.filePaths[0];
      fs.mkdirSync(path.join(dir, 'animations'), { recursive: true });
      projectRoot = fs.realpathSync(dir);
      send({ type: 'folderPicked', name: path.basename(dir), root: dir });
    })
    .catch((err) => send({ type: 'error', message: err.message }));
  e.returnValue = JSON.stringify({ ok: true, pending: true });
});

ipcMain.on('project:list', (e) => { try { e.returnValue = JSON.stringify(listProject()); } catch { e.returnValue = '[]'; } });
ipcMain.on('project:read', (e, rel) => {
  try { const f = within(projectRoot, rel); e.returnValue = f && fs.statSync(f).isFile() ? fs.readFileSync(f, 'utf8') : ''; } catch { e.returnValue = ''; }
});
ipcMain.on('project:write', (e, rel, text) => {
  try {
    if (!/^animations\/.+\.json$/.test(rel)) throw new Error('Refused: only animations/*.json can be written.');
    const f = within(projectRoot, rel); if (!f) throw new Error('Refused: path is outside the project.');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.tmp', text, 'utf8'); fs.renameSync(f + '.tmp', f);
    e.returnValue = 'ok';
  } catch (err) { e.returnValue = err.message; }
});
ipcMain.on('project:delete', (e, rel) => {
  try {
    if (/^promo\/[^/\\]+$/.test(rel)) { const pf = within(projectRoot, rel); e.returnValue = !!pf && fs.statSync(pf).isFile() && (fs.unlinkSync(pf), true); return; }
    if (!/^animations\/.+\.json$/.test(rel) || rel === 'animations/project.json') { e.returnValue = false; return; }
    const f = within(projectRoot, rel);
    const ok = !!f && fs.statSync(f).isFile() && (fs.unlinkSync(f), true);
    if (ok) { // tidy up: remove scene folders that became empty
      const stop = path.join(projectRoot, 'animations');
      for (let d = path.dirname(f); d !== stop && d.startsWith(stop + path.sep) && fs.readdirSync(d).length === 0; d = path.dirname(d)) fs.rmdirSync(d);
    }
    e.returnValue = ok;
  } catch { e.returnValue = false; }
});
ipcMain.on('project:writebin', (e, rel, base64) => {
  try {
    if (!/^(audio|promo)\/[^/\\]+$/.test(rel)) throw new Error('Refused: only audio/<file> and promo/<file> can be written.');
    const f = within(projectRoot, rel); if (!f) throw new Error('Refused: path is outside the project.');
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(base64, 'base64'));
    e.returnValue = 'ok';
  } catch (err) { e.returnValue = err.message; }
});
ipcMain.on('download-url', (_e, url) => { if (typeof url === 'string' && /^https:\/\//.test(url) && win) win.webContents.downloadURL(url); });
ipcMain.on('open-url', (_e, url) => { if (typeof url === 'string' && /^https:\/\//.test(url)) shell.openExternal(url); });
ipcMain.on('save-file', (_e, name, base64) => {
  dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), String(name)) })
    .then((r) => { if (!r.canceled && r.filePath) fs.writeFileSync(r.filePath, Buffer.from(base64, 'base64')); })
    .catch((err) => dialog.showErrorBox('Save failed', err.message));
});

/* ---- window ---- */
function serve(req) {
  const u = new URL(req.url);
  const p = decodeURIComponent(u.pathname);
  let file = null;
  if (p.startsWith('/project/')) file = within(projectRoot, p.slice('/project/'.length));
  else if (p.startsWith('/www/')) file = within(WWW, p.slice('/www/'.length));
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response('Not found', { status: 404 });
  return new Response(fs.readFileSync(file), { headers: { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' } });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, backgroundColor: '#111111', title: 'FBX Animator', autoHideMenuBar: true, icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (ev) => ev.preventDefault());
  win.loadURL('fbx://app/www/index.html');
}

app.whenReady().then(() => {
  protocol.handle('fbx', serve);
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => { app.quit(); });
