/* reWork para Windows e Mac: bandeja (barra de menus no Mac), janela,
   atualizações e ligação com o gerenciador (lib/). */
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, dialog, safeStorage, nativeImage, nativeTheme, powerMonitor, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { Manager } = require('./lib/manager');
const { pinToExplorer, addContextMenu } = require('./explorer');
const updates = require('./updates');
const MAC = process.platform === 'darwin';

// REWORK_TESTE: pasta de teste. Nada fora dela é tocado (registro, início automático).
const TEST = process.env.REWORK_TESTE || '';
if (TEST) app.setPath('userData', path.join(TEST, 'dados'));
// Rodando pelo código (electron.exe), outro id: senão o Windows guarda o ícone
// do Electron para as notificações do app instalado.
if (!MAC) app.setAppUserModelId(app.isPackaged && !TEST ? 'br.rework.desktop' : 'br.rework.desktop.dev');
if (!app.requestSingleInstanceLock()) app.quit(); else app.whenReady().then(start);
// Outra abertura do app: pelo menu do botão direito do Explorer (--link/--web
// com o caminho) ou só pedindo a janela.
app.on('second-instance', (e, argv) => { log('abertura: ' + JSON.stringify(argv)); if (!fromExplorer(argv)) show(); });
app.on('activate', () => { if (m) show(); }); // clique no ícone do Dock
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
  // No Mac o menu do app precisa existir: sem ele, Cmd+C, Cmd+V e Cmd+Q param.
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
  if (!safeStorage.isEncryptionAvailable()) { dialog.showErrorBox('reWork', MAC ? 'O Mac não liberou as Chaves (Keychain). Reinicie o computador e tente de novo.' : 'O Windows não liberou o cofre de senhas. Reinicie o computador e tente de novo.'); return app.quit(); }
  m = new Manager({
    configFile: path.join(app.getPath('userData'), 'config.json'), ...(TEST ? { home: path.join(TEST, 'reWork') } : {}),
    seal: (s) => safeStorage.encryptString(s).toString('base64'), open: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
    trash: (f) => shell.trashItem(f), agent: `Mozilla/5.0 (${MAC ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64'}) reWork-Desktop/${app.getVersion()}`, log
  });
  const firstTime = !fs.existsSync(path.join(app.getPath('userData'), 'config.json'));
  // No Mac o ícone da barra de menus é "Template": o sistema pinta claro ou escuro.
  tray = new Tray(asset(MAC ? 'trayTemplate.png' : 'tray-off.png'));
  if (MAC) tray.on('click', () => tray.popUpContextMenu(menu()));
  else { tray.on('click', show); tray.on('right-click', () => tray.popUpContextMenu(menu())); }
  m.on('state', (s) => { paint(s); win?.webContents.send('state', view(s)); });
  m.on('notify', (title, body) => { const n = new Notification({ title, body, icon: asset('app.png') }); n.on('click', () => { show(); go('notifications'); }); n.show(); });
  powerMonitor.on('resume', () => m.wake?.());
  if (app.isPackaged && !TEST && firstTime) setAuto(true);
  const hidden = process.argv.includes('--oculto') || process.argv.includes('--link') || process.argv.includes('--web') || (MAC && app.getLoginItemSettings().wasOpenedAtLogin);
  if (MAC && hidden) app.dock?.hide();
  await m.start();
  paint(m.state());
  if (!hidden) show();
  pin();
  fromExplorer(process.argv);
  updates.start({ app, log, enabled: app.isPackaged && !TEST, changed: () => win?.webContents.send('state', view(m.state())), notify: (title, body) => m.notify(title, body) });
}
let pinned = '';
async function pin() {
  if (MAC || !app.isPackaged || TEST || pinned === m.cfg.home) return;
  pinned = m.cfg.home; await fs.promises.mkdir(pinned, { recursive: true });
  await pinToExplorer(pinned, process.execPath).then(() => log('explorer: ' + pinned), e => log('explorer: ' + e.message));
  await addContextMenu(pinned, process.execPath).catch(e => log('menu do explorer: ' + e.message));
}
// Botão direito no Explorer, dentro da pasta reWork: "Copiar link do reWork" e
// "Abrir no reWork". Responde com uma notificação curta.
function fromExplorer(argv) {
  // O Chromium reordena a linha de comando ao repassar para a instância aberta:
  // as opções dele entram no meio e o caminho vai para o fim. Por isso o caminho
  // é o último argumento absoluto, não o que vem logo depois de --link.
  const flag = argv.find(a => a === '--link' || a === '--web'), target = [...argv].slice(1).reverse().find(a => !a.startsWith('-') && path.isAbsolute(a));
  if (!flag || !target) return false;
  if (!m) return true;
  const full = path.resolve(target), home = !path.relative(m.cfg.home, full), at = itemAt(full), url = home ? m.cfg.server + '/files' : at && m.webUrl(at.key, at.file);
  const say = (title, body) => new Notification({ title, body, silent: true, icon: asset('app.png') }).show();
  if (!url || (!home && at.file && url.endsWith('/files'))) { say('Ainda não está no reWork', `${path.basename(full)} ainda não foi enviado. Espere sincronizar e tente de novo.`); return true; }
  if (flag === '--web') web(url);
  else { require('electron').clipboard.writeText(url); say('Link copiado', `O link de ${path.basename(full)} está na área de transferência. Só abre para quem tem acesso no reWork.`); }
  return true;
}
// Item sincronizado num caminho do computador: { key da pasta, caminho relativo }.
function itemAt(full) {
  for (const [key, x] of m.roots) { const r = path.relative(x.r.dir, full); if (!r.startsWith('..') && !path.isAbsolute(r)) return { key, file: r }; }
  return null;
}

const TEXT = { signedout: 'Não conectado', paused: 'Pausado', offline: 'Sem conexão', empty: 'Nenhuma pasta escolhida', attention: 'Precisa de você', syncing: 'Sincronizando', ok: 'Tudo sincronizado' };
const ICON = { ok: 'ok', syncing: 'sync', attention: 'alert' };
function paint(s) {
  const now = `${s.phase} ${s.left.files}`; if (now === lastTray) return; lastTray = now;
  if (!MAC) tray.setImage(nativeImage.createFromPath(asset(`tray-${ICON[s.phase] || 'off'}.png`)));
  tray.setToolTip(`reWork: ${TEXT[s.phase]}${s.phase === 'syncing' && s.left.files ? `, ${s.left.files === 1 ? 'falta 1 arquivo' : `faltam ${s.left.files} arquivos`}` : ''}`);
}
// Abrir ao ligar: no Windows com --oculto (vai direto para a bandeja); no Mac o
// sistema diz se abriu no login (wasOpenedAtLogin).
const LOGIN = MAC ? {} : { name: 'br.rework.desktop', args: ['--oculto'] };
const auto = () => app.getLoginItemSettings(LOGIN).openAtLogin;
const setAuto = (on) => app.setLoginItemSettings({ openAtLogin: !!on, ...LOGIN });
function menu() {
  const s = m.state(), on = s.phase !== 'signedout';
  return Menu.buildFromTemplate([
    { label: TEXT[s.phase], enabled: false }, { type: 'separator' },
    { label: 'Abrir a pasta reWork', enabled: on, click: () => openHome() },
    { label: 'Abrir o reWork no navegador', enabled: on, click: () => openWeb() },
    { label: 'Mostrar a janela', click: show }, { label: 'Preferências', enabled: on, click: () => { show(); go('settings'); } }, { type: 'separator' },
    { label: s.phase === 'paused' ? 'Continuar a sincronizar' : 'Pausar', enabled: on, click: () => m.pause(s.phase !== 'paused') },
    { label: 'Abrir ao ligar o computador', type: 'checkbox', checked: auto(), enabled: app.isPackaged && !TEST, click: (i) => setAuto(i.checked) },
    ...(updates.ready() ? [{ type: 'separator' }, { label: `Reiniciar para atualizar (${updates.info().version})`, click: () => updates.install(() => { quitting = true; m.close(); }) }] : []),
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
nativeTheme.on('updated', () => { if (win) { if (!MAC) win.setTitleBarOverlay(chrome()); win.setBackgroundColor(chrome().color); } });
function show() {
  if (MAC) app.dock?.show();
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  const a = screen.getPrimaryDisplay().workArea, W = Math.min(960, a.width - 40), H = Math.min(680, a.height - 40);
  win = new BrowserWindow({
    width: W, height: H, x: a.x + Math.round((a.width - W) / 2), y: a.y + Math.round((a.height - H) / 2), minWidth: 760, minHeight: 520, maximizable: false, fullscreenable: false,
    // Windows: botões da janela desenhados por cima, na cor da lateral. Mac: os
    // três botões ficam na lateral, ao lado do logo.
    ...(MAC ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 28 } } : { titleBarStyle: 'hidden', titleBarOverlay: chrome(), icon: asset('app.ico') }),
    title: 'reWork', show: false, backgroundColor: chrome().color,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.once('ready-to-show', () => win.show());
  win.webContents.on('did-finish-load', () => { if (wantPage) { win.webContents.send('go', wantPage); wantPage = null; } });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); if (MAC) app.dock?.hide(); } });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

const view = (s) => ({ ...s, version: app.getVersion(), os: MAC ? 'mac' : 'win', update: updates.info(), auto: app.isPackaged && !TEST ? auto() : null, activity: s.activity.slice(0, 200).map(({ full, ...a }, i) => ({ ...a, i })) });
// Caminho de um item dentro de uma das pastas sincronizadas; fora delas, nada.
function fileOf(key, file) {
  const x = m.roots.get(key); if (!x) return null;
  const f = path.resolve(x.r.dir, String(file || '')), r = path.relative(x.r.dir, f);
  return r.startsWith('..') || path.isAbsolute(r) ? null : f;
}
const openFile = (f) => { if (!f) return; if (fs.existsSync(f)) shell.openPath(f); else shell.openPath(path.dirname(f)); };
const reveal = (f) => { if (!f) return; if (fs.existsSync(f)) shell.showItemInFolder(f); else shell.openPath(path.dirname(f)); };
// Ícone do tipo de arquivo que o próprio sistema usa (Illustrator, Photoshop...).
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
      { label: MAC ? 'Mostrar no Finder' : 'Mostrar na pasta', click: () => reveal(f) },
      { label: 'Abrir no reWork', click: () => { const u = m.webUrl(key, file); if (u) web(u); } },
      { type: 'separator' },
      { label: 'Copiar o caminho', click: () => require('electron').clipboard.writeText(f) }
    ]).popup({ window: win });
  },
  markRead: () => m.markRead(),
  clearNotices: () => m.clearNotices(),
  autostart: ({ on }) => { if (app.isPackaged && !TEST) setAuto(on); m.changed(); return auto(); },
  // Windows: reinicia já na versão nova. Mac (sem assinatura da Apple): abre o download.
  update: () => updates.ready() ? updates.install(() => { quitting = true; m.close(); }) : web(updates.info()?.url || m.cfg.server + '/api/download/mac'),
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
