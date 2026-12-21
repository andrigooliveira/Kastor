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
  m.on('notify', (title, body) => { const n = new Notification({ title, body, icon: asset('app.png') }); n.on('click', () => { show(); go('notifications'); }); n.show(); });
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
    { label: 'Mostrar a janela', click: show }, { label: 'Preferências', enabled: on, click: () => { show(); go('settings'); } }, { type: 'separator' },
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

// Página pedida antes de a janela carregar (Preferências pela bandeja).
let wantPage = null;
function go(p) { if (win && !win.webContents.isLoading()) win.webContents.send('go', p); else wantPage = p; }
// Mesma cor da lateral do reWork (--sidebar), para os botões da janela se misturarem.
const chrome = () => nativeTheme.shouldUseDarkColors ? { color: '#17171c', symbolColor: '#b8b8b8', height: 40 } : { color: '#fafafb', symbolColor: '#4a4a55', height: 40 };
nativeTheme.on('updated', () => { if (win) { win.setTitleBarOverlay(chrome()); win.setBackgroundColor(chrome().color); } });
function show() {
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  const a = screen.getPrimaryDisplay().workArea, W = Math.min(960, a.width - 40), H = Math.min(680, a.height - 40);
  win = new BrowserWindow({
    width: W, height: H, x: a.x + Math.round((a.width - W) / 2), y: a.y + Math.round((a.height - H) / 2), minWidth: 760, minHeight: 520, maximizable: false, fullscreenable: false,
    titleBarStyle: 'hidden', titleBarOverlay: chrome(),
    title: 'reWork', icon: asset('app.ico'), show: false, backgroundColor: chrome().color,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.once('ready-to-show', () => win.show());
  win.webContents.on('did-finish-load', () => { if (wantPage) { win.webContents.send('go', wantPage); wantPage = null; } });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

const view = (s) => ({ ...s, version: app.getVersion(), auto: app.isPackaged && !TEST ? auto() : null, activity: s.activity.slice(0, 200).map(({ full, ...a }, i) => ({ ...a, i })) });
// Caminho de um item dentro de uma das pastas sincronizadas; fora delas, nada.
function fileOf(key, file) {
  const x = m.roots.get(key); if (!x) return null;
  const f = path.resolve(x.r.dir, String(file || '')), r = path.relative(x.r.dir, f);
  return r.startsWith('..') || path.isAbsolute(r) ? null : f;
}
const openFile = (f) => { if (!f) return; if (fs.existsSync(f)) shell.openPath(f); else shell.openPath(path.dirname(f)); };
const reveal = (f) => { if (!f) return; if (fs.existsSync(f)) shell.showItemInFolder(f); else shell.openPath(path.dirname(f)); };
// Ícone do tipo de arquivo que o próprio Windows usa (Illustrator, Photoshop...).
const icons = new Map();
async function iconOf(f) {
  const ext = path.extname(f).toLowerCase() || '(sem)';
  if (!icons.has(ext)) icons.set(ext, app.getFileIcon(fs.existsSync(f) ? f : path.join(m.cfg.home, 'x' + ext), { size: 'normal' }).then(i => i.isEmpty() ? null : i.toDataURL()).catch(() => null));
  return icons.get(ext);
}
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
  reveal: ({ i }) => { const a = m.activity[i]; if (a && inside(a.full)) reveal(a.full); },
  openFile: ({ key, file }) => openFile(fileOf(key, file)),
  revealItem: ({ key, file }) => reveal(fileOf(key, file)),
  webItem: ({ key, file }) => { const u = m.webUrl(key, file); if (u) web(u); },
  search: ({ q }) => m.search(String(q || '').slice(0, 200)).map(({ full, ...r }) => r),
  async icons({ list }) {
    const out = {};
    for (const it of (Array.isArray(list) ? list : []).slice(0, 100)) { const f = fileOf(it.key, it.file); if (f) out[it.key + '|' + it.file] = await iconOf(f); }
    return out;
  },
  // Menu dos três pontinhos (e do botão direito) de um arquivo.
  menu({ key, file, dir }) {
    const f = fileOf(key, file); if (!f) return;
    Menu.buildFromTemplate([
      { label: dir ? 'Abrir a pasta' : 'Abrir', click: () => openFile(f) },
      { label: 'Mostrar na pasta', click: () => reveal(f) },
      { label: 'Abrir no reWork', click: () => { const u = m.webUrl(key, file); if (u) web(u); } },
      { type: 'separator' },
      { label: 'Copiar o caminho', click: () => require('electron').clipboard.writeText(f) }
    ]).popup({ window: win });
  },
  markRead: () => m.markRead(),
  clearNotices: () => m.clearNotices(),
  autostart: ({ on }) => { if (app.isPackaged && !TEST) app.setLoginItemSettings({ openAtLogin: !!on, name: 'br.rework.desktop', args: ['--oculto'] }); m.changed(); return auto(); },
  openLog: () => shell.showItemInFolder(logFile()),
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
