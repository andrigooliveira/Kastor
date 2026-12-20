/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — destinos da cópia de segurança (files-backup.js)

   A cópia tem que ficar FORA do servidor: RAID não protege contra exclusão,
   invasão ou perda da máquina. Dois destinos, escolhidos por FILES_BACKUP:

     s3   serviço compatível com S3 (Backblaze B2, por exemplo)
          FILES_S3_ENDPOINT, FILES_S3_REGION, FILES_S3_BUCKET,
          FILES_S3_KEY_ID, FILES_S3_SECRET, FILES_S3_PREFIX (opcional)
     dir  pasta montada de outro lugar (NAS, outro servidor)
          FILES_BACKUP_DIR

   Todo destino tem: id, put(chave, arquivo, {size, hash}), get(chave, destino),
   size(chave) → bytes ou null, remove(chave).
   ─────────────────────────────────────────────────────────────── */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { pipeline } = require('stream/promises');
const { syncFile } = require('./files-storage');

const fsp = fs.promises;
const MB = 1024 * 1024;
const sha256 = (x) => crypto.createHash('sha256').update(x).digest('hex');
const hmac = (key, x) => crypto.createHmac('sha256', key).update(x).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/* ── Pasta montada ── */
function dirTarget(root) {
  const at = (key) => {
    const p = path.resolve(root, key);
    if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error('Chave inválida');
    return p;
  };
  return {
    id: 'dir:' + path.resolve(root),
    async put(key, file) {
      // Pasta raiz ausente = NAS desmontado. Criar aqui gravaria a "cópia" no próprio servidor.
      await fsp.access(root);
      const dest = at(key), tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      try { await fsp.copyFile(file, tmp); await syncFile(tmp); await fsp.rename(tmp, dest); }
      catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
    },
    get: (key, dest) => fsp.copyFile(at(key), dest),
    async size(key) { try { return (await fsp.stat(at(key))).size; } catch (e) { if (e.code === 'ENOENT') return null; throw e; } },
    remove: (key) => fsp.rm(at(key), { force: true })
  };
}

/* ── S3 ── Assinatura AWS v4. Sem SDK: são cinco chamadas. */
function signV4({ method, host, pathname, query = {}, headers = {}, payloadHash, region, keyId, secret, date }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(all).map(h => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const qs = Object.keys(query).sort().map(k => `${enc(k)}=${enc(query[k])}`).join('&');
  const canonical = [method, pathname, qs, ...names.map(n => `${n}:${lower[n]}`), '', names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = hmac(hmac(hmac(hmac('AWS4' + secret, day), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')).digest('hex');
  return { qs, headers: { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}` } };
}

function s3Target({ endpoint, region, bucket, keyId, secret, prefix = '', partSize = 64 * MB, idleMs = 60000 }) {
  const url = new URL(endpoint);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('FILES_S3_ENDPOINT precisa ser https');
  const lib = url.protocol === 'https:' ? https : http;
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const pathOf = (key) => '/' + [bucket, cleanPrefix, key].filter(Boolean).join('/').split('/').map(enc).join('/');

  /* body: Buffer/string, ou { file, start, length } para mandar um trecho do disco. */
  async function call(method, key, { query, body, payloadHash, sink } = {}) {
    const range = body && body.file ? body : null;
    const buf = range ? null : Buffer.from(body || '');
    const length = range ? range.length : buf.length;
    const pathname = pathOf(key);
    const signed = signV4({ method, host: url.host, pathname, query, payloadHash: payloadHash || sha256(buf), region, keyId, secret, date: new Date() });
    const headers = { ...signed.headers };
    if (method === 'PUT' || method === 'POST') headers['content-length'] = length;
    const req = lib.request({ hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || undefined, method, path: pathname + (signed.qs ? '?' + signed.qs : ''), headers });
    req.setTimeout(idleMs, () => req.destroy(new Error('A cópia de segurança parou de responder')));
    const response = new Promise((resolve, reject) => { req.on('response', resolve); req.on('error', reject); });
    response.catch(() => {}); // o erro do envio, abaixo, pode chegar primeiro
    if (range && range.length) {
      try { await pipeline(fs.createReadStream(range.file, { start: range.start, end: range.start + range.length - 1, highWaterMark: MB }), req); }
      catch (e) {
        // Recusa (chave errada, bucket inexistente) pode chegar no meio do envio: ela explica mais que "conexão caiu".
        const early = await Promise.race([response.catch(() => null), new Promise(r => setTimeout(r, 1000, null))]);
        if (!early) throw e;
        early.resume();
        return { status: early.statusCode, headers: early.headers, text: '' };
      }
    } else req.end(buf || undefined);
    const res = await response;
    if (sink && res.statusCode === 200) { await pipeline(res, fs.createWriteStream(sink)); return { status: 200, headers: res.headers, text: '' }; }
    const chunks = [];
    for await (const c of res) chunks.push(c);
    return { status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') };
  }
  function must(r, what, ok = [200]) {
    if (ok.includes(r.status) && !/<Error>/.test(r.text)) return r;
    const code = (/<Code>([^<]+)<\/Code>/.exec(r.text) || [])[1] || '';
    throw new Error(`${what}: ${r.status}${code ? ' ' + code : ''}`);
  }
  async function rangeHash(file, start, length) {
    const h = crypto.createHash('sha256');
    if (length) for await (const c of fs.createReadStream(file, { start, end: start + length - 1, highWaterMark: MB })) h.update(c);
    return h.digest('hex');
  }
  async function putLarge(key, file, size) {
    const start = must(await call('POST', key, { query: { uploads: '' } }), 'Abrir envio da cópia');
    const uploadId = (/<UploadId>([^<]+)<\/UploadId>/.exec(start.text) || [])[1];
    if (!uploadId) throw new Error('A cópia de segurança não devolveu o código do envio');
    try {
      const tags = [];
      for (let at = 0; at < size; at += partSize) {
        const length = Math.min(partSize, size - at), partNumber = tags.length + 1;
        const r = must(await call('PUT', key, { query: { partNumber, uploadId }, body: { file, start: at, length }, payloadHash: await rangeHash(file, at, length) }), `Parte ${partNumber} da cópia`);
        tags.push(`<Part><PartNumber>${partNumber}</PartNumber><ETag>${r.headers.etag}</ETag></Part>`);
      }
      must(await call('POST', key, { query: { uploadId }, body: `<CompleteMultipartUpload>${tags.join('')}</CompleteMultipartUpload>` }), 'Fechar envio da cópia');
    } catch (e) {
      await call('DELETE', key, { query: { uploadId } }).catch(() => {}); // parte solta fica cobrando espaço
      throw e;
    }
  }
  async function size(key) {
    const r = await call('HEAD', key);
    if (r.status === 404) return null;
    must(r, 'Consultar cópia');
    return Number(r.headers['content-length']);
  }
  return {
    id: `s3:${url.host}/${bucket}/${cleanPrefix}`,
    async put(key, file, { size: bytes, hash }) {
      if (bytes > partSize) await putLarge(key, file, bytes);
      else must(await call('PUT', key, { body: { file, start: 0, length: bytes }, payloadHash: hash }), 'Enviar cópia');
      const stored = await size(key);
      if (stored !== bytes) throw new Error(`Cópia com tamanho diferente: ${stored} em vez de ${bytes}`);
    },
    async get(key, dest) { must(await call('GET', key, { sink: dest }), 'Baixar cópia'); },
    size,
    async remove(key) { must(await call('DELETE', key), 'Apagar cópia', [200, 204, 404]); }
  };
}

function targetFromEnv(env = process.env) {
  const kind = String(env.FILES_BACKUP || '').trim().toLowerCase();
  if (!kind || kind === 'off') return null;
  const need = (name) => { const v = String(env[name] || '').trim(); if (!v) throw new Error(`FILES_BACKUP=${kind} precisa de ${name}`); return v; };
  if (kind === 'dir') return dirTarget(need('FILES_BACKUP_DIR'));
  if (kind === 's3') return s3Target({
    endpoint: need('FILES_S3_ENDPOINT'), region: need('FILES_S3_REGION'), bucket: need('FILES_S3_BUCKET'),
    keyId: need('FILES_S3_KEY_ID'), secret: need('FILES_S3_SECRET'), prefix: String(env.FILES_S3_PREFIX || '')
  });
  throw new Error(`FILES_BACKUP desconhecido: ${kind}`);
}

module.exports = { dirTarget, s3Target, targetFromEnv, signV4 };
