/* Conversa com o servidor. Todo erro sai como ApiError, com `code` do servidor
   ou 'offline' quando nem houve resposta. */
const crypto = require('crypto');
const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

class ApiError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
async function hashFile(file, signal) {
  const h = crypto.createHash('sha256');
  for await (const b of fs.createReadStream(file, { highWaterMark: 1024 * 1024, signal })) h.update(b);
  return h.digest('hex');
}
const sleep = (ms, signal) => new Promise((ok, no) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(signal.reason); }, { once: true });
});

class Api {
  constructor({ base, token = null, org = null, agent = 'reWork-Desktop', fetchImpl = fetch }) { Object.assign(this, { base: String(base).replace(/\/+$/, ''), token, org, agent, fetch: fetchImpl }); }
  async raw(method, p, { body, headers = {}, signal, timeout = 60000 } = {}) {
    const limit = AbortSignal.timeout(timeout);
    let r;
    try {
      r = await this.fetch(this.base + p, {
        method, body, redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { 'User-Agent': this.agent, ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}), ...(this.org ? { 'X-Org-Id': this.org } : {}), ...headers }
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      throw new ApiError('Sem conexão com o reWork.', 0, 'offline');
    }
    if (r.ok) return r;
    const b = await r.json().catch(() => ({}));
    // 502 a 504: o servidor está reiniciando (deploy). É o mesmo que estar sem conexão.
    throw new ApiError(b.error || `O servidor respondeu ${r.status}.`, r.status, [502, 503, 504].includes(r.status) && !b.code ? 'offline' : b.code || null);
  }
  async json(method, p, body, opt = {}) {
    const r = await this.raw(method, p, { ...opt, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : { 'Content-Type': 'application/json' } });
    try { return await r.json(); } catch { throw new ApiError('Sem conexão com o reWork.', 0, 'offline'); }
  }

  /* Baixa para `tmp` e só devolve se o conteúdo for exatamente `hash`. Continua
     de onde parou se `tmp` já tiver um pedaço. */
  async download(id, { hash, size, tmp, signal, onBytes = () => {} }) {
    let have = await fs.promises.stat(tmp).then(s => s.size, () => 0);
    if (have > size) { await fs.promises.rm(tmp, { force: true }); have = 0; }
    if (have < size || !size) {
      const r = await this.raw('GET', `/api/files/nodes/${id}/content`, { signal, timeout: 24 * 3600e3, headers: { 'Accept-Encoding': 'identity', ...(have ? { Range: `bytes=${have}-`, 'If-Range': `"${hash}"` } : {}) } });
      if (r.headers.get('etag')?.replace(/^W\//, '') !== `"${hash}"`) { await r.body?.cancel(); throw new ApiError('O arquivo mudou no servidor.', 409, 'changed'); }
      if (r.status !== 206) have = 0;
      onBytes(have);
      // Parado por 60 s conta como queda: tenta de novo em vez de esperar para sempre.
      let quiet; const stall = new AbortController(), arm = () => { clearTimeout(quiet); quiet = setTimeout(() => stall.abort(), 60000); };
      try {
        arm();
        await pipeline(r.body ? Readable.fromWeb(r.body) : Readable.from([]), async function* (src) { for await (const b of src) { arm(); onBytes(b.length); yield b; } },
          fs.createWriteStream(tmp, { flags: have ? 'a' : 'w' }), { signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal });
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        if (e.code === 'ENOSPC') throw e;
        throw new ApiError('Sem conexão com o reWork.', 0, 'offline');
      } finally { clearTimeout(quiet); }
    } else onBytes(have);
    if ((await hashFile(tmp, signal)) !== hash) { await fs.promises.rm(tmp, { force: true }); throw new ApiError('O download chegou com defeito.', 0, 'corrupt'); }
  }

  /* Envia em partes. `resume`: id de um envio que ficou pela metade. O servidor
     confere o hash do conjunto: se o arquivo mudar no meio, ele recusa. */
  async upload(file, { area, parentId, name, size, hash, sync, resume, onStart = () => {}, onBytes = () => {}, signal }) {
    let u = resume ? await this.json('GET', '/api/files/uploads/' + resume, undefined, { signal }).catch(e => { if (e.status === 404) return null; throw e; }) : null;
    if (!u) u = await this.json('POST', '/api/files/uploads', { area, parentId, name, size, sync: { hash, ...sync } }, { signal });
    onStart(u.id);
    if (u.status === 'done') return u;
    const have = new Set(u.received), fd = await fs.promises.open(file, 'r');
    try {
      for (let n = 0; n < u.parts; n++) {
        const buf = Buffer.alloc(Math.min(u.partSize, size - n * u.partSize));
        if (!have.has(n)) {
          const { bytesRead } = await fd.read(buf, 0, buf.length, n * u.partSize);
          if (bytesRead !== buf.length) throw new ApiError('O arquivo mudou durante o envio.', 409, 'mismatch');
          await this.raw('PUT', `/api/files/uploads/${u.id}/parts/${n}`, { body: buf, signal, timeout: 30 * 60000, headers: { 'Content-Type': 'application/octet-stream', 'X-Part-Sha256': sha256(buf) } });
        }
        onBytes(buf.length);
      }
    } finally { await fd.close(); }
    for (;;) {
      const r = await this.json('POST', `/api/files/uploads/${u.id}/finish`, {}, { signal });
      if (r.status === 'done') return r;
      await sleep(2000, signal);
    }
  }
}
module.exports = { Api, ApiError, hashFile, sha256, sleep };
