const { contextBridge, ipcRenderer } = require('electron');
const call = (n, a) => ipcRenderer.invoke(n, a).then((r) => { if (!r.ok) throw new Error(r.error); return r.data; });
contextBridge.exposeInMainWorld('sirenmy', {
  restore: () => call('auth:restore'),
  login: (email, password) => call('auth:login', { email, password }),
  signup: (email, password) => call('auth:signup', { email, password }),
  logout: () => call('auth:logout'),
  accounts: () => call('accounts:list'),
  open: (acc, force) => call('account:open', { acc, force }),
  home: () => call('account:home'),
  hide: () => call('view:hide'),
  embed: (acc, rect) => call('embed:show', { acc, rect }),
  embedRect: (rect) => call('embed:rect', { rect }),
  sql: (q) => call('sql', { q }),
  embedInfo: () => call('embed:info'),
  embedHide: () => call('embed:hide'),
  driveToken: () => call('drive:token'),
  uiVersion: () => call('ui:version'),
  winDrag: (phase, dx, dy) => ipcRenderer.send('win:drag', { phase, dx, dy }),
  platform: process.platform,
});
