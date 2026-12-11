// Gives the web app the same "Android" bridge object the phone app provides.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Remember the path of the zip chosen in the file picker (the page itself only sees the file's bytes).
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t && t.id === 'zipin' && t.files && t.files[0]) {
    try { ipcRenderer.send('last-zip', webUtils.getPathForFile(t.files[0])); } catch { /* ignore */ }
  }
}, true);

ipcRenderer.on('project-event', (_e, ev) => window.postMessage({ __projectEvent: ev }, '*'));

contextBridge.exposeInMainWorld('Android', {
  startProject: (name, strip) => ipcRenderer.sendSync('project:start', name, strip),
  pickProjectFolder: () => ipcRenderer.sendSync('project:pick'),
  listProject: () => ipcRenderer.sendSync('project:list'),
  readProjectFile: (rel) => ipcRenderer.sendSync('project:read', rel),
  writeProjectFile: (rel, text) => ipcRenderer.sendSync('project:write', rel, text),
  deleteProjectFile: (rel) => ipcRenderer.sendSync('project:delete', rel),
  writeProjectBinary: (rel, base64) => ipcRenderer.sendSync('project:writebin', rel, base64),
  downloadFile: (url) => ipcRenderer.send('download-url', url),
  openUrl: (url) => ipcRenderer.send('open-url', url),
  saveFile: (name, base64) => ipcRenderer.send('save-file', name, base64),
  setKeepAlive: () => {}, // the desktop window keeps running on its own
});
