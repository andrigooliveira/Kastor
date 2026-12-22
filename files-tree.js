/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — pastas, versões e lixeira (files-tree.js)

   Área = onde a árvore começa: 'c:<clientId>' (cliente) ou 'w:<workspaceId>'
   (arquivos internos da equipe). Quem tem acesso à equipe tem acesso às áreas
   dela; a regra chega pronta em canAccess(user, area) e é conferida em TODA
   chamada, a partir da área gravada no item, nunca da que veio no pedido.

   O item (file_nodes) é nome e lugar. O conteúdo fica em file_versions, que
   aponta para o hash guardado no disco: mover e renomear não mexe em bytes,
   e enviar de novo com o mesmo nome cria uma versão.

   Uma pasta também pode ser compartilhada (file_shares): com pessoas da
   organização que não são da equipe, para ver ou editar, ou por link, só para
   ver e baixar. O acesso vale para tudo o que está dentro, é conferido a cada
   chamada e acaba na hora em que alguém para de compartilhar.

   Excluir só marca o item. Depois de TRASH_DAYS ele sai de vez, e o conteúdo
   que nenhuma versão usa mais é apagado pela rotina de files.js.
   ─────────────────────────────────────────────────────────────── */
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const { createReadStream } = require('fs');
const { join } = require('path');
const { createZip } = require('./files-zip');
const { fail } = require('./files-storage');

const TRASH_DAYS = 30;
const NAME_MAX = 180;
const MAX_DEPTH = 20;
const COPY_MAX = 10000; // itens por cópia
const BATCH_MAX = 1000;     // itens por ação em lote
const ZIP_MAX_FILES = 20000;
const ZIP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FOLDERS = ['Marca', 'Campanhas', 'Entregas', 'Recebidos'];
const AREA_RE = /^[cw]:[A-Za-z0-9_-]{1,80}$/;
const ID_RE = /^[a-f0-9]{24}$/;
const SHARED_RE = /^s:([a-f0-9]{24})$/; // "área" de uma pasta compartilhada com a pessoa
const TOKEN_RE = /^[A-Za-z0-9_-]{24}$/;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS file_areas (
    org_id TEXT NOT NULL, area TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (org_id, area)
  );
  CREATE TABLE IF NOT EXISTS file_nodes (
    id         TEXT   PRIMARY KEY,
    org_id     TEXT   NOT NULL,
    area       TEXT   NOT NULL,
    parent_id  TEXT   REFERENCES file_nodes(id) ON DELETE CASCADE,
    kind       TEXT   NOT NULL,
    name       TEXT   NOT NULL,
    version    INTEGER,
    hash       TEXT,
    size       BIGINT,
    created_by TEXT,
    created_at BIGINT NOT NULL,
    updated_by TEXT,
    updated_at BIGINT NOT NULL,
    deleted_by TEXT,
    deleted_at BIGINT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_file_nodes_name ON file_nodes (org_id, area, COALESCE(parent_id, ''), LOWER(name)) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_file_nodes_parent ON file_nodes (parent_id);
  CREATE INDEX IF NOT EXISTS idx_file_nodes_deleted ON file_nodes (deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS file_versions (
    node_id    TEXT    NOT NULL REFERENCES file_nodes(id) ON DELETE CASCADE,
    n          INTEGER NOT NULL,
    org_id     TEXT    NOT NULL,
    hash       TEXT    NOT NULL,
    size       BIGINT  NOT NULL,
    created_by TEXT,
    created_at BIGINT  NOT NULL,
    PRIMARY KEY (node_id, n)
  );
  CREATE INDEX IF NOT EXISTS idx_file_versions_hash ON file_versions (org_id, hash);
  -- user_id preenchido: uma pessoa. token preenchido: o link da pasta.
  CREATE TABLE IF NOT EXISTS file_shares (
    id         TEXT   PRIMARY KEY,
    org_id     TEXT   NOT NULL,
    node_id    TEXT   NOT NULL REFERENCES file_nodes(id) ON DELETE CASCADE,
    user_id    TEXT,
    token      TEXT,
    role       TEXT   NOT NULL DEFAULT 'view',
    expires_at BIGINT,
    created_by TEXT,
    created_at BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_file_shares_user ON file_shares (node_id, user_id) WHERE user_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_file_shares_link ON file_shares (node_id) WHERE token IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_file_shares_token ON file_shares (token) WHERE token IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_file_shares_person ON file_shares (org_id, user_id);
  -- Número que sobe a cada mudança na área (files-sync.js). O banco cuida disso
  -- para nenhum caminho de escrita esquecer de avisar o app do computador.
  CREATE TABLE IF NOT EXISTS file_revs (org_id TEXT NOT NULL, area TEXT NOT NULL, rev BIGINT NOT NULL, PRIMARY KEY (org_id, area));
  CREATE OR REPLACE FUNCTION file_nodes_rev() RETURNS trigger LANGUAGE plpgsql AS $rev$ BEGIN
    INSERT INTO file_revs (org_id, area, rev) SELECT DISTINCT org_id, area, 1 FROM changed ORDER BY org_id, area
      ON CONFLICT (org_id, area) DO UPDATE SET rev = file_revs.rev + 1;
    RETURN NULL;
  END $rev$;
  DROP TRIGGER IF EXISTS file_nodes_rev_ins ON file_nodes;
  DROP TRIGGER IF EXISTS file_nodes_rev_old ON file_nodes;
  DROP TRIGGER IF EXISTS file_nodes_rev_new ON file_nodes;
  DROP TRIGGER IF EXISTS file_nodes_rev_del ON file_nodes;
  CREATE TRIGGER file_nodes_rev_ins AFTER INSERT ON file_nodes REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION file_nodes_rev();
  CREATE TRIGGER file_nodes_rev_old AFTER UPDATE ON file_nodes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION file_nodes_rev();
  CREATE TRIGGER file_nodes_rev_new AFTER UPDATE ON file_nodes REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION file_nodes_rev();
  CREATE TRIGGER file_nodes_rev_del AFTER DELETE ON file_nodes REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION file_nodes_rev();`;

// Nome como a pessoa escreveu, menos o que Windows e macOS não aceitam.
function cleanName(raw) {
  const s = String(raw || '').normalize('NFC').replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '').replace(/^\s+|[\s.]+$/g, '');
  if (s.length <= NAME_MAX) return s;
  const ext = (/\.[A-Za-z0-9]{1,10}$/.exec(s) || [''])[0];
  return s.slice(0, NAME_MAX - ext.length).trimEnd() + ext;
}

function createTree({ pool }) {
  const newId = () => crypto.randomBytes(12).toString('hex');
  const one = async (c, sql, args) => (await c.query(sql, args)).rows[0] || null;
  const all = async (c, sql, args) => (await c.query(sql, args)).rows;

  async function tx(fn) {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }
  // Uma mudança por vez em cada área: dispensa tratar nome repetido por corrida.
  const lockArea = (c, orgId, area) => c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [`${orgId}/${area}`]);

  /* Da raiz até o item. null se ele, ou alguma pasta acima, foi excluído. */
  async function pathOf(c, orgId, id) {
    const rows = await all(c, `WITH RECURSIVE up AS (
        SELECT n.*, 0 AS d FROM file_nodes n WHERE id = $1 AND org_id = $2
        UNION ALL SELECT p.*, up.d + 1 FROM file_nodes p JOIN up ON p.id = up.parent_id WHERE up.d < 100
      ) SELECT * FROM up ORDER BY d DESC`, [id, orgId]);
    return rows.length && rows.every(r => r.deleted_at === null) ? rows : null;
  }
  async function folderIn(c, orgId, area, id) {
    if (!id) return [];
    const p = ID_RE.test(id) ? await pathOf(c, orgId, id) : null;
    const f = p && p[p.length - 1];
    if (!f || f.area !== area || f.kind !== 'folder') throw fail('NO_FOLDER', 'Esta pasta não existe mais.');
    return p;
  }
  const sibling = (c, orgId, area, parentId, name) => one(c,
    `SELECT * FROM file_nodes WHERE org_id = $1 AND area = $2 AND COALESCE(parent_id, '') = $3 AND LOWER(name) = LOWER($4) AND deleted_at IS NULL`, [orgId, area, parentId || '', name]);
  async function freeName(c, orgId, area, parentId, name) {
    const m = /^(.*?)(\.[A-Za-z0-9]{1,10})?$/s.exec(name);
    for (let i = 1; ; i++) {
      const tail = (i > 1 ? ` (${i})` : '') + (m[2] || '');
      const candidate = m[1].slice(0, NAME_MAX - tail.length) + tail;
      if (!(await sibling(c, orgId, area, parentId, candidate))) return candidate;
    }
  }
  async function insertNode(c, n) {
    const id = newId(), now = Date.now();
    return one(c, `INSERT INTO file_nodes (id, org_id, area, parent_id, kind, name, created_by, created_at, updated_by, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$7,$8) RETURNING *`, [id, n.orgId, n.area, n.parentId || null, n.kind, n.name, n.userId || null, now]);
  }

  async function ensureArea(orgId, area) {
    const fresh = await pool.query('INSERT INTO file_areas (org_id, area, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [orgId, area, Date.now()]);
    if (!fresh.rowCount || area[0] !== 'c') return;
    await tx(async (c) => {
      await lockArea(c, orgId, area);
      for (const name of DEFAULT_FOLDERS) if (!(await sibling(c, orgId, area, null, name))) await insertNode(c, { orgId, area, kind: 'folder', name });
    });
  }

  /* Pasta existente com o mesmo nome é aproveitada: subir a mesma pasta duas vezes não duplica. */
  async function ensureFolders({ orgId, area, parentId, names, userId }) {
    return tx(async (c) => {
      await lockArea(c, orgId, area);
      const path = await folderIn(c, orgId, area, parentId);
      if (path.length + names.length > MAX_DEPTH) throw fail('BAD_NAME', `O limite é de ${MAX_DEPTH} pastas, uma dentro da outra.`);
      let at = parentId || null;
      for (const raw of names) {
        const name = cleanName(raw) || 'Sem nome';
        let f = await sibling(c, orgId, area, at, name);
        if (f && f.kind !== 'folder') f = await insertNode(c, { orgId, area, parentId: at, kind: 'folder', name: await freeName(c, orgId, area, at, name), userId });
        at = (f || await insertNode(c, { orgId, area, parentId: at, kind: 'folder', name, userId })).id;
      }
      return at;
    });
  }
  async function createFolder({ orgId, area, parentId, name, userId }) {
    return tx(async (c) => {
      await lockArea(c, orgId, area);
      const path = await folderIn(c, orgId, area, parentId);
      if (path.length + 1 > MAX_DEPTH) throw fail('BAD_NAME', `O limite é de ${MAX_DEPTH} pastas, uma dentro da outra.`);
      if (await sibling(c, orgId, area, parentId, name)) throw fail('EXISTS', 'Já existe um item com esse nome aqui.');
      return insertNode(c, { orgId, area, parentId, kind: 'folder', name, userId });
    });
  }

  /* Fim de um envio, dentro da mesma transação que registra o conteúdo. */
  async function commitFile(c, u, hash, size) {
    if (u.sync) return commitSync(c, u, hash, size);
    let parentId = u.parent_id;
    const area = (parentId && (await pathOf(c, u.org_id, parentId))?.pop().area) || u.area; // a pasta pode ter ido para outro cliente
    await lockArea(c, u.org_id, area);
    // A pasta pode ter sido excluída durante um envio longo: cai na raiz da área, nunca se perde.
    if (parentId && (await pathOf(c, u.org_id, parentId))?.pop().area !== area) parentId = null;
    let node = await sibling(c, u.org_id, area, parentId, u.name);
    if (node && node.kind === 'file' && node.hash === hash) return node; // mesmo conteúdo, ou finish repetido
    if (!node || node.kind !== 'file') {
      const name = node ? await freeName(c, u.org_id, area, parentId, u.name) : u.name;
      node = await insertNode(c, { orgId: u.org_id, area, parentId, kind: 'file', name, userId: u.user_id });
    }
    return addVersion(c, node, { hash, size, userId: u.user_id });
  }
  /* Envio do app do computador. u.sync: { baseId, baseHash, conflictName }.
     Só vira versão nova se a daqui ainda for a que a pessoa tinha. Se outra
     pessoa mudou antes, entra ao lado, com outro nome: nada é substituído. */
  async function commitSync(c, u, hash, size) {
    const s = u.sync;
    const place = async () => {
      const base = s.baseId ? (await pathOf(c, u.org_id, s.baseId))?.pop() : null;
      if (base && base.kind === 'file') return { base, area: base.area, parentId: base.parent_id };
      const dir = u.parent_id ? (await pathOf(c, u.org_id, u.parent_id))?.pop() : null;
      return { base: null, area: dir ? dir.area : u.area, parentId: dir ? dir.id : null };
    };
    const { area } = await place();
    await lockArea(c, u.org_id, area);
    const at = await place(), { base } = at; // alguém pode ter movido enquanto esperava a vez
    if (base && base.hash === hash) return base;
    if (base && base.hash === s.baseHash) return addVersion(c, base, { hash, size, userId: u.user_id });
    const twin = base || await sibling(c, u.org_id, at.area, at.parentId, u.name);
    if (twin && twin.kind === 'file' && twin.hash === hash) return twin;
    const name = twin ? await freeName(c, u.org_id, at.area, at.parentId, s.conflictName || u.name) : u.name;
    const node = await insertNode(c, { orgId: u.org_id, area: at.area, parentId: at.parentId, kind: 'file', name, userId: u.user_id });
    return addVersion(c, node, { hash, size, userId: u.user_id });
  }
  async function addVersion(c, node, { hash, size, userId }) {
    const n = (node.version || 0) + 1, now = Date.now();
    await c.query('INSERT INTO file_versions (node_id, n, org_id, hash, size, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [node.id, n, node.org_id, hash, size, userId, now]);
    return one(c, 'UPDATE file_nodes SET version = $2, hash = $3, size = $4, updated_by = $5, updated_at = $6 WHERE id = $1 RETURNING *', [node.id, n, hash, size, userId, now]);
  }

  /* ── Leitura ── */
  async function getNode(orgId, id, { trashed = false } = {}) {
    if (!ID_RE.test(String(id))) return null;
    if (trashed) return one(pool, 'SELECT * FROM file_nodes WHERE id = $1 AND org_id = $2 AND deleted_at IS NOT NULL', [id, orgId]);
    const p = await pathOf(pool, orgId, id);
    return p && p[p.length - 1];
  }
  async function list({ orgId, area, folderId }) {
    const path = await folderIn(pool, orgId, area, folderId);
    const items = await all(pool, `SELECT n.*, (SELECT COUNT(*) FROM file_nodes k WHERE k.parent_id = n.id AND k.deleted_at IS NULL) AS children,
        EXISTS (SELECT 1 FROM file_shares s WHERE s.node_id = n.id AND (s.expires_at IS NULL OR s.expires_at > $4)) AS shared
      FROM file_nodes n WHERE org_id = $1 AND area = $2 AND COALESCE(parent_id, '') = $3 AND deleted_at IS NULL`, [orgId, area, folderId || '', Date.now()]);
    return { path, items };
  }
  const listTrash = ({ orgId, area }) => all(pool, 'SELECT n.*, 0 AS children FROM file_nodes n WHERE org_id = $1 AND area = $2 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500', [orgId, area]);
  const versions = (nodeId) => all(pool, 'SELECT * FROM file_versions WHERE node_id = $1 ORDER BY n DESC', [nodeId]);
  const version = (nodeId, n) => one(pool, 'SELECT * FROM file_versions WHERE node_id = $1 AND n = $2', [nodeId, n]);
  /* Itens visíveis: desce das raízes e para nas pastas excluídas. */
  const ALIVE = `WITH RECURSIVE alive AS (
      SELECT id, area, parent_id, kind, name, size FROM file_nodes WHERE org_id = $1 AND area = ANY($2) AND parent_id IS NULL AND deleted_at IS NULL
      UNION ALL SELECT k.id, k.area, k.parent_id, k.kind, k.name, k.size FROM file_nodes k JOIN alive a ON k.parent_id = a.id WHERE k.deleted_at IS NULL)`;
  const folders = (orgId, area) => all(pool, `${ALIVE} SELECT id, parent_id, name FROM alive WHERE kind = 'folder'`, [orgId, [area]]);
  const totals = (orgId, areas) => all(pool, `${ALIVE} SELECT area, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM alive WHERE kind = 'file' GROUP BY area`, [orgId, areas]);

  /* Busca por parte do nome, sem diferenciar acento nem maiúscula. */
  const DE = 'áàâãäéèêëíìîïóòôõöúùûüçñ', PARA = 'aaaaaeeeeiiiiooooouuuucn';
  const search = (orgId, areas, q, limit) => all(pool, `WITH RECURSIVE alive AS (
      SELECT id, ARRAY[]::text[] AS folders, name FROM file_nodes WHERE org_id = $1 AND area = ANY($2) AND parent_id IS NULL AND deleted_at IS NULL
      UNION ALL SELECT k.id, a.folders || a.name, k.name FROM file_nodes k JOIN alive a ON k.parent_id = a.id WHERE k.deleted_at IS NULL)
    SELECT n.*, a.folders, (SELECT COUNT(*) FROM file_nodes k WHERE k.parent_id = n.id AND k.deleted_at IS NULL) AS children
    FROM alive a JOIN file_nodes n ON n.id = a.id
    WHERE STRPOS(TRANSLATE(LOWER(n.name), $4, $5), TRANSLATE(LOWER($3), $4, $5)) > 0
    ORDER BY n.kind DESC, n.updated_at DESC LIMIT $6`, [orgId, areas, q, DE, PARA, limit]);

  /* Tudo o que está dentro de uma pasta, com o caminho a partir dela. */
  const inside = (orgId, id, limit) => all(pool, `WITH RECURSIVE down AS (
      SELECT id, kind, name AS path, hash, size, updated_at FROM file_nodes WHERE org_id = $1 AND parent_id = $2 AND deleted_at IS NULL
      UNION ALL SELECT k.id, k.kind, d.path || '/' || k.name, k.hash, k.size, k.updated_at FROM file_nodes k JOIN down d ON k.parent_id = d.id WHERE k.deleted_at IS NULL)
    SELECT * FROM down ORDER BY path LIMIT $3`, [orgId, id, limit]);

  /* ── Sincronização (files-sync.js) ── */
  const revs = async (orgId, areas) => new Map((await all(pool, 'SELECT area, rev FROM file_revs WHERE org_id = $1 AND area = ANY($2)', [orgId, areas])).map(r => [r.area, Number(r.rev)]));
  const snapshot = (orgId, area, root) => all(pool, `WITH RECURSIVE alive AS (
      SELECT * FROM file_nodes WHERE org_id = $1 AND area = $2 AND COALESCE(parent_id, '') = $3 AND deleted_at IS NULL
      UNION ALL SELECT k.* FROM file_nodes k JOIN alive a ON k.parent_id = a.id WHERE k.deleted_at IS NULL)
    SELECT id, parent_id, kind, name, hash, size, updated_at FROM alive`, [orgId, area, root || '']);
  /* Exclui só se tudo ali dentro ainda for o que a pessoa tinha. seen: sha256
     das linhas "id:hash", em ordem. */
  async function trashSeen(node, userId, seen) {
    return tx(async (c) => {
      await lockArea(c, node.org_id, node.area);
      const rows = await all(c, `WITH RECURSIVE down AS (
          SELECT id, hash FROM file_nodes WHERE id = $1 AND deleted_at IS NULL
          UNION ALL SELECT k.id, k.hash FROM file_nodes k JOIN down d ON k.parent_id = d.id WHERE k.deleted_at IS NULL)
        SELECT id, hash FROM down`, [node.id]);
      const now = crypto.createHash('sha256').update(rows.map(r => `${r.id}:${r.hash || ''}`).sort().join('\n')).digest('hex');
      if (now !== seen) throw fail('CHANGED', 'Outra pessoa mexeu neste item. Nada foi excluído.');
      await c.query('UPDATE file_nodes SET deleted_at = $2, deleted_by = $3 WHERE id = $1 AND deleted_at IS NULL', [node.id, Date.now(), userId]);
    });
  }

  /* ── Compartilhamento ── */
  const UP = `WITH RECURSIVE up AS (
      SELECT id, parent_id, name, 0 AS d FROM file_nodes WHERE id = $2 AND org_id = $1
      UNION ALL SELECT p.id, p.parent_id, p.name, up.d + 1 FROM file_nodes p JOIN up ON p.id = up.parent_id WHERE up.d < 100)`;
  /* O que a pessoa pode numa pasta ou arquivo, por ele ou por uma pasta acima.
     root: a mais alta compartilhada com ela, de onde não sobe.
     editRoot: a mais alta que ela edita, que pode estar dentro de outra só para ver. */
  async function shareFor(orgId, userId, nodeId) {
    const rows = await all(pool, `${UP} SELECT up.id, s.role FROM up JOIN file_shares s ON s.node_id = up.id AND s.user_id = $3 ORDER BY up.d DESC`, [orgId, nodeId, userId]);
    return rows.length ? { role: rows.some(r => r.role === 'edit') ? 'edit' : 'view', root: rows[0].id, editRoot: rows.find(r => r.role === 'edit')?.id } : null;
  }
  const sharesOf = (orgId, nodeId) => all(pool, `${UP} SELECT s.*, up.name AS node_name, up.d FROM up JOIN file_shares s ON s.node_id = up.id ORDER BY up.d, s.created_at`, [orgId, nodeId]);
  const sharedWith = (orgId, userId) => all(pool, `SELECT n.*, s.role AS share_role, s.created_by AS share_by,
      (SELECT COUNT(*) FROM file_nodes k WHERE k.parent_id = n.id AND k.deleted_at IS NULL) AS children
    FROM file_shares s JOIN file_nodes n ON n.id = s.node_id WHERE s.org_id = $1 AND s.user_id = $2 AND n.deleted_at IS NULL ORDER BY LOWER(n.name) LIMIT 500`, [orgId, userId]);
  async function sharePerson(node, userId, role, by) {
    const { rows } = await pool.query(`INSERT INTO file_shares (id, org_id, node_id, user_id, role, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (node_id, user_id) WHERE user_id IS NOT NULL DO UPDATE SET role = EXCLUDED.role RETURNING (xmax = 0) AS fresh`, [newId(), node.org_id, node.id, userId, role, by, Date.now()]);
    return rows[0].fresh;
  }
  const unsharePerson = (node, userId) => pool.query('DELETE FROM file_shares WHERE node_id = $1 AND user_id = $2', [node.id, userId]);
  // Ligar de novo muda só a validade. Desligar apaga: o link antigo nunca volta a valer.
  const shareLink = (node, expiresAt, by) => pool.query(`INSERT INTO file_shares (id, org_id, node_id, token, expires_at, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (node_id) WHERE token IS NOT NULL DO UPDATE SET expires_at = EXCLUDED.expires_at`, [newId(), node.org_id, node.id, crypto.randomBytes(18).toString('base64url'), expiresAt, by, Date.now()]);
  const unshareLink = (node) => pool.query('DELETE FROM file_shares WHERE node_id = $1 AND token IS NOT NULL', [node.id]);
  const byToken = (token) => (TOKEN_RE.test(token) ? one(pool, 'SELECT * FROM file_shares WHERE token = $1 AND (expires_at IS NULL OR expires_at > $2)', [token, Date.now()]) : null);
  const foldersUnder = (orgId, id) => all(pool, `WITH RECURSIVE down AS (
      SELECT id, parent_id, name FROM file_nodes WHERE org_id = $1 AND parent_id = $2 AND kind = 'folder' AND deleted_at IS NULL
      UNION ALL SELECT k.id, k.parent_id, k.name FROM file_nodes k JOIN down d ON k.parent_id = d.id WHERE k.kind = 'folder' AND k.deleted_at IS NULL)
    SELECT * FROM down`, [orgId, id]);
  const trail = (orgId, id) => (ID_RE.test(String(id)) ? pathOf(pool, orgId, id) : null);

  /* ── Mudanças ── */
  async function change(node, { name, parentId, area = node.area, userId }) {
    return tx(async (c) => {
      for (const a of [...new Set([node.area, area])].sort()) await lockArea(c, node.org_id, a); // sempre na mesma ordem: duas mudanças nunca se travam
      const to = parentId === undefined ? node.parent_id : (parentId || null), as = name === undefined ? node.name : name;
      if (parentId !== undefined) {
        const path = await folderIn(c, node.org_id, area, to);
        if (path.some(p => p.id === node.id)) throw fail('BAD_MOVE', 'Uma pasta não pode ir para dentro dela mesma.');
        // Sem este limite, mover em etapas passaria do que pathOf alcança, e daria para fechar um círculo.
        const { h } = node.kind !== 'folder' || !to ? { h: 0 } : await one(c, `WITH RECURSIVE down AS (
            SELECT id, 1 AS d FROM file_nodes WHERE id = $1
            UNION ALL SELECT k.id, down.d + 1 FROM file_nodes k JOIN down ON k.parent_id = down.id WHERE k.kind = 'folder' AND down.d <= ${MAX_DEPTH})
          SELECT MAX(d) AS h FROM down`, [node.id]);
        if (path.length + h > MAX_DEPTH) throw fail('BAD_MOVE', `O limite é de ${MAX_DEPTH} pastas, uma dentro da outra.`);
      }
      const clash = await sibling(c, node.org_id, area, to, as);
      if (clash && clash.id !== node.id) throw fail('EXISTS', 'Já existe um item com esse nome aqui.');
      // Foi para outro cliente ou equipe: leva tudo o que tem dentro, inclusive o que está na lixeira.
      if (area !== node.area) await c.query(`WITH RECURSIVE down AS (
          SELECT id FROM file_nodes WHERE id = $1 UNION ALL SELECT k.id FROM file_nodes k JOIN down d ON k.parent_id = d.id)
        UPDATE file_nodes SET area = $2, parent_id = CASE WHEN id = $1 THEN $3 ELSE parent_id END, name = CASE WHEN id = $1 THEN $4 ELSE name END
        WHERE id IN (SELECT id FROM down)`, [node.id, area, to, as]);
      return one(c, 'UPDATE file_nodes SET name = $2, parent_id = $3, updated_by = $4, updated_at = $5 WHERE id = $1 RETURNING *', [node.id, as, to, userId, Date.now()]);
    });
  }
  /* Cópia de um arquivo ou de uma pasta inteira. O conteúdo é o mesmo no disco
     (não ocupa espaço de novo). Leva só a versão atual e nenhum compartilhamento. */
  async function copy(node, { area, parentId, userId }) {
    return tx(async (c) => {
      for (const a of [...new Set([node.area, area])].sort()) await lockArea(c, node.org_id, a); // a origem não pode ser excluída de vez no meio
      const path = await folderIn(c, node.org_id, area, parentId);
      // Lê tudo antes de gravar: copiar uma pasta para dentro dela mesma não entra em laço.
      const rows = await all(c, `WITH RECURSIVE down AS (
          SELECT id, parent_id, kind, name, hash, size, 1 AS d FROM file_nodes WHERE id = $1 AND deleted_at IS NULL
          UNION ALL SELECT k.id, k.parent_id, k.kind, k.name, k.hash, k.size, down.d + 1 FROM file_nodes k JOIN down ON k.parent_id = down.id WHERE k.deleted_at IS NULL)
        SELECT * FROM down ORDER BY d LIMIT $2`, [node.id, COPY_MAX + 1]);
      if (!rows.length) throw fail('BAD_ID', 'Este item não existe mais.');
      if (rows.length > COPY_MAX) throw fail('BAD_NAME', `O limite é de ${COPY_MAX.toLocaleString('pt-BR')} itens por cópia. Copie em partes.`);
      if (path.length + rows.reduce((m, r) => (r.kind === 'folder' ? Math.max(m, r.d) : m), 0) > MAX_DEPTH) throw fail('BAD_NAME', `O limite é de ${MAX_DEPTH} pastas, uma dentro da outra.`);
      const ids = new Map(rows.map(r => [r.id, newId()])), now = Date.now();
      rows[0].name = await freeName(c, node.org_id, area, parentId, node.name);
      await c.query(`INSERT INTO file_nodes (id, org_id, area, parent_id, kind, name, version, hash, size, created_by, created_at, updated_by, updated_at)
        SELECT x.id, $1, $2, x.parent_id, x.kind, x.name, CASE WHEN x.kind = 'file' THEN 1 END, x.hash, x.size, $3, $4, $3, $4
        FROM UNNEST($5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::bigint[]) AS x (id, parent_id, kind, name, hash, size)`,
      [node.org_id, area, userId, now, rows.map(r => ids.get(r.id)), rows.map((r, i) => (i ? ids.get(r.parent_id) : parentId || null)), rows.map(r => r.kind), rows.map(r => r.name), rows.map(r => r.hash), rows.map(r => r.size)]);
      const list = rows.filter(r => r.kind === 'file');
      await c.query(`INSERT INTO file_versions (node_id, n, org_id, hash, size, created_by, created_at)
        SELECT x.id, 1, $1, x.hash, x.size, $2, $3 FROM UNNEST($4::text[], $5::text[], $6::bigint[]) AS x (id, hash, size)`,
      [node.org_id, userId, now, list.map(r => ids.get(r.id)), list.map(r => r.hash), list.map(r => r.size)]);
      return { id: ids.get(node.id) };
    });
  }
  const trash = (node, userId) => pool.query('UPDATE file_nodes SET deleted_at = $2, deleted_by = $3 WHERE id = $1 AND deleted_at IS NULL', [node.id, Date.now(), userId]);
  async function restore(node) {
    return tx(async (c) => {
      await lockArea(c, node.org_id, node.area);
      // A pasta de origem pode ter sido excluída também: volta para a raiz.
      const to = node.parent_id && (await pathOf(c, node.org_id, node.parent_id)) ? node.parent_id : null;
      const name = await freeName(c, node.org_id, node.area, to, node.name);
      return one(c, 'UPDATE file_nodes SET deleted_at = NULL, deleted_by = NULL, parent_id = $2, name = $3 WHERE id = $1 RETURNING *', [node.id, to, name]);
    });
  }
  /* Exclui de vez um item da lixeira, com tudo o que há dentro e todas as versões.
     Devolve o que saiu; o conteúdo é apagado por files.js, se mais ninguém usa. */
  async function purge(node) {
    return tx(async (c) => {
      await lockArea(c, node.org_id, node.area);
      const rows = await all(c, `WITH RECURSIVE down AS (
          SELECT id FROM file_nodes WHERE id = $1 AND org_id = $2 AND area = $3 AND deleted_at IS NOT NULL
          UNION ALL SELECT k.id FROM file_nodes k JOIN down d ON k.parent_id = d.id)
        SELECT id FROM down`, [node.id, node.org_id, node.area]);
      if (!rows.length) throw fail('BAD_ID', 'Este item não está mais na lixeira.');
      const ids = rows.map(r => r.id);
      const hashes = (await all(c, 'SELECT DISTINCT hash FROM file_versions WHERE node_id = ANY($1)', [ids])).map(r => r.hash);
      await c.query('DELETE FROM file_nodes WHERE id = $1', [node.id]); // o que há dentro vai junto (cascade)
      return { ids, hashes };
    });
  }
  const restoreVersion = (node, v, userId) => tx(async (c) => {
    await lockArea(c, node.org_id, node.area);
    const now = await one(c, 'SELECT * FROM file_nodes WHERE id = $1', [node.id]);
    return now.hash === v.hash ? now : addVersion(c, now, { hash: v.hash, size: v.size, userId });
  });
  /* Item restaurado de dentro de uma pasta vencida já saiu dela, então o
     cascade só leva o que continuava na lixeira junto com a pasta. */
  const purgeTrash = async () => (await pool.query('DELETE FROM file_nodes WHERE deleted_at < $1', [Date.now() - TRASH_DAYS * 864e5])).rowCount;
  async function purgeOrg(orgId) {
    for (const t of ['file_shares', 'file_versions', 'file_nodes', 'file_areas', 'file_revs']) await pool.query(`DELETE FROM ${t} WHERE org_id = $1`, [orgId]);
  }

  return { init: () => pool.query(SCHEMA), tx, ensureArea, ensureFolders, createFolder, commitFile, getNode, list, listTrash, versions, version, folders, totals, search, inside, shareFor, sharesOf, sharedWith, sharePerson, unsharePerson, shareLink, unshareLink, byToken, foldersUnder, trail, change, copy, revs, snapshot, trashSeen, trash, restore, restoreVersion, purge, purgeTrash, purgeOrg };
}

/* ── Rotas ── */
function setupTreeRoutes(app, { tree, files, guard, route, areaInfo, canAccess, mime, inlineSafe, orgs, orgActive = () => true, orgPeople = () => [], onShare, shareLimit = (req, res, next) => next(), zipLimit = (req, res, next) => next() }) {
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const view = (n) => ({
    id: n.id, kind: n.kind, name: n.name, parentId: n.parent_id, version: n.version, size: num(n.size), children: n.children === undefined ? undefined : Number(n.children),
    createdBy: n.created_by, createdAt: num(n.created_at), updatedBy: n.updated_by, updatedAt: num(n.updated_at), deletedBy: n.deleted_by || undefined, deletedAt: num(n.deleted_at) || undefined, shared: n.shared || undefined
  });
  const notFound = (res) => res.status(404).json({ error: 'Este item não existe mais.', code: 'gone' });
  const alive = (share) => !share.expires_at || Number(share.expires_at) > Date.now();
  const onlyView = () => fail('NO_EDIT', 'Você pode ver esta pasta, mas não mudar o que está nela.');
  // Freelancer nunca entra pela equipe: só no que foi compartilhado com ele.
  const inTeam = (user, area) => !user.isFreelancer && canAccess(user, area);
  const areaOf = (req, raw) => { const a = String(raw || ''); return AREA_RE.test(a) && inTeam(req.user, a) ? a : null; };

  /* O que a pessoa pode neste item: { role: 'team' | 'edit' | 'view', root } ou null.
     Na lixeira, quem recebeu a pasta só alcança o que saiu de dentro dela. */
  async function access(req, node) {
    if (inTeam(req.user, node.area)) return { role: 'team', root: null };
    if (node.deleted_at === null) return tree.shareFor(req.org.id, req.user.id, node.id);
    return node.parent_id && (await tree.trail(req.org.id, node.parent_id)) ? tree.shareFor(req.org.id, req.user.id, node.parent_id) : null;
  }
  const RANK = { view: 1, edit: 2, team: 3 };
  async function check(req, node, need) {
    const a = node && await access(req, node);
    if (!a) throw fail('BAD_ID', 'Este item não existe mais.');
    if (RANK[a.role] < RANK[need]) throw onlyView();
    return a;
  }
  /* De onde a tela está olhando: um cliente, uma equipe ou uma pasta
     compartilhada com a pessoa ("s:<id>"). Nesta, ela não vê o que há acima. */
  async function scopeOf(req, raw, need = 'view') {
    const area = areaOf(req, raw), id = (SHARED_RE.exec(String(raw || '')) || [])[1];
    if (area) return { area, root: null, role: 'team' };
    const node = id && await tree.getNode(req.org.id, id);
    if (!node || node.kind !== 'folder') throw fail(id ? 'NO_FOLDER' : 'BAD_ID', id ? 'Esta pasta não existe mais ou deixou de ser compartilhada com você.' : 'Cliente ou equipe não encontrado.');
    const a = await access(req, node);
    if (!a) throw fail('NO_FOLDER', 'Esta pasta não existe mais ou deixou de ser compartilhada com você.');
    if (RANK[a.role] < RANK[need]) throw onlyView();
    return { area: node.area, root: node.id, role: a.role, node };
  }
  /* Pasta de destino dentro do que a pessoa enxerga; sem pasta, a primeira. */
  async function folderOf(req, scope, id) {
    if (!id) return scope.root;
    if (!scope.root) return String(id);
    const path = await tree.trail(req.org.id, id);
    if (!path || !path.some(x => x.id === scope.root)) throw fail('NO_FOLDER', 'Esta pasta não existe mais.');
    return String(id);
  }
  const within = (items, root) => (root ? items.map(i => (i.parentId === root ? { ...i, parentId: null } : i)) : items);
  const withArea = (pick, need, fn) => route(async (req, res) => fn(req, res, await scopeOf(req, pick(req), need)));
  const withNode = (need, fn, opts) => route(async (req, res) => {
    const node = await tree.getNode(req.org.id, req.params.id, opts);
    return fn(req, res, node, await check(req, node, need));
  });
  // A pasta compartilhada em si é de quem compartilhou: quem recebeu muda só o que há dentro.
  const notRoot = (node, a) => { if (a.role !== 'team' && (a.root === node.id || a.editRoot === node.id)) throw fail('NO_EDIT', 'Só a equipe dona da pasta pode mudar a própria pasta.'); };
  /* Destino de mover e copiar. `raw` é o cliente, a equipe ou a pasta
     compartilhada onde a pessoa está; sem ele, fica onde o item já está. */
  async function target(req, node, a, to, raw) {
    const scope = raw ? await scopeOf(req, raw, 'edit') : { area: node.area, root: a.root };
    const parentId = (await folderOf(req, scope, to)) || null;
    if (scope.root) await check(req, await tree.getNode(req.org.id, parentId), 'edit');
    return { area: scope.area, parentId, userId: req.user.id };
  }
  async function move(req, node, a, to, area, name) {
    notRoot(node, a);
    return tree.change(node, { ...await target(req, node, a, to, area), name });
  }
  const readName = (raw) => { const name = cleanName(raw); if (!name) throw fail('BAD_NAME', 'Informe um nome válido.'); return name; };

  app.get('/api/files/areas', guard, route(async (req, res) => {
    const areas = req.user.isFreelancer ? [] : areaInfo(req.user), shared = [];
    for (const n of await tree.sharedWith(req.org.id, req.user.id)) {
      // Quem já é da equipe acha a pasta no lugar dela.
      if (!inTeam(req.user, n.area) && await tree.trail(req.org.id, n.id)) shared.push({ ...view(n), parentId: null, role: n.share_role, by: orgPeople().find(u => u.id === n.share_by)?.name });
    }
    const t = new Map((await tree.totals(req.org.id, areas)).map(r => [r.area, r]));
    res.json({ trashDays: TRASH_DAYS, shared, areas: Object.fromEntries(areas.map(a => [a, { files: Number(t.get(a)?.files || 0), bytes: Number(t.get(a)?.bytes || 0) }])) });
  }));
  app.get('/api/files/search', guard, route(async (req, res) => {
    const q = String(req.query.q || '').normalize('NFC').trim().slice(0, 100);
    const areas = req.query.area ? [areaOf(req, req.query.area)].filter(Boolean) : req.user.isFreelancer ? [] : areaInfo(req.user);
    const rows = q ? await tree.search(req.org.id, areas, q, 201) : [];
    res.json({ more: rows.length > 200, items: rows.slice(0, 200).map(n => ({ ...view(n), area: n.area, where: n.folders })) });
  }));
  app.get('/api/files/list', guard, withArea(req => req.query.area, 'view', async (req, res, scope) => {
    const { area, root, role } = scope, team = role === 'team';
    if (root && team) return res.json({ go: { area, folder: root } }); // aberta por quem é da equipe: vai para o lugar dela
    if (req.query.trash === '1') return !team ? res.status(404).json({ error: 'A lixeira é só da equipe.' }) : res.json({ path: [], items: (await tree.listTrash({ orgId: req.org.id, area })).map(view) });
    if (!root) await tree.ensureArea(req.org.id, area);
    const r = await tree.list({ orgId: req.org.id, area, folderId: await folderOf(req, scope, String(req.query.folder || '')) });
    const here = r.path[r.path.length - 1], shared = team && here ? (await tree.sharesOf(req.org.id, here.id)).some(alive) : undefined;
    const path = r.path.map(p => ({ id: p.id, name: p.name })), from = root ? path.findIndex(p => p.id === root) + 1 : 0;
    res.json({ role, shared, name: root ? scope.node.name : undefined, path: path.slice(from), items: within(r.items.map(view), root).map(i => (team ? i : { ...i, shared: undefined })) });
  }));
  app.get('/api/files/folders', guard, withArea(req => req.query.area, 'view', async (req, res, { area, root }) => {
    const rows = root ? await tree.foldersUnder(req.org.id, root) : await tree.folders(req.org.id, area);
    res.json({ folders: within(rows.map(f => ({ id: f.id, parentId: f.parent_id, name: f.name })), root) });
  }));
  app.post('/api/files/folders', guard, withArea(req => (req.body || {}).area, 'edit', async (req, res, scope) => {
    res.status(201).json(view(await tree.createFolder({ orgId: req.org.id, area: scope.area, parentId: await folderOf(req, scope, req.body.parentId), name: readName(req.body.name), userId: req.user.id })));
  }));
  app.patch('/api/files/nodes/:id', guard, withNode('edit', async (req, res, node, a) => {
    const b = req.body || {};
    notRoot(node, a);
    const name = b.name === undefined ? undefined : readName(b.name);
    // Lugar e nome mudam juntos: o nome antigo pode já existir no lugar novo.
    if (b.parentId !== undefined) node = await move(req, node, a, b.parentId, b.area, name);
    else if (name !== undefined) node = await tree.change(node, { name, userId: req.user.id });
    res.json(view(node));
  }));
  app.delete('/api/files/nodes/:id', guard, withNode('edit', async (req, res, node, a) => { notRoot(node, a); await tree.trash(node, req.user.id); res.json({ deleted: true }); }));
  app.post('/api/files/nodes/:id/restore', guard, withNode('edit', async (req, res, node) => res.json(view(await tree.restore(node))), { trashed: true }));
  /* Link de um item: onde ele está hoje, do ponto de vista de quem abriu. Vale mesmo depois de mover ou renomear. */
  app.get('/api/files/nodes/:id/place', guard, withNode('view', (req, res, node, a) => {
    const folder = node.kind === 'folder' ? node.id : node.parent_id;
    res.json({ area: a.root ? 's:' + a.root : node.area, folder: folder === a.root ? null : folder, file: node.kind === 'file' ? node.id : null });
  }));
  app.get('/api/files/nodes/:id/versions', guard, withNode('edit', async (req, res, node) => {
    res.json({ current: node.version, items: (await tree.versions(node.id)).map(v => ({ n: v.n, size: Number(v.size), createdBy: v.created_by, createdAt: Number(v.created_at) })) });
  }));
  app.post('/api/files/nodes/:id/versions/:n/restore', guard, withNode('edit', async (req, res, node) => {
    const v = /^\d{1,6}$/.test(req.params.n) ? await tree.version(node.id, Number(req.params.n)) : null;
    return v ? res.json(view(await tree.restoreVersion(node, v, req.user.id))) : notFound(res);
  }));

  /* ── Em lote ── o que der certo fica feito; o resto volta em "failed". */
  const readIds = (raw) => {
    const ids = [...new Set(Array.isArray(raw) ? raw.map(String) : [])];
    if (!ids.length || ids.length > BATCH_MAX) throw fail('BAD_NAME', `Selecione de 1 a ${BATCH_MAX} itens.`);
    return ids;
  };
  const ACTIONS = {
    trash: (req, n, a) => { notRoot(n, a); return tree.trash(n, req.user.id); },
    restore: (req, n) => tree.restore(n),
    purge: (req, n) => files.purgeNode(n, req.user.id),
    move: (req, n, a) => move(req, n, a, req.body.parentId, req.body.area),
    copy: async (req, n, a) => tree.copy(n, await target(req, n, a, req.body.parentId, req.body.area))
  };
  app.post('/api/files/batch', guard, route(async (req, res) => {
    const b = req.body || {}, act = Object.hasOwn(ACTIONS, b.action) ? ACTIONS[b.action] : null;
    if (!act) return res.status(400).json({ error: 'Ação inválida.' });
    const purge = b.action === 'purge', out = new Set(); // out: o que já saiu com a pasta em que estava
    // Não tem volta: só pela plataforma. Uma chave do app do computador que vaze não apaga nada de vez.
    if (purge && req.desktop) return res.status(403).json({ error: 'Para excluir de vez, use o reWork no navegador.', code: 'scope' });
    const done = [], failed = [], made = []; // made: as cópias criadas
    for (const id of readIds(b.ids)) {
      try {
        if (out.has(id)) { done.push(id); continue; }
        const node = await tree.getNode(req.org.id, id, { trashed: purge || b.action === 'restore' });
        const r = await act(req, node, await check(req, node, purge ? 'team' : b.action === 'copy' ? 'view' : 'edit')); // copiar não mexe no original
        if (purge) r.forEach(x => out.add(x));
        if (b.action === 'copy') made.push(r.id);
        done.push(id);
      } catch (e) {
        if (!e.code || !/^[A-Z_]+$/.test(e.code)) throw e;
        failed.push({ id, error: e.message });
      }
    }
    res.json({ done, failed, made });
  }));

  /* ── ZIP ── o POST confere tudo e devolve um código; o GET com o código é o
     download nativo do navegador. O acesso é conferido de novo na hora. */
  const zips = new Map();
  async function zipItems(orgId, ids, may) {
    const items = [], used = new Set();
    let root = null;
    const add = (n, path) => {
      if (items.length >= ZIP_MAX_FILES) throw fail('BAD_NAME', `O limite é de ${ZIP_MAX_FILES.toLocaleString('pt-BR')} arquivos por download. Baixe em partes.`);
      items.push({ path, size: Number(n.size || 0), at: Number(n.updated_at), hash: n.hash });
    };
    for (const id of ids) {
      const n = await tree.getNode(orgId, id);
      if (!n || !(await may(n))) continue; // excluído enquanto a pessoa escolhia
      root = root || n;
      // Resultados de busca podem ter o mesmo nome em pastas diferentes.
      const m = n.kind === 'file' ? /^(.*?)(\.[A-Za-z0-9]{1,10})?$/s.exec(n.name) : [0, n.name, ''];
      let name = n.name;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${m[1]} (${i})${m[2] || ''}`;
      used.add(name.toLowerCase());
      if (n.kind === 'file') { add(n, name); continue; }
      add(n, name + '/');
      for (const k of await tree.inside(orgId, n.id, ZIP_MAX_FILES + 1)) add(k, `${name}/${k.path}${k.kind === 'folder' ? '/' : ''}`);
    }
    if (!items.length) throw fail('BAD_ID', 'Este item não existe mais.');
    for (const i of items) if (i.hash && (await files.storage.blobSize(orgId, i.hash)) !== i.size) throw fail('MISSING', `O conteúdo de ${i.path} não foi encontrado no servidor.`);
    const up = used.size > 1 && root.parent_id ? await tree.getNode(orgId, root.parent_id) : null, parent = up && (await may(up)) ? up : null;
    const name = used.size === 1 ? root.name : parent ? parent.name : 'Arquivos';
    return { name: name + '.zip', items: items.map(i => ({ ...i, open: () => createReadStream(files.storage.blobPath(orgId, i.hash), { highWaterMark: 1024 * 1024 }) })) };
  }
  app.post('/api/files/zip', guard, route(async (req, res) => {
    const ids = readIds((req.body || {}).ids), z = await zipItems(req.org.id, ids, n => access(req, n));
    for (const [k, v] of zips) if (v.until < Date.now()) zips.delete(k);
    const code = crypto.randomBytes(18).toString('hex');
    zips.set(code, { ids, userId: req.user.id, orgId: req.org.id, until: Date.now() + ZIP_TTL_MS });
    res.json({ code, name: z.name, files: z.items.filter(i => i.hash).length });
  }));
  const orgFromQuery = (req, res, next) => { if (req.query.org && !req.headers['x-org-id']) req.headers['x-org-id'] = String(req.query.org); next(); };
  const attach = (res, name) => {
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    res.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`);
  };
  app.get('/api/files/zip/:code', orgFromQuery, guard, route(async (req, res) => {
    const z = zips.get(String(req.params.code));
    if (!z || z.until < Date.now() || z.userId !== req.user.id || z.orgId !== req.org.id) return res.status(404).json({ error: 'Este download venceu. Peça de novo.' });
    await sendZip(res, await zipItems(req.org.id, z.ids, n => access(req, n)));
  }));
  async function sendZip(res, { name, items }) {
    const zip = createZip(items);
    res.set('Content-Type', 'application/zip');
    res.set('Content-Length', String(zip.size));
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    attach(res, name);
    await pipeline(Readable.from(zip.chunks(), { objectMode: false, highWaterMark: 1024 * 1024 }), res).catch(e => {
      if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('[files] zip:', e.message); // cancelar o download não é erro
    });
  }

  /* ── Conteúdo ── <img>, <video> e download nativo não mandam o cabeçalho
     X-Org-Id: a organização vem em ?org=. requireAuth confere o vínculo igual. */
  const extOf = (name) => (/\.([A-Za-z0-9]{1,10})$/.exec(name) || [])[1]?.toLowerCase() || '';
  const send = (res, file) => new Promise((resolve, reject) => res.sendFile(file, { dotfiles: 'allow', cacheControl: false, lastModified: false, etag: false }, e => {
    if (!e || res.headersSent) return resolve(); // conexão fechada no meio do download
    reject(e.code === 'ENOENT' ? fail('MISSING', 'O conteúdo deste arquivo não foi encontrado no servidor.') : e);
  }));
  // old: pode abrir versões antigas. Quem só vê recebe sempre a atual.
  async function content(req, res, node, old) {
    if (node.kind !== 'file') return notFound(res);
    const v = req.query.v && old ? (/^\d{1,6}$/.test(req.query.v) ? await tree.version(node.id, Number(req.query.v)) : null) : { hash: node.hash, n: node.version };
    if (!v) return notFound(res);
    const ext = extOf(node.name), safe = inlineSafe.has(ext);
    const etag = `"${v.hash}"`;
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('ETag', etag);
    res.set('Cache-Control', 'private, no-cache');
    // HTML, SVG e afins nunca abrem na origem do app: sempre baixam.
    res.set('Content-Type', safe ? (mime[ext] || 'application/octet-stream') : 'application/octet-stream');
    if (!safe) res.set('Content-Security-Policy', 'sandbox');
    if (!safe || req.query.dl === '1') attach(res, node.name);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    await send(res, files.storage.blobPath(node.org_id, v.hash));
  }
  app.get('/api/files/nodes/:id/content', orgFromQuery, guard, withNode('view', (req, res, node, a) => content(req, res, node, a.role !== 'view')));
  /* Vídeo e documento levam alguns segundos na 1ª vez: passou da espera, responde
     503 e a tela pede de novo, sem segurar a conexão do navegador. */
  const THUMB_WAIT_MS = 2500;
  const soon = (job) => { let t; return Promise.race([job, new Promise(r => { t = setTimeout(r, THUMB_WAIT_MS, undefined); })]).finally(() => clearTimeout(t)); };
  const later = (res) => res.status(503).set('Retry-After', '3').set('Cache-Control', 'no-store').end();
  const picture = (res, file) => {
    res.set('Content-Type', 'image/webp');
    res.set('Cache-Control', 'private, max-age=2592000, immutable'); // a URL leva a versão (?v=)
    return send(res, file);
  };
  async function thumb(req, res, node) {
    if (node.kind !== 'file') return res.status(404).end();
    const file = await soon(files.thumbs.thumb(node.org_id, node.hash, node.name, node.size, Number(req.query.w) > 480 ? 2048 : 480));
    if (file === undefined) return later(res);
    return file ? picture(res, file) : res.status(404).end(); // sem miniatura: a tela mostra o ícone do tipo
  }
  app.get('/api/files/nodes/:id/thumb', orgFromQuery, guard, withNode('view', thumb));
  // Folha de quadros do vídeo, para a barra de tempo do reprodutor.
  async function story(req, res, node) {
    const s = node.kind === 'file' ? await soon(files.thumbs.story(node.org_id, node.hash, node.name, node.size)) : null;
    if (s === undefined) return later(res);
    if (!s) return res.status(404).end();
    return req.query.img === '1' ? picture(res, s.img) : res.set('Cache-Control', 'no-store').json(s.meta);
  }
  app.get('/api/files/nodes/:id/story', orgFromQuery, guard, withNode('view', story));

  /* ── Compartilhar ── só a equipe dona decide quem entra. */
  const sharing = async (req, node) => {
    const rows = await tree.sharesOf(req.org.id, node.id), own = rows.filter(r => r.node_id === node.id), link = own.find(r => r.token);
    return {
      people: own.filter(r => r.user_id).map(r => ({ userId: r.user_id, role: r.role })),
      link: link ? { token: link.token, expiresAt: num(link.expires_at), expired: !alive(link) } : null,
      above: rows.filter(r => r.node_id !== node.id && alive(r)).map(r => ({ folder: r.node_name, userId: r.user_id || undefined, role: r.role, link: !!r.token })),
      team: orgPeople().filter(u => inTeam(u, node.area)).map(u => u.id)
    };
  };
  const withShare = (fn) => withNode('team', async (req, res, node) => {
    if (node.kind !== 'folder') return res.status(400).json({ error: 'Só dá para compartilhar pastas.' });
    await fn(req, node);
    res.json(await sharing(req, node));
  });
  app.get('/api/files/nodes/:id/shares', guard, withShare(() => {}));
  app.put('/api/files/nodes/:id/shares/:userId', guard, withShare(async (req, node) => {
    const role = req.body && req.body.role, person = orgPeople().find(u => u.id === req.params.userId);
    if (role !== 'view' && role !== 'edit') throw fail('BAD_NAME', 'Escolha entre ver e editar.');
    if (!person) throw fail('BAD_ID', 'Esta pessoa não está na organização.');
    if (inTeam(person, node.area)) throw fail('EXISTS', 'Esta pessoa já tem acesso pela equipe.');
    if (await tree.sharePerson(node, person.id, role, req.user.id) && onShare) onShare(person.id, node, req.user);
  }));
  app.delete('/api/files/nodes/:id/shares/:userId', guard, withShare((req, node) => tree.unsharePerson(node, req.params.userId)));
  app.put('/api/files/nodes/:id/link', guard, withShare((req, node) => {
    const days = req.body && req.body.days;
    if (days !== null && ![7, 30, 90].includes(days)) throw fail('BAD_NAME', 'Escolha uma validade da lista.');
    return tree.shareLink(node, days ? Date.now() + days * 864e5 : null, req.user.id);
  }));
  app.delete('/api/files/nodes/:id/link', guard, withShare((req, node) => tree.unshareLink(node)));

  /* ── Link público ── sem login e só leitura: a pasta, o que há dentro e nada
     de quem enviou, versões antigas ou pastas acima. */
  const withLink = (fn) => [shareLimit, route(async (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const s = await tree.byToken(String(req.params.token));
    const root = s && orgs.has(s.org_id) && orgActive(s.org_id) ? await tree.getNode(s.org_id, s.node_id) : null;
    if (!root) return res.status(404).json({ error: 'Este link não existe mais ou venceu.', code: 'gone' });
    return fn(req, res, root);
  })];
  const inLink = async (root, id) => {
    const path = await tree.trail(root.org_id, id), at = path ? path.findIndex(x => x.id === root.id) : -1;
    return at < 0 ? null : path.slice(at);
  };
  const withLinkNode = (fn) => withLink(async (req, res, root) => {
    const path = await inLink(root, req.params.id);
    return path ? fn(req, res, path[path.length - 1]) : notFound(res);
  });
  app.get('/shared/:token', (req, res) => {
    res.set('Cache-Control', 'no-cache').set('X-Robots-Tag', 'noindex, nofollow').set('Referrer-Policy', 'no-referrer');
    res.sendFile(join(__dirname, 'public', 'shared.html'));
  });
  app.get('/api/share/:token', withLink(async (req, res, root) => {
    const path = await inLink(root, req.query.folder ? String(req.query.folder) : root.id);
    if (!path || path[path.length - 1].kind !== 'folder') return notFound(res);
    const { items } = await tree.list({ orgId: root.org_id, area: root.area, folderId: path[path.length - 1].id });
    res.set('Cache-Control', 'no-store').json({
      path: path.map(x => ({ id: x.id, name: x.name })),
      items: items.map(n => ({ id: n.id, kind: n.kind, name: n.name, version: n.version, size: num(n.size), children: Number(n.children), updatedAt: num(n.updated_at) }))
    });
  }));
  app.get('/api/share/:token/nodes/:id/content', withLinkNode((req, res, node) => content(req, res, node, false)));
  app.get('/api/share/:token/nodes/:id/thumb', withLinkNode(thumb));
  app.get('/api/share/:token/nodes/:id/story', withLinkNode(story));
  app.get('/api/share/:token/nodes/:id/zip', zipLimit, withLinkNode(async (req, res, node) => sendZip(res, await zipItems(node.org_id, [node.id], () => true))));

  return { scopeOf, folderOf, check, notRoot, within, inTeam };
}

module.exports = { createTree, setupTreeRoutes, cleanName, AREA_RE };
