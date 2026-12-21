/* reWork para Windows: bandeja, janela e ligação com o gerenciador (lib/). */
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, dialog, safeStorage, nativeImage, nativeTheme, powerMonitor, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { Manager } = require('./lib/manager');
const { pinToExplorer } = require('./explorer');

// REWORK_TESTE: pasta de teste. Nada fora dela é tocado (registro, início automático).
const TEST = process.env.REWORK_TESTE || '';
if (TEST) app.setPath('userData', path.join(TEST, 'dados'));
app.setAppUserModelId('br.rework.desktop');
if (!app.requestSingleInstanceLock()) app.quit(); else app.whenReady().then(start);
app.on('second-instance', () => show());
app.on('window-all-closed', () => {}); // fechar a janela deixa na bandeja

const asset = (f) => path.join(__dirname, 'assets', f);
let win, tray, m, quitting = false, lastTray = '';

const logFile = () => path.join(app.getPath('userData'), 'log.txt');
function log(text) {
  try {
    if (fs.existsSync(logFile()) && fs.statSync(logFile()).size > 2e6) fs.renameSync(logFile(), logFile() + '.old');
    fs.appendFileSync(logFile(), `${new Date().toISOString()} ${text}\n`);
  } catch { /* sem log, o app segue */ }
}
process.on('unhandledRejection', (e) => log('rejeição: ' + (e?.stack || e)));
process.on('uncaughtException', (e) => log('erro: ' + (e?.stack || e)));

async function start() {
  Menu.setApplicationMenu(null);
  if (!safeStorage.isEncryptionAvailable()) { dialog.showErrorBox('reWork', 'O Windows não liberou o cofre de senhas. Reinicie o computador e tente de novo.'); return app.quit(); }
  m = new Manager({
    configFile: path.join(app.getPath('userData'), 'config.json'), ...(TEST ? { home: path.join(TEST, 'reWork') } : {}),
    seal: (s) => safeStorage.encryptString(s).toString('base64'), open: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
    trash: (f) => shell.trashItem(f), agent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) reWork-Desktop/${app.getVersion()}`, log
  });
  const firstTime = !fs.existsSync(path.join(app.getPath('userData'), 'config.json'));
  tray = new Tray(asset('tray-off.png'));
  tray.on('click', show); tray.on('right-click', () => tray.popUpContextMenu(menu()));
  m.on('state', (s) => { paint(s); win?.webContents.send('state', view(s)); });
  m.on('notify', (title, body) => { const n = new Notification({ title, body, icon: asset('app.png') }); n.on('click', show); n.show(); });
  powerMonitor.on('resume', () => m.wake?.());
  if (app.isPackaged && !TEST && firstTime) app.setLoginItemSettings({ openAtLogin: true, name: 'br.rework.desktop', args: ['--oculto'] });
  await m.start();
  paint(m.state());
  if (!process.argv.includes('--oculto')) show();
  pin();
}
let pinned = '';
async function pin() {
  if (!app.isPackaged || TEST || pinned === m.cfg.home) return;
  pinned = m.cfg.home; await fs.promises.mkdir(pinned, { recursive: true });
  await pinToExplorer(pinned, process.execPath).catch(e => log('explorer: ' + e.message));
}

const TEXT = { signedout: 'Não conectado', paused: 'Pausado', offline: 'Sem conexão', empty: 'Nenhuma pasta escolhida', attention: 'Precisa de você', syncing: 'Sincronizando', ok: 'Tudo sincronizado' };
const ICON = { ok: 'ok', syncing: 'sync', attention: 'alert' };
function paint(s) {
  const now = `${s.phase} ${s.left.files}`; if (now === lastTray) return; lastTray = now;
  tray.setImage(nativeImage.createFromPath(asset(`tray-${ICON[s.phase] || 'off'}.png`)));
  tray.setToolTip(`reWork: ${TEXT[s.phase]}${s.phase === 'syncing' && s.left.files ? `, ${s.left.files === 1 ? 'falta 1 arquivo' : `faltam ${s.left.files} arquivos`}` : ''}`);
}
const auto = () => app.getLoginItemSettings({ name: 'br.rework.desktop', args: ['--oculto'] }).openAtLogin;
function menu() {
  const s = m.state(), on = s.phase !== 'signedout';
  return Menu.buildFromTemplate([
    { label: TEXT[s.phase], enabled: false }, { type: 'separator' },
    { label: 'Abrir a pasta reWork', enabled: on, click: () => openHome() },
    { label: 'Abrir o reWork no navegador', enabled: on, click: () => openWeb() },
    { label: 'Mostrar a janela', click: show }, { type: 'separator' },
    { label: s.phase === 'paused' ? 'Continuar a sincronizar' : 'Pausar', enabled: on, click: () => m.pause(s.phase !== 'paused') },
    { label: 'Abrir ao ligar o computador', type: 'checkbox', checked: auto(), enabled: app.isPackaged && !TEST, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, name: 'br.rework.desktop', args: ['--oculto'] }) },
    { type: 'separator' }, { label: 'Sair', click: quit }
  ]);
}
function quit() { quitting = true; m.close(); tray.destroy(); app.quit(); }
app.on('before-quit', () => { quitting = true; m?.close(); });
async function openHome() { await fs.promises.mkdir(m.cfg.home, { recursive: true }); shell.openPath(m.cfg.home); }
const web = (u) => { const x = new URL(u); if (x.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(x.hostname)) return TEST ? log('abriria ' + x.href) : shell.openExternal(x.href); };
const openWeb = () => web(m.cfg.server + '/files');

function show() {
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  const W = 420, H = 640, a = screen.getPrimaryDisplay().workArea;
  win = new BrowserWindow({
    width: W, height: H, x: a.x + a.width - W - 16, y: a.y + a.height - H - 16, minWidth: 360, minHeight: 480, maximizable: false, fullscreenable: false,
    title: 'reWork', icon: asset('app.ico'), show: false, backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0c10' : '#f5f5f8',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.once('ready-to-show', () => win.show());
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

const view = (s) => ({ ...s, version: app.getVersion(), activity: s.activity.map(({ full, ...a }, i) => ({ ...a, i })) });
const inside = (f) => { const r = path.relative(m.cfg.home, f); return !r.startsWith('..') && !path.isAbsolute(r); };
const DO = {
  state: () => view(m.state()),
  connect: ({ server }) => m.connect(server, web),
  cancel: () => m.cancelConnect(),
  code: ({ code, recovery }) => m.code(code, recovery),
  choices: () => m.choices(),
  folders: ({ org, area }) => m.folders(org, area),
  async choose({ picks, removed }) {
    let trash = false;
    if (removed) {
      const r = await dialog.showMessageBox(win, { type: 'question', title: 'reWork', message: removed === 1 ? 'Uma pasta vai parar de sincronizar' : `${removed} pastas vão parar de sincronizar`, detail: 'No reWork nada muda. O que fazer com a cópia que está neste computador?', buttons: ['Manter no computador', 'Mandar para a Lixeira', 'Cancelar'], defaultId: 0, cancelId: 2, noLink: true });
      if (r.response === 2) return { canceled: true };
      trash = r.response === 1;
    }
    const out = await m.choose(picks, { trash });
    if (out.kept.length) dialog.showMessageBox(win, { type: 'info', title: 'reWork', message: 'Algumas cópias ficaram no computador', detail: `Havia algo ainda não sincronizado, ou um arquivo aberto, em: ${out.kept.join(', ')}. Elas pararam de sincronizar, mas não foram para a Lixeira.`, noLink: true });
    pin();
    return out;
  },
  async home() {
    const r = await dialog.showOpenDialog(win, { title: 'Onde guardar a pasta reWork', defaultPath: path.dirname(m.cfg.home), properties: ['openDirectory', 'createDirectory'] });
    if (!r.canceled) { await m.setHome(r.filePaths[0]); pin(); }
    return m.cfg.home;
  },
  openHome, openWeb,
  openRoot: ({ key }) => { const x = m.roots.get(key); if (x) shell.openPath(x.r.dir); },
  reveal: ({ i }) => { const a = m.activity[i]; if (a && inside(a.full)) fs.existsSync(a.full) ? shell.showItemInFolder(a.full) : shell.openPath(path.dirname(a.full)); },
  revealFile: ({ key, file }) => { const x = m.roots.get(key), f = x && path.join(x.r.dir, String(file)); if (f && !path.relative(x.r.dir, f).startsWith('..')) shell.showItemInFolder(f); },
  pause: ({ on }) => m.pause(!!on),
  hold: ({ key, del }) => m.answerHold(key, !!del),
  repair: ({ key }) => m.repair(key),
  forget: ({ key }) => m.forget(key),
  async signOut() {
    const r = await dialog.showMessageBox(win, { type: 'question', title: 'reWork', message: 'Desconectar este computador?', detail: 'Os arquivos já baixados continuam na pasta, mas param de sincronizar.', buttons: ['Desconectar', 'Cancelar'], defaultId: 1, cancelId: 1, noLink: true });
    if (r.response === 0) await m.signOut();
  }
};
ipcMain.handle('do', async (e, name, arg) => {
  if (!win || e.sender !== win.webContents || !Object.hasOwn(DO, name)) return { error: 'Ação desconhecida.' };
  try { return { ok: await DO[name](arg || {}) }; } catch (x) { log(`${name}: ${x.stack || x}`); return { error: x.message, status: x.status }; }
});
