/* Pasta do reWork Arquivos aberta por link (/shared/<código>): sem login, só
   ver e baixar. Servidor: files-tree.js (Link público). A pasta em que a pessoa
   está vai no endereço (#<id>), para o botão voltar do navegador funcionar.
   esc, LOCALE e paintIcons são usados também pelo reprodutor (player.js). */
const LOCALE = (window.I18N && window.I18N.locale) || 'pt-BR';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const paintIcons = (root) => window.lucide && lucide.createIcons(root ? { root } : undefined);
const api = '/api/share/' + encodeURIComponent(location.pathname.split('/')[2] || '');
const set = (s) => new Set(s.split(' '));
const IMAGES = set('jpg jpeg png webp'), AUDIO = set('mp3 wav ogg m4a'), VIDEOS = set('mp4 m4v mov webm mkv avi wmv mpg mpeg mts m2ts ts flv ogv 3gp');
const PLAYS = set('mp4 m4v mov webm mkv'), SHEETS = set('xls xlsx xlsm ods csv tsv'), SLIDES = set('ppt pptx pptm potx ppsx odp');
const TEXTS = set('doc docx docm dotx odt rtf txt md markdown log json xml yml yaml html htm css js mjs tsx jsx py php sql sh ini srt vtt');
const extOf = (n) => (/\.([a-z0-9]{1,10})$/i.exec(n.name) || [])[1]?.toLowerCase() || '';
const url = (n, what, extra = '') => `${api}/nodes/${n.id}/${what}?v=${n.version}${extra}`;
let items = [], seq = 0, back = null;

const size = (n) => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${n.toLocaleString(LOCALE, { maximumFractionDigits: n < 10 ? 1 : 0 })} ${u[i]}`; };
const count = (n, one, many) => `${n.toLocaleString(LOCALE)} ${n === 1 ? one : many}`;
function look(ext) {
  if (IMAGES.has(ext) || ext === 'gif' || ext === 'svg') return ['image', 'image'];
  if (VIDEOS.has(ext)) return ['video', 'video'];
  if (AUDIO.has(ext)) return ['audio', 'music'];
  if (ext === 'pdf') return ['pdf', 'file-text'];
  if (SHEETS.has(ext)) return ['xls', 'sheet'];
  if (SLIDES.has(ext)) return ['ppt', 'presentation'];
  if (TEXTS.has(ext)) return ['doc', 'file-text'];
  if (/^(zip|rar|7z|tar|gz)$/.test(ext)) return ['archive', 'file-archive'];
  if (/^(ai|eps|psd|indd|fig|sketch|cdr|xd)$/.test(ext)) return ['design', 'pen-tool'];
  return ['other', 'file'];
}
/* Vídeo e documento levam alguns segundos na 1ª vez: tenta de novo, cada vez mais devagar. */
function thumbRetry(img) {
  const n = Number(img.dataset.try || 0) + 1;
  if (!img.dataset.slow || n > 6) return img.remove();
  img.dataset.try = n; img.hidden = true;
  setTimeout(() => { if (img.isConnected) img.src = img.src.replace(/&t=\d+$/, '') + '&t=' + n; }, 1500 * 2 ** (n - 1));
}
function fileTile(n) {
  const ext = extOf(n), [tone, icon] = look(ext), video = VIDEOS.has(ext), page = ['pdf', 'xls', 'ppt', 'doc'].includes(tone);
  const img = n.size && (IMAGES.has(ext) || video || page) ? `<img src="${url(n, 'thumb', '&w=480')}" alt="" loading="lazy" ${video || page ? 'data-slow="1" ' : ''}onload="this.hidden=false" onerror="thumbRetry(this)">` : '';
  return `<div class="fl-tile fl-file"><span class="fl-thumb att-gal-thumb-icon ft-${tone}${page ? ' fl-page' : ''}"><i data-lucide="${icon}"></i>${img}${img && video ? '<span class="fl-play"><i data-lucide="play"></i></span>' : ''}</span>
    <div class="fl-foot"><span class="fl-txt"><a class="fl-name fl-open" translate="no" title="${esc(n.name)}" href="${url(n, 'content')}" target="_blank" rel="noopener" onclick="openFile(event,'${n.id}')">${esc(n.name)}</a><span class="fl-meta">${size(n.size)}</span></span>
    <a class="icon-btn fl-pub-dl" href="${url(n, 'content', '&dl=1')}" download title="Baixar" aria-label="Baixar"><i data-lucide="download" class="ic-sm"></i></a></div></div>`;
}
const section = (title, body) => `<div class="us-section"><div class="us-section-head"><span class="us-section-title">${title}</span></div>${body}</div>`;
const message = (title, sub) => `<div class="empty-state"><div class="empty-state-title">${title}</div><div class="empty-state-sub">${sub}</div></div>`;

async function load() {
  const folder = location.hash.slice(1), my = ++seq;
  closeView();
  if (!$('sh-list').children.length) $('sh-list').innerHTML = `<div class="fl-grid">${'<div class="fl-tile fl-skel"></div>'.repeat(6)}</div>`;
  const r = await fetch(api + (folder ? '?folder=' + encodeURIComponent(folder) : '')).catch(() => null);
  const d = r && await r.json().catch(() => null);
  if (my !== seq) return;
  if (!r || !r.ok || !d) {
    $('sh-head').hidden = true;
    if (r && r.status === 404 && folder && d?.code === 'gone' && (await fetch(api)).ok) { history.replaceState(null, '', location.pathname); return load(); } // a pasta de dentro saiu, a de fora não
    $('sh-list').innerHTML = r && r.status === 404 ? message('Este link não funciona mais', 'Ele foi desligado ou venceu. Peça um novo a quem enviou.') : message('Não foi possível abrir a pasta', 'Confira sua internet e recarregue a página.');
    return;
  }
  const here = d.path[d.path.length - 1], byName = (a, b) => a.name.localeCompare(b.name, LOCALE, { numeric: true, sensitivity: 'base' });
  items = d.items.sort(byName);
  const dirs = items.filter(n => n.kind === 'folder'), files = items.filter(n => n.kind === 'file');
  document.title = here.name;
  $('sh-head').hidden = false;
  $('sh-title').textContent = here.name;
  $('sh-sub').textContent = [dirs.length && count(dirs.length, 'pasta', 'pastas'), files.length && count(files.length, 'arquivo', 'arquivos')].filter(Boolean).join(' · ') || 'Vazia';
  $('sh-zip').href = `${api}/nodes/${here.id}/zip`;
  $('sh-zip').hidden = !items.length;
  $('sh-crumbs').hidden = d.path.length < 2;
  $('sh-crumbs').innerHTML = d.path.slice(0, -1).map((p, i) => `<a href="#${i ? p.id : ''}" translate="no">${esc(p.name)}</a>`).join('<i data-lucide="chevron-right" class="ic-xs"></i>');
  $('sh-list').innerHTML = !items.length ? message('Esta pasta está vazia', 'Quando alguém enviar arquivos, eles aparecem aqui.')
    : (dirs.length ? section('Pastas', `<div class="fl-grid fl-grid-areas">${dirs.map(n => `<a class="fl-tile fl-folder" href="#${n.id}"><span class="fl-ic fl-ic-folder"><i data-lucide="folder"></i></span><span class="fl-txt"><span class="fl-name" translate="no">${esc(n.name)}</span><span class="fl-meta">${n.children ? count(n.children, 'item', 'itens') : 'Vazia'}</span></span></a>`).join('')}</div>`) : '')
    + (files.length ? section('Arquivos', `<div class="fl-grid">${files.map(fileTile).join('')}</div>`) : '');
  paintIcons();
  window.scrollTo(0, 0);
}

/* Imagem, vídeo e áudio abrem aqui; PDF abre no navegador; o resto baixa. */
function openFile(ev, id) {
  if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
  const n = items.find(x => x.id === id), ext = n && extOf(n);
  if (!n || ext === 'pdf') return;
  ev.preventDefault();
  const dl = url(n, 'content', '&dl=1'), image = IMAGES.has(ext) || ext === 'gif';
  if (!image && !PLAYS.has(ext) && !AUDIO.has(ext)) { location.href = dl; return; }
  back = document.activeElement;
  const el = $('sh-view');
  el.innerHTML = `<div class="att-preview-head"><span class="att-preview-name" translate="no">${esc(n.name)}</span>
    <a class="detail-icon-btn" href="${dl}" download title="Baixar" aria-label="Baixar"><i data-lucide="download" class="ic-sm"></i></a>
    <button type="button" class="detail-icon-btn" onclick="closeView()" title="Fechar" aria-label="Fechar"><i data-lucide="x" class="ic-sm"></i></button></div>
    <div class="att-preview-body${PLAYS.has(ext) ? ' att-preview-player' : ''}"></div>`;
  const box = el.querySelector('.att-preview-body');
  el.classList.add('open');
  if (image) box.innerHTML = `<img class="att-preview-image" src="${ext !== 'gif' && n.size <= 80 * 1048576 ? url(n, 'thumb', '&w=2048') : url(n, 'content')}" alt="${esc(n.name)}">`;
  else if (AUDIO.has(ext)) box.innerHTML = `<audio class="att-preview-audio" src="${url(n, 'content')}" controls autoplay></audio>`;
  else rwPlayer(box, url(n, 'content'), { poster: url(n, 'thumb', '&w=2048'), story: url(n, 'story'), onError: () => {
    box.innerHTML = `<div class="att-preview-unsupported"><i data-lucide="video" class="ic-lg"></i><div class="att-preview-unsupported-title" translate="no">${esc(n.name)}</div>
      <div class="att-preview-unsupported-sub">O navegador não consegue tocar este formato de vídeo. Baixe para assistir no seu computador.</div>
      <a class="btn btn-primary" href="${dl}" download><i data-lucide="download" class="ic-sm"></i> Baixar arquivo</a></div>`;
    paintIcons(box);
  } });
  paintIcons(el);
  if (!PLAYS.has(ext)) el.querySelector('button').focus();
}
function closeView() {
  const el = $('sh-view');
  if (!el.classList.contains('open')) return;
  el.classList.remove('open');
  el.innerHTML = '';
  back?.focus?.();
}
$('sh-view').addEventListener('click', ev => { if (!ev.target.closest('.att-preview-head, .rwp, img, audio, .att-preview-unsupported')) closeView(); });
document.addEventListener('keydown', ev => { if (ev.key === 'Escape') closeView(); });
window.addEventListener('hashchange', load);
load();
