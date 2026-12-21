const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const P = {
  check: '<path d="M20 6 9 17l-5-5"/>', sync: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>', pause: '<circle cx="12" cy="12" r="10"/><path d="M10 15V9"/><path d="M14 15V9"/>', play: '<circle cx="12" cy="12" r="10"/><path d="m10 8 6 4-6 4Z"/>',
  off: '<path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>', folderOpen: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>', up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>', down: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>', right: '<path d="m9 18 6-6-6-6"/>', web: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  bell: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>', x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', more: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
  download: '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>', cloudOk: '<path d="m9 15 2 2 4-4"/><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'
};
const ic = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${P[n]}</svg>`;
const size = (b) => { if (b == null) return '—'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return `${b.toLocaleString('pt-BR', { maximumFractionDigits: i >= 2 ? 1 : 0 })} ${u[i]}`; };
const ago = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? 'agora' : m < 60 ? `há ${m} min` : m < 1440 ? `há ${Math.floor(m / 60)} h` : m < 2880 ? 'ontem' : new Date(t).toLocaleDateString('pt-BR'); };
const files = (n) => (n === 1 ? '1 arquivo' : `${n.toLocaleString('pt-BR')} arquivos`);
const base = (f) => f.split(/[\\/]/).pop();
const folderOf = (f) => { const p = f.split(/[\\/]/); p.pop(); return p.join(' / '); };
const J = (o) => esc(JSON.stringify(o));

let S = null, page = 'home', ui = {}, q = '', found = null;
const iconCache = new Map(); // `${key}|${file}` → data URL do ícone do sistema
async function call(name, arg) { const r = await window.rw.do(name, arg); if (r.error) throw new Error(r.error); return r.ok; }
const run = (name, arg) => call(name, arg).catch(e => { ui.error = e.message; draw(true); });

/* ── Conectar ── */
const LOGO = '<img class="logo white" src="rework_branco.svg" alt="reWork"><img class="logo black" src="rework_preto.svg" alt="reWork">';
function hello() {
  const step = ui.step || 'start', logo = LOGO, err = ui.error ? `<p class="err" role="alert">${esc(ui.error)}</p>` : '';
  let body;
  if (step === 'wait') body = `<div class="hello">${logo}<h1>Confirme no navegador</h1><p>Abrimos uma página do reWork. Entre na sua conta, se precisar, e permita este computador.</p><button class="btn" data-do="cancel">Cancelar</button></div>`;
  else if (step === 'code') body = `<form class="hello" data-form="code">${logo}<h1>Código de acesso</h1><p>Digite o código do seu app autenticador.</p><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" aria-label="Código" autofocus>${err}<button class="btn main">Entrar</button><button type="button" class="btn" data-do="cancel">Cancelar</button></form>`;
  else body = `<form class="hello" data-form="connect">${logo}<h1>Seus arquivos do reWork no computador</h1><p>Escolha os clientes e trabalhe direto na pasta. O que mudar aqui aparece no reWork, e o que mudar lá aparece aqui.</p>
    <label class="f">Endereço do reWork<input type="text" name="server" placeholder="rework.suaempresa.com.br" value="${esc(ui.server ?? S.server)}" spellcheck="false" autofocus></label>${err}<button class="btn main">Conectar</button></form>`;
  return `<div class="hello-wrap"><div class="drag"></div><div class="center">${body}</div></div>`;
}
async function connect(server) {
  Object.assign(ui, { step: 'wait', error: null, server }); draw(true);
  try { const r = await call('connect', { server }); if (r.canceled) return; if (r.twoFactor) ui.step = 'code'; else return entered(); } catch (e) { ui.step = 'start'; ui.error = e.message; }
  draw(true);
}
async function entered() { ui = {}; page = 'home'; S = await call('state'); if (S.roots.length) draw(true); else openChoose(); }

/* ── Situação ── */
const TITLE = { ok: 'Atualizado', syncing: 'Sincronizando', attention: 'Precisa de você', paused: 'Pausado', offline: 'Sem conexão', empty: 'Nenhuma pasta escolhida' };
const MARK = { ok: 'cloudOk', syncing: 'sync', attention: 'alert', paused: 'pause', offline: 'off', empty: 'folder' };
function sub() {
  const s = S;
  if (s.phase === 'syncing') return s.left.files ? `Falta${s.left.files === 1 ? '' : 'm'} ${files(s.left.files)}, ${size(s.left.bytes)}` : 'Conferindo as pastas';
  if (s.phase === 'offline') return 'Você pode continuar trabalhando. Sincroniza quando a conexão voltar.';
  if (s.phase === 'paused') return 'Nada sobe nem desce até você continuar.';
  if (s.phase === 'empty') return 'Escolha os clientes que você quer ter neste computador.';
  if (s.phase === 'attention') return `${need().length === 1 ? 'Um item precisa' : `${need().length} itens precisam`} de você`;
  return s.okAt ? `Sincronizado ${ago(s.okAt)}` : 'Tudo igual ao reWork';
}
function status() {
  return `<div class="st"><span class="mark ${S.phase}">${ic(MARK[S.phase])}</span><h1>${TITLE[S.phase]}</h1></div><p class="st-sub">${esc(sub())}</p>`;
}

/* O que precisa de uma resposta da pessoa. */
function need() {
  const out = [];
  const b = (label, act, arg, cls = '') => `<button class="btn sm ${cls}" data-do="${act}" data-arg="${J(arg)}">${label}</button>`;
  const note = (title, text, btns = '') => out.push(`<div class="note"><span class="note-ic">${ic('alert')}</span><div><p><b>${esc(title)}</b></p><p>${text}</p>${btns ? `<div class="note-btns">${btns}</div>` : ''}</div></div>`);
  for (const r of S.roots) {
    if (r.hold) note(`${files(r.hold.count)} excluídos em ${r.name}`, 'Foram excluídos neste computador. No reWork ainda estão todos lá. Se confirmar, vão para a lixeira do reWork, onde ficam por 30 dias.', b('Trazer de volta', 'hold', { key: r.key, del: false }) + b('Excluir no reWork', 'hold', { key: r.key, del: true }, 'danger'));
    if (r.status === 'missing') note(`Pasta não encontrada: ${r.name}`, `Ela não está mais em <b>${esc(r.dir)}</b>. No reWork nada foi excluído. Se você a moveu, devolva ao lugar.`, b('Baixar de novo', 'repair', { key: r.key }) + b('Parar de sincronizar', 'forget', { key: r.key }));
    if (r.status === 'gone') note(`Sem acesso a ${r.name}`, `A pasta foi excluída no reWork ou você deixou de ter acesso. ${S.onDemand ? 'O que já foi baixado continua' : 'Os arquivos continuam'} neste computador.`, b('Tirar da lista', 'forget', { key: r.key }));
    if (r.status === 'error') note(`Não deu para sincronizar ${r.name}`, 'O app tenta de novo sozinho a cada 30 segundos.');
    for (const i of r.issues) note(`${base(i.file)} não sincronizou`, `${esc(i.text)} <span class="dim">${esc(r.name)}${folderOf(i.file) ? ' / ' + esc(folderOf(i.file)) : ''}</span>`, b('Mostrar na pasta', 'revealItem', { key: r.key, file: i.file }));
  }
  if (S.loose.length) note('Fora das pastas dos clientes', `${S.loose.map(esc).join(', ')}. O que fica solto na pasta reWork não sincroniza. Mova para dentro de um cliente.`, b('Abrir a pasta reWork', 'openHome', {}));
  return out;
}

/* ── Linhas de arquivo ── */
const LABEL = { up: 'Envio concluído', down: 'Download concluído', conflict: 'Cópia em conflito guardada' };
function fileIcon(key, file, dir) {
  if (dir) return `<span class="fi folder">${ic('folder')}</span>`;
  const src = iconCache.get(key + '|' + file);
  return src ? `<img class="fi" src="${src}" alt="">` : `<span class="fi" data-icon="${J({ key, file })}">${ic('file')}</span>`;
}
function rows() {
  // Agora (transferências), o que não sincronizou e o histórico, nessa ordem.
  const out = [];
  for (const r of S.roots) for (const a of r.active) {
    const pct = a.size ? Math.min(100, Math.round(a.done / a.size * 100)) : 0;
    out.push({ key: r.key, file: a.file, root: r.name, size: a.size, text: `${a.dir === 'up' ? 'Enviando' : 'Baixando'} · ${pct}%`, state: `<span class="ring" style="--p:${pct}" title="${pct}%"></span>`, now: true });
  }
  for (const r of S.roots) for (const i of r.issues) out.push({ key: r.key, file: i.file, root: r.name, size: null, text: i.text, state: `<span class="st-ic warn" title="Não sincronizou">${ic('alert')}</span>`, warn: true });
  for (const a of S.activity) out.push({ key: a.key, file: a.file, root: a.root, size: a.size, text: `${LABEL[a.kind] || ''} · ${ago(a.at)}`, state: `<span class="st-ic ${a.kind === 'conflict' ? 'warn' : 'ok'}" title="${LABEL[a.kind] || ''}">${ic(a.kind === 'conflict' ? 'copy' : 'check')}</span>` });
  return out;
}
function row(x, cols) {
  const where = folderOf(x.file) ? `${x.root} / ${folderOf(x.file)}` : x.root;
  return `<div class="frow ${x.warn ? 'warn' : ''}" data-open="${J({ key: x.key, file: x.file, dir: !!x.dir })}" tabindex="0">
    ${fileIcon(x.key, x.file, x.dir)}<span class="t"><span class="nm" title="${esc(where + ' / ' + base(x.file))}">${esc(base(x.file))}</span><small>${esc(x.text ?? where)}</small></span>
    ${cols ? `<span class="sz">${x.dir ? '—' : size(x.size)}</span>` : ''}${x.state ?? '<span></span>'}
    <button class="kebab" data-menu="${J({ key: x.key, file: x.file, dir: !!x.dir })}" aria-label="Mais opções de ${esc(base(x.file))}">${ic('more')}</button></div>`;
}

/* ── Páginas ── */
function home() {
  if (!S.roots.length) return `<section class="card wide">${status()}<div class="empty"><p>Escolha os clientes e pastas que você quer ter neste computador. ${S.onDemand ? 'Tudo aparece na pasta, e cada arquivo só é baixado quando você abrir.' : 'Eles ficam copiados aqui e funcionam sem internet.'}</p><button class="btn main" data-go="choose">Escolher pastas</button></div></section>`;
  const list = rows().slice(0, 12), warn = S.phase === 'attention';
  return `<section class="card">${status()}
    ${warn ? `<button class="callout" data-go="notifications">${ic('alert')}<span>Veja o que precisa de você em Notificações</span>${ic('right')}</button>` : ''}
    <div class="list">${list.length ? list.map(x => row(x, false)).join('') : '<p class="quiet">Quando algo subir ou descer, aparece aqui.</p>'}</div>
    <div class="card-foot"><button class="btn tonal" data-go="activity">Ver tudo</button></div></section>
    <section class="card promo"><div><h2>Ver os arquivos compartilhados com você</h2><p>No reWork, na web, você vê as pastas que compartilharam com você e escolhe quais trazer para este computador.</p>
    <div class="card-foot"><button class="btn" data-do="openWeb">Ver tudo</button><button class="btn ghost" data-go="choose">Escolher pastas</button></div></div><span class="art">${ic('users')}</span></section>`;
}
function activity() {
  const list = rows();
  return `<section class="card fill">${status()}
    <div class="thead"><span>Nome</span><span class="sz">Tamanho do arquivo</span><span class="stc">Status</span><span class="kb"></span></div>
    <div class="list scroll">${list.length ? list.map(x => row(x, true)).join('') : '<p class="quiet">Nada sincronizado ainda neste computador.</p>'}</div></section>`;
}
function notifications() {
  const now = need();
  const old = S.notices.map(n => `<div class="notice ${n.read ? '' : 'new'}"><span class="note-ic">${ic('bell')}</span><div><p><b>${esc(n.title)}</b></p><p>${esc(n.body)}</p></div><small>${ago(n.at)}</small></div>`).join('');
  return `<section class="card fill"><div class="scroll pad">
    <h2 class="h">Precisam de você</h2>${now.length ? now.join('') : '<div class="done">' + ic('check') + '<p>Tudo em dia. O que precisar da sua atenção aparece aqui.</p></div>'}
    ${old ? `<div class="hrow"><h2 class="h">Anteriores</h2><button class="btn sm" data-do="clearNotices">Limpar notificações</button></div>${old}` : ''}</div></section>`;
}
function settings() {
  const roots = S.roots.map(r => `<div class="srow">${ic('folder')}<span class="t"><span>${esc(r.name)}</span><small>${r.role === 'view' ? 'Só ver · ' : ''}${files(r.files)}</small></span><button class="btn sm" data-do="openRoot" data-arg="${J({ key: r.key })}">Abrir</button></div>`).join('');
  return `<section class="card fill"><div class="scroll pad">
    <h2 class="h">Pastas neste computador</h2>
    <div class="group">${roots || '<p class="quiet">Nenhuma pasta escolhida.</p>'}<div class="srow"><span class="t"><small>${S.onDemand ? 'Cada arquivo é baixado quando você abre. Para ter algo sem internet, clique com o botão direito nele e escolha "Tornar disponível offline".' : 'Os arquivos ficam copiados no computador e funcionam sem internet.'}</small></span><button class="btn sm main" data-go="choose">Escolher pastas</button></div></div>
    <h2 class="h">Local da pasta reWork</h2>
    <div class="group"><div class="srow">${ic('folderOpen')}<span class="t"><span title="${esc(S.home)}">${esc(S.home)}</span>${S.roots.length ? '<small>Para trocar de lugar, primeiro desmarque todas as pastas.</small>' : ''}</span><button class="btn sm" data-do="openHome">Abrir</button><button class="btn sm" data-do="home" ${S.roots.length ? 'disabled' : ''}>Trocar</button></div></div>
    <h2 class="h">Sistema</h2>
    <div class="group"><label class="srow"><span class="t"><span>Abrir ao ligar o computador</span><small>O reWork fica ${S.os === 'mac' ? 'na barra de menus' : 'ao lado do relógio'} e sincroniza sem você abrir.</small></span><input type="checkbox" class="switch" data-auto ${S.auto ? 'checked' : ''} ${S.auto === null ? 'disabled' : ''}></label>
    <div class="srow"><span class="t"><span>Sincronização</span><small>${S.phase === 'paused' ? 'Pausada.' : 'Ligada.'} Pausar não apaga nada, só espera.</small></span><button class="btn sm" data-do="pause" data-arg="${J({ on: S.phase !== 'paused' })}">${S.phase === 'paused' ? 'Continuar' : 'Pausar'}</button></div></div>
    <h2 class="h">Conta</h2>
    <div class="group"><div class="srow"><span class="avatar">${face()}</span><span class="t"><span>${esc(S.user?.name || '')}</span><small>${esc(S.server)}</small></span><button class="btn sm" data-do="openWeb">Abrir o reWork</button><button class="btn sm" data-do="signOut">Desconectar</button></div></div>
    <p class="ver">reWork para ${S.os === 'mac' ? 'Mac' : 'Windows'} ${esc(S.version)} · ${S.update ? `<button class="link" data-do="update">${S.update.ready ? `Reiniciar para atualizar (${esc(S.update.version)})` : `Baixar a versão ${esc(S.update.version)}`}</button> · ` : ''}<button class="link" data-do="openLog">Registro do app</button></p>
  </div></section>`;
}
const initials = () => (S.user?.name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
// Foto de perfil do reWork quando houver; senão, as iniciais.
const face = () => S.photo ? `<img src="${esc(S.photo)}" alt="">` : esc(initials());

/* ── Escolher ── */
async function openChoose() {
  page = 'choose'; ui = { choices: null, on: new Map(), open: new Map() }; draw(true);
  try {
    ui.choices = await call('choices');
    for (const r of S.roots) ui.on.set(r.key, null); // o que já sincroniza
    for (const o of ui.choices) for (const r of o.roots) if (r.on) ui.on.set(`${o.id} ${r.area}`, { org: o.id, area: r.area, name: r.name });
    for (const r of S.roots) if (r.name.includes(' / ')) { const o = ui.choices.find(x => x.id === r.org), c = o?.roots.find(x => x.name === r.name.split(' / ')[0]); if (c) await expand(o, c); }
  } catch (e) { ui.error = e.message; }
  draw(true);
}
async function expand(o, r) {
  const k = `${o.id} ${r.area}`;
  if (ui.open.has(k)) { ui.open.delete(k); return; }
  const list = await call('folders', { org: o.id, area: r.area }); ui.open.set(k, list);
  for (const f of list) if (f.on && ui.on.has(`${o.id} ${f.area}`)) ui.on.set(`${o.id} ${f.area}`, { org: o.id, area: f.area, name: f.name, parent: { area: r.area, name: r.name } });
}
function choose() {
  let body = ui.error ? `<div class="note"><span class="note-ic">${ic('alert')}</span><div><p class="err">${esc(ui.error)}</p></div></div>` : '';
  if (!ui.choices) body += ui.error ? '' : '<p class="quiet">Carregando</p>';
  else {
    const qq = (ui.cq || '').toLowerCase(), total = ui.choices.reduce((n, o) => n + o.roots.length, 0);
    if (total > 8) body += `<div class="cq">${ic('search')}<input type="text" id="cq" placeholder="Buscar cliente ou equipe" aria-label="Buscar cliente ou equipe" value="${esc(ui.cq || '')}"></div>`;
    for (const o of ui.choices) for (const [type, title] of [['client', 'Clientes'], ['team', 'Equipes'], ['shared', 'Compartilhadas comigo']]) {
      const list = o.roots.filter(r => r.type === type && r.name.toLowerCase().includes(qq)); if (!list.length) continue;
      body += `<h2 class="h">${title}${ui.choices.length > 1 ? ` de ${esc(o.name)}` : ''}</h2><div class="group">`;
      for (const r of list) {
        const k = `${o.id} ${r.area}`, kids = ui.open.get(k), on = ui.on.has(k);
        body += `<div class="crow">${type === 'shared' ? '<span class="open"></span>' : `<button class="open ${kids ? 'on' : ''}" data-expand="${esc(k)}" aria-label="Mostrar pastas de ${esc(r.name)}" aria-expanded="${!!kids}">${ic('right')}</button>`}<input type="checkbox" id="${esc(k)}" data-pick="${esc(k)}" ${on ? 'checked' : ''}><label class="t" for="${esc(k)}">${esc(r.name)}</label>${r.role === 'view' ? '<small>só ver</small>' : ''}</div>`;
        if (kids) body += kids.length ? kids.map(f => { const fk = `${o.id} ${f.area}`; return `<label class="crow kid"><input type="checkbox" data-pick="${esc(fk)}" data-in="${esc(k)}" ${on || ui.on.has(fk) ? 'checked' : ''} ${on ? 'disabled' : ''}><span class="t">${esc(f.name)}</span></label>`; }).join('') : '<div class="crow kid"><small>Sem pastas</small></div>';
      }
      body += '</div>';
    }
    if (!total) body += '<p class="quiet">O reWork Arquivos ainda não está ligado para a sua organização, ou você não tem pastas.</p>';
  }
  return `<section class="card fill"><div class="st"><h1>Escolher pastas</h1></div><p class="st-sub">${S.onDemand ? `O que você marcar aparece em ${esc(S.home)}, sem ocupar espaço até você abrir.` : `O que você marcar fica copiado neste computador, em ${esc(S.home)}.`}</p>
    <div class="scroll" id="list">${body}</div>
    <div class="card-foot end">${S.roots.length ? '' : '<button class="btn ghost" data-do="home">Trocar lugar</button><span class="grow"></span>'}<button class="btn" data-go="back">Cancelar</button><button class="btn main" data-do="savePicks" ${ui.choices && !ui.busy ? '' : 'disabled'}>${ui.busy ? 'Salvando' : 'Salvar'}</button></div></section>`;
}
function pick(k, inside, on) {
  const [org, area] = k.split(' '), o = ui.choices.find(x => x.id === org);
  if (inside) { const r = o.roots.find(x => `${org} ${x.area}` === inside), f = ui.open.get(inside).find(x => x.area === area); if (on) ui.on.set(k, { org, area, name: f.name, parent: { area: r.area, name: r.name } }); else ui.on.delete(k); } else {
    const r = o.roots.find(x => x.area === area);
    if (!on) ui.on.delete(k); else { ui.on.set(k, { org, area, name: r.name }); for (const f of ui.open.get(k) || []) ui.on.delete(`${org} ${f.area}`); for (const s of S.roots) if (s.org === org && s.name.startsWith(r.name + ' / ')) ui.on.delete(s.key); }
  }
}
async function savePicks() {
  const picks = [...ui.on].map(([k, p]) => p || { org: k.split(' ')[0], area: k.split(' ')[1], name: S.roots.find(r => r.key === k)?.name });
  const removed = S.roots.filter(r => !ui.on.has(r.key)).length;
  ui.busy = true; draw(true);
  try { const r = await call('choose', { picks, removed }); if (!r.canceled) { page = 'home'; ui = {}; S = await call('state'); } } catch (e) { ui.error = e.message; }
  ui.busy = false; draw(true);
}

/* ── Busca ── */
let searchTimer = null;
function searchPage() {
  const list = found || [];
  return `<section class="card fill"><div class="st"><h1>Resultados para “${esc(q)}”</h1></div><p class="st-sub">Nos arquivos que estão neste computador.</p>
    ${list.length ? `<div class="thead"><span>Nome</span><span class="sz">Tamanho do arquivo</span><span class="stc"></span><span class="kb"></span></div>` : ''}
    <div class="list scroll">${found === null ? '' : list.length ? list.map(x => row({ ...x, text: x.root + (folderOf(x.file) ? ' / ' + folderOf(x.file) : '') }, true)).join('') : '<p class="quiet">Nenhum arquivo com esse nome nas pastas deste computador.</p>'}</div></section>`;
}
function doSearch() { clearTimeout(searchTimer); searchTimer = setTimeout(async () => { const mine = q; const r = q ? await call('search', { q }).catch(() => []) : null; if (mine === q) { found = r; draw(true); } }, 150); }

/* ── Moldura ── */
const NAV = [['home', 'home', 'Início'], ['activity', 'sync', 'Atividade de sincronização'], ['notifications', 'bell', 'Notificações']];
// Versão nova: no Windows já baixada (só reiniciar); no Mac, botão de baixar.
function update() {
  const u = S.update; if (!u || (S.os !== 'mac' && !u.ready)) return '';
  return `<div class="upd"><p><b>Nova versão ${esc(u.version)}</b></p><p>${u.ready ? 'Já está baixada. Reinicie o app para usar.' : 'Baixe e instale por cima desta.'}</p><button class="btn sm main" data-do="update">${ic(u.ready ? 'sync' : 'download')}<span>${u.ready ? 'Reiniciar agora' : 'Baixar'}</span></button></div>`;
}
function shell(content) {
  const badge = need().length + S.unread, at = q ? '' : page;
  return `<aside class="side"><div class="drag brand">${LOGO}</div><div class="side-body">
    <button class="btn main big" data-do="openHome">${ic('folderOpen')}<span>Abrir a pasta reWork</span></button>
    <nav>${NAV.map(([p, i, t]) => `<button class="nav ${at === p ? 'on' : ''}" data-go="${p}" ${at === p ? 'aria-current="page"' : ''}>${ic(i)}<span>${t}</span>${p === 'notifications' && badge ? `<b class="badge">${badge}</b>` : ''}</button>`).join('')}</nav>${update()}</div></aside>
  <div class="mainc"><header class="top drag">
    <div class="search">${ic('search')}<input type="text" id="q" placeholder="Pesquisar nos seus arquivos" aria-label="Pesquisar nos seus arquivos" value="${esc(q)}" spellcheck="false">${q ? `<button class="icon sm" data-do="clearSearch" aria-label="Limpar a busca">${ic('x')}</button>` : ''}</div>
    <button class="icon" data-do="pause" data-arg="${J({ on: S.phase !== 'paused' })}" title="${S.phase === 'paused' ? 'Continuar a sincronizar' : 'Pausar a sincronização'}" aria-label="${S.phase === 'paused' ? 'Continuar a sincronizar' : 'Pausar a sincronização'}">${ic(S.phase === 'paused' ? 'play' : 'pause')}</button>
    <button class="icon ${page === 'settings' && !q ? 'on' : ''}" data-go="settings" title="Preferências" aria-label="Preferências">${ic('gear')}</button>
    <button class="avatar" data-go="settings" title="${esc(S.user?.name || '')}" aria-label="Conta: ${esc(S.user?.name || '')}">${face()}</button></header>
    <div class="layer"><main class="page ${q ? 'results' : page}">${ui.error && page !== 'choose' ? `<div class="note"><span class="note-ic">${ic('alert')}</span><div><p class="err">${esc(ui.error)}</p></div></div>` : ''}${content}</main></div></div>`;
}

/* ── Desenho ── */
let last = '';
function draw(force) {
  if (!S) return;
  document.body.classList.toggle('mac', S.os === 'mac');
  if (S.phase === 'signedout') page = 'home';
  // Escolha e conexão: o estado que chega sozinho não redesenha por cima do que a pessoa faz.
  if (!force && ((S.phase === 'signedout' && last.includes('class="hello"')) || page === 'choose')) return;
  const html = S.phase === 'signedout' ? hello() : shell(q ? searchPage() : page === 'choose' ? choose() : page === 'activity' ? activity() : page === 'notifications' ? notifications() : page === 'settings' ? settings() : home());
  if (html === last) return; last = html;
  const sc = document.querySelector('.scroll'), top = sc?.scrollTop || 0, at = document.activeElement, id = at && (at.id || null), sel = at && (at.id === 'q' || at.id === 'cq') ? at.selectionStart : null;
  $app.innerHTML = html;
  const sc2 = document.querySelector('.scroll'); if (sc2) sc2.scrollTop = top;
  const back = (id && document.getElementById(id)) || document.querySelector('[autofocus]'); back?.focus();
  if (sel !== null && back && (back.id === 'q' || back.id === 'cq')) back.setSelectionRange(sel, sel);
  loadIcons();
}
async function loadIcons() {
  const want = [...document.querySelectorAll('[data-icon]')].map(e => JSON.parse(e.dataset.icon)).filter(x => !iconCache.has(x.key + '|' + x.file));
  if (!want.length) return;
  for (const x of want) iconCache.set(x.key + '|' + x.file, ''); // pedido uma vez só
  const got = await call('icons', { list: want }).catch(() => ({}));
  let any = false;
  for (const [k, v] of Object.entries(got)) if (v) { iconCache.set(k, v); any = true; }
  if (any) draw(true);
}
function go(p) {
  if (p === 'choose') return openChoose();
  if (p === 'back') p = 'home';
  q = ''; found = null; page = p; ui = {};
  if (p === 'notifications') call('markRead').catch(() => {});
  draw(true);
  document.querySelector('.page')?.focus?.();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) { const r = e.target.closest('[data-open]'); if (r && e.detail >= 2) open(JSON.parse(r.dataset.open)); return; }
  if (b.disabled) return;
  if (b.dataset.go) return go(b.dataset.go);
  if (b.dataset.menu) return call('menu', JSON.parse(b.dataset.menu)).catch(() => {});
  if (b.dataset.expand) { const [org, area] = b.dataset.expand.split(' '), o = ui.choices.find(x => x.id === org); try { await expand(o, o.roots.find(r => r.area === area)); } catch (x) { ui.error = x.message; } return draw(true); }
  const act = b.dataset.do; if (!act) return;
  if (act === 'savePicks') return savePicks();
  if (act === 'clearSearch') { q = ''; found = null; draw(true); document.getElementById('q')?.focus(); return; }
  if (act === 'cancel') { ui = { server: ui.server }; await run('cancel'); return draw(true); }
  ui.error = null; await run(act, b.dataset.arg ? JSON.parse(b.dataset.arg) : {});
  if (act === 'home') { S = await call('state'); draw(true); }
});
const open = (x) => call(x.dir ? 'openFile' : 'openFile', x).catch(() => {});
document.addEventListener('contextmenu', (e) => { const r = e.target.closest('[data-open]'); if (!r) return; e.preventDefault(); call('menu', JSON.parse(r.dataset.open)).catch(() => {}); });
document.addEventListener('keydown', (e) => {
  const r = e.target.closest?.('[data-open]');
  if (r && e.target === r && e.key === 'Enter') { e.preventDefault(); open(JSON.parse(r.dataset.open)); }
  if (r && e.target === r && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); (e.key === 'ArrowDown' ? r.nextElementSibling : r.previousElementSibling)?.focus(); }
  if (e.target.id === 'q' && e.key === 'Escape') { q = ''; found = null; draw(true); }
  if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') || (e.key === '/' && !/input/i.test(e.target.tagName))) { const i = document.getElementById('q'); if (i) { e.preventDefault(); i.focus(); i.select(); } }
});
document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.dataset.pick) { pick(t.dataset.pick, t.dataset.in, t.checked); draw(true); }
  if (t.hasAttribute('data-auto')) { await run('autostart', { on: t.checked }); S = await call('state'); draw(true); }
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'cq') { ui.cq = e.target.value; draw(true); }
  if (e.target.id === 'q') { q = e.target.value.trim() ? e.target.value : ''; if (!q) found = null; else if (page === 'choose') page = 'home'; doSearch(); draw(true); }
});
document.addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  if (f.dataset.form === 'connect') return connect(f.server.value);
  try { await call('code', { code: f.code.value }); await entered(); } catch (x) { ui.error = x.message; draw(true); }
});
window.rw.onState((s) => { S = s; if (page === 'notifications' && s.unread) call('markRead').catch(() => {}); draw(); });
window.rw.onGo((p) => { if (S && S.phase !== 'signedout') go(p); });
setInterval(() => draw(), 30000);
call('state').then(s => { S = s; draw(true); });
