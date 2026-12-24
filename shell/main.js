// Sirenmy Desktop — coquille Electron : interface Sirenmy à gauche, un navigateur MYM intégré par créatrice à droite.
const { app, BrowserWindow, WebContentsView, ipcMain, session, safeStorage, shell, net, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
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
    /* jamais de retour en arrière : GitHub peut servir un instant un ancien manifeste, ce qui rechargeait l'interface en boucle */
    if (/^\d{8}-\d{6}$/.test(String(j.version)) && /^\d{8}-\d{6}$/.test(String(uiVersion)) && String(j.version) <= String(uiVersion)) return;
    /* pas de rechargement en pleine saisie : on attend la prochaine vérification (10 s) */
    try { if (win && !win.isDestroyed() && await win.webContents.executeJavaScript("(function(){var a=document.activeElement;return !!(document.hasFocus()&&a&&/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)&&a.value)||!!document.querySelector('.modal')})()")) return; } catch (e) {}
    const f = await fetch(UI_BASE + 'index.html?v=' + encodeURIComponent(j.version) + '&t=' + t, { cache: 'no-store' });
    if (!f.ok) return;
    const html = await f.text();
    if (html.length < 20000 || !/<div id="root"/.test(html)) return;
    const dir = path.join(uiRoot(), String(j.version));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
    fs.writeFileSync(path.join(uiRoot(), 'current.json'), JSON.stringify({ version: String(j.version) }));
    uiVersion = String(j.version);
    /* mise à jour à chaud : on recharge seulement l'interface (≈ 1 s), sans redémarrer tout le noyau ni les pages MYM intégrées */
    try { if (win && !win.isDestroyed()) { activeId = null; try { layout(); } catch (e) {} win.loadFile(uiEntry()); return; } } catch (e) {}
    setTimeout(() => { try { app.relaunch(); } catch (e) {} app.exit(0); }, 400);
  } catch (e) {}
}

/* ---------- mise à jour automatique du noyau de l'app (main/preload/config), sans réinstaller ---------- */
const shellRoot = () => path.join(app.getPath('userData'), 'shell');
let shellBusy = false;
const SHELL_TS = '20261212-112405'; /* horodatage de publication de ce noyau (remplacé à la publication) */
let shellStamped = false;
function stampShell() {
  if (shellStamped) return; shellStamped = true;
  try {
    if (!global.__SIREN_SHELL || !/^\d{8}-\d{6}$/.test(SHELL_TS)) return;
    const f = path.join(shellRoot(), 'current.json'); const cj = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (String(cj.version) !== String(global.__SIREN_SHELL)) return;
    if (!cj.ts || String(cj.ts) < SHELL_TS || !cj.at) { cj.ts = SHELL_TS; if (!cj.at) cj.at = Date.now(); fs.writeFileSync(f, JSON.stringify(cj)); }
  } catch (e) {}
}
async function checkShell(sv, ver) {
  if (shellBusy) return;
  shellBusy = true;
  try {
    const t = Date.now();
    const j = { version: sv };
    if (!sv || String(sv) === String(global.__SIREN_SHELL || '')) return;
    /* jamais de retour en arrière ni de redémarrages en boucle : GitHub peut servir un instant un ancien manifeste.
       On n'accepte qu'un noyau PLUS RÉCENT que celui déjà installé (horodatage de publication) et au plus un redémarrage toutes les 10 minutes. */
    try {
      const cj = JSON.parse(fs.readFileSync(path.join(shellRoot(), 'current.json'), 'utf8'));
      if (/^\d{8}-\d{6}$/.test(String(ver || '')) && /^\d{8}-\d{6}$/.test(String(cj.ts || '')) && String(ver) <= String(cj.ts)) return;
      if (cj.at && Date.now() - Number(cj.at) < 600000) return;
    } catch (e) {}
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
    fs.writeFileSync(path.join(shellRoot(), 'current.json'), JSON.stringify({ version: String(j.version), app: app.getVersion(), ts: String(ver || ''), at: Date.now() }));
    app.relaunch();
    app.exit(0);
  } catch (e) {} finally { shellBusy = false; }
}

/* ---------- mise à jour automatique du MOTEUR de l'app (Electron / Chromium : correctifs de sécurité), sans rien retélécharger à la main ----------
   Le manifeste publie { bin: { version, min, mac: { arm64|x64: { url, sha256 } }, win: { url, sha256 } } }. La nouvelle version est téléchargée en arrière-plan,
   vérifiée (empreinte SHA-256), puis installée à la prochaine fermeture de l'app (ou à l'ouverture suivante). Si la version installée est plus ancienne que « min »
   (faille de sécurité), l'app redémarre toute seule dès que la mise à jour est prête. En cas de problème, l'ancienne version est conservée (rien n'est cassé). */
const crypto = require('crypto');
const cproc = require('child_process');
const binRoot = () => path.join(app.getPath('userData'), 'update');
const binState = () => { try { return JSON.parse(fs.readFileSync(path.join(binRoot(), 'state.json'), 'utf8')); } catch (e) { return {}; } };
const binSave = (st) => { try { fs.mkdirSync(binRoot(), { recursive: true }); fs.writeFileSync(path.join(binRoot(), 'state.json'), JSON.stringify(st)); } catch (e) {} };
const binLog = (m) => { try { fs.mkdirSync(binRoot(), { recursive: true }); fs.appendFileSync(path.join(binRoot(), 'update.log'), new Date().toISOString() + ' ' + m + '\n'); } catch (e) {} };
const cmpV = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; } return 0; };
let binBusy = false; let binApplying = false;
const macDest = () => path.resolve(process.execPath, '..', '..', '..');
function binAsset(b) {
  if (process.platform === 'darwin') return b && b.mac && b.mac[process.arch === 'arm64' ? 'arm64' : 'x64'];
  if (process.platform === 'win32') return b && b.win;
  return null;
}
async function binDownload(url, dest, sha) {
  const r = await fetch(url, { redirect: 'follow', cache: 'no-store' });
  if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
  const h = crypto.createHash('sha256'); const ws = fs.createWriteStream(dest); const rd = r.body.getReader();
  for (;;) { const { done, value } = await rd.read(); if (done) break; h.update(value); if (!ws.write(value)) await new Promise((ok) => ws.once('drain', ok)); }
  await new Promise((ok, ko) => { ws.on('error', ko); ws.end(ok); });
  if (h.digest('hex') !== String(sha).toLowerCase()) { fs.rmSync(dest, { force: true }); throw new Error('empreinte incorrecte'); }
}
async function checkBin(b) {
  if (binBusy || binApplying || !app.isPackaged || !b || !b.version) return;
  const cur = app.getVersion();
  if (cmpV(b.version, cur) <= 0) { const st = binState(); if (st.ready || st.tries) binSave({}); return; }
  const a = binAsset(b); if (!a || !a.url || !a.sha256) return;
  const st = binState();
  if (st.ready && st.ready.version === b.version && fs.existsSync(st.ready.path)) { if (b.min && cmpV(b.min, cur) > 0) applyBin(true); return; }
  if ((st.tries || {})[b.version] >= 3 || (st.failed || {})[b.version]) return;
  binBusy = true;
  try {
    const dir = path.join(binRoot(), String(b.version)); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, process.platform === 'win32' ? 'Sirenmy-Setup.exe' : 'Sirenmy.zip');
    binLog('téléchargement ' + b.version);
    await binDownload(a.url, file, a.sha256);
    let ready = file;
    if (process.platform === 'darwin') {
      const out = path.join(dir, 'x'); fs.mkdirSync(out, { recursive: true });
      cproc.execFileSync('/usr/bin/ditto', ['-xk', file, out], { timeout: 120000 });
      const nb = path.join(out, 'Sirenmy.app');
      const plist = fs.readFileSync(path.join(nb, 'Contents', 'Info.plist'), 'utf8');
      if (!fs.existsSync(path.join(nb, 'Contents', 'MacOS', 'Sirenmy')) || plist.indexOf('<string>' + b.version + '</string>') < 0) throw new Error('paquet invalide');
      fs.rmSync(file, { force: true }); ready = nb;
      try { fs.accessSync(path.dirname(macDest()), fs.constants.W_OK); fs.accessSync(macDest(), fs.constants.W_OK); } catch (e) { throw new Error('dossier non modifiable'); }
    }
    binSave({ ...binState(), ready: { version: b.version, path: ready } });
    binLog('prête ' + b.version);
    if (b.min && cmpV(b.min, cur) > 0) applyBin(true);
  } catch (e) {
    const s2 = binState(); s2.failed = { ...(s2.failed || {}), [b.version]: String((e && e.message) || e) }; binSave(s2);
    binLog('échec ' + b.version + ' : ' + ((e && e.message) || e));
    try { fs.rmSync(path.join(binRoot(), String(b.version)), { recursive: true, force: true }); } catch (e2) {}
  } finally { binBusy = false; }
}
/* installe la version prête : un petit script attend la fermeture de l'app, remplace l'application (l'ancienne est gardée jusqu'au succès), puis relance si demandé */
function applyBin(relaunch) {
  if (binApplying) return false;
  const st = binState(); const r = st.ready;
  if (!r || !r.path || !fs.existsSync(r.path) || cmpV(r.version, app.getVersion()) <= 0 || ((st.tries || {})[r.version] || 0) >= 3) return false;
  st.tries = { ...(st.tries || {}), [r.version]: ((st.tries || {})[r.version] || 0) + 1 }; binSave(st);
  try {
    if (process.platform === 'darwin') {
      const sh = path.join(binRoot(), 'apply.sh');
      fs.writeFileSync(sh, [
        '#!/bin/sh', 'PID="$1"; NEW="$2"; DEST="$3"; RL="$4"; OLD="$DEST.ancienne"',
        'i=0; while kill -0 "$PID" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.5; i=$((i+1)); done',
        '[ -d "$NEW" ] || exit 1', 'rm -rf "$OLD"',
        'if mv "$DEST" "$OLD"; then',
        '  if mv "$NEW" "$DEST"; then xattr -cr "$DEST" 2>/dev/null; rm -rf "$OLD"; else mv "$OLD" "$DEST"; fi',
        'fi',
        '[ "$RL" = "1" ] && open "$DEST"', 'exit 0', ''].join('\n'), { mode: 0o755 });
      cproc.spawn('/bin/sh', [sh, String(process.pid), r.path, macDest(), relaunch ? '1' : '0'], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      const cmd = path.join(binRoot(), 'apply.cmd');
      fs.writeFileSync(cmd, ['@echo off', 'ping -n 4 127.0.0.1 >nul', '"' + r.path + '" /S', relaunch ? 'start "" "' + process.execPath + '"' : '', ''].join('\r\n'));
      cproc.spawn('cmd.exe', ['/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else return false;
  } catch (e) { binLog('échec installation : ' + ((e && e.message) || e)); return false; }
  binApplying = true; binLog('installation ' + r.version + (relaunch ? ' + relance' : ''));
  if (relaunch) setTimeout(() => { try { app.exit(0); } catch (e) {} }, 300);
  return true;
}
app.on('before-quit', () => { if (!binApplying) applyBin(false); });

/* ---------- une seule vérification toutes les 10 s (repli de 90 s si GitHub limite les demandes) ---------- */
let backoffUntil = 0;
async function pollUpdates() {
  stampShell();
  if (Date.now() < backoffUntil) return;
  try {
    const r = await fetch(UI_BASE + 'manifest.json?t=' + Date.now(), { cache: 'no-store' });
    if (r.status === 429 || r.status >= 500) { backoffUntil = Date.now() + 90000; return; }
    if (!r.ok) return;
    const j = await r.json();
    if (j && j.shell) await checkShell(j.shell, j.version);
    if (j && j.bin) checkBin(j.bin);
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
    if (window.__sirenHome) return; window.__sirenHome = 1;
    if (!/^https:\\/\\/creators\\.mym\\.fans\\/app/.test(location.href)) return;
    const t0 = Date.now(); let user = false, tries = 0, last = 0;
    window.addEventListener('pointerdown', (e) => { if (e.isTrusted) user = true; }, true);
    window.addEventListener('keydown', (e) => { if (e.isTrusted) user = true; }, true);
    const iv = setInterval(() => {
      if (user || Date.now() - t0 > 90000 || tries >= 6) return clearInterval(iv);
      const u = location.pathname.replace(/\\/+$/, '');
      const empty = /nothing here|rien ici/i.test((document.body && document.body.innerText) || '');
      const root = /^\\/app(\\/(home|dashboard|accueil|overview))?$/.test(u);
      if (!empty && !root) return;
      if (Date.now() - last < 2500) return;
      const els = Array.from(document.querySelectorAll('a,button,div,span')).filter((e) => (e.textContent || '').trim().toLowerCase() === 'profil' && e.getBoundingClientRect().width > 0);
      const el = els[els.length - 1]; if (el) { last = Date.now(); tries++; (el.closest('a,button') || el).click(); }
    }, 400);
  } catch (e) {}
})();`;
/* Une page intégrée en arrière-plan (MYM, Discord, FansSquare…) qui se recharge ou se « focalise » ne doit JAMAIS voler le clavier à l'interface : sinon la saisie s'arrête en plein mot et il faut recliquer. */
app.on('web-contents-created', (_e, wc) => {
  try {
    wc.on('render-process-gone', () => { try { const r = recOfWc(wc); if (r) revive(r.id, r.v, 'crash'); } catch (e) {} });
    wc.on('unresponsive', () => { try { const r = recOfWc(wc); if (!r) return; r.v.unresp = true; setTimeout(() => { if (r.v.unresp) revive(r.id, r.v, 'muet'); }, 10000); } catch (e) {} });
    wc.on('responsive', () => { try { const r = recOfWc(wc); if (r) r.v.unresp = false; } catch (e) {} });
    wc.on('focus', () => {
      try {
        if (!win || win.isDestroyed() || wc === win.webContents) return;
        let known = false, shown = false;
        for (const [id, v] of views) { if (v && v.view && v.view.webContents === wc) { known = true; shown = String(id) === String(activeId) && !v.gate; } }
        if (!known || shown) return;
        setTimeout(() => { try { if (win && !win.isDestroyed() && !win.webContents.isFocused()) win.webContents.focus(); } catch (e) {} }, 0);
      } catch (e) {}
    });
  } catch (e) {}
});
function layout() {
  if (!win) return;
  const [w, h] = win.getContentSize();
  const b = embedRect && (embedRect.width <= 0 || embedRect.height <= 0 || embedRect.x < -2000)
    ? { x: -7000, y: 0, width: 900, height: 600 }
    : embedRect
    ? { x: Math.max(0, Math.round(embedRect.x)), y: Math.max(0, Math.round(embedRect.y)), width: Math.max(0, Math.round(embedRect.width)), height: Math.max(0, Math.round(embedRect.height)) }
    : { x: cfg.SIDEBAR_W, y: 0, width: Math.max(0, w - cfg.SIDEBAR_W), height: h };
  for (const [id, v] of views) {
    /* FansSquare pas encore chargé : on laisse voir le petit indicateur de l'interface au lieu d'un grand rectangle vide (10 s au plus) */
    const fsWait = id === 'fs' && v.info && v.info.state !== 'chargé' && v.info.state !== 'échec' && v.info.state !== 'plantage' && Date.now() - (v.t0 || 0) < 10000;
    const vis = id === activeId && !v.gate && !fsWait;
    const hid = { x: -7000, y: 0, width: Math.max(900, w - 300), height: Math.max(600, h - 100) };
    /* Discord : caché, la vue garde sa taille (sinon la page se remet en page à chaque défilement : clignotement, zoom bizarre) */
    if (id === 'dc') { if (vis && b.x > -2000 && b.width > 0) v.sz = { width: b.width, height: b.height }; hid.width = (v.sz && v.sz.width) || 1000; hid.height = (v.sz && v.sz.height) || 560; }
    v.view.setBounds(vis && !(id === 'dc' && b.x < -2000) ? b : hid);
    { const was = !!v.vis; v.vis = vis && !(id === 'dc' && b.x < -2000); if (v.vis && !was) { try { v.view.webContents.invalidate(); } catch (e) {} paintGuard(id, v); } }
    /* Discord se met en page comme dans une grande fenêtre (≈1280×720) puis est réduit pour tenir dans la carte : on voit l'écran complet, même petit */
    if (id === 'dc') { try { const sz = (vis && b.x > -2000 && b.width > 0) ? b : (v.sz || { width: 1000, height: 560 }); const dz = Math.max(0.5, Math.min(1, sz.width / 1280, sz.height / 720)); v.dz = dz; const wc = v.view.webContents; if (Math.abs(wc.getZoomFactor() - dz) > 0.01) wc.setZoomFactor(dz); } catch (e) {} }
    if (id === 'dc') { try { v.view.setBorderRadius(id === activeId && embedRect && embedRect.width > 0 ? 11 : 0); } catch (e) {} }
    if (id === activeId && !v.gate && embedRect && id !== 'ls' && id !== 'fs' && id !== 'dc') {
      try { v.view.setBorderRadius(0); } catch (e) {}
      try { const z = Math.min(1, Math.max(0.55, b.width / 1380)); if (Math.abs((v.zoom || 0) - z) > 0.02) { v.zoom = z; v.view.webContents.setZoomFactor(z); } } catch (e) {}
    }
  }
}
/* ---------- pages intégrées (MYM, FansSquare, Discord, LinkScale…) : jamais d'écran gris ----------
   Une page peut devenir grise (processus de la page tué par macOS, page figée, vue remise à l'écran sans être redessinée).
   On la détecte (plantage, plus de réponse, image vide) et on la relance toute seule, en arrière-plan comme à l'écran. */
const recOfWc = (wc) => { for (const [id, v] of views) if (v && v.view && v.view.webContents === wc) return { id, v }; return null; };
const homeOf = (id) => (id === 'fs' ? FS_HOME : id === 'dc' ? DC_HOME : id === 'ls' ? LS_HOME : cfg.MYM_HOME);
async function isBlankView(wc) {
  const img = await wc.capturePage();
  if (!img || img.isEmpty()) return true;
  const b = img.resize({ width: 32, height: 20 }).toBitmap(); let lo = 255, hi = 0;
  for (let i = 0; i < b.length; i += 4) for (let c = 0; c < 3; c++) { const x = b[i + c]; if (x < lo) lo = x; if (x > hi) hi = x; }
  return hi - lo < 8;
}
function revive(id, rec, why) {
  try {
    if (!rec || rec.reviving || views.get(id) !== rec) return;
    if (String(id) === 'fs' && fsJobBusy) return;
    const now = Date.now(); rec.rv = (rec.rv || []).filter((t) => now - t < 300000); if (rec.rv.length >= 4) return; rec.rv.push(now);
    rec.reviving = true; setTimeout(() => { rec.reviving = false; }, 12000);
    const wc = rec.view.webContents; if (wc.isDestroyed()) return;
    fsJobLog('page ' + id + ' relancée (' + why + ')');
    if (why === 'muet') { try { wc.forcefullyCrashRenderer(); } catch (e) {} }
    setTimeout(() => { try { if (wc.isDestroyed()) return; const u = wc.getURL(); wc.loadURL(/^https?:/.test(u) ? u : homeOf(String(id))).catch(() => {}); } catch (e) {} }, 500);
  } catch (e) {}
}
/* à chaque fois qu'une page est remise à l'écran : on vérifie qu'elle est bien dessinée, sinon on la redessine, puis on la recharge */
async function paintGuard(id, rec) {
  const tok = (rec.pgTok = (rec.pgTok || 0) + 1);
  for (let k = 0; k < 4; k++) {
    await sleep(k === 0 ? 400 : 1300);
    if (rec.pgTok !== tok || views.get(id) !== rec || String(activeId) !== String(id) || rec.gate || !rec.vis) return;
    const wc = rec.view.webContents; if (wc.isDestroyed()) return;
    if (wc.isLoading()) continue;
    let blank = false;
    try { blank = (wc.isCrashed && wc.isCrashed()) || (await isBlankView(wc)); } catch (e) { blank = false; }
    if (!blank) return;
    try { wc.invalidate(); } catch (e) {}
    if (k === 0) { try { const bb = rec.view.getBounds(); rec.view.setBounds({ x: bb.x, y: bb.y, width: Math.max(1, bb.width - 1), height: bb.height }); setTimeout(layout, 80); } catch (e) {} }
    else revive(String(id), rec, 'gris');
  }
}
/* contrôle de fond : page plantée, figée ou vide (y compris celles qui attendent hors écran) → relancée avant qu'on y arrive */
setInterval(async () => {
  for (const [id, rec] of views) {
    try {
      const wc = rec.view.webContents; if (wc.isDestroyed() || rec.reviving || rec.gate || rec.healing) continue;
      if (wc.isCrashed && wc.isCrashed()) { revive(String(id), rec, 'crash'); continue; }
      if (wc.isLoading()) { rec.dead = 0; continue; }
      let r = null;
      try { r = await Promise.race([wc.executeJavaScript('(document.readyState||"")+"|"+((document.body&&document.body.innerText)||"").length+"|"+document.querySelectorAll("canvas,img,svg,video,input").length'), new Promise((_, j) => setTimeout(() => j(new Error('t')), 6000))]); rec.dead = 0; } catch (e) { rec.dead = (rec.dead || 0) + 1; if (rec.dead >= 2) { rec.dead = 0; revive(String(id), rec, 'muet'); } continue; }
      const [, n, m] = String(r).split('|'); const u = wc.getURL();
      rec.empty = (/^https?:/.test(u) && Number(n) + Number(m) === 0) ? (rec.empty || 0) + 1 : 0;
      if (rec.empty >= 3) { rec.empty = 0; revive(String(id), rec, 'vide'); }
    } catch (e) {}
  }
}, 20000);
/* chargement bloqué : une page dont le chargement ne se termine jamais (requête qui n'aboutit pas) restait vide, avec « Ouverture du compte… » derrière ;
   après 18 s on arrête et on relance le chargement toute seule (ce que fait le bouton de rechargement), au maximum 6 fois en 5 minutes */
setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of views) {
    try {
      const wc = rec.view.webContents; if (wc.isDestroyed()) continue;
      if (!wc.isLoading()) { rec.ls = 0; continue; }
      if (!rec.ls) { rec.ls = now; continue; }
      if (now - rec.ls < 18000) continue;
      if (String(id) === 'fs' && fsJobBusy) continue;
      rec.lk = (rec.lk || []).filter((t) => now - t < 300000); if (rec.lk.length >= 6) continue; rec.lk.push(now); rec.ls = 0;
      fsJobLog('page ' + id + ' : chargement bloqué, relancé');
      const u = wc.getURL(); try { wc.stop(); } catch (e) {}
      setTimeout(() => { try { if (!wc.isDestroyed()) wc.loadURL(/^https?:/.test(u) ? u : homeOf(String(id))).catch(() => {}); } catch (e) {} }, 400);
    } catch (e) {}
  }
}, 4000);
/* la page affichée : si l'écran est vide deux contrôles de suite, on la relance */
setInterval(async () => {
  try {
    const rec = activeId ? views.get(activeId) : null; if (!rec || !rec.vis || rec.gate || rec.reviving) return;
    const wc = rec.view.webContents; if (wc.isDestroyed() || wc.isLoading()) { rec.blank = 0; return; }
    rec.blank = (await isBlankView(wc)) ? (rec.blank || 0) + 1 : 0;
    if (rec.blank >= 2) { rec.blank = 0; try { wc.invalidate(); } catch (e) {} revive(String(activeId), rec, 'gris'); }
  } catch (e) {}
}, 5000);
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
    /* page « There is nothing here » : on ne la montre jamais, on la répare d'abord (la zone affiche « Ouverture du compte MYM… » en attendant), 20 s max */
    const empty = ready && !login && (await probe(rec)) === 'empty';
    if (empty && !rec.healing) { rec.healing = true; heal(String(rec.acc.id), rec, 20000).catch(() => {}).then(() => { rec.healing = false; }); }
    if ((ready && !login && !empty) || Date.now() - t0 > (empty ? 20000 : 7000)) { if (ready && !login && !empty) rec.okAt = Date.now(); rec.gate = false; layout(); return; }
    setTimeout(step, 150);
  };
  step();
}
const EMPTY_PROBE = '(' + (function () {
  try {
    if (!/^https:\/\/creators\.mym\.fans\/app/.test(location.href)) return 'x';
    const t = (document.body && document.body.innerText) || '';
    return /nothing here|rien ici/i.test(t) ? 'empty' : 'ok';
  } catch (e) { return 'x'; }
}).toString() + ')()';
const PROFIL_JS = `(function(){ try { const els = Array.from(document.querySelectorAll('a,button,div,span')).filter((e) => (e.textContent || '').trim().toLowerCase() === 'profil' && e.getBoundingClientRect().width > 0); const el = els[els.length - 1]; if (el) { (el.closest('a,button') || el).click(); return true; } } catch (e) {} return false; })()`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function probe(rec) { try { const wc = rec.view.webContents; if (wc.isDestroyed()) return 'x'; return await wc.executeJavaScript(EMPTY_PROBE); } catch (e) { return 'x'; } }
/* répare une page MYM restée vide : clic sur « profil », puis rechargement, puis renouvellement de la session, puis retour à l'accueil */
async function heal(id, rec, maxMs) {
  const t0 = Date.now(); let n = 0;
  while (views.get(id) === rec && Date.now() - t0 < maxMs) {
    const wc = rec.view.webContents; if (wc.isDestroyed()) return 'x';
    if (wc.isLoading()) { await sleep(300); continue; }
    const st = await probe(rec); if (st !== 'empty') return st;
    n++;
    try {
      if (n === 1 || n === 3) await wc.executeJavaScript(PROFIL_JS);
      else if (n === 5) wc.reload();
      else if (n === 11 && auth) { try { const r = await rpc('app_mym_session', { p_account: id }); const d = r && r.ok !== undefined ? (r.ok ? r.data : null) : r; if (d && d.idToken) await injectCookies(wc.session, d); } catch (e) {} wc.loadURL(cfg.MYM_HOME).catch(() => {}); }
      else if (n === 16) wc.loadURL(cfg.MYM_HOME).catch(() => {});
    } catch (e) {}
    await sleep(700);
  }
  return 'empty';
}
/* contrôle de fond : les pages MYM préchargées qui sont retombées sur « nothing here » sont réparées avant qu'on les ouvre */
let bgBusy = false;
setInterval(async () => {
  if (bgBusy || !auth) return; bgBusy = true;
  try {
    for (const [id, rec] of views) {
      if (id === 'ls' || id === 'fs' || String(id) === String(activeId) || rec.healing || rec.gate) continue;
      try { if (rec.view.webContents.isDestroyed() || rec.view.webContents.isLoading()) continue; } catch (e) { continue; }
      const pr = await probe(rec);
      if (pr === 'empty') { rec.okAt = 0; rec.healing = true; try { await heal(String(id), rec, 12000); } finally { rec.healing = false; } }
      else if (pr === 'ok' && rec.info.state === 'chargé') rec.okAt = Date.now(); /* page prête : le prochain clic sur ce compte l'affichera instantanément */
    }
  } catch (e) {} finally { bgBusy = false; }
}, 25000);
// Si la page MYM reste sur « There is nothing here » (le clic sur « profil » ne suffit pas), on recharge une fois : c'est ce que ferait l'utilisateur à la main.
/* pages préchargées : pas de ralentissement « arrière-plan » pendant leur chargement (elles sont hors écran) ; remis en économie d'énergie après 90 s */
function boost(view, keep) {
  try { view.webContents.setBackgroundThrottling(false); } catch (e) {}
  if (keep) return; /* FansSquare : reste toujours « éveillé » (une seule vue) pour s'afficher tout de suite */
  setTimeout(() => { try { if (!view.webContents.isDestroyed()) view.webContents.setBackgroundThrottling(true); } catch (e) {} }, 90000);
}
function homeWatch(id) {
  const rec = views.get(id); if (!rec || rec.hw) return; rec.hw = true;
  // rechargement unique en arrière-plan, dès le démarrage, pour que la page ouvre directement sur le profil
  setTimeout(() => { if (views.get(id) === rec && !rec.wr && activeId !== id) { rec.wr = true; try { if (!rec.view.webContents.isDestroyed()) rec.view.webContents.reload(); } catch (e) {} } }, 2500);
  const t0 = Date.now(); let n = 0;
  const iv = setInterval(async () => {
    if (views.get(id) !== rec || Date.now() - t0 > 45000) return clearInterval(iv);
    try {
      const wc = rec.view.webContents; if (wc.isDestroyed() || wc.isLoading()) return;
      const st = await wc.executeJavaScript(EMPTY_PROBE);
      n = st === 'empty' ? n + 1 : 0;
      if (n >= 4 && !rec.reloaded) { rec.reloaded = true; n = 0; wc.reload(); }
      else if (n >= 4 && !rec.reinj && auth) { /* toujours vide : session MYM périmée → on la renouvelle puis on rouvre le profil */
        rec.reinj = true; n = 0;
        try { const s = await rpc('app_mym_session', { p_account: id }); const d = s && s.ok !== undefined ? (s.ok ? s.data : null) : s; if (d && d.idToken) await injectCookies(wc.session, d); } catch (e) {}
        wc.loadURL(cfg.MYM_HOME).catch(() => {});
      }
    } catch (e) {}
  }, 800);
}
async function openAccount(acc, { force = false, preload = false } = {}) {
  const id = String(acc.id);
  let rec = views.get(id);
  if (rec && !force) {
    if (preload) return { reused: true };
    activeId = id;
    /* page déjà chargée et vérifiée : elle s'affiche tout de suite (plus d'attente de plusieurs secondes à chaque changement de compte) ; le contrôle se fait en arrière-plan et ne remet l'écran d'attente que si la page est vide ou déconnectée */
    if (rec.okAt && rec.info.state === 'chargé') {
      rec.gate = false; try { rec.view.webContents.setBackgroundThrottling(false); } catch (e) {}
      layout(); try { rec.view.webContents.focus(); } catch (e) {}
      (async () => {
        try {
          const wc = rec.view.webContents;
          const login = await wc.executeJavaScript("!!document.querySelector('input[type=password]')");
          const empty = !login && (await probe(rec)) === 'empty';
          if ((login || empty) && views.get(id) === rec && activeId === id) { rec.okAt = 0; gate(rec); layout(); }
        } catch (e) {}
      })();
      return { reused: true };
    }
    gate(rec); layout(); rec.view.webContents.focus(); return { reused: true };
  }
  if (rec) { win.contentView.removeChildView(rec.view); rec.view.webContents.close(); views.delete(id); }

  const partition = 'persist:mym-' + id;
  const ses = session.fromPartition(partition);
  const px = proxyRule(acc.proxy);
  if (px) { await ses.setProxy({ proxyRules: px.rule }); if (px.user) proxyCreds.set(partition, { username: px.user, password: px.pass }); }
  else await ses.setProxy({ mode: 'system' });

  // Connexion automatique si on est identifié ; sinon la session du profil (persistante) est utilisée : on se connecte une seule fois.
  let hasSess = false; /* session déjà présente et valide (cookies persistants) : on saute la reconnexion distante, la page s'ouvre directement */
  try { const ck = await ses.cookies.get({ url: cfg.MYM_ORIGIN }); hasSess = ck.some((c) => /\.refreshToken$/.test(c.name) && c.value && (!c.expirationDate || c.expirationDate > Date.now() / 1000 + 86400)); } catch (e) {}
  if (auth && !hasSess) {
    try {
      const s = (await rpc('app_mym_session', { p_account: id }));
      const data = s && s.ok !== undefined ? (s.ok ? s.data : null) : s;
      if (data && data.idToken) await injectCookies(ses, data);
    } catch (e) {}
  }

  const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try { view.setBackgroundColor('#00000000'); } catch (e) {}
  win.contentView.addChildView(view); boost(view);
  view.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\/([^/]+\.)?mym\.fans\//.test(url)) { view.webContents.loadURL(url); } else if (/^https?:\/\//i.test(url)) { shell.openExternal(url); } return { action: 'deny' }; });
  const wc = view.webContents;
  const info = { state: 'init', url: '', title: '', err: '', logs: [] };
  const lg = (t) => { info.logs.push(String(t).slice(0, 200)); if (info.logs.length > 6) info.logs.shift(); };
  wc.on('did-start-loading', () => { info.state = 'chargement'; });
  wc.on('did-stop-loading', () => { wc.executeJavaScript(HOME_JS).catch(() => {}); homeWatch(id); setTimeout(async () => { try { const r = views.get(id); if (r && r.view === view && !wc.isDestroyed() && !wc.isLoading() && (await probe(r)) === 'ok') r.okAt = Date.now(); } catch (e) {} }, 2500); info.state = 'chargé'; info.url = wc.getURL(); const r = views.get(id); if (r) r.zoom = 0; layout(); });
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
handle('auth:account', async (u) => { const b = {}; if (u && typeof u.email === 'string' && u.email) b.email = u.email; if (u && typeof u.password === 'string' && u.password) b.password = u.password; await sb('/auth/v1/user', { method: 'PUT', body: b, token: await token() }); return { ok: true }; });
handle('auth:logout', async () => {
  for (const [, v] of views) { try { win.contentView.removeChildView(v.view); v.view.webContents.close(); } catch (e) {} }
  views.clear(); activeId = null; warmed = false; auth = null; try { fs.unlinkSync(accCacheFile()); } catch (e) {} saveAuth(); return true;
});
let warmed = false;
const accCacheFile = () => path.join(app.getPath('userData'), 'accounts-cache.json');
async function warmup() {
  if (warmed || !win || !auth) return;
  warmed = true;
  /* tout est lancé EN PARALLÈLE et tout de suite : FansSquare et LinkScale n'attendent rien, les comptes MYM partent de la dernière liste connue (disque) pendant que la liste à jour se télécharge */
  const jobs = [];
  /* FansSquare passe en premier avec toute la puissance : les autres vues ne démarrent qu'une fois la page chargée (6 s au plus) */
  const fsFirst = openFansquare({ preload: true }).then(async () => { for (let i = 0; i < 60; i++) { const r = views.get('fs'); if (!r || r.info.state === 'chargé' || r.info.state === 'échec') break; await new Promise((x) => setTimeout(x, 100)); } }).catch(() => {});
  jobs.push(fsFirst);
  const afterFs = (fn) => fsFirst.then(fn);
  jobs.push(afterFs(() => openLinkscale({ preload: true })).catch(() => {}));
  jobs.push(afterFs(() => openDiscord({ preload: true })).catch(() => {}));
  const toAcc = (r) => ({ id: r.id, label: r.label || r.pseudo, proxy: r.proxy || null });
  let cached = [];
  try { cached = JSON.parse(fs.readFileSync(accCacheFile(), 'utf8')) || []; } catch (e) {}
  if (cached.length) jobs.push(afterFs(() => Promise.all(cached.map((r) => openAccount(toAcc(r), { preload: true }).catch(() => {})))));
  try {
    const rows = await rpc('app_accounts');
    const list = (rows || []).map((r) => (r && r.id !== undefined ? r : null)).filter((r) => r && r.status !== 'disabled');
    try { fs.writeFileSync(accCacheFile(), JSON.stringify(list.map((r) => ({ id: r.id, label: r.label, pseudo: r.pseudo, proxy: r.proxy || null })))); } catch (e) {}
    const have = new Set(cached.map((r) => String(r.id)));
    jobs.push(afterFs(() => Promise.all(list.filter((r) => !have.has(String(r.id))).map((r) => openAccount(toAcc(r), { preload: true }).catch(() => {})))));
  } catch (e) { warmed = false; /* liste pas encore disponible : les vues déjà lancées sont gardées, on réessaie toute seule */ setTimeout(() => { try { warmup(); } catch (er) {} }, 4000); }
  await Promise.all(jobs);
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
handle('embed:info', async () => { const r = views.get(String(activeId)); if (!r) return null; let dbg = ''; try { const b = r.view.getBounds(); dbg = 'sh=' + global.__SIREN_SHELL + ' z=' + r.view.webContents.getZoomFactor().toFixed(2) + ' dz=' + (r.dz ? r.dz.toFixed(2) : '-') + ' b=' + b.width + 'x' + b.height; } catch (e) {} return Object.assign({}, r.info, { dbg }); });
handle('embed:snap', async () => { const r = views.get(String(activeId)); if (!r) return null; try { const img = await r.view.webContents.capturePage(); return 'data:image/jpeg;base64,' + img.toJPEG(78).toString('base64'); } catch (e) { return null; } });
handle('embed:hide', async () => { activeId = null; embedRect = null; layout(); return true; });
/* ---------- LinkScale intégré (tableau de bord dans l'app, profil persistant) ---------- */
const LS_HOME = 'https://dashboard.linkscale.to/';
const LS_OK = /^https:\/\/([^/]+\.)?linkscale\.to(\/|$)/;
const LS_COOKIES = new Set(['access_token', 'refresh_token', 'access_token_expiration', 'refresh_token_expiration', 'ls_ui_mode']);
let lsProject = null;
const lsSes = () => session.fromPartition('persist:linkscale');
async function openLinkscale({ rect, url, preload = false } = {}) {
  if (rect) embedRect = rect;
  let rec = views.get('ls');
  if (rec && preload) return { reused: true };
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
  win.contentView.addChildView(view); boost(view);
  const wc = view.webContents;
  /* connexion « Continuer avec Google » : Google refuse les navigateurs intégrés qui se déclarent « Electron » → on se présente comme Chrome, et la fenêtre de connexion Google s'ouvre DANS l'app (même profil), plus dans le navigateur */
  const ua = String(lsSes().getUserAgent() || wc.getUserAgent()).replace(/\s?Electron\/\S+/i, '').replace(/\s?[Ss]irenmy\S*/g, '').replace(/\s+/g, ' ').trim();
  try { lsSes().setUserAgent(ua); wc.setUserAgent(ua); } catch (e) {}
  const GOOGLE = /^https:\/\/([^/]+\.)?(google\.com|gstatic\.com|googleusercontent\.com)(\/|$)/;
  wc.setWindowOpenHandler(({ url: u }) => {
    if (LS_OK.test(u)) { wc.loadURL(u); return { action: 'deny' }; }
    if (GOOGLE.test(u)) return { action: 'allow', overrideBrowserWindowOptions: { parent: win, modal: false, width: 520, height: 720, autoHideMenuBar: true, title: 'Connexion Google', webPreferences: { session: lsSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    if (/^https?:\/\//i.test(u)) shell.openExternal(u); return { action: 'deny' };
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
  /* le widget de chat « Crisp » chargé par LinkScale fige la page dans l'app : on le bloque */
  try { lsSes().webRequest.onBeforeRequest({ urls: ['*://*.crisp.chat/*'] }, (d, cb) => cb({ cancel: true })); } catch (e) {}
  views.set('ls', { view, acc: { id: 'ls' }, info });
  if (!preload) activeId = 'ls';
  layout();
  wc.loadURL(url || LS_HOME).catch(() => {});
  return { reused: false };
}
handle('ls:show', async ({ rect, url }) => openLinkscale({ rect, url }));
handle('ls:nav', async ({ to }) => {
  const rec = views.get('ls'); if (!rec) return false;
  const p = lsProject ? 'projects/' + lsProject + '/' : '';
  const map = { home: '', templates: p + 'templates', links: p + 'links', domains: p + 'domains', stats: p + 'stats' };
  const wc = rec.view.webContents;
  if (to === 'toney') { /* page « Liens » puis clic sur le dossier TONEY (la barre de dossiers de LinkScale) */
    await wc.loadURL(LS_HOME + map.links);
    const js = `(() => { const ok = (e) => /^\\s*TONEY\\s*(\\(\\d+\\))?\\s*$/i.test((e.textContent || '').trim());
      const c = [...document.querySelectorAll('a,button,[role=button],div,span')].filter(ok).filter((e) => ![...e.children].some(ok));
      const e = c[0]; if (!e) return false; const t = e.closest('a,button,[role=button]') || e;
      ['pointerdown','mousedown','pointerup','mouseup','click'].forEach((n) => t.dispatchEvent(new MouseEvent(n, { bubbles: true, cancelable: true, view: window }))); return true; })()`;
    for (let i = 0; i < 24; i++) { await new Promise((r) => setTimeout(r, 500)); try { if (await wc.executeJavaScript(js)) return true; } catch (e) {} }
    return false;
  }
  if (!(to in map)) return false;
  await wc.loadURL(LS_HOME + (to === 'home' ? '' : map[to])); return true;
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
/* ---------- FansSquare intégré (CRM de chatting) : chacun se connecte avec SES identifiants, la session reste dans l'app (profil par utilisateur Sirenmy) ---------- */
const FS_HOME = 'https://app.fansquare.so/';
const FS_OK = /^https:\/\/([^/]+\.)?fansquare\.so(\/|$)/;
const FS_PERM = new Set(['notifications', 'media', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen', 'audioCapture', 'videoCapture']);
const fsWins = new Set(); // fenêtres supplémentaires (multi-fenêtre)
function fsUid() { try { const p = String((auth && auth.access_token) || '').split('.')[1]; const j = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); return String(j.sub || 'local').replace(/[^a-z0-9]/gi, '').slice(0, 40) || 'local'; } catch (e) { return 'local'; } }
let fsPart = null;
function fsSes() {
  const part = 'persist:fansquare-' + fsUid();
  const ses = session.fromPartition(part);
  if (fsPart !== part) {
    fsPart = part;
    try { ses.setPermissionRequestHandler((_wc, perm, cb) => cb(FS_PERM.has(perm))); ses.setPermissionCheckHandler(() => true); } catch (e) {}
    try { const ua = String(ses.getUserAgent() || '').replace(/\s?Electron\/\S+/i, '').replace(/\s?[Ss]irenmy\S*/g, '').replace(/\s+/g, ' ').trim(); ses.setUserAgent(ua); } catch (e) {}
    /* la session Discord doit survivre aux redémarrages : les cookies « de session » (sans date d'expiration) sont rendus persistants, et tout est écrit sur le disque toutes les minutes */
    try {
      ses.cookies.on('changed', (_e, c, _cause, removed) => {
        if (removed || !c || c.expirationDate || !/(^|\.)(discord\.com|discordapp\.com|discord\.gg)$/.test(String(c.domain || '').replace(/^\./, ''))) return;
        const host = String(c.domain || '').replace(/^\./, '');
        ses.cookies.set({ url: 'https://' + host + (c.path || '/'), name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: true, httpOnly: !!c.httpOnly, sameSite: c.sameSite === 'no_restriction' ? 'no_restriction' : (c.sameSite === 'strict' ? 'strict' : 'lax'), expirationDate: Date.now() / 1000 + 400 * 86400 }).catch(() => {});
      });
    } catch (e) {}
    const flush = () => { try { ses.flushStorageData(); ses.cookies.flushStore().catch(() => {}); } catch (e) {} };
    setInterval(flush, 60000); app.on('before-quit', flush);
  }
  return ses;
}
/* journal de la session Discord (aide à comprendre pourquoi elle saute) : date, adresse, nombre de cookies, jeton présent ou non — jamais la valeur du jeton */
const dcLogFile = () => path.join(app.getPath('userData'), 'discord-session.log');
function dcLog(msg) {
  try {
    const f = dcLogFile(); let lines = []; try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch (e) {}
    lines.push(new Date().toISOString() + ' ' + msg); fs.writeFileSync(f, lines.slice(-300).join('\n') + '\n');
  } catch (e) {}
}
async function dcProbe(wc, why) {
  try {
    const ck = await dcSes().cookies.get({});
    const ds = ck.filter((c) => /discord/i.test(c.domain || ''));
    const tok = await wc.executeJavaScript('(()=>{try{const f=document.createElement("iframe");document.body.appendChild(f);const t=f.contentWindow.localStorage.getItem("token");f.remove();return t?1:0}catch(e){return -1}})()', true).catch(() => -2);
    let u = ''; try { const x = new URL(wc.getURL()); u = x.hostname + x.pathname.replace(/\/\d{5,}/g, '/…'); } catch (e) {}
    dcLog(why + ' · ' + u + ' · cookies ' + ds.length + ' (session ' + ds.filter((c) => !c.expirationDate).length + ') · jeton ' + (tok === 1 ? 'présent' : tok === 0 ? 'absent' : 'illisible'));
  } catch (e) { dcLog(why + ' · sonde en erreur'); }
}
// ouvre / réaffiche une fenêtre FansSquare indépendante (même profil = même connexion)
function fsOpenWindow(url) {
  const w = new BrowserWindow({ width: 1280, height: 860, minWidth: 760, minHeight: 520, title: 'FansSquare', autoHideMenuBar: true, backgroundColor: '#15171c', webPreferences: { session: fsSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  fsWins.add(w); w.on('closed', () => fsWins.delete(w));
  fsWire(w.webContents);
  w.loadURL(url && FS_OK.test(url) ? url : FS_HOME).catch(() => {});
  return w;
}
// les liens / fenêtres demandés par la page : fansquare.so → nouvelle fenêtre dans l'app (comme un nouvel onglet), le reste → navigateur
function fsWire(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    if (!url || url === 'about:blank') return { action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 780, autoHideMenuBar: true, title: 'FansSquare', webPreferences: { session: fsSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    if (FS_OK.test(url)) { fsOpenWindow(url); return { action: 'deny' }; }
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (/^https?:\/\//.test(url) && !FS_OK.test(url) && !/^https:\/\/([^/]+\.)?(google\.com|gstatic\.com|stripe\.com)(\/|$)/.test(url)) { e.preventDefault(); shell.openExternal(url); } });
}
async function openFansquare({ rect, url, preload = false } = {}) {
  if (rect) embedRect = rect;
  let rec = views.get('fs');
  if (rec && rec.part !== 'persist:fansquare-' + fsUid()) { try { win.contentView.removeChildView(rec.view); rec.view.webContents.close(); } catch (e) {} views.delete('fs'); rec = null; } // autre utilisateur Sirenmy sur ce poste : autre profil
  if (rec && preload) return { reused: true };
  if (rec) { activeId = 'fs'; if (!fsJobBusy) fsEmulOff(); layout(); try { rec.view.webContents.focus(); } catch (e) {} if (url) rec.view.webContents.loadURL(url).catch(() => {}); return { reused: true }; }
  const ses = fsSes();
  const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try { view.setBackgroundColor('#15171c'); } catch (e) {}
  win.contentView.addChildView(view); boost(view, true);
  const wc = view.webContents;
  fsWire(wc);
  const info = { state: 'init', url: '', title: '', err: '', logs: [] };
  wc.on('did-start-loading', () => { info.state = 'chargement'; });
  wc.on('did-stop-loading', () => { info.state = 'chargé'; info.url = wc.getURL(); layout(); });
  wc.on('did-navigate', (_e, u) => { info.url = u; });
  wc.on('did-navigate-in-page', (_e, u) => { info.url = u; });
  wc.on('page-title-updated', (_e, t) => { info.title = t; });
  wc.on('render-process-gone', (_e, d) => { info.state = 'plantage'; info.err = d && d.reason; });
  wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
    if (isMain) { info.state = 'échec'; info.err = desc + ' (' + code + ') ' + u; }
    if (!isMain || code === -3 || String(u).startsWith('data:')) return;
    const esc = (t) => String(t).replace(/[<&>]/g, '');
    const html = '<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,system-ui,sans-serif;background:#15171c;color:#e6e6e6"><div style="max-width:460px;text-align:center;line-height:1.5"><div style="font-size:18px;font-weight:700;margin-bottom:8px">FansSquare ne s’est pas chargé</div><div style="color:#999">' + esc(desc) + ' (' + code + ')<br>Vérifie ta connexion internet.</div></div>';
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  });
  views.set('fs', { view, acc: { id: 'fs' }, info, part: fsPart, t0: Date.now() }); setTimeout(layout, 10200);
  if (!preload) activeId = 'fs';
  layout();
  wc.loadURL(url && FS_OK.test(url) ? url : FS_HOME).catch(() => {});
  return { reused: false };
}
/* envoi d'UNE partie d'un fichier du Drive vers un lien signé MYM, depuis l'ordinateur (aucune limite de taille côté serveur, aucune perte de qualité) :
   le stockage MYM refuse l'envoi « en flux » du serveur ; ici la partie part avec sa taille exacte */
handle('fs:putPart', async ({ src, offset, length, url, headers }) => {
  const off = Number(offset), len = Number(length);
  if (!(off >= 0) || !(len > 0) || len > 120 * 1048576) throw new Error('partie invalide');
  let s, t; try { s = new URL(String(src)); t = new URL(String(url)); } catch (e) { throw new Error('lien invalide'); }
  if (s.protocol !== 'https:' || !/(^|\.)b-cdn\.net$/.test(s.hostname)) throw new Error('source refusée');
  if (t.protocol !== 'https:' || !t.hostname.includes('.') || /^[\d.]+$/.test(t.hostname) || /(^|\.)(localhost|internal|local)$/.test(t.hostname)) throw new Error('lien refusé');
  const g = await net.fetch(s.toString(), { headers: { range: 'bytes=' + off + '-' + (off + len - 1) } });
  if (!(g.status === 206 || (g.status === 200 && off === 0))) throw new Error('source ' + g.status);
  const chunks = []; let got = 0; const reader = g.body.getReader();
  for (;;) { const { done, value } = await reader.read(); if (done) break; const b = Buffer.from(value); chunks.push(b); got += b.length; if (got > len + 1024) throw new Error('source trop grande'); }
  const buf = Buffer.concat(chunks).subarray(0, len);
  if (buf.length !== len) throw new Error('fichier incomplet (' + buf.length + '/' + len + ')');
  return await new Promise((resolve, reject) => {
    const req = net.request({ method: 'PUT', url: t.toString() });
    for (const [k, v] of Object.entries(headers || {})) { const kk = String(k).toLowerCase(); if (['host', 'content-length', 'authorization', 'connection', 'transfer-encoding'].includes(kk)) continue; try { req.setHeader(kk, String(v).slice(0, 500)); } catch (e) {} }
    req.on('response', (res) => { let body = ''; res.on('data', (c) => { if (body.length < 300) body += c.toString(); }); res.on('end', () => { if (res.statusCode >= 400) reject(new Error('le stockage MYM a refusé la partie (' + res.statusCode + ') ' + body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120))); else resolve({ ok: true, etag: res.headers.etag || null }); }); });
    req.on('error', (e) => reject(e));
    req.write(buf); req.end();
  });
});
handle('fs:show', async ({ rect, url }) => openFansquare({ rect, url }));
handle('fs:window', async ({ url }) => { fsOpenWindow(url); return true; });
handle('fs:home', async () => { const rec = views.get('fs'); if (rec) await rec.view.webContents.loadURL(FS_HOME); return true; });
handle('fs:back', async () => { const rec = views.get('fs'); if (!rec) return false; const wc = rec.view.webContents; const h = wc.navigationHistory; if (h ? h.canGoBack() : wc.canGoBack()) { if (h) h.goBack(); else wc.goBack(); } return true; });
handle('fs:reload', async () => { const rec = views.get('fs'); if (rec) rec.view.webContents.reload(); return true; });
// déconnexion : efface la session FansSquare de CET utilisateur et ferme les fenêtres supplémentaires (pour qu'une autre personne puisse se connecter)
handle('fs:logout', async () => {
  const ses = fsSes();
  for (const w of [...fsWins]) { try { w.close(); } catch (e) {} }
  try { await ses.clearStorageData(); await ses.clearCache(); } catch (e) {}
  const rec = views.get('fs'); if (rec) await rec.view.webContents.loadURL(FS_HOME).catch(() => {});
  return true;
});
/* ---------- Discord intégré (Gestion › Chatting) : chacun se connecte avec SON compte Discord ; la session reste dans l'app (profil par utilisateur Sirenmy) ---------- */
const DC_HOME = 'https://discord.com/app';
const DC_OK = /^https:\/\/([^/]+\.)?(discord\.com|discordapp\.com|discord\.gg|discord\.media|hcaptcha\.com)(\/|$)/;
const DC_PERM = new Set(['notifications', 'media', 'audioCapture', 'videoCapture', 'fullscreen', 'clipboard-sanitized-write', 'clipboard-read', 'mediaKeySystem']);
let dcPart = null;
function dcSes() {
  const part = 'persist:discord-' + fsUid();
  const ses = session.fromPartition(part);
  if (dcPart !== part) {
    dcPart = part;
    try { ses.setPermissionRequestHandler((_wc, perm, cb) => cb(DC_PERM.has(perm))); ses.setPermissionCheckHandler(() => true); } catch (e) {}
    try { const ua = String(ses.getUserAgent() || '').replace(/\s?Electron\/\S+/i, '').replace(/\s?[Ss]irenmy\S*/g, '').replace(/\s+/g, ' ').trim(); ses.setUserAgent(ua); } catch (e) {}
  }
  return ses;
}
function dcGo(wc, url) {
  /* sans recharger la page (une conversation vocale en cours ne coupe pas) : on change l'adresse comme le ferait le routeur de Discord */
  let u; try { u = new URL(url); } catch (e) { return; }
  if (!DC_OK.test(url)) return;
  const cur = wc.getURL();
  if (/^https:\/\/discord\.com\/(app|channels)/.test(cur) && u.hostname === 'discord.com') {
    const path = u.pathname + u.search;
    wc.executeJavaScript('(()=>{ try { history.pushState({}, "", ' + JSON.stringify(path) + '); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); return true; } catch (e) { return false; } })()', true).catch(() => { wc.loadURL(url).catch(() => {}); });
  } else wc.loadURL(url).catch(() => {});
}
async function openDiscord({ rect, url, preload = false } = {}) {
  try { await authReady; } catch (e) {}
  if (rect && !preload) embedRect = rect;
  let rec = views.get('dc');
  if (rec && rec.part !== 'persist:discord-' + fsUid()) { try { win.contentView.removeChildView(rec.view); rec.view.webContents.close(); } catch (e) {} views.delete('dc'); rec = null; }
  if (rec && preload) return { reused: true };
  if (rec) { activeId = 'dc'; layout(); try { rec.view.webContents.focus(); } catch (e) {} if (url) dcGo(rec.view.webContents, url); return { reused: true }; }
  if (process.platform === 'darwin' && !preload) { try { require('electron').systemPreferences.askForMediaAccess('microphone').catch(() => {}); } catch (e) {} }
  const view = new WebContentsView({ webPreferences: { session: dcSes(), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try { view.setBackgroundColor('#313338'); } catch (e) {}
  win.contentView.addChildView(view);
  const wc = view.webContents;
  /* le son d'une conversation vocale ne doit jamais être coupé quand on change de page de l'app */
  try { wc.setBackgroundThrottling(false); } catch (e) {}
  /* zoom piloté par l'app (taille de la carte) : ni pincement, ni Cmd +/-, ni mémoire de zoom d'une ancienne session */
  const z1 = () => { try { const r = views.get('dc'); const d = (r && r.dz) || 1; if (Math.abs(wc.getZoomFactor() - d) > 0.01) wc.setZoomFactor(d); wc.setVisualZoomLevelLimits(1, 1); } catch (e) {} };
  z1(); wc.on('zoom-changed', (e) => { try { e.preventDefault(); } catch (x) {} z1(); }); wc.on('dom-ready', z1); wc.on('did-finish-load', z1);
  wc.on('before-input-event', (e, inp) => { if ((inp.control || inp.meta) && /^[-+=_0]$/.test(inp.key || '')) e.preventDefault(); });
  wc.setWindowOpenHandler(({ url: u }) => { if (DC_OK.test(u) && /^https:\/\/discord\.com\//.test(u)) { dcGo(wc, u); return { action: 'deny' }; } if (/^https?:\/\//.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  wc.on('will-navigate', (e, u) => { if (/^https?:\/\//.test(u) && !DC_OK.test(u)) { e.preventDefault(); shell.openExternal(u); } });
  const info = { state: 'init', url: '', title: '', err: '', logs: [] };
  wc.on('did-start-loading', () => { info.state = 'chargement'; });
  wc.on('did-stop-loading', () => { info.state = 'chargé'; info.url = wc.getURL(); layout(); });
  wc.on('did-navigate', (_e, u) => { info.url = u; });
  wc.on('did-navigate-in-page', (_e, u) => { info.url = u; });
  wc.on('page-title-updated', (_e, t) => { info.title = t; });
  wc.on('render-process-gone', (_e, d) => { info.state = 'plantage'; info.err = d && d.reason; });
  wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
    if (isMain) { info.state = 'échec'; info.err = desc + ' (' + code + ') ' + u; }
    if (!isMain || code === -3 || String(u).startsWith('data:')) return;
    const html = '<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,system-ui,sans-serif;background:#313338;color:#e6e6e6"><div style="max-width:420px;text-align:center;line-height:1.5">Discord ne répond pas pour le moment.<br>Vérifie ta connexion internet puis recharge la page.</div>';
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  });
  { let lastP = 0; wc.on('did-stop-loading', () => { setTimeout(() => dcProbe(wc, 'chargé'), 4000); }); wc.on('did-navigate', (_e, u) => { if (/discord\.com\/(login|register)/.test(u)) { dcLog('page de connexion affichée : ' + new Date().toISOString()); dcProbe(wc, 'déconnecté ?'); } }); const iv = setInterval(() => { if (wc.isDestroyed()) { clearInterval(iv); return; } if (Date.now() - lastP > 14 * 60000) { lastP = Date.now(); dcProbe(wc, 'contrôle'); } }, 60000); }
  views.set('dc', { view, acc: { id: 'dc' }, info, part: dcPart });
  if (!preload) activeId = 'dc';
  layout();
  wc.loadURL(url && DC_OK.test(url) ? url : DC_HOME).catch(() => {});
  return { reused: false };
}
handle('dc:show', async ({ rect, url }) => openDiscord({ rect, url }));
handle('dc:log', async () => { try { return fs.readFileSync(dcLogFile(), 'utf8').split('\n').filter(Boolean).slice(-60); } catch (e) { return []; } });
handle('dc:reload', async () => { const rec = views.get('dc'); if (rec) rec.view.webContents.reload(); return true; });
handle('dc:logout', async () => {
  const ses = dcSes();
  try { await ses.clearStorageData(); await ses.clearCache(); } catch (e) {}
  const rec = views.get('dc'); if (rec) await rec.view.webContents.loadURL(DC_HOME).catch(() => {});
  return true;
});
handle('sql', async ({ q }) => { await authReady; return await rpc('app_sql', { q }); });
handle('rpc', async ({ fn, args }) => { await authReady; if (!/^app_[a-z0-9_]+$/.test(String(fn))) throw new Error('fonction refusée'); return await rpc(String(fn), args || {}); });
handle('drive:token', async () => { await authReady; return await token(); });
handle('ui:version', async () => uiVersion);
handle('app:icon', async ({ png }) => { // icône du Dock / de la fenêtre, choisie dans Réglages > Icônes
  const { nativeImage } = require('electron');
  const img = nativeImage.createFromDataURL(String(png || ''));
  if (img.isEmpty()) throw new Error('icône invalide');
  if (process.platform === 'darwin' && app.dock) app.dock.setIcon(img); else if (win) win.setIcon(img);
  return true;
});
handle('view:hide', async () => { activeId = null; layout(); return true; });
/* ---------- tâches Fansquare (CRM → app bureau) : l'app de CHAQUE utilisateur exécute ses propres tâches avec SA session Fansquare ---------- */
const fsJobLog = (m) => { try { console.log('[fsjob] ' + m); } catch (e) {} };
async function fsView() {
  let rec = views.get('fs');
  if (!rec) { await openFansquare({ preload: true }); rec = views.get('fs'); for (let i = 0; i < 40 && rec && rec.info.state !== 'chargé'; i++) await new Promise((r) => setTimeout(r, 500)); }
  if (!rec) throw new Error('FansSquare indisponible');
  // vue cachée : on lui donne une vraie taille d'écran (hors champ) pour que Fansquare affiche sa version bureau
  if (activeId !== 'fs') { try { rec.view.setBounds({ x: -4000, y: 0, width: 1360, height: 900 }); } catch (e) {} }
  // dans tous les cas on force une fenêtre « bureau » virtuelle (CDP) pour que Fansquare affiche la version large
  try {
    const wc0 = rec.view.webContents; const d = wc0.debugger;
    try { d.attach('1.3'); } catch (e) { if (!/already/i.test(String(e.message))) throw e; }
    await d.sendCommand('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  } catch (e) { fsJobLog('emul: ' + e.message); }
  return rec.view.webContents;
}
// rend à la vue Fansquare sa vraie taille (sinon, après une tâche, la page reste en 1360 px de large et se retrouve coupée dans le CRM)
async function fsEmulOff() {
  try {
    const rec = views.get('fs'); if (!rec) return;
    const d = rec.view.webContents.debugger;
    if (d.isAttached()) { try { await d.sendCommand('Emulation.clearDeviceMetricsOverride'); } catch (e) {} try { d.detach(); } catch (e) {} layout(); }
  } catch (e) {}
}
const fsSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fsTO = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('délai dépassé : ' + what)), ms))]);
const fsEval = (wc, fn, arg) => fsTO(wc.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg === undefined ? null : arg) + ')', true), 20000, 'page');
const fsLoad = (wc, u) => fsTO(wc.loadURL(u), 25000, 'chargement').catch(() => {});
// photographie lisible de la page (lecture seule) : textes cliquables, champs fichier, contour du texte avec classes
async function fsProbe(params) {
  const wc = await fsView();
  if (params && params.url && FS_OK.test(String(params.url))) { await fsLoad(wc, String(params.url)); await fsSleep(Number(params.wait) || 3500); }
  if (params && Array.isArray(params.urls)) { // essai de plusieurs adresses : on note où chacune atterrit (lecture seule)
    const res = [];
    for (const u of params.urls.slice(0, 14)) {
      if (!FS_OK.test(String(u))) continue;
      await fsLoad(wc, String(u)); await fsSleep(Number(params.wait) || 2800);
      res.push(await fsEval(wc, () => ({ final: location.pathname + location.search, title: document.title, has: ['Cloud', 'Collections', 'Importer'].filter((t) => (document.body.innerText || '').includes(t)) })).catch(() => ({ final: '?' })));
      res[res.length - 1].asked = String(u).replace(/^https:\/\/app\.fansquare\.so/, '');
    }
    return { tries: res };
  }
  if (params && params.eval) { // exploration (admin) : exécute un court script dans la page et renvoie son résultat
    const cap = params.net ? await fsNetStart(wc, Number(params.net) || 700) : null;
    const r = await fsTO(wc.executeJavaScript('(async()=>{' + String(params.eval) + '})()', true), 90000, 'eval').catch((e) => ({ err: String(e.message || e) }));
    return cap ? { eval: r, net: cap.stop() } : { eval: r };
  }
  for (const label of ((params && params.click) || []).slice(0, 4)) {
    await fsEval(wc, (t) => { const el = [...document.querySelectorAll('button,[role=button],a,[role=menuitem],[role=tab],li,div,span')].filter((e) => e.offsetWidth && (e.innerText || '').trim() === t).sort((a, b) => a.innerText.length - b.innerText.length)[0]; if (el) el.click(); return !!el; }, String(label));
    await fsSleep(1800);
  }
  return await fsEval(wc, () => {
    const txt = (e) => (e.innerText || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 70);
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight);
    const leaves = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n; while ((n = w.nextNode()) && leaves.length < 160) { const t = n.nodeValue.trim(); if (t && n.parentElement && vis(n.parentElement)) leaves.push({ t: t.slice(0, 60), tag: n.parentElement.tagName.toLowerCase(), cls: String(n.parentElement.className || '').slice(0, 70), role: n.parentElement.getAttribute('role') || '' }); }
    return {
      url: location.href, title: document.title,
      links: [...new Set([...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')))].slice(0, 60),
      aria: [...document.querySelectorAll('[aria-label],[data-testid],[title]')].filter(vis).map((e) => (e.tagName.toLowerCase() + '|' + (e.getAttribute('aria-label') || '') + '|' + (e.getAttribute('data-testid') || '') + '|' + (e.getAttribute('title') || ''))).slice(0, 80),
      buttons: [...document.querySelectorAll('button,[role=button]')].filter(vis).map(txt).filter(Boolean).slice(0, 60),
      fileInputs: [...document.querySelectorAll('input[type=file]')].map((i) => ({ accept: i.accept, multiple: i.multiple, hidden: !vis(i), parent: String(i.parentElement && i.parentElement.className || '').slice(0, 70) })),
      leaves,
    };
  });
}
// capture réseau réutilisable : renvoie { stop() → liste des appels }
async function fsNetStart(wc, wantBodies) {
  const dbg = wc.debugger; const out = []; const pend = new Map();
  const skip = /sentry|posthog|google|gstatic|intercom|segment|hotjar|clarity|datadog|doubleclick|facebook|crisp|stripe|mixpanel|presence/i;
  try { dbg.attach('1.3'); } catch (e) { if (!/already/i.test(String(e.message))) throw e; }
  await dbg.sendCommand('Network.enable');
  const onMsg = async (_e, method, p) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        const r = p.request; if (skip.test(r.url) || /\.(png|jpe?g|webp|gif|svg|css|woff2?|js|map|ico)(\?|$)/i.test(r.url)) return;
        const rec = { m: r.method, u: r.url.slice(0, 260), body: r.postData ? String(r.postData).slice(0, 600) : (r.hasPostData ? '(corps binaire/gros)' : ''), id: p.requestId };
        pend.set(p.requestId, rec); out.push(rec);
      } else if (method === 'Network.responseReceived') { const rec = pend.get(p.requestId); if (rec) { rec.s = p.response.status; rec.mt = p.response.mimeType; } }
      else if (method === 'Network.loadingFailed') { const rec = pend.get(p.requestId); if (rec && p.errorText && !/ERR_ABORTED/.test(p.errorText)) rec.err = p.errorText; }
      else if (method === 'Network.loadingFinished') {
        const rec = pend.get(p.requestId); if (rec && /json|text/i.test(rec.mt || '') && out.length < 200) { try { const b = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId }); rec.r = String(b.body || '').slice(0, wantBodies || 700); } catch (e) {} }
      }
    } catch (e) {}
  };
  dbg.on('message', onMsg);
  return { peek() { return out; }, stop() { dbg.removeListener('message', onMsg); return out.map((x) => { const { id, ...r } = x; return r; }).slice(-120); } };
}
// enregistre les appels réseau de la page (XHR / fetch / uploads) pendant N secondes : sert à repérer les vraies adresses utilisées par Fansquare
async function fsNetlog(job, seconds) {
  const wc = await fsView();
  const dbg = wc.debugger; const out = []; const pend = new Map();
  const skip = /sentry|posthog|google|gstatic|intercom|segment|hotjar|clarity|datadog|doubleclick|facebook|crisp|stripe|mixpanel/i;
  try { dbg.attach('1.3'); } catch (e) { if (!/already/i.test(String(e.message))) throw e; }
  await dbg.sendCommand('Network.enable');
  const onMsg = async (_e, method, p) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        const r = p.request; if (skip.test(r.url) || /\.(png|jpe?g|webp|gif|svg|css|woff2?|js|map|ico)(\?|$)/i.test(r.url)) return;
        const h = {}; Object.keys(r.headers || {}).forEach((k) => { if (!/^(cookie|authorization|user-agent|sec-|accept|referer|origin)/i.test(k)) h[k] = String(r.headers[k]).slice(0, 80); });
        const rec = { m: r.method, u: r.url.slice(0, 220), h, body: r.postData ? String(r.postData).slice(0, 500) : (r.hasPostData ? '(corps binaire/gros)' : ''), id: p.requestId };
        pend.set(p.requestId, rec); out.push(rec);
      } else if (method === 'Network.responseReceived') { const rec = pend.get(p.requestId); if (rec) { rec.s = p.response.status; rec.mt = p.response.mimeType; } }
      else if (method === 'Network.loadingFinished') {
        const rec = pend.get(p.requestId); if (rec && /json|text/i.test(rec.mt || '') && out.length < 150) { try { const b = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId }); rec.r = String(b.body || '').slice(0, 700); } catch (e) {} }
      }
    } catch (e) {}
  };
  dbg.on('message', onMsg);
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) { await fsSleep(3000); try { await rpc('app_fsjob_update', { p_id: job.id, p_status: 'running', p_progress: { n: out.length, left: Math.round((end - Date.now()) / 1000) } }); } catch (e) {} }
  dbg.removeListener('message', onMsg); try { dbg.detach(); } catch (e) {}
  return { calls: out.map((x) => { const { id, ...r } = x; return r; }).slice(-120) };
}

/* ---------- import de médias dans le Cloud Fansquare (via l'interface web déjà connectée) ---------- */
const FS_SRV = 'https://app.sirenmy.com';
async function fsSrv(method, path, body) {
  const r = await net.fetch(FS_SRV + path, { method, headers: { authorization: 'Bearer ' + await token(), 'x-role': 'admin', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error((j && j.error) || ('serveur ' + r.status));
  return j;
}
// dépose UN fichier dans le Cloud de la créatrice ouverte et renvoie l'identifiant du média
async function fsUploadOne(wc, filePath, onTick) {
  const cap = await fsNetStart(wc, 300); const dbg = wc.debugger;
  try {
    await dbg.sendCommand('DOM.enable');
    const doc = await dbg.sendCommand('DOM.getDocument', { depth: 1 });
    const q = await dbg.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
    if (!q.nodeId) throw new Error('champ de dépôt introuvable');
    await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], nodeId: q.nodeId });
    let id = ''; const t0 = Date.now();
    while (!id && Date.now() - t0 < 600000) {
      await fsSleep(1500);
      for (const c of cap.peek()) { const m = /\/v1\/media\/?\?ids=([0-9a-f-]{36})/.exec(c.u || ''); if (m) { id = m[1]; break; } }
      if (onTick) onTick();
      const bad = cap.peek().find((c) => (c.s >= 400 || c.err) && !/presence/.test(c.u || ''));
      if (bad && Date.now() - t0 > 45000) { const why = (bad.s ? bad.s : bad.err) + ' ' + String(bad.u || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0].slice(0, 60) + (bad.r ? ' ' + String(bad.r).replace(/\s+/g, ' ').slice(0, 120) : ''); throw new Error((bad.s && bad.s < 500 ? 'refusé par Fansquare · ' : 'dépôt trop long · ') + why); }
    }
    if (!id) throw new Error('dépôt trop long');
    await fsSleep(2500);
    return id;
  } finally { cap.stop(); }
}
async function fsImportMedia(job) {
  const p = job.params || {}; const wc = await fsView();
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(String(p.fs_creator || ''))) throw new Error('créatrice inconnue');
  await fsLoad(wc, 'https://app.fansquare.so/cloud/' + p.fs_creator); await fsSleep(5000);
  const dir = path.join(os.tmpdir(), 'sirenmy-fs-' + job.id.slice(0, 8)); fs.mkdirSync(dir, { recursive: true });
  const out = []; let cur = ''; let res_failed = [];
  try {
    let list = Array.isArray(p.files) ? p.files.slice(0, 40) : [];
    if (p.test) { // fichier de test généré (petite image unie)
      const w = 64, h = 64, buf = Buffer.alloc(w * h * 4); for (let i = 0; i < w * h; i++) { buf[i * 4] = 30; buf[i * 4 + 1] = 90 + (i % w); buf[i * 4 + 2] = 220; buf[i * 4 + 3] = 255; }
      const fp = path.join(dir, 'test-sirenmy.png'); fs.writeFileSync(fp, nativeImage.createFromBitmap(buf, { width: w, height: h }).toPNG());
      list = [{ name: 'test-sirenmy.png', local: fp }];
    }
    /* reprise : les médias déjà déposés par un essai précédent (même fichier du Drive) ne sont pas renvoyés */
    const key = (f) => String(f.url || f.name || '').split('?')[0].replace(/^https?:\/\/[^/]+/, '');
    const done = new Map();
    if (!p.test) { try { const prev = await rpc('app_fsjob_prev', { p_creator: p.fs_creator }); (Array.isArray(prev) ? prev : []).forEach((x) => { if (x && x.key && x.id) done.set(x.key, x.id); }); } catch (e) { /* pas de reprise possible : on dépose tout */ } }
    const netErr = (m) => /ERR_NETWORK|ERR_TIMED_OUT|ERR_INTERNET|ERR_CONNECTION|ERR_NAME|ERR_SOCKET|ERR_ADDRESS|ERR_PROXY|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|terminated|socket|dépôt trop long|champ de dépôt/i.test(String(m || ''));
    const keep = []; const failed = [];
    for (let i = 0; i < list.length; i++) {
      const f = list[i]; cur = (i + 1) + '/' + list.length + ' ' + String(f.name || '').slice(0, 60);
      const k = p.test ? '' : key(f); let id = k ? done.get(k) : '';
      if (!id) {
        let lastErr;
        for (let att = 0; att < 5 && !id; att++) { // un réseau qui change ou coupe ne doit pas tout annuler : on réessaie ce fichier
          let fp = p.test ? f.local : null;
          try {
            if (!fp) { // téléchargement depuis le Drive de l'équipe, écrit directement sur le disque (pas en mémoire)
              const fu = String(f.url); const r = await net.fetch(fu, fu.startsWith(FS_SRV) ? { headers: { authorization: 'Bearer ' + await token(), 'x-role': 'admin' } } : {});
              if (!r.ok) throw new Error('téléchargement ' + r.status);
              fp = path.join(dir, String(i).padStart(3, '0') + '-' + String(f.name || 'media').replace(/[^\w.\-]+/g, '_'));
              await require('stream/promises').pipeline(require('stream').Readable.fromWeb(r.body), fs.createWriteStream(fp));
            }
            id = await fsUploadOne(wc, fp, () => {});
          } catch (e) {
            lastErr = e; if (!netErr(e && e.message) || att >= (/trop long/.test(String(e && e.message)) ? 1 : 4)) break;
            fsJobLog('fichier ' + cur + ' : ' + ((e && e.message) || e) + ' · nouvel essai ' + (att + 2) + '/5');
            await rpc('app_fsjob_update', { p_id: job.id, p_status: 'running', p_progress: { done: i, total: list.length, files: keep, retry: att + 1 } }).catch(() => {});
            await fsSleep(8000 * (att + 1));
            try { if (!p.test) { await fsLoad(wc, 'https://app.fansquare.so/cloud/' + p.fs_creator); await fsSleep(5000); } } catch (e2) { /* on réessaie quand même */ }
          } finally { if (fp && !p.test) { try { fs.rmSync(fp, { force: true }); } catch (e3) {} } }
        }
        if (!id) { /* ce fichier ne passe pas : on le note et on continue avec les suivants (rien n'est perdu pour les autres) */
          const why = String((lastErr && lastErr.message) || 'dépôt échoué').slice(0, 160); failed.push({ name: f.name, why }); fsJobLog('fichier ' + cur + ' abandonné : ' + why);
          await rpc('app_fsjob_update', { p_id: job.id, p_status: 'running', p_progress: { done: i + 1, total: list.length, files: keep, failed } }).catch(() => {});
          continue;
        }
        if (k) { done.set(k, id); keep.push({ key: k, id }); }
      }
      out.push({ name: f.name, id, ref: (f.ref === undefined ? null : f.ref) });
      await rpc('app_fsjob_update', { p_id: job.id, p_status: 'running', p_progress: { done: i + 1, total: list.length, files: keep, failed } }).catch(() => {});
    }
    res_failed = failed;
  } catch (e) { if (cur && e && e.message && e.message.indexOf('[fichier ') < 0) e.message = '[fichier ' + cur + '] ' + e.message; throw e; } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
  const res = { media: out, failed: res_failed };
  if (p.link) { // test : rattache le média à un script existant
    let cid = p.link.collection_id;
    if (!cid && p.link.new_collection) { res.coll = await fsSrv('POST', '/fansquare/collection', { creator_id: p.link.creator_id, name: p.link.new_collection }); cid = res.coll.id; }
    res.link = await fsSrv('POST', '/fansquare/script', { script_id: p.link.script_id, collection_id: cid, name: p.link.name, content: p.link.content, media_ids: out.map((x) => x.id) });
  }
  return res;
}
let fsJobBusy = false;
async function fsJobTick() {
  if (fsJobBusy || !auth) return; fsJobBusy = true;
  try {
    const job = await rpc('app_fsjob_next');
    if (!job || !job.id) return;
    fsJobLog('tâche ' + job.type);
    try {
      let result;
      if (job.type === 'probe') result = await fsProbe(job.params);
      else if (job.type === 'netlog') result = await fsNetlog(job, Math.min(300, Math.max(10, Number(job.params && job.params.seconds) || 90)));
      else if (job.type === 'import_media') result = await fsImportMedia(job);
      else if (job.type === 'relaunch') { await rpc('app_fsjob_update', { p_id: job.id, p_status: 'done', p_result: { ok: true } }); setTimeout(() => { app.relaunch(); app.exit(0); }, 800); return; }
      else throw new Error('type de tâche inconnu');
      await rpc('app_fsjob_update', { p_id: job.id, p_status: 'done', p_result: result });
    } catch (e) { await rpc('app_fsjob_update', { p_id: job.id, p_status: 'error', p_result: { error: String((e && e.message) || e).slice(0, 400), job: job.id, type: job.type } }).catch(() => {}); }
  } catch (e) { /* hors ligne : on réessaie au prochain tour */ } finally { fsJobBusy = false; await fsEmulOff(); }
}
setInterval(() => { fsJobTick(); }, 4000);


let authReady = Promise.resolve();
app.whenReady().then(() => {
  /* une mise à jour déjà téléchargée la fois d'avant : on l'installe tout de suite (redémarrage quasi instantané) */
  try { if (app.isPackaged && applyBin(true)) return; } catch (e) {}
  authReady = (async () => { try { const rt = loadRefresh(); if (rt) setAuth(await sb('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: rt } })); } catch (e) {} })();
  createWindow();
  authReady.then(() => setTimeout(warmup, 150));
  pollUpdates(); setInterval(pollUpdates, 10000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin' || (binState().ready && !binApplying)) app.quit(); });
