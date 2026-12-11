// Point d'entrée : charge la dernière version du « noyau » de l'app (main/preload/config) téléchargée depuis le dépôt,
// sinon celle embarquée dans l'installeur. Permet de modifier la partie native sans réinstaller.
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
global.__SIREN_BUNDLE = __dirname;
let entry = path.join(__dirname, 'main.js');
try {
  const root = path.join(app.getPath('userData'), 'shell');
  const cur = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'));
  const dir = path.join(root, String(cur.version));
  if (cur.app === app.getVersion() && ['main.js', 'preload.js', 'config.js'].every((f) => fs.existsSync(path.join(dir, f)))) {
    entry = path.join(dir, 'main.js');
    global.__SIREN_SHELL = String(cur.version);
  }
} catch (e) {}
try { require(entry); } catch (e) { global.__SIREN_SHELL = null; require(path.join(__dirname, 'main.js')); }
