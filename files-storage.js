/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — disco (files-storage.js)

   Único lugar que sabe onde os bytes moram. Trocar o disco do servidor por
   um serviço externo é trocar este arquivo.

     <raiz>/<orgId>/blobs/<2 primeiros do hash>/<sha256>   conteúdo pronto
     <raiz>/<orgId>/tmp/<uploadId>                         envio em andamento
     <raiz>/<orgId>/thumbs/<sha256>-<largura>.webp         miniatura (refeita sob demanda)

   O conteúdo tem como nome o próprio SHA-256: nada que a pessoa digita vira
   caminho, dá para conferir se um arquivo se corrompeu e o mesmo arquivo
   enviado duas vezes ocupa espaço uma vez. A separação é por organização de
   propósito: uma nunca aproveita (nem descobre) o que a outra guardou.
   ─────────────────────────────────────────────────────────────── */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const fsp = fs.promises;
const ORG_RE = /^[A-Za-z0-9_-]{1,80}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const UPLOAD_RE = /^[a-f0-9]{32}$/;

function fail(code, message) { const e = new Error(message); e.code = code; return e; }
const sizeOf = async (p) => { try { return (await fsp.stat(p)).size; } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

async function hashFile(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk);
  return h.digest('hex');
}
async function syncFile(file) {
  const fh = await fsp.open(file, 'r+');
  try { await fh.sync(); } finally { await fh.close(); }
}

function createStorage(root) {
  const orgDir = (org) => { if (!ORG_RE.test(org)) throw fail('BAD_ID', 'Organização inválida'); return path.join(root, org); };
  const blobPath = (org, hash) => { if (!HASH_RE.test(hash)) throw fail('BAD_ID', 'Hash inválido'); return path.join(orgDir(org), 'blobs', hash.slice(0, 2), hash); };
  const tmpPath = (org, id) => { if (!UPLOAD_RE.test(id)) throw fail('BAD_ID', 'Envio inválido'); return path.join(orgDir(org), 'tmp', id); };

  const THUMB_W = [480, 2048];
  const thumbPath = (org, hash, w) => { blobPath(org, hash); return path.join(orgDir(org), 'thumbs', `${hash}-${w}.webp`); };
  const storyPath = (org, hash) => { blobPath(org, hash); return path.join(orgDir(org), 'thumbs', `${hash}-story.webp`); };

  async function createTmp(org, id, size) {
    const p = tmpPath(org, id);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const fh = await fsp.open(p, 'wx');
    try { await fh.truncate(size); } finally { await fh.close(); }
  }

  /* Grava uma parte na posição dela, sem juntar nada na memória. Só volta
     depois do fsync: parte confirmada sobrevive a uma queda do servidor. */
  async function writePart(org, id, offset, length, stream, expectedHash) {
    const fh = await fsp.open(tmpPath(org, id), 'r+');
    const h = expectedHash ? crypto.createHash('sha256') : null;
    let got = 0;
    try {
      // destroyOnReturn: false — recusar a parte não pode derrubar a conexão antes da resposta.
      for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
        if (got + chunk.length > length) throw fail('PART_SIZE', 'Parte maior que o esperado');
        let done = 0;
        while (done < chunk.length) done += (await fh.write(chunk, done, chunk.length - done, offset + got + done)).bytesWritten;
        if (h) h.update(chunk);
        got += chunk.length;
      }
      if (got !== length) throw fail('PART_SIZE', 'Parte incompleta');
      if (h && h.digest('hex') !== expectedHash) throw fail('PART_HASH', 'Parte corrompida no caminho');
      await fh.sync();
    } finally { await fh.close(); }
  }

  /* Leva um arquivo pronto para o lugar definitivo. rename é atômico: nunca
     existe um conteúdo pela metade com nome de conteúdo pronto. */
  async function place(org, file, hash) {
    const dest = blobPath(org, hash);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await syncFile(file);
    await fsp.rename(file, dest);
  }

  async function freeBytes() {
    const s = await fsp.statfs(fs.existsSync(root) ? root : path.dirname(root)); // a pasta só nasce ao ligar
    return Number(s.bavail) * Number(s.bsize);
  }

  return {
    root, prepare: () => fsp.mkdir(root, { recursive: true }), blobPath, tmpPath, createTmp, writePart, place, freeBytes, hashFile,
    tmpSize: (org, id) => sizeOf(tmpPath(org, id)),
    blobSize: (org, hash) => sizeOf(blobPath(org, hash)),
    thumbPath, storyPath,
    async removeBlob(org, hash) {
      await fsp.rm(blobPath(org, hash), { force: true });
      for (const w of THUMB_W) await fsp.rm(thumbPath(org, hash, w), { force: true });
      for (const f of [storyPath(org, hash), storyPath(org, hash).replace(/\.webp$/, '.json')]) await fsp.rm(f, { force: true });
    },
    removeTmp: (org, id) => fsp.rm(tmpPath(org, id), { force: true }),
    removeOrg: (org) => fsp.rm(orgDir(org), { recursive: true, force: true })
  };
}

module.exports = { createStorage, hashFile, syncFile, fail };
