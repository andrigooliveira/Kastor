/* Atualizações. As versões saem no GitHub (workflow desktop.yml) e o app olha
   lá sozinho: na abertura e a cada 4 horas.
   - Windows: baixa em segundo plano (electron-updater) e instala ao sair, ou na
     hora pelo botão "Reiniciar para atualizar".
   - Mac: a troca automática exige o app assinado pela Apple. Até lá, o app só
     avisa que tem versão nova e o botão abre o download. */
const MAC = process.platform === 'darwin';
const LATEST = 'https://api.github.com/repos/andrigooliveira/Kastor/releases/latest';
const EVERY = 4 * 3600e3;

let state = null; // { version, ready, url }
let ctx = null;

const newer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

function set(next, title, body) {
  const was = state;
  state = next;
  ctx.changed();
  if (title && (!was || was.version !== next.version || was.ready !== next.ready)) ctx.notify(title, body);
}

async function checkMac() {
  const { net } = require('electron');
  const r = await net.fetch(LATEST, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'reWork-Desktop' } });
  if (!r.ok) throw new Error('GitHub ' + r.status);
  const rel = await r.json();
  const version = String(rel.tag_name || '').replace(/^desktop-v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version) || !newer(version, ctx.app.getVersion())) return;
  const dmg = (rel.assets || []).find(a => /\.dmg$/i.test(a.name) && !/\d+\.\d+\.\d+/.test(a.name)) || (rel.assets || []).find(a => /\.dmg$/i.test(a.name));
  set({ version, ready: false, url: dmg?.browser_download_url || null }, 'Nova versão do reWork', `A versão ${version} está pronta para baixar. Abra o reWork e clique em Atualizar.`);
}

let up = null;
function setupWin() {
  up = require('electron-updater').autoUpdater;
  up.logger = { info: () => {}, warn: (m) => ctx.log('atualização: ' + m), error: (m) => ctx.log('atualização: ' + m), debug: () => {} };
  up.autoDownload = true;
  up.autoInstallOnAppQuit = true;
  up.on('update-available', (i) => set({ version: i.version, ready: false }));
  up.on('update-downloaded', (i) => set({ version: i.version, ready: true }, 'Atualização do reWork pronta', `A versão ${i.version} entra quando você reiniciar o app (ou na próxima vez que ligar o computador).`));
  up.on('error', (e) => ctx.log('atualização: ' + (e?.message || e)));
}

async function check() {
  try { if (MAC) await checkMac(); else await up.checkForUpdates(); }
  catch (e) { ctx.log('atualização: ' + (e?.message || e)); }
}

function start(c) {
  ctx = c;
  if (!c.enabled) return;
  if (!MAC) setupWin();
  setTimeout(check, 10e3);
  setInterval(check, EVERY).unref?.();
}

module.exports = {
  start,
  info: () => state,
  ready: () => !!state?.ready,
  // Fecha tudo e instala a versão baixada, abrindo o app de novo em seguida.
  install(before) { if (!up || !state?.ready) return; before(); up.quitAndInstall(true, true); }
};
