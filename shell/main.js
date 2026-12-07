// Sirenmy Desktop — coquille Electron : interface Sirenmy à gauche, un navigateur MYM intégré par créatrice à droite.
const { app, BrowserWindow, WebContentsView, ipcMain, session, safeStorage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const cfg = require('./config');

let win = null;
const views = new Map();      // accountId -> { view, acc }
const proxyCreds = new Map(); // partition -> {username,password}
let activeId = null;
let auth = null;              // { access_token, refresh_token, expires_at }

/* ---------- stockage chiffré de la connexion ---------- */
const authFile = () => path.join(app.getPath('userData'), 'auth.bin');
function saveAuth() {
  try {
    if (!auth) { fs.rmSync(authFile(), { force: true }); return; }
    const raw = JSON.stringify({ refresh_token: auth.refresh_token });
    fs.writeFileSync(authFile(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(raw) : Buffer.from(raw));
  } catch (e) {}
}
function loadRefresh() {
  try {
    const b = fs.readFileSync(authFile());
    const raw = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(b) : b.toString();
    return JSON.parse(raw).refresh_token;
  } catch (e) { return null; }
}

/* ---------- Supabase (REST, depuis le processus principal) ---------- */
async function sb(pathname, { method = 'POST', body, token } = {}) {
  const r = await fetch(cfg.SUPABASE_URL + pathname, {
    method,
    headers: { apikey: cfg.SUPABASE_ANON, 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || cfg.SUPABASE_ANON) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) {}
  if (!r.ok) throw new Error((j && (j.msg || j.error_description || j.message || j.error)) || ('Erreur ' + r.status));
  return j;
}
function setAuth(j) {
  auth = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in - 60) * 1000 };
  saveAuth();
}
async function token() {
  if (!auth) throw new Error('Non connecté');
  if (Date.now() > auth.expires_at) setAuth(await sb('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: auth.refresh_token } }));
  return auth.access_token;
}
async function rpc(fn, args) { return sb('/rest/v1/rpc/' + fn, { body: args || {}, token: await token() }); }

async function whoami() {
  const role = await rpc('app_me');
  return role || null;
}


/* ---------- mise à jour automatique de l'interface (sans réinstaller) ---------- */
const uiRoot = () => path.join(app.getPath('userData'), 'ui');
let uiVersion = 'intégrée';
function uiEntry() {
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(uiRoot(), 'current.json'), 'utf8'));
    const f = path.join(uiRoot(), cur.version, 'index.html');
    if (fs.existsSync(f)) { uiVersion = cur.version; return f; }
  } catch (e) {}
  uiVersion = 'intégrée';
  return path.join(global.__SIREN_BUNDLE || __dirname, 'renderer', 'index.html');
}
const UI_BASE = 'https://raw.githubusercontent.com/toneyoff-spec/sirenmy-ui/main/';
async function checkUI(j) {
  try {
    const t = Date.now();
    if (!j || !j.version || j.version === uiVersion) return;
    const f = await fetch(UI_BASE + 'index.html?v=' + encodeURIComponent(j.version) + '&t=' + t, { cache: 'no-store' });
    if (!f.ok) return;
    const html = await f.text();
    if (html.length < 20000 || !/<div id="root"/.test(html)) return;
    const dir = path.join(uiRoot(), String(j.version));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
    fs.writeFileSync(path.join(uiRoot(), 'current.json'), JSON.stringify({ version: String(j.version) }));
    uiVersion = String(j.version);
    setTimeout(() => { try { app.relaunch(); } catch (e) {} app.exit(0); }, 400);
  } catch (e) {}
}

/* ---------- mise à jour automatique du noyau de l'app (main/preload/config), sans réinstaller ---------- */
const shellRoot = () => path.join(app.getPath('userData'), 'shell');
let shellBusy = false;
async function checkShell(sv) {
  if (shellBusy) return;
  shellBusy = true;
  try {
    const t = Date.now();
    const j = { version: sv };
    if (!sv || String(sv) === String(global.__SIREN_SHELL || '')) return;
    const files = {};
    for (const f of ['main.js', 'preload.js', 'config.js']) {
      const r = await fetch(UI_BASE + 'shell/' + f + '?v=' + encodeURIComponent(j.version) + '&t=' + t, { cache: 'no-store' });
      if (!r.ok) return;
      files[f] = await r.text();
    }
    if (!/app\.whenReady/.test(files['main.js']) || !/exposeInMainWorld/.test(files['preload.js']) || !/SUPABASE_URL/.test(files['config.js'])) return;
    try { for (const f of Object.keys(files)) new (require('vm').Script)(files[f], { filename: f }); } catch (e) { return; }
    const dir = path.join(shellRoot(), String(j.version));
    fs.mkdirSync(dir, { recursive: true });
    for (const f of Object.keys(files)) fs.writeFileSync(path.join(dir, f), files[f], 'utf8');
    fs.writeFileSync(path.join(shellRoot(), 'current.json'), JSON.stringify({ version: String(j.version), app: app.getVersion() }));
    app.relaunch();
    app.exit(0);
  } catch (e) {} finally { shellBusy = false; }
}

/* ---------- une seule vérification toutes les 10 s (repli de 90 s si GitHub limite les demandes) ---------- */
let backoffUntil = 0;
async function pollUpdates() {
  if (Date.now() < backoffUntil) return;
  try {
    const r = await fetch(UI_BASE + 'manifest.json?t=' + Date.now(), { cache: 'no-store' });
    if (r.status === 429 || r.status >= 500) { backoffUntil = Date.now() + 90000; return; }
    if (!r.ok) return;
    const j = await r.json();
    if (j && j.shell) await checkShell(j.shell);
    await checkUI(j);
  } catch (e) {}
}

/* ---------- fenêtre ---------- */
let embedRect = null; // zone de l'interface (px) où afficher la page MYM

const POLISH_JS = `(function(){
  if (window.__sirenPolish) return; window.__sirenPolish = 1;
  const lum = (c) => { const m = c.match(/\\d+(\\.\\d+)?/g); if (!m || m.length < 3) return 1; if (m.length > 3 && +m[3] === 0) return 1; return (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255; };
  const run = () => {
    try {
      const W = innerWidth, H = innerHeight; let best = null, ba = 0;
      document.querySelectorAll('body *').forEach((el) => {
        const r = el.getBoundingClientRect(); if (r.width < W * 0.6 || r.height < H * 0.6) return;
        const cs = getComputedStyle(el); if (lum(cs.backgroundColor) > 0.35) return;
        const a = r.width * r.height; if (a > ba) { best = el; ba = a; }
      });
      if (best) {
        const c = getComputedStyle(best).backgroundColor;
        document.documentElement.style.setProperty('background', 'rgba(0,0,0,0.004)', 'important'); document.body.style.setProperty('min-height', '100vh', 'important'); 
        document.body.style.setProperty('background', c, 'important');
        for (let e = best; e && e !== document.documentElement; e = e.parentElement) {
          e.style.setProperty('border-radius', '0', 'important');
          if (e !== best) { e.style.setProperty('background', c, 'important'); }
        }
      }
      document.querySelectorAll('span,div,i,b').forEach((el) => {
        const r = el.getBoundingClientRect(); if (r.width < 8 || r.width > 40 || r.height > 30) return;
        const t = (el.textContent || '').trim(); if (!t || t.length > 3 || el.children.length > 1) return;
        const m = getComputedStyle(el).backgroundColor.match(/\\d+/g); if (!m) return;
        const mx = Math.max(+m[0], +m[1], +m[2]), mn = Math.min(+m[0], +m[1], +m[2]); if (mx - mn > 90 && !(+m[0] > 200 && +m[1] > 200)) { el.style.setProperty('background', '#fff', 'important'); el.style.setProperty('color', '#111', 'important'); }
      });
    } catch (e) {}
  };
  run(); setInterval(run, 1500);
  new MutationObserver(() => { clearTimeout(window.__sp); window.__sp = setTimeout(run, 300); }).observe(document.documentElement, { childList: true, subtree: true });
})();`;

const HOME_JS = `(function(){
  try {
    if (!/^https:\\/\\/creators\\.mym\\.fans\\/app\\/?(\\?.*)?$/.test(location.href)) return;
    let n = 0; const iv = setInterval(() => {
      n++; if (n > 40) return clearInterval(iv);
      const els = Array.from(document.querySelectorAll('a,button,div,span')).filter((e) => (e.textContent || '').trim().toLowerCase() === 'profil' && e.getBoundingClientRect().width > 0);
      const el = els[els.length - 1]; if (el) { clearInterval(iv); (el.closest('a,button') || el).click(); }
    }, 400);
  } catch (e) {}
})();`;
function layout() {
  if (!win) return;
  const [w, h] = win.getContentSize();
  const b = embedRect
    ? { x: Math.max(0, Math.round(embedRect.x)), y: Math.max(0, Math.round(embedRect.y)), width: Math.max(0, Math.round(embedRect.width)), height: Math.max(0, Math.round(embedRect.height)) }
    : { x: cfg.SIDEBAR_W, y: 0, width: Math.max(0, w - cfg.SIDEBAR_W), height: h };
  for (const [id, v] of views) {
    v.view.setBounds(id === activeId && !v.gate ? b : { x: -7000, y: 0, width: Math.max(900, w - 300), height: Math.max(600, h - 100) });
    if (id === activeId && !v.gate && embedRect && id !== 'ls') {
      try { v.view.setBorderRadius(0); } catch (e) {}
      try { const z = Math.min(1, Math.max(0.55, b.width / 1380)); if (Math.abs((v.zoom || 0) - z) > 0.02) { v.zoom = z; v.view.webContents.setZoomFactor(z); } } catch (e) {}
    }
  }
}
function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640, backgroundColor: '#F6F6F5',
    title: 'Sirenmy',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 16 },
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(uiEntry());
  win.on('resize', layout);
  win.on('enter-full-screen', layout);
  win.on('leave-full-screen', layout);
  win.on('closed', () => { win = null; });
}

/* ---------- navigateur MYM intégré ---------- */
function proxyRule(px) {
  if (!px) return null;
  try {
    const u = new URL(px.includes('://') ? px : 'http://' + px);
    const scheme = u.protocol.replace(':', '').replace('socks5h', 'socks5');
    return { rule: scheme + '://' + u.hostname + (u.port ? ':' + u.port : ''), user: decodeURIComponent(u.username || ''), pass: decodeURIComponent(u.password || '') };
  } catch (e) { return null; }
}
async function injectCookies(ses, s) {
  const p = 'CognitoIdentityServiceProvider.' + s.clientId;
  const u = encodeURIComponent(s.email);
  const exp = Math.floor(Date.now() / 1000) + 30 * 86400;
  const list = [
    [p + '.' + u + '.idToken', s.idToken], [p + '.' + u + '.accessToken', s.accessToken], [p + '.' + u + '.refreshToken', s.refreshToken],
    [p + '.' + u + '.clockDrift', '0'], [p + '.LastAuthUser', u], ['amplify-signin-with-hostedUI', 'false'], ['_locale', 'fr'],
  ];
  for (const [name, value] of list) {
    await ses.cookies.set({ url: cfg.MYM_ORIGIN, name, value, path: '/', secure: true, sameSite: 'lax', expirationDate: exp });
  }
}
// Évite l'affichage fugace de la page de connexion MYM : la fenêtre du compte reste hors écran
// tant que la page n'est pas chargée et ne montre pas de formulaire de connexion (7 s max, puis on l'affiche quand même).
function gate(rec) {
  rec.gate = true;
  const tok = (rec.gateTok = (rec.gateTok || 0) + 1);
  const t0 = Date.now();
  const step = async () => {
    if (rec.gateTok !== tok || views.get(String(rec.acc.id)) !== rec) return;
    let login = false;
    try { login = await rec.view.webContents.executeJavaScript("!!document.querySelector('input[type=password]')"); } catch (e) {}
    const ready = rec.info.state === 'chargé' || rec.info.state === 'échec';
    if ((ready && !login) || Date.now() - t0 > 7000) { rec.gate = false; layout(); return; }
    setTimeout(step, 150);
  };
  step();
}
async function openAccount(acc, { force = false, preload = false } = {}) {
  const id = String(acc.id);
  let rec = views.get(id);
  if (rec && !force) { if (preload) return { reused: true }; activeId = id; gate(rec); layout(); rec.view.webContents.focus(); return { reused: true }; }
  if (rec) { win.contentView.removeChildView(rec.view); rec.view.webContents.close(); views.delete(id); }

  const partition = 'persist:mym-' + id;
  const ses = session.fromPartition(partition);
  const px = proxyRule(acc.proxy);
  if (px) { await ses.setProxy({ proxyRules: px.rule }); if (px.user) proxyCreds.set(partition, { username: px.user, password: px.pass }); }
  else await ses.setProxy({ mode: 'system' });

  // Connexion automatique si on est identifié ; sinon la session du profil (persistante) est utilisée : on se connecte une seule fois.
  if (auth) {
    try {
      const s = (await rpc('app_mym_session', { p_account: id }));
      const data = s && s.ok !== undefined ? (s.ok ? s.data : null) : s;
      if (data && data.idToken) await injectCookies(ses, data);
    } catch (e) {}
  }

  const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try { view.setBackgroundColor('#00000000'); } catch (e) {}
  win.contentView.addChildView(view);
  view.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\/([^/]+\.)?mym\.fans\//.test(url)) { view.webContents.loadURL(url); } else { shell.openExternal(url); } return { action: 'deny' }; });
  const wc = view.webContents;
  const info = { state: 'init', url: '', title: '', err: '', logs: [] };
  const lg = (t) => { info.logs.push(String(t).slice(0, 200)); if (info.logs.length > 6) info.logs.shift(); };
  wc.on('did-start-loading', () => { info.state = 'chargement'; });
  wc.on('did-stop-loading', () => { info.state = 'chargé'; info.url = wc.getURL(); const r = views.get(id); if (r) r.zoom = 0; layout(); });
  wc.on('did-navigate', (_e, u) => { info.url = u; });
  wc.on('dom-ready', () => { wc.executeJavaScript(POLISH_JS).catch(() => {}); wc.executeJavaScript(HOME_JS).catch(() => {}); });
  wc.on('page-title-updated', (_e, t) => { info.title = t; });
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => { if (isMain) { info.state = 'échec'; info.err = desc + ' (' + code + ') ' + url; } });
  wc.on('render-process-gone', (_e, d) => { info.state = 'plantage'; info.err = d && d.reason; });
  wc.on('console-message', (_e, level, msg) => { if (level >= 2) lg(msg); });
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 || String(url).startsWith('data:')) return;
    const esc = (t) => String(t).replace(/[<&>]/g, '');
    const html = '<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,system-ui,sans-serif;background:#fff;color:#1a1a1a"><div style="max-width:460px;text-align:center;line-height:1.5"><div style="font-size:19px;font-weight:700;margin-bottom:8px">La page MYM ne s’est pas chargée</div><div style="color:#666">' + esc(desc) + ' (' + code + ')' + (px ? '<br>Vérifie que le proxy de ce compte est joignable.' : '<br>Vérifie ta connexion internet.') + '</div></div>';
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  });
  views.set(id, { view, acc, info });
  if (!preload) { activeId = id; gate(views.get(id)); }
  layout();
  view.webContents.loadURL(cfg.MYM_HOME).catch(() => {});
  return { reused: false };
}
app.on('login', (event, wc, req, authInfo, cb) => {
  if (!authInfo.isProxy) return;
  for (const [part, c] of proxyCreds) { if (wc.session === session.fromPartition(part)) { event.preventDefault(); cb(c.username, c.password); return; } }
});

/* ---------- IPC ---------- */
// Déplacement de la fenêtre en restant appuyé dans le vide de l'interface (voir installWindowDrag dans l'UI)
let winDrag = null;
ipcMain.on('win:drag', (e, a) => {
  if (!win || e.sender !== win.webContents || !a) return;
  if (a.phase === 'start') { winDrag = win.isFullScreen() || win.isMaximized() ? null : win.getBounds(); return; }
  if (a.phase === 'move' && winDrag) { win.setBounds({ x: Math.round(winDrag.x + a.dx), y: Math.round(winDrag.y + a.dy), width: winDrag.width, height: winDrag.height }); return; }
  winDrag = null;
});
const handle = (name, fn) => ipcMain.handle(name, async (_e, a) => { try { return { ok: true, data: await fn(a || {}) }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; } });

handle('auth:restore', async () => {
  const rt = loadRefresh();
  if (!rt) return { signedIn: false };
  try { setAuth(await sb('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: rt } })); } catch (e) { auth = null; saveAuth(); return { signedIn: false }; }
  warmup();
  return { signedIn: true, role: await whoami() };
});
handle('auth:login', async ({ email, password }) => {
  setAuth(await sb('/auth/v1/token?grant_type=password', { body: { email, password } }));
  let role = await whoami();
  if (!role) { try { await rpc('app_claim_admin'); role = await whoami(); } catch (e) {} }
  warmup();
  return { signedIn: true, role };
});
handle('auth:signup', async ({ email, password }) => {
  const j = await sb('/auth/v1/signup', { body: { email, password } });
  if (j && j.access_token) { setAuth(j); try { await rpc('app_claim_admin'); } catch (e) {} return { signedIn: true, role: await whoami() }; }
  return { signedIn: false, confirm: true };
});
handle('auth:logout', async () => {
  for (const [, v] of views) { try { win.contentView.removeChildView(v.view); v.view.webContents.close(); } catch (e) {} }
  views.clear(); activeId = null; warmed = false; auth = null; saveAuth(); return true;
});
let warmed = false;
async function warmup() {
  if (warmed || !win) return;
  try {
    const rows = await rpc('app_accounts');
    const list = (rows || []).map((r) => (r && r.id !== undefined ? r : null)).filter((r) => r && r.status !== 'disabled');
    if (!list.length) return;
    warmed = true;
    for (const r of list) { try { await openAccount({ id: r.id, label: r.label || r.pseudo, proxy: r.proxy || null }, { preload: true }); } catch (e) {} }
  } catch (e) { /* pas encore identifié : on réessaiera après la connexion */ }
}
handle('accounts:list', async () => {
  const rows = await rpc('app_accounts');
  return (rows || []).map((r) => ({ ...r, open: views.has(String(r.id)) }));
});
handle('account:open', async ({ acc, force }) => openAccount(acc, { force }));
handle('account:home', async () => { if (activeId) { const v = views.get(activeId); if (v) await v.view.webContents.loadURL(cfg.MYM_HOME); } return true; });
handle('embed:show', async ({ acc, rect }) => {
  if (rect) embedRect = rect;
  return openAccount(acc, {});
});
handle('embed:rect', async ({ rect }) => { embedRect = rect || null; layout(); return true; });
handle('embed:info', async () => { const r = views.get(String(activeId)); return r ? r.info : null; });
handle('embed:hide', async () => { activeId = null; embedRect = null; layout(); return true; });
/* ---------- LinkScale intégré (tableau de bord dans l'app, profil persistant) ---------- */
const LS_HOME = 'https://dashboard.linkscale.to/';
const LS_OK = /^https:\/\/([^/]+\.)?linkscale\.to(\/|$)/;
const LS_COOKIES = new Set(['access_token', 'refresh_token', 'access_token_expiration', 'refresh_token_expiration', 'ls_ui_mode']);
let lsProject = null;
const lsSes = () => session.fromPartition('persist:linkscale');
async function openLinkscale({ rect, url } = {}) {
  if (rect) embedRect = rect;
  let rec = views.get('ls');
  if (rec) {
    activeId = 'ls'; layout(); try { rec.view.webContents.focus(); } catch (e) {}
    if (url) rec.view.webContents.loadURL(url).catch(() => {});
    return { reused: true };
  }
  /* la page LinkScale suppose un vrai Chrome (objet window.chrome, etc.) : on le fournit dès le début du chargement */
  try {
    const pf = path.join(app.getPath('userData'), 'ls-preload.js');
    fs.writeFileSync(pf, "const { webFrame } = require('electron'); webFrame.executeJavaScript(`(function(){ try { window.alert = function () {}; window.confirm = function () { return true; }; window.prompt = function () { return null; }; } catch (e) {} try { if (!window.chrome) window.chrome = {}; var c = window.chrome; c.runtime = c.runtime || {}; c.app = c.app || { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } }; c.loadTimes = c.loadTimes || function () { return {}; }; c.csi = c.csi || function () { return {}; }; } catch (e) {} })()`).catch(() => {});\n", 'utf8');
    lsSes().setPreloads([pf]);
  } catch (e) {}
  const view = new WebContentsView({ webPreferences: { session: lsSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try { view.setBackgroundColor('#05050f'); } catch (e) {}
  win.contentView.addChildView(view);
  const wc = view.webContents;
  /* connexion « Continuer avec Google » : Google refuse les navigateurs intégrés qui se déclarent « Electron » → on se présente comme Chrome, et la fenêtre de connexion Google s'ouvre DANS l'app (même profil), plus dans le navigateur */
  const ua = String(lsSes().getUserAgent() || wc.getUserAgent()).replace(/\s?Electron\/\S+/i, '').replace(/\s?[Ss]irenmy\S*/g, '').replace(/\s+/g, ' ').trim();
  try { lsSes().setUserAgent(ua); wc.setUserAgent(ua); } catch (e) {}
  const GOOGLE = /^https:\/\/([^/]+\.)?(google\.com|gstatic\.com|googleusercontent\.com)(\/|$)/;
  wc.setWindowOpenHandler(({ url: u }) => {
    if (LS_OK.test(u)) { wc.loadURL(u); return { action: 'deny' }; }
    if (GOOGLE.test(u)) return { action: 'allow', overrideBrowserWindowOptions: { parent: win, modal: false, width: 520, height: 720, autoHideMenuBar: true, title: 'Connexion Google', webPreferences: { session: lsSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    shell.openExternal(u); return { action: 'deny' };
  });
  const info = { state: 'init', url: '', title: '', err: '', logs: [] };
  wc.on('did-start-loading', () => { info.state = 'chargement'; });
  wc.on('did-stop-loading', () => { info.state = 'chargé'; info.url = wc.getURL(); const m = info.url.match(/\/projects\/([0-9a-f-]{36})/); if (m) lsProject = m[1]; const r = views.get('ls'); if (r) r.zoom = 0; layout(); });
  wc.on('did-navigate', (_e, u) => { info.url = u; });
  wc.on('did-navigate-in-page', (_e, u) => { info.url = u; const m = u.match(/\/projects\/([0-9a-f-]{36})/); if (m) lsProject = m[1]; });
  wc.on('page-title-updated', (_e, t) => { info.title = t; });
  wc.on('render-process-gone', (_e, d) => { info.state = 'plantage'; info.err = d && d.reason; });
  wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
    if (isMain) { info.state = 'échec'; info.err = desc + ' (' + code + ') ' + u; }
    if (!isMain || code === -3 || String(u).startsWith('data:')) return;
    const esc = (t) => String(t).replace(/[<&>]/g, '');
    const html = '<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,system-ui,sans-serif;background:#fff;color:#1a1a1a"><div style="max-width:460px;text-align:center;line-height:1.5"><div style="font-size:19px;font-weight:700;margin-bottom:8px">LinkScale ne s’est pas chargé</div><div style="color:#666">' + esc(desc) + ' (' + code + ')<br>Vérifie ta connexion internet.</div></div>';
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  });
  wc.on('dom-ready', () => { wc.executeJavaScript('(function(){ if (window.__rafN !== undefined) return; window.__rafN = 0; window.__md = 0; window.__mm = 0; var f = function(){ window.__rafN++; requestAnimationFrame(f); }; requestAnimationFrame(f); addEventListener("mousedown", function(){ window.__md++; }, true); addEventListener("mousemove", function(){ window.__mm++; }, true); })()').catch(() => {}); });
  info.dbg = [];
  try {
    wc.debugger.attach('1.3');
    wc.debugger.on('message', (_e, method, params) => {
      if (method === 'Page.javascriptDialogOpening') { info.dbg.push('dialog:' + (params && params.type) + ':' + String(params && params.message).slice(0, 60)); wc.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); }
      else if (method === 'Page.javascriptDialogClosed') info.dbg.push('dialog fermé');
      else if (method === 'Debugger.paused') { info.stk = (params.callFrames || []).slice(0, 4).map((f) => (f.functionName || '?') + '@' + String(f.url || '').split('/').pop().slice(0, 40) + ':' + (f.location && f.location.lineNumber) + ':' + (f.location && f.location.columnNumber)).join(' < ') + ' [' + params.reason + ']'; wc.debugger.sendCommand('Debugger.resume').catch(() => {}); }
    });
    wc.debugger.sendCommand('Page.enable').catch(() => {});
  } catch (e) { info.dbg.push('dbg ERR ' + String(e.message).slice(0, 40)); }
  info.nudges = 0; info.recovered = 0; info.ev = []; const t0 = Date.now();
  const ev = (x) => { info.ev.push(Math.round((Date.now() - t0) / 1000) + 's ' + String(x).slice(0, 46)); if (info.ev.length > 40) info.ev.shift(); };
  try { lsSes().webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => { try { if (d.webContentsId === wc.id) { const u = new URL(d.url); if (/(^|\.)crisp\.chat$/i.test(u.hostname)) { ev('BLOQUÉ ' + u.host); return cb({ cancel: true }); } ev(d.resourceType[0] + ' ' + u.host.replace(/^www\./, '') + u.pathname.slice(0, 22)); } } catch (e) {} cb({}); }); } catch (e) {}
  wc.on('console-message', (_e, lvl, msg) => ev('c' + lvl + ' ' + msg));
  wc.on('did-start-navigation', (_e, u, inPage, isMain) => { if (isMain) ev('NAV ' + String(u).slice(0, 36)); });
  wc.on('dom-ready', () => ev('dom-ready'));
  const cdp = (m, p) => wc.debugger.sendCommand(m, p).catch(() => {});
  const wake = async () => { await cdp('Page.setWebLifecycleState', { state: 'active' }); await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); try { view.setVisible(false); view.setVisible(true); } catch (e) {} try { wc.focus(); } catch (e) {} };
  wc.on('did-stop-loading', () => { wake(); });
  info.wd = setInterval(async () => {
    if (activeId !== 'ls' || wc.isDestroyed()) return;
    const ok = await Promise.race([wc.executeJavaScript('1').then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 1500))]);
    if (ok) return;
    if (!info.fz) { info.fz = Math.round((Date.now() - t0) / 1000); ev('=== FIGÉ ==='); }
    info.nudges++; await wake();
    const ok2 = await Promise.race([wc.executeJavaScript('1').then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 1500))]);
    if (ok2) info.recovered++;
  }, 3000);
  views.set('ls', { view, acc: { id: 'ls' }, info });
  activeId = 'ls'; layout();
  wc.loadURL(url || LS_HOME).catch(() => {});
  return { reused: false };
}
handle('ls:show', async ({ rect, url }) => openLinkscale({ rect, url }));
handle('ls:diag', async () => {
  const rec = views.get('ls'); if (!rec) return { noView: true, views: [...views.keys()].join(',') };
  const wc = rec.view.webContents; const out = { sh: String(global.__SIREN_SHELL || 'embarqué'), state: rec.info.state, err: rec.info.err };
  const t = (k, f) => { try { out[k] = f(); } catch (e) { out[k] = 'ERR ' + String(e.message).slice(0, 40); } };
  const to = (p, ms) => Promise.race([p, new Promise((_r, rej) => setTimeout(() => rej(new Error('délai')), ms))]);
  t('cpu', () => { const pid = wc.getOSProcessId(); const m = app.getAppMetrics().find((x) => x.pid === pid); return m ? Math.round(m.cpu.percentCPUUsage) : 'n/a'; });
  t('bounds', () => rec.view.getBounds()); t('zoom', () => wc.getZoomFactor()); t('foc', () => wc.isFocused()); t('win', () => win && win.isFocused());
  try { out.page = JSON.parse(await to(wc.executeJavaScript('JSON.stringify({vs:document.visibilityState,f:document.hasFocus(),raf:window.__rafN,md:window.__md,mm:window.__mm})'), 1200)); } catch (e) { out.page = String(e.message).slice(0, 40); }
  t('dlg', () => (rec.info.dbg || []).slice(-3).join(';') || 'aucun');
  t('load', () => wc.isLoading() + '/' + wc.isWaitingForResponse() + '/' + wc.isCrashed());
  if (typeof out.page === 'string' && !rec.paused) {
    rec.paused = true;
    try { await wc.debugger.sendCommand('Debugger.enable'); await wc.debugger.sendCommand('Debugger.pause'); await new Promise((r) => setTimeout(r, 1500)); await wc.debugger.sendCommand('Debugger.disable'); } catch (e) { rec.info.stk = 'ERR ' + String(e.message).slice(0, 50); }
  }
  out.fz = rec.info.fz; out.ev = (rec.info.ev || []).slice(-9).join(' ¦ ');
  out.nud = rec.info.nudges + '/' + rec.info.recovered;
  out.stk = rec.info.stk || (rec.paused ? 'aucune pause' : '');
  if (typeof out.page === 'string' && !rec.probed) {
    rec.probed = true;
    try {
      const pv = new WebContentsView({ webPreferences: { session: lsSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } });
      pv.setBounds({ x: 120, y: 160, width: 60, height: 40 }); win.contentView.addChildView(pv);
      await to(pv.webContents.loadURL('data:text/html,<p>ok</p>'), 4000);
      out.probe = await to(pv.webContents.executeJavaScript('1+1'), 1500);
      try { win.contentView.removeChildView(pv); pv.webContents.close(); } catch (e) {}
    } catch (e) { out.probe = 'ERR ' + String(e.message).slice(0, 40); }
  }
  if (rec.probed) out.probe = out.probe || rec.lastProbe; else rec.lastProbe = out.probe;
  if (out.probe !== undefined) rec.lastProbe = out.probe; else out.probe = rec.lastProbe;
  return out;
});
handle('ls:nav', async ({ to }) => {
  const rec = views.get('ls'); if (!rec) return false;
  const p = lsProject ? 'projects/' + lsProject + '/' : '';
  const map = { home: '', templates: p + 'templates', links: p + 'links', domains: p + 'domains', stats: p + 'stats' };
  if (!(to in map)) return false;
  await rec.view.webContents.loadURL(LS_HOME + (to === 'home' ? '' : map[to])); return true;
});
handle('ls:back', async () => { const rec = views.get('ls'); if (!rec) return false; const wc = rec.view.webContents; const h = wc.navigationHistory; if (h ? h.canGoBack() : wc.canGoBack()) { if (h) h.goBack(); else wc.goBack(); } return true; });
// Partage de la connexion (option réservée à l'administrateur) : les cookies de connexion ne transitent que entre l'application et le serveur Sirenmy
handle('ls:cookies', async () => {
  const all = await lsSes().cookies.get({});
  return all.filter((c) => LS_OK.test('https://' + String(c.domain || '').replace(/^\./, '') + '/') && LS_COOKIES.has(c.name)).map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly, sameSite: c.sameSite, expires: c.expirationDate || 0 }));
});
handle('ls:setCookies', async ({ cookies }) => {
  const ses = lsSes(); let n = 0;
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || !LS_COOKIES.has(c.name) || !LS_OK.test('https://' + String(c.domain || '').replace(/^\./, '') + '/')) continue;
    const host = String(c.domain).replace(/^\./, '');
    const o = { url: 'https://' + host + (c.path || '/'), name: c.name, value: String(c.value), path: c.path || '/', secure: true, httpOnly: !!c.httpOnly, sameSite: c.sameSite === 'strict' || c.sameSite === 'lax' ? c.sameSite : 'no_restriction' };
    if (String(c.domain).startsWith('.')) o.domain = c.domain;
    if (c.expires) o.expirationDate = c.expires;
    try { await ses.cookies.set(o); n++; } catch (e) {}
  }
  return n;
});
handle('sql', async ({ q }) => { await authReady; return await rpc('app_sql', { q }); });
handle('drive:token', async () => { await authReady; return await token(); });
handle('ui:version', async () => uiVersion);
handle('view:hide', async () => { activeId = null; layout(); return true; });

let authReady = Promise.resolve();
app.whenReady().then(() => {
  authReady = (async () => { try { const rt = loadRefresh(); if (rt) setAuth(await sb('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: rt } })); } catch (e) {} })();
  createWindow();
  authReady.then(() => setTimeout(warmup, 1500));
  pollUpdates(); setInterval(pollUpdates, 10000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
