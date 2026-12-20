/* ───────────────────────────────────────────────────────────────
   reWork — limpeza do HTML escrito pelas pessoas
   (comentários, descrições e posts da Base de conhecimento)

   Esse HTML entra direto na página (innerHTML), então o que passar daqui
   roda na conta de quem abre. Quem lê o HTML é um parser de verdade
   (sanitize-html/htmlparser2), com lista do que PODE: tag, atributo ou
   endereço fora da lista sai. Não voltar a filtrar com regex: formas como
   <svg/onload=…> ou uma tag sem fechar passavam.
   ─────────────────────────────────────────────────────────────── */
const sanitizeHtml = require('sanitize-html');

const MAX_INPUT = 60 * 1024 * 1024; // bruto: prints colados viram /uploads
const POST_MAX = 1_000_000;

const BASE_TAGS = ['b', 'strong', 'i', 'em', 'u', 's', 'strike', 'p', 'div', 'br', 'ol', 'ul', 'li', 'a', 'span', 'img', 'code', 'pre', 'blockquote'];
const POST_TAGS = [...BASE_TAGS, 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'iframe', 'figure', 'figcaption'];
const BASE_ATTRS = { a: ['href', 'title', 'target', 'rel'], img: ['src', 'alt', 'width'], span: ['class'] };
const POST_ATTRS = {
  ...BASE_ATTRS,
  iframe: ['src', 'title', 'loading', 'allowfullscreen', 'allow'],
  table: ['class'], figure: ['class'],
  th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'],
  h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id']
};
const SCHEMES = ['http', 'https', 'mailto', 'tel'];
const KINDS = {
  comment: { tags: new Set(BASE_TAGS), attrs: BASE_ATTRS },
  post: { tags: new Set(POST_TAGS), attrs: POST_ATTRS }
};

// Sufixos de host permitidos pra <iframe src>.
const IFRAME_HOSTS = [
  'youtube.com', 'youtube-nocookie.com', 'youtu.be',
  'vimeo.com', 'player.vimeo.com',
  'loom.com',
  'docs.google.com', 'drive.google.com', 'sheets.google.com', 'lookerstudio.google.com',
  'notion.so', 'notion.site',
  'miro.com',
  'figma.com',
  'airtable.com',
  'codepen.io', 'codesandbox.io',
  'canva.com',
  'onedrive.live.com', 'sharepoint.com'
];

function escAttr(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&#x2F;/gi, '/').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}
function isAllowedIframeSrc(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return IFRAME_HOSTS.some(sfx => host === sfx || host.endsWith('.' + sfx));
  } catch { return false; }
}
/* URL de embed → URL "humana", pro link de saída quando o serviço bloqueia
   o embed (vídeo ao vivo, incorporação desativada pelo dono). */
function embedToHumanUrl(embedSrc) {
  try {
    const u = new URL(embedSrc);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'youtu.be') {
      const m = u.pathname.match(/^\/embed\/([\w-]+)/);
      if (m) return `https://www.youtube.com/watch?v=${m[1]}`;
    }
    if (host === 'player.vimeo.com') {
      const m = u.pathname.match(/^\/video\/(\d+)/);
      if (m) return `https://vimeo.com/${m[1]}`;
    }
    if (host === 'loom.com') {
      const m = u.pathname.match(/^\/embed\/([\w-]+)/);
      if (m) return `https://www.loom.com/share/${m[1]}`;
    }
    if (host === 'docs.google.com') return embedSrc.replace(/\/preview(\?.*)?$/, '/view$1');
    return embedSrc;
  } catch { return embedSrc; }
}

/* Tira as molduras <figure class="post-embed"> de salvamentos anteriores,
   deixando só o <iframe> (senão acumula <figure><figure>… a cada edição).
   Conta abertura/fechamento porque regex não faz par balanceado. */
function stripEmbedFigures(html) {
  const re = /<figure\b[^>]*class="[^"]*\bpost-embed\b[^"]*"[^>]*>/gi;
  const out = [];
  let last = 0, m;
  while ((m = re.exec(html)) !== null) {
    out.push(html.slice(last, m.index));
    let i = m.index + m[0].length, depth = 1;
    const openRe = /<figure\b/gi, closeRe = /<\/figure>/gi;
    while (depth > 0 && i < html.length) {
      openRe.lastIndex = i; closeRe.lastIndex = i;
      const nextOpen = openRe.exec(html), nextClose = closeRe.exec(html);
      if (!nextClose) break;
      if (nextOpen && nextOpen.index < nextClose.index) { depth++; i = nextOpen.index + nextOpen[0].length; }
      else { depth--; i = nextClose.index + nextClose[0].length; }
    }
    const frame = html.slice(m.index + m[0].length, i).match(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/i);
    out.push(frame ? frame[0] : '');
    last = i;
    re.lastIndex = i;
  }
  out.push(html.slice(last));
  return out.join('');
}
/* <iframe> vira sempre a mesma moldura responsiva com link de saída. */
function embedFrame(rawAttrs) {
  const attr = name => { const m = new RegExp('\\b' + name + '="([^"]*)"', 'i').exec(rawAttrs); return m ? decodeEntities(m[1]) : ''; };
  const src = attr('src');
  if (!isAllowedIframeSrc(src)) return '';
  return `<figure class="post-embed">
    <iframe src="${escAttr(src)}" title="${escAttr(attr('title') || 'Conteúdo incorporado')}" loading="lazy" allowfullscreen allow="autoplay; encrypted-media; picture-in-picture; fullscreen"></iframe>
    <figcaption><a href="${escAttr(embedToHumanUrl(src))}" target="_blank" rel="noopener noreferrer">Abrir no serviço original ↗</a></figcaption>
  </figure>`;
}

// <https://…> e <nome@empresa.com> digitados como texto não são tags.
const keepAutolinks = s => s.replace(/<((?:https?:\/\/|mailto:)[^\s<>"']+|[^\s<>@"'\/=]+@[^\s<>@"'\/=]+)>/gi, '&lt;$1&gt;');
// Sem nada que abra uma tag é texto puro: volta igual (não vira entidade).
const isPlain = s => !/<[a-z!\/?]/i.test(s);

/* saveUpload(dataUri, nome) → { url } | null: grava imagem colada em /uploads. */
module.exports = function createSanitizer({ saveUpload }) {
  function clean(input, kind) {
    const { tags, attrs } = KINDS[kind];
    const out = sanitizeHtml(input, {
      allowedTags: [...tags],
      allowedAttributes: attrs,
      allowedSchemes: SCHEMES,
      allowedSchemesAppliedToAttributes: ['href', 'src'],
      // O conteúdo destas tags some junto (o texto das outras fica).
      nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'object', 'embed', 'xmp'],
      parseStyleAttributes: false,
      transformTags: {
        a: (tagName, a) => {
          const r = { ...a };
          if (r.target !== '_blank') delete r.target;
          if (r.target) r.rel = 'noopener noreferrer';
          else if (!/^(noopener|noreferrer|noopener\s+noreferrer)$/.test(r.rel || '')) delete r.rel;
          return { tagName, attribs: r };
        },
        span: (tagName, a) => ({ tagName, attribs: a.class === 'mention' ? { class: 'mention' } : {} }),
        img: (tagName, a) => {
          let src = String(a.src || '').trim();
          if (/^data:image\//i.test(src)) { const s = saveUpload(src, kind + '-image'); src = s ? s.url : ''; }
          else if (!/^https?:\/\//i.test(src) && !src.startsWith('/uploads/')) src = '';
          const r = { src, alt: a.alt || '' };
          // Largura definida ao redimensionar no editor: só número em px.
          if (/^\d{1,4}$/.test(a.width || '')) r.width = String(Math.min(4000, Math.max(16, Number(a.width))));
          return { tagName, attribs: r };
        }
      },
      exclusiveFilter: f => (f.tag === 'img' && !f.attribs.src) || (f.tag === 'iframe' && !isAllowedIframeSrc(f.attribs.src))
    });
    // Mesma escrita do navegador (innerHTML): <br> e &nbsp;. Sem isso o editor
    // acharia que o texto mudou só de abrir.
    return out.replace(/<(br|hr|img)\b([^<>]*?) ?\/>/g, '<$1$2>').replace(/\u00a0/g, '&nbsp;').trim();
  }

  /* `cap` = tamanho máximo do resultado. Cortar pode partir uma tag no meio,
     então o pedaço cortado é limpo de novo. */
  function sanitizeCommentHtml(input, cap) {
    const raw = String(input == null ? '' : input).slice(0, MAX_INPUT);
    if (isPlain(raw)) return (cap ? raw.slice(0, cap) : raw).trim();
    const html = clean(keepAutolinks(raw), 'comment');
    return cap && html.length > cap ? clean(html.slice(0, cap), 'comment') : html;
  }
  function sanitizePostHtml(input) {
    const raw = String(input == null ? '' : input).slice(0, POST_MAX);
    if (isPlain(raw)) return raw.trim();
    // Depois do clean a escrita é uniforme: aqui o regex é seguro.
    const html = stripEmbedFigures(clean(keepAutolinks(raw), 'post'));
    return html.replace(/<iframe\b([^>]*)>[\s\S]*?<\/iframe>/gi, (_m, attrs) => embedFrame(attrs)).trim();
  }

  /* Só reconhece o que a limpeza produziria: tag da lista, atributos da lista
     entre aspas duplas e endereço permitido. Qualquer outra coisa com cara de
     tag = precisa limpar. Serve pra revisar o que já está gravado sem mexer
     em texto que está bom. */
  function needsCleaning(html, kind) {
    if (typeof html !== 'string' || isPlain(html)) return false;
    const { tags, attrs } = KINDS[kind];
    const rest = html.replace(/<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*\/?>/gi, (m, close, tag, rawAttrs) => {
      const t = tag.toLowerCase();
      if (!tags.has(t) || (close && rawAttrs.trim())) return m;
      for (const a of rawAttrs.matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)) {
        const name = a[1].toLowerCase();
        if (!(attrs[t] || []).includes(name)) return m;
        if (name !== 'href' && name !== 'src') continue;
        const value = a[2] || '';
        if (/&(?!amp;|quot;|#39;|lt;|gt;)[#a-z]/i.test(value) && /&(?:#|colon|tab|newline)/i.test(value)) return m;
        const v = decodeEntities(value).replace(/[\u0000-\u0020]/g, '');
        const scheme = /^([^\/?#:]*):/.exec(v);
        if (scheme && !SCHEMES.includes(scheme[1].toLowerCase())) return m;
        if (t === 'iframe' && !isAllowedIframeSrc(v)) return m;
      }
      return '\u0001';
    });
    return !isPlain(rest);
  }
  return { sanitizeCommentHtml, sanitizePostHtml, needsCleaning };
};
module.exports.decodeEntities = decodeEntities;
