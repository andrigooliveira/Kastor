/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — fundação (files.js)

   Envio em partes com retomada, conteúdo guardado no servidor e cópia de
   segurança fora dele. Pastas, versões, lixeira e download: files-tree.js.

   Desligado por padrão. Liga por organização no console (Organizações › abrir
   a organização › reWork Arquivos), sem variável nenhuma, ou pelo ambiente:
     FILES_ORGS=org_xxx[,org_yyy]   quem enxerga o módulo
     FILES_BACKUP=s3|dir            destino da cópia (files-backup.js)
   Sem destino de cópia o envio é recusado: o reWork seria a única cópia.
   Confirmar isso no console, ou FILES_BACKUP=off, aceita esse risco de
   propósito. Ao configurar um destino depois, tudo o que já foi enviado é
   copiado sozinho.
     FILES_DIR            onde guardar (padrão: DATA_DIR/files)
     FILES_MIN_FREE_GB    folga mínima no disco (padrão: 20)

   Envio: POST uploads → PUT parts/<n> (em qualquer ordem) → POST finish.
   As partes recebidas ficam no Postgres, então o envio continua depois de
   queda de internet, recarga da página ou deploy. Conferir um arquivo grande
   demora: finish responde 202 e o navegador repete o finish até vir "done"
   (repetir é seguro, e retoma a conferência se o servidor reiniciou).
   ─────────────────────────────────────────────────────────────── */
const crypto = require('crypto');
const path = require('path');
const { createStorage, fail } = require('./files-storage');
const { createThumbs } = require('./files-thumbs');
const { createTree, setupTreeRoutes, cleanName } = require('./files-tree');
const { setupSyncRoutes } = require('./files-sync');

const MB = 1024 * 1024, GB = 1024 * MB;
const PART_SIZE = 8 * MB;
const FILE_MAX = 50 * GB;
const UPLOAD_TTL_MS = 7 * 864e5;
const MAX_OPEN_UPLOADS = 200; // por pessoa
const FINISH_WAIT_MS = 15000;
const CHECK_EVERY_MS = 7 * 864e5; // cada arquivo é relido uma vez por semana
const CHECK_SLICE_MS = 15000;     // por minuto, para não disputar o disco com quem está usando

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS file_blobs (
    org_id        TEXT   NOT NULL,
    hash          TEXT   NOT NULL,
    size          BIGINT NOT NULL,
    created_at    BIGINT NOT NULL,
    backup_target TEXT,
    backup_at     BIGINT,
    backup_error  TEXT,
    purge         BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (org_id, hash)
  );
  ALTER TABLE file_blobs ADD COLUMN IF NOT EXISTS checked_at BIGINT;
  ALTER TABLE file_blobs ADD COLUMN IF NOT EXISTS problem TEXT;
  CREATE TABLE IF NOT EXISTS file_uploads (
    id         TEXT   PRIMARY KEY,
    org_id     TEXT   NOT NULL,
    user_id    TEXT   NOT NULL,
    name       TEXT   NOT NULL,
    size       BIGINT NOT NULL,
    part_size  INTEGER NOT NULL,
    status     TEXT   NOT NULL DEFAULT 'open',
    hash       TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  ALTER TABLE file_uploads ADD COLUMN IF NOT EXISTS area TEXT;
  ALTER TABLE file_uploads ADD COLUMN IF NOT EXISTS parent_id TEXT;
  ALTER TABLE file_uploads ADD COLUMN IF NOT EXISTS node_id TEXT;
  ALTER TABLE file_uploads ADD COLUMN IF NOT EXISTS sync JSONB; -- envio do app do computador
  CREATE INDEX IF NOT EXISTS idx_file_uploads_org ON file_uploads (org_id, status);
  CREATE TABLE IF NOT EXISTS file_upload_parts (
    upload_id TEXT    NOT NULL REFERENCES file_uploads(id) ON DELETE CASCADE,
    n         INTEGER NOT NULL,
    PRIMARY KEY (upload_id, n)
  );`;

/* Núcleo, sem HTTP: usado pelo servidor e por scripts/files.js. */
function createFiles({ pool, dir, target, minFreeBytes = 20 * GB, partSize = PART_SIZE, log = console }) {
  const storage = createStorage(dir);
  const tree = createTree({ pool });
  const q = async (sql, args) => (await pool.query(sql, args)).rows;
  const usage = new Map();   // orgId → { bytes, files }
  const writers = new Map(); // uploadId → Map(n → { stream, done })
  const jobs = new Map();    // uploadId → Promise (conferência em andamento)
  const keyOf = (b) => `${b.org_id}/${b.hash}`;

  async function refreshUsage(orgId) {
    const rows = await q(`SELECT org_id, SUM(size) AS bytes, COUNT(*) AS files FROM file_blobs
      WHERE NOT purge AND ($1::text IS NULL OR org_id = $1) GROUP BY org_id`, [orgId || null]);
    if (!orgId) usage.clear();
    for (const r of rows) usage.set(r.org_id, { bytes: Number(r.bytes), files: Number(r.files) });
  }
  let ready = false;
  async function init() { await storage.prepare(); await pool.query(SCHEMA); await tree.init(); await refreshUsage(); ready = true; }
  const orgUsage = (orgId) => usage.get(orgId) || { bytes: 0, files: 0 };

  /* ── Envio ── */
  const partCount = (u) => Math.ceil(Number(u.size) / u.part_size);
  async function pendingBytes(orgId) {
    const [r] = await q(`SELECT COALESCE(SUM(size), 0) AS n FROM file_uploads WHERE status <> 'done' AND ($1::text IS NULL OR org_id = $1)`, [orgId || null]);
    return Number(r.n);
  }
  async function hasRoom(bytes) { return (await storage.freeBytes()) - (await pendingBytes()) - bytes >= minFreeBytes; }

  async function startUpload({ orgId, userId, name, size, area = null, parentId = null, sync = null }) {
    const [open] = await q(`SELECT COUNT(*) AS n FROM file_uploads WHERE org_id = $1 AND user_id = $2 AND status <> 'done'`, [orgId, userId]);
    if (Number(open.n) >= MAX_OPEN_UPLOADS) throw fail('TOO_MANY', 'Há envios demais em andamento. Conclua ou cancele alguns.');
    if (!(await hasRoom(size))) throw fail('DISK_FULL', 'O servidor está sem espaço para este arquivo.');
    const id = crypto.randomBytes(16).toString('hex'), now = Date.now();
    await storage.createTmp(orgId, id, size);
    try {
      await q(`INSERT INTO file_uploads (id, org_id, user_id, name, size, part_size, created_at, updated_at, area, parent_id, sync) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10)`,
        [id, orgId, userId, name, size, partSize, now, area, parentId, sync]);
    } catch (e) { await storage.removeTmp(orgId, id); throw e; }
    return getUpload({ orgId, userId, id });
  }
  async function getUpload({ orgId, userId, id }) {
    return (await q('SELECT * FROM file_uploads WHERE id = $1 AND org_id = $2 AND user_id = $3', [id, orgId, userId]))[0] || null;
  }
  const receivedParts = async (id) => (await q('SELECT n FROM file_upload_parts WHERE upload_id = $1 ORDER BY n', [id])).map(r => r.n);

  // Conexão caída pode demorar a ser percebida. Quem chega depois encerra a
  // anterior, e só escreve quando ela tiver parado de mexer no arquivo.
  async function stopWriters(id, n) {
    const map = writers.get(id);
    if (!map) return;
    const list = n === undefined ? [...map.values()] : [map.get(n)].filter(Boolean);
    for (const w of list) w.stream.destroy();
    await Promise.all(list.map(w => w.done));
  }
  async function putPart(u, n, stream, hash) {
    const total = partCount(u);
    if (!Number.isInteger(n) || n < 0 || n >= total) throw fail('PART_RANGE', 'Parte inexistente');
    if (u.status !== 'open' || jobs.has(u.id)) throw fail('CLOSED', 'Este envio já foi concluído');
    await stopWriters(u.id, n);
    if (jobs.has(u.id)) throw fail('CLOSED', 'Este envio já foi concluído'); // o finish chegou durante a espera
    const offset = n * u.part_size, length = Math.min(u.part_size, Number(u.size) - offset);
    const map = writers.get(u.id) || writers.set(u.id, new Map()).get(u.id);
    const work = storage.writePart(u.org_id, u.id, offset, length, stream, hash);
    const me = { stream, done: work.catch(() => {}) };
    map.set(n, me);
    try { await work; }
    finally { if (map.get(n) === me) map.delete(n); if (!map.size && writers.get(u.id) === map) writers.delete(u.id); }
    await q('INSERT INTO file_upload_parts (upload_id, n) VALUES ($1, $2) ON CONFLICT DO NOTHING', [u.id, n]);
    await q('UPDATE file_uploads SET updated_at = $2 WHERE id = $1', [u.id, Date.now()]);
  }

  /* Confere e guarda. Pode ser chamado de novo a qualquer momento: se o
     servidor cair no meio, recomeça de onde der. */
  function finishUpload(u) {
    if (!jobs.has(u.id)) {
      const job = doFinish(u).finally(() => jobs.delete(u.id));
      job.catch(() => {});
      jobs.set(u.id, job);
    }
    return jobs.get(u.id);
  }
  async function doFinish(u) {
    if (u.status === 'done') return u;
    const missing = partCount(u) - (await receivedParts(u.id)).length;
    if (missing) throw fail('INCOMPLETE', `Faltam ${missing} partes deste envio`);
    await q(`UPDATE file_uploads SET status = 'checking', updated_at = $2 WHERE id = $1`, [u.id, Date.now()]);
    await stopWriters(u.id);
    const size = Number(u.size), tmp = storage.tmpPath(u.org_id, u.id);
    let hash = u.hash;
    if ((await storage.tmpSize(u.org_id, u.id)) !== null) {
      hash = await storage.hashFile(tmp);
      // O arquivo mudou no computador durante o envio: descarta em vez de guardar uma mistura.
      if (u.sync && u.sync.hash !== hash) throw fail('MISMATCH', 'O arquivo mudou durante o envio.');
      await q('UPDATE file_uploads SET hash = $2 WHERE id = $1', [u.id, hash]);
    }
    const done = await tree.tx(async (c) => {
      await lockBlob(c, u.org_id, hash || u.id);
      // Sempre substitui: se já havia um igual, o novo acabou de ser conferido.
      if ((await storage.tmpSize(u.org_id, u.id)) !== null) await storage.place(u.org_id, tmp, hash);
      else if (!hash || (await storage.blobSize(u.org_id, hash)) !== size) throw fail('LOST', 'O envio se perdeu no servidor. Envie o arquivo de novo.');
      // Estava marcado para sair e voltou a ser usado: fica, e é copiado de novo.
      // Reenviar o mesmo conteúdo conserta um arquivo que tinha se estragado.
      await c.query(`INSERT INTO file_blobs (org_id, hash, size, created_at, checked_at) VALUES ($1,$2,$3,$4,$4)
        ON CONFLICT (org_id, hash) DO UPDATE SET purge = FALSE, created_at = EXCLUDED.created_at, checked_at = EXCLUDED.checked_at, problem = NULL,
          backup_at = CASE WHEN file_blobs.purge THEN NULL ELSE file_blobs.backup_at END`, [u.org_id, hash, size, Date.now()]);
      const node = u.area ? await tree.commitFile(c, u, hash, size) : null;
      return (await c.query(`UPDATE file_uploads SET status = 'done', node_id = $3, updated_at = $2 WHERE id = $1 RETURNING *`, [u.id, Date.now(), node && node.id])).rows[0];
    });
    await refreshUsage(u.org_id);
    return done;
  }
  // Registrar e apagar o mesmo conteúdo nunca acontecem ao mesmo tempo.
  const lockBlob = (c, orgId, hash) => c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 2))', [`${orgId}/${hash}`]);
  async function cancelUpload(u) {
    if (jobs.has(u.id)) throw fail('CLOSED', 'Este envio está sendo conferido');
    await q('DELETE FROM file_uploads WHERE id = $1', [u.id]);
    await stopWriters(u.id);
    await storage.removeTmp(u.org_id, u.id);
  }
  async function dropStaleUploads() {
    const old = await q('SELECT * FROM file_uploads WHERE updated_at < $1', [Date.now() - UPLOAD_TTL_MS]);
    for (const u of old) if (!jobs.has(u.id)) await cancelUpload(u);
    return old.length;
  }

  /* ── Cópia de segurança ──
     Cada arquivo é copiado logo que chega. A cópia só é apagada junto com o
     original: 30 dias depois de ir para a lixeira, ou com a organização. */
  const pendingBackups = (limit) => q(`SELECT * FROM file_blobs WHERE NOT purge AND (backup_at IS NULL OR backup_target IS DISTINCT FROM $1) ORDER BY created_at LIMIT $2`, [target && target.id, limit]);
  async function backupPending() {
    if (!target) return { copied: 0, failed: 0 };
    let copied = 0;
    const skip = new Set();
    for (;;) {
      const next = (await pendingBackups(50 + skip.size)).filter(b => !skip.has(keyOf(b)));
      if (!next.length) break;
      for (const b of next) {
        try {
          const file = storage.blobPath(b.org_id, b.hash), size = Number(b.size);
          // Nunca manda para a cópia um arquivo que já se corrompeu aqui.
          if ((await storage.hashFile(file)) !== b.hash) throw new Error('O arquivo no servidor está corrompido');
          await target.put(keyOf(b), file, { size, hash: b.hash });
          const kept = await q('UPDATE file_blobs SET backup_at = $3, backup_target = $4, backup_error = NULL WHERE org_id = $1 AND hash = $2 RETURNING hash', [b.org_id, b.hash, Date.now(), target.id]);
          if (!kept.length) { await target.remove(keyOf(b)); continue; } // organização apagada durante a cópia
          copied++;
        } catch (e) {
          skip.add(keyOf(b));
          await q('UPDATE file_blobs SET backup_error = $3 WHERE org_id = $1 AND hash = $2', [b.org_id, b.hash, String(e.message).slice(0, 300)]);
          log.error(`[files] cópia de ${keyOf(b)}: ${e.message}`);
          if (skip.size >= 5) return { copied, failed: skip.size }; // destino fora do ar: tenta na próxima rodada
        }
      }
    }
    return { copied, failed: skip.size };
  }

  /* Baixa da cópia e só aceita se o conteúdo for exatamente o original. */
  async function fetchFromBackup(b, use) {
    if (!target) throw fail('NO_BACKUP', 'Não há cópia de segurança configurada');
    const id = crypto.randomBytes(16).toString('hex'), tmp = storage.tmpPath(b.org_id, id);
    await storage.createTmp(b.org_id, id, 0);
    try {
      await target.get(keyOf(b), tmp);
      if ((await storage.hashFile(tmp)) !== b.hash) throw fail('BACKUP_BAD', 'A cópia não confere com o original');
      if (use) await use(tmp);
    } finally { await storage.removeTmp(b.org_id, id); }
  }
  const restoreBlob = (b) => fetchFromBackup(b, (tmp) => storage.place(b.org_id, tmp, b.hash));

  /* Relê um arquivo do disco e compara com o hash. Erro de leitura também é defeito. */
  async function inspect(b) {
    try { return (await storage.hashFile(storage.blobPath(b.org_id, b.hash))) === b.hash ? null : 'corrompido'; }
    catch (e) { return e.code === 'ENOENT' ? 'sumiu' : 'corrompido'; }
  }
  /* Conferência contínua: um pouco por minuto, dos mais antigos para os mais
     novos, e continua de onde parou se o servidor reiniciar. Com cópia de
     segurança, conserta sozinha; sem cópia, o problema aparece no console. */
  let checking = null;
  function checkSome(sliceMs = CHECK_SLICE_MS) {
    if (!checking) checking = (async () => {
      const out = { checked: 0, bad: 0, restored: 0 }, until = Date.now() + sliceMs;
      while (Date.now() < until) {
        const now = Date.now();
        const [b] = await q(`SELECT * FROM file_blobs WHERE NOT purge AND COALESCE(checked_at, created_at) < CASE WHEN problem IS NULL THEN $1::bigint ELSE $2::bigint END
          ORDER BY COALESCE(checked_at, created_at) LIMIT 1`, [now - CHECK_EVERY_MS, now - 864e5]);
        if (!b) break;
        let problem = await inspect(b);
        if (problem && target && b.backup_at && (await storage.freeBytes()) - Number(b.size) >= minFreeBytes) {
          try { await restoreBlob(b); problem = null; out.restored++; } catch (e) { log.error(`[files] restaurar ${keyOf(b)}: ${e.message}`); }
        }
        // Se foi reenviado ou apagado durante a leitura, este resultado não vale mais.
        const kept = await q('UPDATE file_blobs SET checked_at = $3, problem = $4 WHERE org_id = $1 AND hash = $2 AND NOT purge AND created_at = $5 RETURNING hash', [b.org_id, b.hash, Date.now(), problem, b.created_at]);
        out.checked++;
        if (problem && kept.length) { out.bad++; if (!b.problem) log.error(`[files] arquivo ${problem}: ${keyOf(b)}`); }
      }
      return out;
    })().catch(e => { log.error('[files] conferência:', e.message); return null; }).finally(() => { checking = null; });
    return checking;
  }
  async function health(orgId) {
    if (!ready) return null;
    const [r] = await q(`SELECT COUNT(*) AS files, COUNT(*) FILTER (WHERE problem IS NOT NULL) AS bad,
      MAX(COALESCE(checked_at, created_at)) AS last FROM file_blobs WHERE NOT purge AND org_id = $1`, [orgId]);
    const items = Number(r.bad) ? await q(`SELECT DISTINCT ON (b.hash) n.name, n.area, b.problem FROM file_blobs b
      JOIN file_versions v ON v.org_id = b.org_id AND v.hash = b.hash JOIN file_nodes n ON n.id = v.node_id
      WHERE b.org_id = $1 AND b.problem IS NOT NULL AND NOT b.purge ORDER BY b.hash, v.created_at DESC LIMIT 20`, [orgId]) : [];
    return { files: Number(r.files), bad: Number(r.bad), last: r.last ? Number(r.last) : null, items };
  }

  /* Relê tudo do disco e compara com o hash. restore: conserta pela cópia. */
  async function verify({ restore = false } = {}) {
    const out = { ok: 0, bad: [], restored: 0 };
    for (const b of await q('SELECT * FROM file_blobs WHERE NOT purge ORDER BY org_id, hash')) {
      const problem = await inspect(b);
      if (!problem) { out.ok++; continue; }
      const item = { key: keyOf(b), size: Number(b.size), problem, restored: false };
      if (restore) {
        try { await restoreBlob(b); item.restored = true; out.restored++; } catch (e) { item.error = e.message; }
      }
      out.bad.push(item);
    }
    return out;
  }
  /* Ensaio: baixa N arquivos da cópia e confere, sem tocar nos originais. */
  async function drill(n = 10) {
    const out = { ok: 0, failed: [] };
    for (const b of await q('SELECT * FROM file_blobs WHERE NOT purge AND backup_at IS NOT NULL AND backup_target = $1 ORDER BY random() LIMIT $2', [target && target.id, n])) {
      try { await fetchFromBackup(b); out.ok++; } catch (e) { out.failed.push({ key: keyOf(b), error: e.message }); }
    }
    return out;
  }
  async function status() {
    const [r] = await q(`SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes,
      COUNT(*) FILTER (WHERE backup_at IS NULL OR backup_target IS DISTINCT FROM $1) AS waiting,
      COUNT(*) FILTER (WHERE backup_error IS NOT NULL) AS errors FROM file_blobs WHERE NOT purge`, [target && target.id]);
    return { files: Number(r.files), bytes: Number(r.bytes), waitingBackup: Number(r.waiting), backupErrors: Number(r.errors), freeBytes: await storage.freeBytes(), backup: target ? target.id : null };
  }

  /* ── Exclusão definitiva da organização ── */
  async function purgeOrg(orgId) {
    if (!ready) return; // nunca foi ligado: não há tabela nem arquivo
    const ups = await q('DELETE FROM file_uploads WHERE org_id = $1 RETURNING id', [orgId]);
    for (const u of ups) { await stopWriters(u.id); if (jobs.has(u.id)) await jobs.get(u.id).catch(() => {}); }
    await tree.purgeOrg(orgId);
    await q('UPDATE file_blobs SET purge = TRUE WHERE org_id = $1', [orgId]);
    usage.delete(orgId);
    await storage.removeOrg(orgId);
    await purgeBackups();
  }
  async function purgeBackups() {
    for (const b of await q('SELECT * FROM file_blobs WHERE purge')) {
      if (b.backup_at && !(target && target.id === b.backup_target)) continue; // destino antigo: espera ele voltar
      try {
        await tree.tx(async (c) => {
          await lockBlob(c, b.org_id, b.hash);
          // Alguém copiou ou restaurou uma versão com este conteúdo depois da marca: ele fica.
          const kept = await c.query('UPDATE file_blobs SET purge = FALSE WHERE org_id = $1 AND hash = $2 AND EXISTS (SELECT 1 FROM file_versions v WHERE v.org_id = $1 AND v.hash = $2)', [b.org_id, b.hash]);
          if (kept.rowCount) return usage.delete(b.org_id);
          const { rowCount } = await c.query('DELETE FROM file_blobs WHERE org_id = $1 AND hash = $2 AND purge', [b.org_id, b.hash]);
          if (!rowCount) return; // voltou a ser usado
          if (target) await target.remove(keyOf(b));
          await storage.removeBlob(b.org_id, b.hash);
        });
      } catch (e) { log.error(`[files] apagar cópia de ${keyOf(b)}: ${e.message}`); return; }
    }
  }

  /* Conteúdo que nenhuma versão usa. A folga de 24 h protege o que acabou de chegar. */
  async function markUnused() {
    const rows = await q(`UPDATE file_blobs b SET purge = TRUE WHERE NOT purge AND created_at < $1
      AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.org_id = b.org_id AND v.hash = b.hash)
      RETURNING org_id`, [Date.now() - 864e5]);
    for (const orgId of new Set(rows.map(r => r.org_id))) { usage.delete(orgId); await refreshUsage(orgId); }
    return rows.length;
  }
  /* Excluir de vez, pedido por uma pessoa. O conteúdo (e a cópia de segurança)
     sai logo em seguida, menos o que outro arquivo ou versão ainda usa. */
  async function purgeNode(node, userId) {
    const { ids, hashes } = await tree.purge(node);
    log.warn(`[files] excluído de vez: ${node.org_id}/${node.id} (${ids.length} itens) por ${userId}`);
    await q(`UPDATE file_blobs b SET purge = TRUE WHERE org_id = $1 AND hash = ANY($2) AND NOT purge
      AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.org_id = b.org_id AND v.hash = b.hash)`, [node.org_id, hashes]);
    usage.delete(node.org_id);
    await refreshUsage(node.org_id);
    setTimeout(tick, 0);
    return ids;
  }
  async function cleanUp() { await dropStaleUploads(); await tree.purgeTrash(); await markUnused(); await purgeBackups(); }

  let ticking = null;
  function tick() {
    if (!ticking) ticking = (async () => { await cleanUp(); return backupPending(); })()
      .catch(e => log.error('[files] rotina:', e.message)).finally(() => { ticking = null; });
    return ticking;
  }

  return {
    storage, tree, target, minFreeBytes, init, cleanUp, orgUsage, pendingBytes, partCount, startUpload, getUpload, receivedParts, putPart, finishUpload, cancelUpload,
    dropStaleUploads, backupPending, restoreBlob, verify, checkSome, health, drill, status, purgeOrg, purgeNode, tick
  };
}

function optionsFromEnv(env, dataDir) {
  const free = Number(env.FILES_MIN_FREE_GB);
  return {
    dir: env.FILES_DIR || path.join(dataDir, 'files'),
    target: require('./files-backup').targetFromEnv(env),
    allowNoBackup: String(env.FILES_BACKUP || '').trim().toLowerCase() === 'off',
    minFreeBytes: (free > 0 ? free : 20) * GB
  };
}
const orgsFromEnv = (env) => new Set(String(env.FILES_ORGS || '').split(',').map(s => s.trim()).filter(Boolean));

/* Rotas. Ficam montadas, mas pasta, tabela e rotina só nascem no start(): com
   nenhuma organização ligada, tudo responde 404. `orgs` precisa de has(id) e size. */
function setupFiles(app, deps) {
  const { orgs, requireAuth, storageLimitError, allowNoBackup } = deps;
  const noBackupOk = (orgId) => (typeof allowNoBackup === 'function' ? allowNoBackup(orgId) : !!allowNoBackup);
  const files = createFiles(deps);
  const thumbs = files.thumbs = createThumbs({ storage: files.storage, imageThumb: deps.makeThumb, findSoffice: deps.findSoffice, log: deps.log });

  const enabled = (req, res, next) => (orgs.has(req.org && req.org.id) ? next() : res.status(404).json({ error: 'Não encontrado' }));
  const STATUS = { NO_EDIT: 403, BAD_ID: 404, NO_FOLDER: 404, MISSING: 404, BAD_NAME: 400, BAD_MOVE: 400, EXISTS: 409, PART_RANGE: 400, PART_SIZE: 400, PART_HASH: 400, TOO_MANY: 429, CLOSED: 409, INCOMPLETE: 409, CHANGED: 409, MISMATCH: 409, LOST: 410, DISK_FULL: 507 };
  const route = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (res.headersSent || res.destroyed) return;
      if (STATUS[e.code]) return res.status(STATUS[e.code]).json({ error: e.message, code: e.code.toLowerCase() });
      if (req.destroyed && !req.complete) return; // a conexão caiu: o navegador manda a parte de novo
      console.error('[files]', e.message);
      res.status(500).json({ error: 'Não foi possível concluir. Tente de novo.' });
    }
  };
  // Link público não passa pelo `enabled`: sem ninguém ligado, as tabelas nem existem.
  app.use('/api/share', (req, res, next) => (orgs.size ? next() : res.status(404).json({ error: 'Não encontrado' })));
  // Quem pode o quê é conferido item a item em files-tree.js; freelancer só entra no que foi compartilhado com ele.
  const guard = [requireAuth, enabled];
  const access = setupTreeRoutes(app, { ...deps, tree: files.tree, files, guard, route }), { scopeOf, folderOf, check } = access;
  setupSyncRoutes(app, { ...deps, ...access, tree: files.tree, guard, route });
  const withUpload = (fn) => route(async (req, res) => {
    const u = await files.getUpload({ orgId: req.org.id, userId: req.user.id, id: String(req.params.id) });
    if (!u) return res.status(404).json({ error: 'Este envio não existe mais. Comece de novo.', code: 'gone' });
    return fn(req, res, u);
  });
  /* O acesso pode ter acabado durante o envio (que pode levar dias). Vale o de agora. */
  async function stillAllowed(req, u) {
    if (u.status === 'done' || !u.area) return;
    try {
      const at = u.parent_id ? await files.tree.getNode(req.org.id, u.parent_id) : null, base = u.sync && u.sync.baseId ? await files.tree.getNode(req.org.id, u.sync.baseId) : null;
      if (at) await check(req, at, 'edit');
      // Sem a pasta, o arquivo cairia na raiz do cliente: só para quem é da equipe.
      else if (!access.inTeam(req.user, u.area)) throw fail('NO_FOLDER', '');
      if (base) await check(req, base, 'edit');
    } catch (e) {
      if (!/^(BAD_ID|NO_FOLDER|NO_EDIT)$/.test(e.code)) throw e;
      await files.cancelUpload(u);
      throw fail('LOST', 'A pasta deste envio não existe mais ou você perdeu o acesso a ela.');
    }
  }
  const view = async (u) => ({
    id: u.id, name: u.name, size: Number(u.size), partSize: u.part_size, parts: files.partCount(u), status: u.status,
    nodeId: u.node_id || undefined,
    received: u.status === 'done' ? undefined : await files.receivedParts(u.id)
  });

  app.post('/api/files/uploads', guard, route(async (req, res) => {
    const b = req.body || {};
    const name = cleanName(b.name);
    const folders = Array.isArray(b.path) ? b.path.map(String) : [];
    const size = b.size;
    if (!name) return res.status(400).json({ error: 'Informe o nome do arquivo.' });
    const scope = await scopeOf(req, b.area, 'edit'), { area } = scope;
    if (!Number.isSafeInteger(size) || size < 0) return res.status(400).json({ error: 'Tamanho inválido.' });
    let sync = null;
    if (b.sync) { // app do computador: ver commitSync em files-tree.js
      const s = b.sync, sha = (v) => (/^[a-f0-9]{64}$/.test(String(v || '')) ? String(v) : null);
      if (!sha(s.hash)) return res.status(400).json({ error: 'sync.hash inválido.' });
      const base = s.baseId ? await files.tree.getNode(req.org.id, s.baseId) : null;
      if (base) await check(req, base, 'edit');
      sync = { hash: sha(s.hash), baseId: base && base.id, baseHash: sha(s.baseHash), conflictName: cleanName(s.conflictName) || null };
    }
    if (size > FILE_MAX) return res.status(413).json({ error: 'O limite por arquivo é de 50 GB.', code: 'file_limit' });
    if (!files.target && !noBackupOk(req.org.id)) return res.status(503).json({ error: 'A cópia de segurança ainda não foi configurada.', code: 'no_backup' });
    const full = storageLimitError(req.org, (await files.pendingBytes(req.org.id)) + size);
    if (full) return res.status(507).json({ error: full, code: 'storage_limit' });
    const orgId = req.org.id, userId = req.user.id;
    const parentId = await files.tree.ensureFolders({ orgId, area, parentId: await folderOf(req, scope, b.parentId), names: folders, userId });
    res.status(201).json(await view(await files.startUpload({ orgId, userId, name, size, area, parentId, sync })));
  }));
  app.get('/api/files/uploads/:id', guard, withUpload(async (req, res, u) => res.json(await view(u))));
  app.put('/api/files/uploads/:id/parts/:n', guard, withUpload(async (req, res, u) => {
    if (!req.is('application/octet-stream')) return res.status(415).json({ error: 'Envie a parte como application/octet-stream.' });
    const hash = String(req.get('x-part-sha256') || '').toLowerCase();
    if (hash && !/^[a-f0-9]{64}$/.test(hash)) return res.status(400).json({ error: 'x-part-sha256 inválido.' });
    // Recusou no meio: esvazia o resto, senão a conexão cai antes de a resposta chegar.
    await files.putPart(u, /^\d{1,6}$/.test(req.params.n) ? Number(req.params.n) : -1, req, hash || null).catch(e => { req.resume(); throw e; });
    res.json({ ok: true });
  }));
  app.post('/api/files/uploads/:id/finish', guard, withUpload(async (req, res, u) => {
    await stillAllowed(req, u);
    let timer;
    const done = await Promise.race([files.finishUpload(u), new Promise(r => { timer = setTimeout(r, FINISH_WAIT_MS, null); })]).finally(() => clearTimeout(timer));
    if (!done) return res.status(202).json({ id: u.id, status: 'checking' });
    files.tick();
    if (done.hash && !deps.lazyThumbs) thumbs.warm(done.org_id, done.hash, done.name, done.size);
    res.json(await view(done));
  }));
  app.delete('/api/files/uploads/:id', guard, withUpload(async (req, res, u) => {
    if (u.status === 'done') return res.status(409).json({ error: 'Este envio já foi concluído.' });
    await files.cancelUpload(u);
    res.json({ deleted: true });
  }));

  let timer = null, starting = null;
  return {
    ...files, orgs,
    // Chamado no boot e ao ligar a primeira organização pelo console. Repetir não faz nada; se falhar, dá para tentar de novo.
    start() {
      if (!starting) starting = (async () => {
        await files.init();
        if (!files.target) console.warn('  [files] ATENÇÃO: sem cópia de segurança dos arquivos');
        timer = setInterval(() => { files.tick(); files.checkSome(); }, 60000);
        timer.unref();
        files.tick();
      })().catch(e => { starting = null; throw e; });
      return starting;
    },
    stop() { clearInterval(timer); }
  };
}

module.exports = { setupFiles, createFiles, optionsFromEnv, orgsFromEnv };
