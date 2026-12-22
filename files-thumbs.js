/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — miniaturas (files-thumbs.js)

   Imagem: sharp, na hora. Vídeo: um quadro pelo ffmpeg. PDF: a 1ª página
   (files-thumb-pdf.js). Word, Excel, PowerPoint e parecidos: LibreOffice → PDF
   → 1ª página. Texto: as primeiras linhas.
   O que é pesado passa por uma fila curta, fora do processo do reWork e com
   tempo limite. Faltou um programa ou o arquivo é estranho: a tela mostra o
   ícone do tipo, nunca um erro.

   Quadros do vídeo ("story"): uma folha com até 100 quadros, que o reprodutor
   mostra quando a pessoa passa o mouse pela barra de tempo.
   ─────────────────────────────────────────────────────────────── */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const MB = 1024 * 1024;
const set = (s) => new Set(s.split(' '));
const KINDS = {
  image: { ext: set('jpg jpeg png webp'), max: 80 * MB },
  video: { ext: set('mp4 m4v mov webm mkv avi wmv mpg mpeg mts m2ts ts flv ogv 3gp'), max: Infinity },
  pdf: { ext: set('pdf'), max: 200 * MB },
  office: { ext: set('doc docx docm dotx odt rtf xls xlsx xlsm ods ppt pptx pptm potx ppsx odp'), max: 80 * MB },
  text: { ext: set('txt md markdown csv tsv log json xml yml yaml html htm css js mjs tsx jsx py php sql sh ini srt vtt'), max: Infinity }
};
const SIZES = [480, 2048];
const FAIL_MS = 6 * 36e5;
const STORY_COLS = 10, STORY_MAX = 100;
// Só contêineres de vídeo de verdade. Uma lista de reprodução disfarçada de .mp4 faria o ffmpeg abrir outros arquivos ou endereços.
const SAFE_INPUT = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,flv,ogg'];

function kindOf(name, size) {
  const ext = (/\.([A-Za-z0-9]{1,10})$/.exec(name) || [])[1]?.toLowerCase();
  const kind = ext && Object.keys(KINDS).find(k => KINDS[k].ext.has(ext));
  return kind && Number(size) > 0 && Number(size) <= KINDS[kind].max ? { kind, ext } : null;
}

/* Estes programas abrem arquivos que qualquer pessoa enviou: não recebem as
   senhas e chaves que o servidor tem no ambiente. */
const ENV_OK = /^(PATH|PATHEXT|HOME|LANG|LANGUAGE|LC_\w+|TZ|TMPDIR|TEMP|TMP|LD_LIBRARY_PATH|FONTCONFIG_\w+|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES.*)$/i;
const cleanEnv = (more) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_OK.test(k))), ...more });
/* Perfil do LibreOffice: documento não busca nada fora dele mesmo (outro arquivo
   do servidor, endereço da rede interna) nem roda macro. */
const OFFICE_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${[
    ['org.openoffice.Office.Common/Security/Scripting', 'BlockUntrustedRefererLinks', 'true'],
    ['org.openoffice.Office.Common/Security/Scripting', 'DisableActiveContent', 'true'],
    ['org.openoffice.Office.Common/Security/Scripting', 'DisableMacrosExecution', 'true'],
    ['org.openoffice.Office.Common/Security/Scripting', 'MacroSecurityLevel', '3'],
    ['org.openoffice.Office.Writer/Content/Update', 'Link', '2'],
    ['org.openoffice.Office.Calc/Content/Update', 'Link', '2']
  ].map(([p, n, v]) => `<item oor:path="/${p}"><prop oor:name="${n}" oor:op="fuse"><value>${v}</value></prop></item>`).join('')}</oor:items>`;

/* Programa externo com tempo limite; no Linux, encerra também os filhos dele. */
function run(cmd, args, { timeout = 60000, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: group, env: cleanEnv(), ...opts });
    let out = '', err = '';
    const timer = setTimeout(() => { err = 'tempo esgotado'; try { group ? process.kill(-p.pid, 'SIGKILL') : p.kill('SIGKILL'); } catch {} }, timeout);
    p.stdout.on('data', d => { if (out.length < MB) out += d; });
    p.stderr.on('data', d => { if (err.length < 4000) err += d; });
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop().slice(0, 300) || `saiu com ${code}`)); });
  });
}
function queue(limit) {
  const waiting = []; let running = 0;
  const next = () => {
    if (running >= limit || !waiting.length) return;
    running++;
    const { fn, resolve, reject } = waiting.shift();
    fn().then(resolve, reject).finally(() => { running--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { waiting.push({ fn, resolve, reject }); next(); });
}

/* Página branca com as primeiras linhas, como se fosse impressa. */
function textPage(buf) {
  let s = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8');
  if (s.includes('\ufffd') && buf.length) { const l = buf.toString('latin1'); if ((s.match(/\ufffd/g) || []).length > 1) s = l; }
  const lines = [];
  for (const raw of s.replace(/^\ufeff/, '').split(/\r\n|\r|\n/)) {
    const line = raw.replace(/\t/g, '    ').replace(/[\u0000-\u001f\u007f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');
    for (let i = 0; i === 0 || i < line.length; i += 52) { lines.push(line.slice(i, i + 52)); if (lines.length >= 34) break; }
    if (lines.length >= 34) break;
  }
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640"><rect width="480" height="640" fill="#fff"/><g font-family="DejaVu Sans Mono, Consolas, Liberation Mono, monospace" font-size="13" fill="#333">${lines.map((l, i) => `<text x="28" y="${40 + i * 17.5}" xml:space="preserve">${esc(l)}</text>`).join('')}</g></svg>`);
}

/* imageThumb(src, dest, lado): o gerador de WebP do server.js (src: caminho ou Buffer). */
function createThumbs({ storage, imageThumb, findSoffice = () => 'soffice', ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe = process.env.FFPROBE_PATH || 'ffprobe', log = console }) {
  const heavy = queue(2), slow = queue(1), jobs = new Map(), failed = new Map(), missing = new Set();
  const exists = (p) => fsp.access(p).then(() => true, () => false);

  async function probe(src) {
    const j = JSON.parse(await run(ffprobe, ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'v:0', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', src]));
    if (!j.streams?.length) throw new Error('sem imagem');
    return Number(j.format?.duration) || 0;
  }
  const pdfPage = async (src, out) => { await run(process.execPath, [path.join(__dirname, 'files-thumb-pdf.js'), src, out, '1100'], { timeout: 45000 }); return out; };
  const build = {
    async video(src, ext, dir) {
      const out = path.join(dir, 'quadro.png'), at = Math.min((await probe(src)) * 0.1, 10);
      // "thumbnail" escolhe o quadro mais representativo do trecho: foge de tela preta e transição.
      await run(ffmpeg, ['-v', 'error', ...SAFE_INPUT, '-ss', String(at), '-i', src, '-an', '-sn', '-vf', "thumbnail=30,scale='min(1280,iw)':-2,setsar=1", '-frames:v', '1', '-threads', '2', out]);
      return out;
    },
    pdf: (src, ext, dir) => pdfPage(src, path.join(dir, 'pagina.png')),
    async office(src, ext, dir) {
      // O LibreOffice decide pelo nome, e o conteúdo guardado não tem extensão.
      const doc = path.join(dir, 'doc.' + ext), out = path.join(dir, 'pdf');
      await fsp.copyFile(src, doc);
      const [cmd, ...pre] = [].concat(findSoffice()), profile = path.join(dir, 'perfil');
      await fsp.mkdir(path.join(profile, 'user'), { recursive: true });
      await fsp.writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), OFFICE_PROFILE);
      await run(cmd, [...pre, '-env:UserInstallation=' + pathToFileURL(profile).href, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', out, doc], { timeout: 90000, env: cleanEnv({ HOME: dir, TMPDIR: dir }) });
      return pdfPage(path.join(out, 'doc.pdf'), path.join(dir, 'pagina.png'));
    },
    async text(src) {
      const fh = await fsp.open(src, 'r');
      try {
        const b = Buffer.alloc(8192), { bytesRead } = await fh.read(b, 0, b.length, 0), head = b.subarray(0, bytesRead);
        if (!(head[0] === 0xff && head[1] === 0xfe) && head.includes(0)) throw new Error('não é texto');
        return textPage(head);
      } finally { await fh.close(); }
    }
  };
  async function inWorkDir(fn) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rework-mini-'));
    try { return await fn(dir); } finally { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
  }

  /* Uma vez por conteúdo, mesmo com vários pedidos; o que falhou descansa um tempo. */
  function once(key, what, fn) {
    if ((failed.get(key) || 0) > Date.now()) return Promise.resolve(false);
    if (!jobs.has(key)) {
      jobs.set(key, fn().then(() => true, e => {
        if (failed.size > 5000) failed.clear();
        failed.set(key, Date.now() + FAIL_MS);
        const tool = e.code === 'ENOENT' && e.path;
        if (!tool) log.warn(`[files] ${what}: ${e.message}`);
        else if (!missing.has(tool)) { missing.add(tool); log.warn(`[files] sem miniatura de alguns tipos: "${tool}" não está instalado`); }
        return false;
      }).finally(() => jobs.delete(key)));
    }
    return jobs.get(key);
  }

  /* → caminho da miniatura, ou null quando não há como fazer. */
  async function thumb(org, hash, name, size, width) {
    const k = kindOf(name, size);
    if (!k || !imageThumb) return null;
    const dest = storage.thumbPath(org, hash, width), src = storage.blobPath(org, hash);
    if (await exists(dest)) return dest;
    const light = k.kind === 'image' || k.kind === 'text';
    const make = (w) => once(`${org}:${hash}:${k.ext}:${light ? w : ''}`, 'miniatura', async () => {
      if (k.kind === 'image') return imageThumb(src, dest, w);
      if (k.kind === 'text') return imageThumb(await build.text(src), dest, w);
      await heavy(() => inWorkDir(async (dir) => {
        const page = await build[k.kind](src, k.ext, dir);
        for (const s of SIZES) await imageThumb(page, storage.thumbPath(org, hash, s), s);
      }));
    });
    return (await make(width)) ? dest : null;
  }
  // Deixa pronta logo depois do envio, para a pasta já abrir com ela.
  function warm(org, hash, name, size) { if (kindOf(name, size)) thumb(org, hash, name, size, 480).catch(e => log.warn('[files] miniatura:', e.message)); }

  async function story(org, hash, name, size) {
    if (kindOf(name, size)?.kind !== 'video') return null;
    const img = storage.storyPath(org, hash), meta = img.replace(/\.webp$/, '.json');
    const read = async () => { try { return { img, meta: JSON.parse(await fsp.readFile(meta, 'utf8')) }; } catch { return null; } };
    const ready = await read();
    if (ready) return ready;
    const ok = await once(`${org}:${hash}:story`, 'quadros do vídeo', () => slow(() => inWorkDir(async (dir) => {
      const src = storage.blobPath(org, hash), total = await probe(src);
      if (total < 2) throw new Error('vídeo curto demais');
      const step = Math.max(total / STORY_MAX, 1), count = Math.min(Math.ceil(total / step), STORY_MAX), rows = Math.ceil(count / STORY_COLS), sheet = path.join(dir, 'folha.png');
      // Vídeo longo: lê só os quadros-chave, senão levaria quase o tempo do vídeo.
      await run(ffmpeg, ['-v', 'error', ...SAFE_INPUT, ...(total > 180 ? ['-skip_frame', 'nokey'] : []), '-i', src, '-an', '-sn',
        '-vf', `fps=${1 / step}:round=up,scale=160:160:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,tpad=stop_mode=clone:stop=2,tile=${STORY_COLS}x${rows}`, '-frames:v', '1', '-threads', '2', sheet], { timeout: 10 * 60000 });
      await imageThumb(sheet, img, 8192);
      const tmp = meta + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify({ step, count, cols: STORY_COLS, rows }));
      await fsp.rename(tmp, meta);
    })));
    return ok ? read() : null;
  }
  return { thumb, warm, story, idle: () => Promise.all(jobs.values()) };
}

module.exports = { createThumbs, kindOf, textPage };
