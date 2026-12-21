/* Nomes: o que o servidor aceita, o que o Windows aceita e o que não é arquivo da pessoa. */
const NAME_MAX = 180; // igual a files-tree.js
const nfc = (s) => String(s).normalize('NFC');
const keyOf = (s) => nfc(s).toLowerCase(); // o Windows e o servidor não diferenciam maiúsculas

// Igual ao cleanName do servidor: se mudar lá, mude aqui.
function serverName(raw) {
  const s = nfc(raw).replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '').replace(/^\s+|[\s.]+$/g, '');
  if (s.length <= NAME_MAX) return s;
  const ext = (/\.[A-Za-z0-9]{1,10}$/.exec(s) || [''])[0];
  return s.slice(0, NAME_MAX - ext.length).trimEnd() + ext;
}
const okOnServer = (name) => serverName(name) === nfc(name);
const okOnWindows = (name) => !/[\x00-\x1f<>:"/\\|?*]/.test(name) && !/[ .]$/.test(name) && !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(name);

// Temporários e travas de programas (Office, Adobe, navegadores) e do sistema.
const IGNORED = [/^\.rework$/i, /^~\$/, /^~.*\.tmp$/i, /\.tmp$/i, /^desktop\.ini$/i, /^thumbs\.db$/i, /^\.ds_store$/i, /^\._/, /^\.~lock\..*#$/, /^~.*\.(idlk|laccdb)$/i, /\.(idlk|laccdb|prlock|crdownload|partial|download)$/i, /^\$recycle\.bin$/i, /^system volume information$/i];
const ignored = (name) => IGNORED.some(r => r.test(name));

function splitExt(name) { const m = /^(.*?)(\.[A-Za-z0-9]{1,10})?$/s.exec(name); return [m[1], m[2] || '']; }
function withSuffix(name, tail) { const [b, e] = splitExt(name); return b.slice(0, Math.max(1, NAME_MAX - tail.length - e.length)) + tail + e; }
function conflictName(name, who, at = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return withSuffix(name, ` (conflito de ${serverName(who || '') || 'outra pessoa'} ${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())})`);
}
module.exports = { nfc, keyOf, serverName, okOnServer, okOnWindows, ignored, withSuffix, conflictName };
