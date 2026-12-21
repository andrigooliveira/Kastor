const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const P = {
  check: '<path d="M20 6 9 17l-5-5"/>', sync: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>', pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>', play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  off: '<path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>', up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>', down: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>', right: '<path d="m9 18 6-6-6-6"/>', web: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>', out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'
};
const ic = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${P[n]}</svg>`;
const size = (b) => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return `${b.toLocaleString('pt-BR', { maximumFractionDigits: i > 2 && b < 100 ? 1 : 0 })} ${u[i]}`; };
const ago = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? 'agora' : m < 60 ? `há ${m} min` : m < 1440 ? `há ${Math.floor(m / 60)} h` : new Date(t).toLocaleDateString('pt-BR'); };
const files = (n) => (n === 1 ? '1 arquivo' : `${n.toLocaleString('pt-BR')} arquivos`);
const base = (f) => f.split(/[\\/]/).pop();

let S = null, page = null, ui = {};
async function call(name, arg) { const r = await window.rw.do(name, arg); if (r.error) throw new Error(r.error); return r.ok; }
const run = (name, arg) => call(name, arg).catch(e => { ui.error = e.message; draw(true); });

/* ── Conectar ── */
function hello() {
  const step = ui.step || 'start', logo = '<img src="../assets/app.png" alt="">', err = ui.error ? `<p class="err" role="alert">${esc(ui.error)}</p>` : '';
  if (step === 'wait') return `<div class="hello">${logo}<h1>Confirme no navegador</h1><p>Abrimos uma página do reWork. Entre na sua conta, se precisar, e permita este computador.</p><button class="btn" data-do="cancel">Cancelar</button></div>`;
  if (step === 'code') return `<form class="hello" data-form="code">${logo}<h1>Código de acesso</h1><p>Digite o código do seu app autenticador.</p><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" aria-label="Código" autofocus>${err}<button class="btn main">Entrar</button><button type="button" class="btn" data-do="cancel">Cancelar</button></form>`;
  return `<form class="hello" data-form="connect">${logo}<h1>Seus arquivos do reWork no computador</h1><p>Escolha os clientes e trabalhe direto na pasta. O que mudar aqui aparece no reWork, e o que mudar lá aparece aqui.</p>
    <label class="f">Endereço do reWork<input type="text" name="server" placeholder="rework.suaempresa.com.br" value="${esc(ui.server ?? S.server)}" spellcheck="false" autofocus></label>${err}<button class="btn main">Conectar</button></form>`;
}
async function connect(server) {
  Object.assign(ui, { step: 'wait', error: null, server }); draw(true);
  try { const r = await call('connect', { server }); if (r.canceled) return; if (r.twoFactor) ui.step = 'code'; else { ui = {}; S = await call('state'); S.roots.length ? draw(true) : openChoose(); return; } } catch (e) { ui.step = 'start'; ui.error = e.message; }
  draw(true);
}

/* ── Situação ── */
const TITLE = { ok: 'Tudo sincronizado', syncing: 'Sincronizando', attention: 'Precisa de você', paused: 'Pausado', offline: 'Sem conexão', empty: 'Nenhuma pasta escolhida' };
const MARK = { ok: 'check', syncing: 'sync', attention: 'alert', paused: 'pause', offline: 'off', empty: 'folder' };
function notes() {
  const out = [];
  const note = (title, text, btns = '') => out.push(`<div class="note"><p><b>${esc(title)}</b></p><p>${text}</p>${btns ? `<div>${btns}</div>` : ''}</div>`);
  const b = (label, act, arg, cls = '') => `<button class="btn sm ${cls}" data-do="${act}" data-arg='${esc(JSON.stringify(arg))}'>${label}</button>`;
  for (const r of S.roots) {
    if (r.hold) note(`${files(r.hold.count)} excluídos em ${r.name}`, 'Foram excluídos neste computador. No reWork ainda estão todos lá. Se confirmar, vão para a lixeira do reWork, onde ficam por 30 dias.', b('Trazer de volta', 'hold', { key: r.key, del: false }) + b('Excluir no reWork', 'hold', { key: r.key, del: true }, 'danger'));
    if (r.status === 'missing') note(`Pasta não encontrada: ${r.name}`, `Ela não está mais em <b>${esc(r.dir)}</b>. No reWork nada foi excluído. Se você a moveu, devolva ao lugar.`, b('Baixar de novo', 'repair', { key: r.key }) + b('Parar de sincronizar', 'forget', { key: r.key }));
    if (r.status === 'gone') note(`Sem acesso a ${r.name}`, 'A pasta foi excluída no reWork ou você deixou de ter acesso. Os arquivos continuam neste computador.', b('Tirar da lista', 'forget', { key: r.key }));
    if (r.status === 'error') note(`Não deu para sincronizar ${r.name}`, 'O app tenta de novo sozinho a cada 30 segundos.');
  }
  if (S.loose.length) note('Fora das pastas dos clientes', `${S.loose.map(esc).join(', ')}. O que fica solto na pasta reWork não sincroniza. Mova para dentro de um cliente.`);
  return out.join('');
}
function home() {
  const s = S, act = s.roots.flatMap(r => r.active.map(a => ({ ...a, root: r.name }))), issues = s.roots.flatMap(r => r.issues.map(i => ({ ...i, key: r.key, root: r.name })));
  const sub = s.phase === 'syncing' ? (s.left.files ? `Falta${s.left.files === 1 ? '' : 'm'} ${files(s.left.files)}, ${size(s.left.bytes)}` : 'Conferindo as pastas') : s.phase === 'offline' ? 'Você pode continuar trabalhando. Sincroniza quando voltar.' : s.phase === 'paused' ? 'Nada sobe nem desce até você continuar.' : `${s.user?.name || ''}`;
  const head = `<header><span class="mark ${s.phase}">${ic(MARK[s.phase])}</span><div><h1>${TITLE[s.phase]}</h1><p>${esc(sub)}</p></div>
    <button class="icon" data-do="pause" data-arg='{"on":${s.phase !== 'paused'}}' title="${s.phase === 'paused' ? 'Continuar' : 'Pausar'}" aria-label="${s.phase === 'paused' ? 'Continuar' : 'Pausar'}">${ic(s.phase === 'paused' ? 'play' : 'pause')}</button>
    <button class="icon" data-do="openWeb" title="Abrir no navegador" aria-label="Abrir no navegador">${ic('web')}</button><button class="icon" data-do="signOut" title="Desconectar" aria-label="Desconectar">${ic('out')}</button></header>`;
  let body = ui.error ? `<div class="note"><p class="err">${esc(ui.error)}</p></div>` : '';
  if (!s.roots.length) body += `<div class="empty"><p>Escolha os clientes que você quer ter neste computador.</p><button class="btn main" data-go="choose">Escolher pastas</button></div>`;
  else {
    body += notes();
    if (act.length) body += `<div class="sec">Agora</div>` + act.map(a => `<div class="row">${ic(a.dir)}<span class="t"><span>${esc(base(a.file))}</span><span class="bar"><i style="transform:scaleX(${a.size ? Math.min(1, a.done / a.size) : 1})"></i></span></span><span class="num">${size(a.size)}</span></div>`).join('');
    if (issues.length) body += `<div class="sec">Não sincronizaram</div>` + issues.slice(0, 50).map(i => `<button class="row" data-do="revealFile" data-arg='${esc(JSON.stringify({ key: i.key, file: i.file }))}'>${ic('alert')}<span class="t"><span title="${esc(i.file)}">${esc(base(i.file))}</span><small style="white-space:normal">${esc(i.text)}</small></span></button>`).join('');
    body += `<div class="sec">Neste computador</div>` + s.roots.map(r => `<button class="row" data-do="openRoot" data-arg='${esc(JSON.stringify({ key: r.key }))}'>${ic('folder')}<span class="t"><span>${esc(r.name)}</span></span><span class="num">${r.role === 'view' ? 'só ver · ' : ''}${files(r.files)}</span></button>`).join('');
    if (s.activity.length) body += `<div class="sec">Últimas mudanças</div>` + s.activity.map(a => `<button class="row" data-do="reveal" data-arg='{"i":${a.i}}'>${ic(a.kind === 'conflict' ? 'copy' : a.kind)}<span class="t"><span title="${esc(a.file)}">${esc(base(a.file))}</span><small>${esc(a.root)}${a.kind === 'conflict' ? ' · cópia em conflito' : ''}</small></span><span class="num">${ago(a.at)}</span></button>`).join('');
  }
  return `${head}<div class="scroll">${body}</div><footer><button class="btn main" data-do="openHome">Abrir a pasta</button><button class="btn" data-go="choose">Escolher pastas</button></footer>`;
}

/* ── Escolher ── */
async function openChoose() {
  page = 'choose'; ui = { choices: null, on: new Map(), open: new Map() }; draw(true);
  try {
    ui.choices = await call('choices');
    for (const r of S.roots) ui.on.set(r.key, null); // o que já sincroniza
    for (const o of ui.choices) for (const r of o.roots) if (r.on) ui.on.set(`${o.id} ${r.area}`, { org: o.id, area: r.area, name: r.name });
    // Pastas avulsas já escolhidas: abre o cliente delas, para aparecerem marcadas.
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
  const head = `<header><div><h1>Escolher pastas</h1><p>Elas ficam copiadas neste computador.</p></div></header>`;
  let body = ui.error ? `<div class="note"><p class="err">${esc(ui.error)}</p></div>` : '';
  if (!ui.choices) body += ui.error ? '' : '<div class="empty"><p>Carregando</p></div>';
  else {
    const q = (ui.q || '').toLowerCase(), total = ui.choices.reduce((n, o) => n + o.roots.length, 0);
    if (total > 8) body += `<div class="pad"><input type="text" id="q" placeholder="Buscar" aria-label="Buscar" value="${esc(ui.q || '')}"></div>`;
    for (const o of ui.choices) for (const [type, title] of [['client', 'Clientes'], ['team', 'Equipes'], ['shared', 'Compartilhadas comigo']]) {
      const list = o.roots.filter(r => r.type === type && r.name.toLowerCase().includes(q)); if (!list.length) continue;
      body += `<div class="sec">${title}${ui.choices.length > 1 ? ` de ${esc(o.name)}` : ''}</div>`;
      for (const r of list) {
        const k = `${o.id} ${r.area}`, kids = ui.open.get(k), on = ui.on.has(k);
        body += `<div class="row">${type === 'shared' ? '<span class="open"></span>' : `<button class="open ${kids ? 'on' : ''}" data-open="${esc(k)}" aria-label="Mostrar pastas de ${esc(r.name)}" aria-expanded="${!!kids}">${ic('right')}</button>`}<input type="checkbox" id="${esc(k)}" data-pick="${esc(k)}" ${on ? 'checked' : ''}><label class="t" for="${esc(k)}"><span>${esc(r.name)}</span></label>${r.role === 'view' ? '<span class="num">só ver</span>' : ''}</div>`;
        if (kids) body += kids.length ? kids.map(f => { const fk = `${o.id} ${f.area}`; return `<label class="row kid"><input type="checkbox" data-pick="${esc(fk)}" data-in="${esc(k)}" ${on || ui.on.has(fk) ? 'checked' : ''} ${on ? 'disabled' : ''}><span class="t"><span>${esc(f.name)}</span></span></label>`; }).join('') : '<div class="row kid"><small>Sem pastas</small></div>';
      }
    }
    if (!total) body += '<div class="empty"><p>O reWork Arquivos ainda não está ligado para a sua organização, ou você não tem pastas.</p></div>';
  }
  const place = S.roots.length ? '' : `<button class="btn sm" data-do="home">Trocar lugar</button>`;
  return `${head}<div class="scroll" id="list">${body}</div><footer><span class="grow" title="${esc(S.home)}">${esc(S.home)}</span>${place}</footer><footer><span class="grow"></span><button class="btn" data-go="home">Cancelar</button><button class="btn yes" data-do="savePicks" ${ui.choices && !ui.busy ? '' : 'disabled'}>${ui.busy ? 'Salvando' : 'Salvar'}</button></footer>`;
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
  try { const r = await call('choose', { picks, removed }); if (!r.canceled) { page = null; ui = {}; S = await call('state'); } } catch (e) { ui.error = e.message; }
  ui.busy = false; draw(true);
}

/* ── Desenho ── */
let last = '';
function draw(force) {
  if (!S) return;
  if (S.phase === 'signedout') page = null;
  if (!force && (S.phase === 'signedout' || page === 'choose') && last) { if (S.phase !== 'signedout' || last.includes('class="hello"')) return; }
  const html = S.phase === 'signedout' ? hello() : page === 'choose' ? choose() : home();
  if (html === last) return; last = html;
  const top = document.querySelector('.scroll')?.scrollTop || 0, at = document.activeElement, id = at && (at.id || (at.dataset?.do && `[data-do="${at.dataset.do}"]`)), sel = at?.id === 'q' ? at.selectionStart : null;
  $app.innerHTML = html;
  const sc = document.querySelector('.scroll'); if (sc) sc.scrollTop = top;
  const back = id && (document.getElementById(id) || (id[0] === '[' && document.querySelector(id))) || document.querySelector('[autofocus]'); back?.focus();
  if (sel !== null && back?.id === 'q') back.setSelectionRange(sel, sel);
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  if (b.dataset.go) { if (b.dataset.go === 'choose') openChoose(); else { page = null; ui = {}; draw(true); } return; }
  if (b.dataset.open) { const [org, area] = b.dataset.open.split(' '), o = ui.choices.find(x => x.id === org); try { await expand(o, o.roots.find(r => r.area === area)); } catch (x) { ui.error = x.message; } return draw(true); }
  const act = b.dataset.do; if (!act) return;
  if (act === 'savePicks') return savePicks();
  if (act === 'cancel') { ui = { server: ui.server }; await run('cancel'); return draw(true); }
  ui.error = null; await run(act, b.dataset.arg ? JSON.parse(b.dataset.arg) : {});
  if (act === 'home') { S = await call('state'); draw(true); }
});
document.addEventListener('change', (e) => { const t = e.target; if (t.dataset.pick) { pick(t.dataset.pick, t.dataset.in, t.checked); draw(true); } });
document.addEventListener('input', (e) => { if (e.target.id === 'q') { ui.q = e.target.value; draw(true); } });
document.addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  if (f.dataset.form === 'connect') return connect(f.server.value);
  try { await call('code', { code: f.code.value }); ui = {}; S = await call('state'); S.roots.length ? draw(true) : openChoose(); } catch (x) { ui.error = x.message; draw(true); }
});
window.rw.onState((s) => { S = s; draw(); });
setInterval(() => draw(), 30000);
call('state').then(s => { S = s; draw(true); });
