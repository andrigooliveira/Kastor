/*! reWork (Kastor) — Copyright (c) 2026 Andrigo Oliveira. Todos os direitos reservados.
    Software proprietário: uso, cópia, modificação ou distribuição sem autorização
    expressa e por escrito do autor são proibidos. Ver LICENSE. */
/* ───────────────────────────────────────────────────────────────
   reWork — Camada de persistência PostgreSQL (via `pg`)

   Modelo híbrido:
     - Tabela genérica `entities` guarda cada entidade como (type, id, workspace_id, JSONB)
       com índice em (type, workspace_id). Listagens por workspace ficam O(log n).
     - Tabela `notifications` é dedicada (escrita frequente, busca por usuário).
     - Tabela `password_resets` separada por mesmo motivo.
     - Tabela `kv` pra flags simples (versão de schema, install:completed, etc.).
     - Tabelas `auth_*` guardam senhas (cifradas), sessões (só o hash do
       token) e chaves de acesso (WebAuthn). Antes viviam em data/auth.enc.

   Por que assim e não tabelas por entidade?
     - Schema permanece flexível enquanto o código ainda evolui.
     - Servidor continua operando entidades como objetos JS, sem ORM.
     - Migração futura pra colunas dedicadas em hot paths é localizada.

   Conexão:
     - Lê `DATABASE_URL` do ambiente (formato postgres://user:pass@host:port/db).
     - Alternativa: passar { connectionString, ssl, max } pra createStore.
     - Sem DATABASE_URL nem overrides, `pg` cai nos padrões PG* (PGHOST, PGUSER, …).
   ─────────────────────────────────────────────────────────────── */
const { Pool } = require('pg');

const ENTITY_TYPES = [
  'workspaces', 'users', 'clients', 'projects', 'flows',
  'demands', 'roles', 'positions', 'templates', 'webhooks', 'schedules', 'clientTemplates',
  'recurrings', 'listas', 'demandTypes', 'googleEvents', 'tasks',
  'passwords', 'passwordFolders', 'passwordAudits', 'posts',
  'discordChannels',
  'formTemplates', 'formResponses', 'dashboards',
  // Kastor Docs — editor de texto colaborativo interno. Cada writerDocument
  // guarda { id, workspaceId, title, icon, ownerId, permissions[], content (PM JSON),
  // updatedAt, createdAt, archived, deletedAt }. Conteúdo colaborativo (Yjs
  // binary) virá em tabela dedicada quando entrar Fase 2 — por ora JSON serve.
  'writerDocuments',
  // Convites por e-mail: { id, email, name, kind, role, position, workspaces[],
  // tokenHash, tokenEnc, invitedBy, expiresAt, acceptedAt, revokedAt, ... }.
  'invites',
  // reWork Console (platform-console.js): superadmins da plataforma, pedidos
  // da lista de espera e o registro de ações do console.
  'platformAdmins', 'accessRequests', 'platformAudit',
  // Organizações (tenancy.js): a organização e o vínculo pessoa ↔ organização
  // (nível de permissão, squads, área e cargo naquela organização).
  'organizations', 'memberships',
  // Suporte (support.js): chamados abertos no app e respondidos no console.
  'supportTickets',
  // Objetivos e metas, da organização (orgId) ou de uma equipe (workspaceId).
  'goals',
  // Financeiro da organização (orgId): valor mensal do contrato de cada cliente
  // (fora do cliente, que chega pra todo o time), retrato mensal da soma dos
  // contratos e metas de receita mensal da organização ou de uma equipe.
  'clientFees', 'contractSnapshots', 'revenueGoals',
  // Protótipos (prototypes.js): sites estáticos pra aprovação, com link
  // externo de prazo curto. Os arquivos ficam em DATA_DIR/prototypes.
  'prototypes',
  // Briefing de criativo (um por demanda): { id, demandId, workspaceId,
  // status, version, data (ver public/js/briefing-schema.js), ... }.
  'briefings',
  // reWork Presentations (decks.js): { id, workspaceId, clientId, projectId,
  // title, ownerId, theme, slides[] (JSON pra lista/link público/PDF),
  // yState (Yjs em base64, fonte de verdade da edição em tempo real), ... }.
  'decks'
];

function createStore(config = {}) {
  const pool = new Pool({
    connectionString: config.connectionString || process.env.DATABASE_URL,
    ssl: config.ssl !== undefined ? config.ssl : sslFromEnv(),
    max: config.max || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });

  // Log de erros de conexões ociosas — sem isso, um erro em conexão idle
  // do pool derruba o processo (default do Node em unhandled 'error').
  pool.on('error', err => console.error('[pg pool] erro em conexão idle:', err.message));

  /* ── SCHEMA ──
     CREATE TABLE IF NOT EXISTS é idempotente — seguro rodar todo boot. */
  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS entities (
        type          TEXT   NOT NULL,
        id            TEXT   NOT NULL,
        workspace_id  TEXT,
        data          JSONB  NOT NULL,
        updated_at    BIGINT NOT NULL,
        PRIMARY KEY (type, id)
      );
      CREATE INDEX IF NOT EXISTS idx_entities_type_ws
        ON entities (type, workspace_id);
      CREATE INDEX IF NOT EXISTS idx_entities_type_updated
        ON entities (type, updated_at DESC);

      CREATE TABLE IF NOT EXISTS notifications (
        id          TEXT   PRIMARY KEY,
        user_id     TEXT   NOT NULL,
        data        JSONB  NOT NULL,
        is_read     BOOLEAN NOT NULL DEFAULT FALSE,
        created_at  BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notif_user_created
        ON notifications (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notif_user_read
        ON notifications (user_id, is_read);
      -- "Limpar" no sino só dispensa: a notificação some do painel e continua
      -- no histórico completo (tela Notificações).
      ALTER TABLE notifications ADD COLUMN IF NOT EXISTS dismissed BOOLEAN NOT NULL DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS password_resets (
        token       TEXT   PRIMARY KEY,
        user_id     TEXT   NOT NULL,
        expires_at  BIGINT NOT NULL,
        used        BOOLEAN NOT NULL DEFAULT FALSE,
        created_at  BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pwreset_expires
        ON password_resets (expires_at);

      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT
      );

      /* Credenciais e sessões (secure-store.js mantém tudo em memória e
         grava aqui). secret = {salt, hash} cifrado com a chave mestra, então
         um vazamento só do banco não expõe nem os hashes. Sessão guarda só o
         SHA-256 do token — o token em si vive apenas no cookie. */
      CREATE TABLE IF NOT EXISTS auth_credentials (
        user_id     TEXT   PRIMARY KEY,
        secret      TEXT   NOT NULL,
        updated_at  BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash    TEXT   PRIMARY KEY,
        user_id       TEXT   NOT NULL,
        created_at    BIGINT NOT NULL,
        expires_at    BIGINT,
        last_seen_at  BIGINT,
        data          JSONB  NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
        ON auth_sessions (user_id);
      CREATE TABLE IF NOT EXISTS auth_webauthn (
        user_id        TEXT  NOT NULL,
        credential_id  TEXT  NOT NULL,
        data           JSONB NOT NULL,
        PRIMARY KEY (user_id, credential_id)
      );

      /* Snapshots diários de marketing por (client, platform, campaign, date).
         Ingestão via webhook do n8n. Cada linha = fotografia do dia.
         Guarda métricas em colunas dedicadas (queries por período/agregação
         ficam SQL puro) e o payload cru em raw pra evolução futura de campos
         sem migração. Índice (client_id, date) cobre o padrão de leitura
         principal: "todos os snapshots de X entre A e B". */
      CREATE TABLE IF NOT EXISTS marketing_snapshots (
        client_id           TEXT   NOT NULL,
        platform            TEXT   NOT NULL,
        campaign            TEXT   NOT NULL,
        date                DATE   NOT NULL,
        spend               NUMERIC,
        avg_daily           NUMERIC,
        leads               NUMERIC,
        cpl                 NUMERIC,
        impressions         NUMERIC,
        reach               NUMERIC,
        clicks              NUMERIC,
        cpm                 NUMERIC,
        cpc                 NUMERIC,
        profile_visits      NUMERIC,
        new_followers       NUMERIC,
        proj_spend_campaign NUMERIC,
        proj_leads_campaign NUMERIC,
        monthly_budget      NUMERIC,
        proj_spend_account  NUMERIC,
        proj_leads_account  NUMERIC,
        alert_status        TEXT,
        alert_analysis      TEXT,
        raw                 JSONB,
        ingested_at         BIGINT NOT NULL,
        PRIMARY KEY (client_id, platform, campaign, date)
      );
      CREATE INDEX IF NOT EXISTS idx_mkt_client_date
        ON marketing_snapshots (client_id, date DESC);
    `);

    // Tuning de autovacuum nas tabelas HOT.
    //
    //   entities: cada edição de demanda/projeto/etc. é UPSERT — dead tuples
    //             acumulam rápido. Default do Postgres é vacuum a 20% da
    //             tabela morta; pra tabela quente isso é tarde e index scans
    //             degradam entre passadas.
    //   notifications: INSERT constante + UPDATE (mark as read) + DELETE (trim).
    //                  Mesmo padrão.
    //
    // Reduz vacuum de 20% → 5%, analyze de 10% → 2%. ALTER TABLE SET com
    // storage parameter é metadata-only (sem rewrite/lock long) — idempotente,
    // seguro rodar todo boot.
    await pool.query(`
      ALTER TABLE entities SET (
        autovacuum_vacuum_scale_factor = 0.05,
        autovacuum_analyze_scale_factor = 0.02
      );
      ALTER TABLE notifications SET (
        autovacuum_vacuum_scale_factor = 0.05,
        autovacuum_analyze_scale_factor = 0.02
      );
    `);
  }

  /* ── TRANSAÇÃO ──
     Reserva uma conexão do pool, roda a callback em transação. Faz rollback
     em caso de erro. A callback recebe um cliente `pg` conectado. */
  async function transaction(cb) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await cb(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally {
      client.release();
    }
  }

  // ── ENTIDADES ──
  // Extrator de workspace_id pra cada tipo. Entidades globais devolvem null.
  function workspaceIdOf(type, entity) {
    if (!entity) return null;
    // Tipos globais: não têm workspaceId no índice — visíveis a todos os usuários.
    // clientTemplates são compartilhados entre workspaces (por design de UX).
    if (type === 'workspaces' || type === 'roles' || type === 'users' ||
        type === 'positions' || type === 'clientTemplates' || type === 'demandTypes') return null;
    return entity.workspaceId || null;
  }

  async function upsert(type, entity, client) {
    if (!entity || !entity.id) throw new Error('upsert: entity sem id');
    const wsId = workspaceIdOf(type, entity);
    const runner = client || pool;
    await runner.query(
      `INSERT INTO entities (type, id, workspace_id, data, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (type, id) DO UPDATE
         SET workspace_id = EXCLUDED.workspace_id,
             data         = EXCLUDED.data,
             updated_at   = EXCLUDED.updated_at`,
      [type, entity.id, wsId, JSON.stringify(entity), Date.now()]
    );
  }

  async function upsertMany(type, list) {
    if (!list || !list.length) return;
    await transaction(async client => {
      for (const entity of list) await upsert(type, entity, client);
    });
  }

  async function remove(type, id, client) {
    const runner = client || pool;
    await runner.query('DELETE FROM entities WHERE type = $1 AND id = $2', [type, id]);
  }

  async function get(type, id) {
    const r = await pool.query(
      'SELECT data FROM entities WHERE type = $1 AND id = $2',
      [type, id]
    );
    // pg já parseia jsonb — data vem como objeto, não string.
    return r.rows.length ? r.rows[0].data : null;
  }

  async function listByType(type) {
    const r = await pool.query('SELECT data FROM entities WHERE type = $1', [type]);
    return r.rows.map(row => row.data);
  }

  async function listByWorkspace(type, wsId) {
    const r = await pool.query(
      'SELECT data FROM entities WHERE type = $1 AND workspace_id = $2',
      [type, wsId]
    );
    return r.rows.map(row => row.data);
  }

  // Carrega todas as entidades pra um objeto compatível com o `db` em memória
  // que o restante do código já espera (chaves: workspaces, users, demands, etc).
  //
  // Queries paralelas via Promise.all — pool de 10 conexões absorve tranquilo
  // as ~24 (uma por tipo). Antes era serial: cada round-trip (~20-50ms) somava
  // pra 500ms-1.2s de boot. Paralelo cai pra a query mais lenta + overhead.
  async function loadAllToCache() {
    const out = { notifications: [] }; // notifications viajam por endpoint dedicado
    await Promise.all(ENTITY_TYPES.map(async t => {
      out[t] = await listByType(t);
    }));
    return out;
  }

  // Aplica um lote de operações (upserts e removes) em UMA transação.
  // Usado pelo flushDirty no server pra batchar writes concorrentes.
  async function applyBatch(items) {
    if (!items || !items.length) return;
    await transaction(async client => {
      for (const it of items) {
        if (it.op === 'upsert') await upsert(it.type, it.entity, client);
        else await remove(it.type, it.id, client);
      }
    });
  }

  // ── NOTIFICAÇÕES ──
  async function insertNotification(n) {
    await pool.query(
      `INSERT INTO notifications (id, user_id, data, is_read, created_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)`,
      [n.id, n.userId, JSON.stringify(n), !!n.read, Date.parse(n.createdAt) || Date.now()]
    );
  }
  // Sem includeDismissed: só o que ainda está no sino. Com: histórico completo.
  async function listNotificationsFor(userId, limit = 100, { includeDismissed = false } = {}) {
    const r = await pool.query(
      `SELECT id, data, is_read, dismissed FROM notifications
       WHERE user_id = $1 ${includeDismissed ? '' : 'AND NOT dismissed'}
       ORDER BY created_at DESC LIMIT $2`,
      [userId, limit]
    );
    return r.rows.map(row => {
      const obj = row.data;
      obj.read = !!row.is_read;
      obj.dismissed = !!row.dismissed;
      return obj;
    });
  }
  async function markNotificationRead(id) {
    await pool.query('UPDATE notifications SET is_read = TRUE WHERE id = $1', [id]);
  }
  /* Marca UMA notificação como lida, mas só se pertencer ao usuário informado.
     Retorna a notificação (com read=true) ou null se não achou / não é do usuário.
     Evita o padrão "busca 500 pra validar 1 id" com uma query só. */
  async function markNotificationReadIfOwner(id, userId) {
    const r = await pool.query(
      `UPDATE notifications SET is_read = TRUE
       WHERE id = $1 AND user_id = $2
       RETURNING id, data, is_read`,
      [id, userId]
    );
    if (!r.rows.length) return null;
    const row = r.rows[0];
    const obj = row.data;
    obj.read = !!row.is_read;
    return obj;
  }
  async function markAllNotificationsReadFor(userId) {
    await pool.query('UPDATE notifications SET is_read = TRUE WHERE user_id = $1', [userId]);
  }
  async function dismissAllNotificationsFor(userId) {
    await pool.query('UPDATE notifications SET dismissed = TRUE, is_read = TRUE WHERE user_id = $1 AND NOT dismissed', [userId]);
  }
  async function deleteAllNotificationsFor(userId) {
    await pool.query('DELETE FROM notifications WHERE user_id = $1', [userId]);
  }
  // Organização excluída de vez: some com o sino dela (todas as pessoas).
  async function deleteNotificationsForOrg(orgId) {
    await pool.query("DELETE FROM notifications WHERE data->>'orgId' = $1", [orgId]);
  }
  // Comentário excluído: some com as notificações que nasceram dele. As antigas
  // (de antes do commentId) casam pela demanda + tipo + trecho do texto.
  // Retorna os donos afetados, pra atualizar o sino deles na hora.
  async function deleteNotificationsForComments(demandId, commentIds, legacyTexts = []) {
    if (!commentIds.length) return [];
    const r = await pool.query(
      `DELETE FROM notifications
       WHERE data->>'commentId' = ANY($1::text[])
          OR (data->>'commentId' IS NULL AND data->>'demandId' = $2
              AND data->>'type' IN ('mention', 'thread_reply', 'watch_comment', 'reaction')
              AND data->>'commentText' = ANY($3::text[]))
       RETURNING user_id`,
      [commentIds, demandId, legacyTexts.filter(Boolean)]
    );
    return [...new Set(r.rows.map(row => row.user_id))];
  }
  async function trimNotificationsFor(userId, keep) {
    // Mantém as `keep` notificações mais recentes, apaga o resto.
    await pool.query(
      `DELETE FROM notifications
       WHERE id IN (
         SELECT id FROM notifications
         WHERE user_id = $1
         ORDER BY created_at DESC
         OFFSET $2
       )`,
      [userId, keep]
    );
  }

  // ── PASSWORD RESETS ──
  async function insertReset(rec) {
    await pool.query(
      `INSERT INTO password_resets (token, user_id, expires_at, used, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [rec.token, rec.userId, rec.expiresAt, !!rec.used, Date.parse(rec.createdAt) || Date.now()]
    );
  }
  async function getReset(token) {
    const r = await pool.query(
      'SELECT user_id, expires_at, used FROM password_resets WHERE token = $1',
      [token]
    );
    if (!r.rows.length) return null;
    const row = r.rows[0];
    return { userId: row.user_id, expiresAt: Number(row.expires_at), used: !!row.used };
  }
  async function markResetUsed(token) {
    await pool.query('UPDATE password_resets SET used = TRUE WHERE token = $1', [token]);
  }
  async function cleanupResets() {
    await pool.query(
      'DELETE FROM password_resets WHERE used = TRUE OR expires_at < $1',
      [Date.now()]
    );
  }

  // ── KV simples (flags de instalação, versão de schema, etc.) ──
  async function getKv(k) {
    const r = await pool.query('SELECT v FROM kv WHERE k = $1', [k]);
    return r.rows.length ? r.rows[0].v : null;
  }
  async function setKv(k, v) {
    await pool.query(
      `INSERT INTO kv (k, v) VALUES ($1, $2)
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`,
      [k, String(v)]
    );
  }

  // ── CREDENCIAIS / SESSÕES (secure-store.js) ──
  async function authLoadAll() {
    const [c, s, w] = await Promise.all([
      pool.query('SELECT user_id, secret FROM auth_credentials'),
      pool.query('SELECT token_hash, user_id, created_at, expires_at, last_seen_at, data FROM auth_sessions'),
      pool.query('SELECT user_id, credential_id, data FROM auth_webauthn')
    ]);
    return { credentials: c.rows, sessions: s.rows, webauthn: w.rows };
  }
  async function authUpsertCredential(userId, secret, client) {
    await (client || pool).query(
      `INSERT INTO auth_credentials (user_id, secret, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET secret = EXCLUDED.secret, updated_at = EXCLUDED.updated_at`,
      [userId, secret, Date.now()]
    );
  }
  async function authDeleteCredential(userId) {
    await pool.query('DELETE FROM auth_credentials WHERE user_id = $1', [userId]);
  }
  async function authUpsertSession(rec, client) {
    await (client || pool).query(
      `INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, last_seen_at, data)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (token_hash) DO UPDATE
         SET expires_at = EXCLUDED.expires_at, last_seen_at = EXCLUDED.last_seen_at, data = EXCLUDED.data`,
      [rec.tokenHash, rec.userId, rec.createdAt, rec.expiresAt || null, rec.lastSeenAt || null, JSON.stringify(rec.data || {})]
    );
  }
  async function authDeleteSession(tokenHash) {
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [tokenHash]);
  }
  async function authDeleteSessionsForUser(userId, exceptHash) {
    if (exceptHash) await pool.query('DELETE FROM auth_sessions WHERE user_id = $1 AND token_hash <> $2', [userId, exceptHash]);
    else await pool.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
  }
  async function authDeleteExpiredSessions(now) {
    await pool.query('DELETE FROM auth_sessions WHERE expires_at IS NOT NULL AND expires_at <= $1', [now]);
  }
  async function authUpsertWebauthn(userId, credentialId, data, client) {
    await (client || pool).query(
      `INSERT INTO auth_webauthn (user_id, credential_id, data) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (user_id, credential_id) DO UPDATE SET data = EXCLUDED.data`,
      [userId, credentialId, JSON.stringify(data)]
    );
  }
  async function authDeleteWebauthn(userId, credentialId) {
    if (credentialId == null) await pool.query('DELETE FROM auth_webauthn WHERE user_id = $1', [userId]);
    else await pool.query('DELETE FROM auth_webauthn WHERE user_id = $1 AND credential_id = $2', [userId, credentialId]);
  }

  async function ping() { await pool.query('SELECT 1'); }
  async function close() { await pool.end(); }

  // ── MARKETING SNAPSHOTS ──
  // Colunas gravadas por upsertMarketingSnapshots (ordem importa: casa com o
  // array de valores montado abaixo). Manter sincronizado com o CREATE TABLE.
  const MKT_COLS = [
    'client_id','platform','campaign','date','spend','avg_daily','leads','cpl',
    'impressions','reach','clicks','cpm','cpc','profile_visits','new_followers',
    'proj_spend_campaign','proj_leads_campaign','monthly_budget',
    'proj_spend_account','proj_leads_account','alert_status','alert_analysis',
    'raw','ingested_at'
  ];
  async function upsertMarketingSnapshots(rows) {
    if (!rows || !rows.length) return { inserted: 0, updated: 0 };
    // Batch UPSERT via multi-row INSERT ... ON CONFLICT. Uma tx só, evitando
    // N round-trips. Postgres retorna xmax=0 quando inseriu, !=0 quando update.
    const now = Date.now();
    const values = [];
    const params = [];
    let p = 1;
    for (const r of rows) {
      const rowParams = [
        r.client_id, r.platform, r.campaign, r.date,
        r.spend, r.avg_daily, r.leads, r.cpl,
        r.impressions, r.reach, r.clicks, r.cpm, r.cpc,
        r.profile_visits, r.new_followers,
        r.proj_spend_campaign, r.proj_leads_campaign, r.monthly_budget,
        r.proj_spend_account, r.proj_leads_account,
        r.alert_status, r.alert_analysis,
        r.raw ? JSON.stringify(r.raw) : null,
        now
      ];
      const placeholders = rowParams.map((_, i) => {
        // raw é JSONB — precisa de cast explícito.
        if (i === 22) return `$${p + i}::jsonb`;
        return `$${p + i}`;
      });
      values.push(`(${placeholders.join(',')})`);
      params.push(...rowParams);
      p += rowParams.length;
    }
    const updateSet = MKT_COLS
      .filter(c => !['client_id','platform','campaign','date'].includes(c))
      .map(c => `${c} = EXCLUDED.${c}`).join(',\n             ');
    const sql = `
      INSERT INTO marketing_snapshots (${MKT_COLS.join(',')})
      VALUES ${values.join(',')}
      ON CONFLICT (client_id, platform, campaign, date) DO UPDATE
        SET ${updateSet}
      RETURNING (xmax = 0) AS inserted
    `;
    const r = await pool.query(sql, params);
    let inserted = 0, updated = 0;
    for (const row of r.rows) row.inserted ? inserted++ : updated++;
    return { inserted, updated };
  }
  async function listMarketingSnapshots(clientIdOrIds, startDate, endDate) {
    // startDate/endDate: string ISO 'YYYY-MM-DD'. Ambos inclusivos.
    // clientIdOrIds: string única OU array de ids (query multi-cliente do squad).
    const ids = Array.isArray(clientIdOrIds) ? clientIdOrIds : [clientIdOrIds];
    if (!ids.length) return [];
    const r = await pool.query(
      `SELECT ${MKT_COLS.join(',')} FROM marketing_snapshots
       WHERE client_id = ANY($1) AND date >= $2 AND date <= $3
       ORDER BY date ASC, platform ASC, campaign ASC`,
      [ids, startDate, endDate]
    );
    return r.rows.map(row => {
      // Postgres devolve DATE como Date object — normaliza pra 'YYYY-MM-DD'
      // (fuso-safe: usa componentes UTC pra evitar shift no serialize).
      const d = row.date instanceof Date
        ? row.date.toISOString().slice(0, 10)
        : String(row.date);
      const num = v => v === null || v === undefined ? null : Number(v);
      return {
        clientId: row.client_id,
        platform: row.platform,
        campaign: row.campaign,
        date: d,
        spend: num(row.spend),
        avgDaily: num(row.avg_daily),
        leads: num(row.leads),
        cpl: num(row.cpl),
        impressions: num(row.impressions),
        reach: num(row.reach),
        clicks: num(row.clicks),
        cpm: num(row.cpm),
        cpc: num(row.cpc),
        profileVisits: num(row.profile_visits),
        newFollowers: num(row.new_followers),
        projSpendCampaign: num(row.proj_spend_campaign),
        projLeadsCampaign: num(row.proj_leads_campaign),
        monthlyBudget: num(row.monthly_budget),
        projSpendAccount: num(row.proj_spend_account),
        projLeadsAccount: num(row.proj_leads_account),
        alertStatus: row.alert_status,
        alertAnalysis: row.alert_analysis
      };
    });
  }

  return {
    init,
    transaction,
    upsert, upsertMany, remove, get, listByType, listByWorkspace,
    loadAllToCache, applyBatch,
    insertNotification, listNotificationsFor, markNotificationRead, markNotificationReadIfOwner,
    markAllNotificationsReadFor, dismissAllNotificationsFor, deleteAllNotificationsFor, deleteNotificationsForOrg, deleteNotificationsForComments, trimNotificationsFor,
    insertReset, getReset, markResetUsed, cleanupResets,
    getKv, setKv,
    authLoadAll, authUpsertCredential, authDeleteCredential,
    authUpsertSession, authDeleteSession, authDeleteSessionsForUser, authDeleteExpiredSessions,
    authUpsertWebauthn, authDeleteWebauthn,
    upsertMarketingSnapshots, listMarketingSnapshots,
    ping, close,
    _pool: pool // exposto pra inspeção em testes
  };
}

/* SSL padrão: se DATABASE_URL contém "sslmode=require" ou termina em provedor
   conhecido (Neon, Supabase, RDS, etc.), liga SSL sem verificar CA (comum em
   dev e em managed services onde o cert é confiável mas não está na store).
   Passe `ssl: false` explicitamente pra desligar em prod on-premise. */
function sslFromEnv() {
  const url = process.env.DATABASE_URL || '';
  if (!url) return false;
  if (/sslmode=require|sslmode=verify/i.test(url)) return { rejectUnauthorized: false };
  if (/\.(neon\.tech|supabase\.co|rds\.amazonaws\.com|render\.com|railway\.app)/i.test(url)) {
    return { rejectUnauthorized: false };
  }
  return false;
}

module.exports = { createStore, ENTITY_TYPES };
