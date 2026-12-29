/* ───────────────────────────────────────────────────────────────
   KASTOR — Smoke tests
   Roda com: npm test
   Requer Node 18+ (usa fetch global e node:test built-in).

   ATENÇÃO — banco de teste:
   Como o Kastor usa PostgreSQL, os testes precisam de um banco dedicado.
   Setar TEST_DATABASE_URL antes de rodar:

     export TEST_DATABASE_URL="postgres://user:pass@localhost:5432/kastor_test"
     npm test

   Sem essa variável, os testes são pulados com aviso — não bloqueia CI
   quando o banco não está disponível.

   ⚠️ NUNCA aponte pro banco de produção. Os testes truncam tabelas.
   ─────────────────────────────────────────────────────────────── */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DB_URL) {
  console.warn('\n⚠️  TEST_DATABASE_URL não definida — smoke tests pulados.');
  console.warn('   Setar pra rodar: export TEST_DATABASE_URL="postgres://user:pass@host/db_de_teste"\n');
  process.exit(0);
}

// CRÍTICO: definir env vars ANTES do require do server (capturado no module load).
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kastor-test-'));
process.env.KASTOR_DATA_DIR = TEST_DIR;
process.env.DATABASE_URL = TEST_DB_URL;
process.env.FLUXO_SECRET = 'test-secret-for-tests-only-not-prod';
process.env.PORT = '0';
process.env.CONSOLE_SETUP_TOKEN = 'setup-token-de-teste';
process.env.CONSOLE_RECOVERY_TOKEN = 'recuperacao-servidor-de-teste';
// Prazo do e-mail já passou; só vale quando há envio de e-mail (sem SMTP nos
// testes, só no teste do vínculo, que liga um envio falso).
process.env.EMAIL_REQUIRED_AFTER = '2020-01-01T00:00:00Z';

// Pool separado só pra limpar tabelas ANTES do server subir. Sem isso, o boot
// pula o seed (flag install:completed já setada de execução anterior) e o
// admin não existe pra login.
const { Pool } = require('pg');
const _cleanupPool = new Pool({ connectionString: TEST_DB_URL });

let app, server, baseUrl;

const crypto = require('node:crypto');
const LEGACY_TOKEN = 'legacy'.padEnd(48, '0');
/* Grava um auth.enc no formato antigo (mesma cifra do secure-store) e o
   usuário admin direto na tabela entities. */
async function seedLegacyInstall() {
  const { createStore } = require('../db-store');
  const st = createStore({ connectionString: TEST_DB_URL });
  await st.init();
  await st.upsert('users', {
    id: 'admin0legacy', username: 'admin', name: 'Administrador', role: 'Coordenação',
    isAdmin: true, avatar: null, active: true, workspaces: [], email: 'admin@exemplo.com',
    createdAt: new Date().toISOString()
  });
  await st.close();
  const key = crypto.scryptSync(process.env.FLUXO_SECRET, 'fluxo-auth-store', 32);
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('admin123', salt, 64).toString('hex');
  const payload = {
    credentials: { admin0legacy: { salt, hash } },
    tokens: [{ token: LEGACY_TOKEN, userId: 'admin0legacy', createdAt: new Date().toISOString(), expiresAt: Date.now() + 864e5 }],
    webauthn: {}
  };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  fs.writeFileSync(path.join(TEST_DIR, 'auth.enc'), Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64'));
}

test.before(async () => {
  // Limpa tudo pra estado consistente entre execuções.
  // DROP em vez de TRUNCATE porque queremos reset TOTAL — inclusive a flag
  // install:completed do KV pra o seed do admin rodar de novo.
  await _cleanupPool.query(
    `DROP TABLE IF EXISTS entities, notifications, password_resets, kv,
       auth_credentials, auth_sessions, auth_webauthn CASCADE`
  ).catch(() => {});
  // Simula uma base de produção ANTES da migração de credenciais: o admin
  // existe no banco e a senha + uma sessão ativa vivem no data/auth.enc
  // antigo. O boot tem que importar os dois pro Postgres.
  await seedLegacyInstall();
  // Agora sim carrega o server. Init cria as tabelas novas e importa o auth.enc.
  app = require('../server.js');
  await app.ready;
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise(r => server.close(r));
  await _cleanupPool.end().catch(() => {});
  try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch {}
});

async function req(p, opts = {}) {
  const res = await fetch(baseUrl + p, opts);
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body, headers: res.headers };
}
async function postJson(p, payload, extra = {}) {
  return req(p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(extra.headers || {}) },
    body: JSON.stringify(payload)
  });
}

test('GET / devolve HTML do SPA', async () => {
  const r = await fetch(baseUrl + '/');
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(text.toLowerCase().includes('<html'));
});

test('Headers de segurança presentes em todas as respostas', async () => {
  const r = await fetch(baseUrl + '/');
  // Anti-clickjacking
  assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  // Anti MIME-sniffing
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  // CSP
  const csp = r.headers.get('content-security-policy');
  assert.ok(csp, 'esperava header CSP');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'self'/);
  // Referrer policy
  assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  // Permissions
  assert.match(r.headers.get('permissions-policy') || '', /camera=\(self\)/);
});

test('GET /api/inexistente devolve 404 JSON (não HTML do SPA)', async () => {
  const r = await req('/api/inexistente');
  assert.equal(r.status, 404);
  assert.ok(r.body && typeof r.body.error === 'string', 'esperava body.error');
});

test('GET /api/me sem autenticação devolve 401', async () => {
  const r = await req('/api/me');
  assert.equal(r.status, 401);
});

test('POST /api/login com credenciais corretas: 200 + cookie httpOnly', async () => {
  const r = await postJson('/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(r.status, 200);
  assert.ok(r.body && r.body.user, 'esperava body.user');
  assert.equal(r.body.user.username, 'admin');
  const setCookie = r.headers.get('set-cookie') || '';
  assert.match(setCookie, /kastor_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/i);
});

test('POST /api/login com senha errada devolve 401', async () => {
  const r = await postJson('/api/login', { username: 'admin', password: 'errada' });
  assert.equal(r.status, 401);
});

test('GET /api/me com cookie de sessão devolve dados do usuário', async () => {
  const login = await postJson('/api/login', { username: 'admin', password: 'admin123' });
  const setCookie = login.headers.get('set-cookie') || '';
  const sessionCookie = setCookie.split(';')[0]; // só "kastor_session=xyz"
  assert.ok(sessionCookie.startsWith('kastor_session='));

  const me = await req('/api/me', { headers: { Cookie: sessionCookie } });
  assert.equal(me.status, 200);
  assert.equal(me.body.username, 'admin');
  assert.equal(me.body.isAdmin, true);
});

test('POST /api/logout invalida o cookie', async () => {
  const login = await postJson('/api/login', { username: 'admin', password: 'admin123' });
  const sessionCookie = (login.headers.get('set-cookie') || '').split(';')[0];

  const logout = await req('/api/logout', { method: 'POST', headers: { Cookie: sessionCookie } });
  assert.equal(logout.status, 200);

  // O mesmo cookie agora deve dar 401 em /me
  const me = await req('/api/me', { headers: { Cookie: sessionCookie } });
  assert.equal(me.status, 401);
});

test('Persistência Postgres: criar projeto e ler de volta', async () => {
  // Login e obtém cookie
  const login = await postJson('/api/login', { username: 'admin', password: 'admin123' });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  // Cria workspace (admin precisa)
  const ws = await postJson('/api/workspaces', { name: 'Test WS', color: '#7A00FF' }, { headers: { Cookie: cookie } });
  assert.equal(ws.status, 201);
  const wsId = ws.body.id;
  // Cria cliente (projetos agora exigem clientId existente)
  const cli = await postJson('/api/clients', { name: 'ACME', workspaceId: wsId }, { headers: { Cookie: cookie } });
  assert.equal(cli.status, 201);
  // Cria projeto vinculado ao cliente
  const p = await postJson('/api/projects', { name: 'Projeto Teste', clientId: cli.body.id, workspaceId: wsId }, { headers: { Cookie: cookie } });
  assert.equal(p.status, 201);
  assert.equal(p.body.name, 'Projeto Teste');
  // Aguarda o flush do buffer (30ms + margem) antes de ler.
  await new Promise(r => setTimeout(r, 200));
  const list = await req('/api/projects', { headers: { Cookie: cookie } });
  assert.equal(list.status, 200);
  assert.ok(list.body.some(x => x.id === p.body.id), 'projeto criado deve aparecer na listagem');
});

test('Upload extrai base64 pra disco e devolve URL', async () => {
  const login = await postJson('/api/login', { username: 'admin', password: 'admin123' });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  // 1x1 PNG transparente em base64
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const r = await postJson('/api/uploads', { name: 'pixel.png', data: tinyPng }, { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.match(r.body.url, /^\/uploads\/[a-f0-9]+-pixel\.png$/);
  assert.ok(r.body.size > 0);
  // GET o arquivo de volta (com auth) deve devolver os mesmos bytes
  const fileRes = await fetch(baseUrl + r.body.url, { headers: { Cookie: cookie } });
  assert.equal(fileRes.status, 200);
  const got = Buffer.from(await fileRes.arrayBuffer());
  assert.ok(got.length > 0);
});

test('Upload /uploads/* sem auth devolve 401', async () => {
  const r = await fetch(baseUrl + '/uploads/qualquercoisa');
  assert.equal(r.status, 401);
});

async function loginCookie(username, password) {
  const r = await postJson('/api/login', { username, password });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
  return (r.headers.get('set-cookie') || '').split(';')[0];
}
const flushed = () => new Promise(r => setTimeout(r, 250));

test('Migração: sessão antiga do auth.enc continua valendo', async () => {
  const me = await req('/api/me', { headers: { Cookie: 'kastor_session=' + LEGACY_TOKEN } });
  assert.equal(me.status, 200);
  assert.equal(me.body.username, 'admin');
});

test('Dispositivos e login com QR Code', async () => {
  const UA_PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
  const ck = (r) => (r.headers.get('set-cookie') || '').split(';')[0];
  const as = (cookie, ua) => ({ Cookie: cookie, 'User-Agent': ua, 'Content-Type': 'application/json' });
  const lg = await postJson('/api/login', { username: 'admin', password: 'admin123' }, { headers: { 'User-Agent': UA_PHONE } });
  assert.equal(lg.status, 200);
  const phone = ck(lg);
  let list = await req('/api/me/sessions', { headers: as(phone, UA_PHONE) });
  assert.equal(list.status, 200);
  const mine = list.body.sessions.find(s => s.current);
  assert.equal(mine.device, 'iPhone');
  assert.equal(mine.browser, 'Safari');
  assert.equal(mine.via, 'password');
  assert.ok(!/tokenHash|"ua"/.test(JSON.stringify(list.body)), 'sem hash do token nem UA cru');

  // Computador pede o código; só ele tem a chave de consulta.
  const start = await req('/api/login/qr', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA_PC }, body: JSON.stringify({ platformVersion: '15.0.0' }) });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.match(start.body.svg, /<svg/);
  assert.match(start.body.url, /\/qr\/[A-Za-z0-9_-]+$/);
  const { token, pollKey } = start.body;
  const poll = (key = pollKey) => req('/api/login/qr/poll', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA_PC }, body: JSON.stringify({ token, pollKey: key }) });
  assert.equal((await poll()).body.status, 'pending');
  assert.equal((await poll('chave-errada')).status, 410);
  assert.equal((await req('/api/me/qr-login/' + token)).status, 401, 'confirmar exige estar logado');

  // Celular lê: vê de onde veio o pedido; o computador fica sabendo que foi lido.
  const seen = await req('/api/me/qr-login/' + token, { headers: as(phone, UA_PHONE) });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.request.device, 'Windows 11');
  assert.equal(seen.body.request.browser, 'Chrome');
  assert.equal((await poll()).body.status, 'scanned');
  const p1 = await poll();
  assert.ok(!ck(p1), 'sem sessão antes de confirmar');

  const ap = await req(`/api/me/qr-login/${token}/approve`, { method: 'POST', headers: as(phone, UA_PHONE) });
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const done = await poll();
  assert.equal(done.body.status, 'approved', JSON.stringify(done.body));
  const pc = ck(done);
  assert.ok(pc, 'computador recebe a sessão');
  assert.equal((await poll()).status, 410, 'uso único');
  assert.equal((await req(`/api/me/qr-login/${token}/approve`, { method: 'POST', headers: as(phone, UA_PHONE) })).status, 410);
  assert.equal((await req('/api/me', { headers: as(pc, UA_PC) })).body.username, 'admin');

  // Aparece na lista do celular; desconectar derruba a sessão do computador.
  list = await req('/api/me/sessions', { headers: as(phone, UA_PHONE) });
  const pcRow = list.body.sessions.find(s => s.via === 'qr' && !s.current);
  assert.ok(pcRow, JSON.stringify(list.body));
  assert.equal(pcRow.device, 'Windows 11');
  assert.equal((await req(`/api/me/sessions/${mine.id}/revoke`, { method: 'POST', headers: as(phone, UA_PHONE) })).status, 400, 'a atual sai pelo Sair');
  assert.equal((await req(`/api/me/sessions/${pcRow.id}/revoke`, { method: 'POST', headers: as(phone, UA_PHONE) })).status, 200);
  assert.equal((await req('/api/me', { headers: as(pc, UA_PC) })).status, 401);

  // Recusado no celular: o computador fica sabendo e não entra.
  const s2 = (await postJson('/api/login/qr', {})).body;
  assert.equal((await req(`/api/me/qr-login/${s2.token}/deny`, { method: 'POST', headers: as(phone, UA_PHONE) })).status, 200);
  const d2 = await postJson('/api/login/qr/poll', { token: s2.token, pollKey: s2.pollKey });
  assert.equal(d2.body.status, 'denied');
  assert.ok(!ck(d2));

  // App do Windows: recebe a chave no corpo (sem cookie), e ela só abre o Arquivos.
  const s3 = (await postJson('/api/login/qr', { app: 'desktop', name: 'PC da <Ana>' })).body;
  assert.equal((await req(`/api/me/qr-login/${s3.token}`, { headers: as(phone, UA_PHONE) })).body.request.name, 'PC da Ana');
  assert.equal((await req(`/api/me/qr-login/${s3.token}/approve`, { method: 'POST', headers: as(phone, UA_PHONE) })).status, 200);
  const d3 = await postJson('/api/login/qr/poll', { token: s3.token, pollKey: s3.pollKey });
  assert.ok(d3.body.token && !ck(d3));
  const key = { Authorization: 'Bearer ' + d3.body.token };
  assert.equal((await req('/api/files/sync/me', { headers: key })).status, 200);
  for (const p of ['/api/me', '/api/bootstrap', '/api/me/sessions']) assert.equal((await req(p, { headers: key })).status, 403, p);
  const app = (await req('/api/me/sessions', { headers: as(phone, UA_PHONE) })).body.sessions.find(x => x.app === 'desktop');
  assert.equal((await req(`/api/me/sessions/${app.id}/revoke`, { method: 'POST', headers: as(phone, UA_PHONE) })).status, 200);
  assert.equal((await req('/api/files/sync/me', { headers: key })).status, 401);

  // Desconectar os outros: fica só este.
  await loginCookie('admin', 'admin123');
  const ro = await req('/api/me/sessions/revoke-others', { method: 'POST', headers: as(phone, UA_PHONE) });
  assert.equal(ro.status, 200);
  assert.ok(ro.body.revoked >= 1);
  list = await req('/api/me/sessions', { headers: as(phone, UA_PHONE) });
  assert.deepEqual(list.body.sessions.map(s => s.current), [true]);
});

test('Sessões e senhas ficam no Postgres, sem o token em texto', async () => {
  const cookie = await loginCookie('admin', 'admin123');
  const token = cookie.split('=')[1];
  const sha = crypto.createHash('sha256').update(token).digest('hex');
  // A gravação da sessão é assíncrona (fila): espera até 3s pela linha.
  let s;
  for (let i = 0; i < 30; i++) {
    s = await _cleanupPool.query('SELECT user_id, data FROM auth_sessions WHERE token_hash = $1', [sha]);
    if (s.rows.length) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(s.rows.length, 1);
  assert.equal(s.rows[0].user_id, 'admin0legacy');
  const plain = await _cleanupPool.query("SELECT count(*)::int n FROM auth_sessions WHERE token_hash = $1 OR data::text LIKE $2", [token, '%' + token + '%']);
  assert.equal(plain.rows[0].n, 0, 'token em texto não pode estar no banco');
  const c = await _cleanupPool.query('SELECT secret FROM auth_credentials WHERE user_id = $1', ['admin0legacy']);
  assert.equal(c.rows.length, 1);
  assert.ok(!/^[a-f0-9]{128}$/.test(c.rows[0].secret), 'hash da senha deve estar cifrado');
});

test('Login aceita o e-mail da conta', async () => {
  const r = await postJson('/api/login', { username: 'ADMIN@exemplo.com', password: 'admin123' });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.username, 'admin');
});

test('Convite: criar, abrir, aceitar e entrar', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const H = { headers: { Cookie: admin } };
  const ws = await postJson('/api/workspaces', { name: 'Squad Convite' }, H);
  assert.equal(ws.status, 201);

  // Validações de criação
  let r = await postJson('/api/invites', { email: 'nao-e-email', kind: 'equipe', workspaces: [ws.body.id] }, H);
  assert.equal(r.status, 400);
  r = await postJson('/api/invites', { email: 'nova@exemplo.com', kind: 'equipe', workspaces: [] }, H);
  assert.equal(r.status, 400, 'sem squad não pode');
  r = await postJson('/api/invites', { email: 'admin@exemplo.com', kind: 'equipe', workspaces: [ws.body.id] }, H);
  assert.equal(r.status, 409, 'e-mail de conta existente');

  r = await postJson('/api/invites', { email: 'Nova.Pessoa@Exemplo.com', name: 'Nova Pessoa', kind: 'equipe', role: 'Criação', workspaces: [ws.body.id] }, H);
  assert.equal(r.status, 201);
  assert.equal(r.body.invite.email, 'nova.pessoa@exemplo.com');
  assert.equal(r.body.emailSent, false, 'sem SMTP no teste');
  const link = r.body.link;
  const token = link.split('/convite/')[1];
  assert.ok(token && token.length >= 20);

  const dup = await postJson('/api/invites', { email: 'nova.pessoa@exemplo.com', kind: 'equipe', workspaces: [ws.body.id] }, H);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'invite_pending');

  const list = await req('/api/invites', H);
  assert.equal(list.status, 200);
  assert.ok(list.body.invites.some(i => i.email === 'nova.pessoa@exemplo.com' && i.status === 'pending'));
  assert.ok(!JSON.stringify(list.body).includes(token), 'lista não expõe o token');

  const again = await req(`/api/invites/${r.body.invite.id}/link`, H);
  assert.equal(again.body.link, link, 'admin recupera o mesmo link');

  // Público
  const pub = await req('/api/invites/public/' + token);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.email, 'nova.pessoa@exemplo.com');
  assert.equal(pub.body.inviterName, 'Administrador');
  assert.deepEqual(pub.body.squads, ['Squad Convite']);
  assert.equal(pub.body.suggestedUsername, 'nova.pessoa');
  assert.equal((await req('/api/invites/public/' + 'x'.repeat(32))).status, 404);

  const acc = (body) => postJson(`/api/invites/public/${token}/accept`, body);
  assert.equal((await acc({ name: 'Nova', username: 'nova.pessoa', password: 'curta', acceptTerms: true })).status, 400);
  assert.equal((await acc({ name: 'Nova', username: 'admin', password: 'senha-forte-1', acceptTerms: true })).status, 409);
  assert.equal((await acc({ name: 'Nova', username: 'A B', password: 'senha-forte-1', acceptTerms: true })).status, 400);
  assert.equal((await acc({ name: 'Nova', username: 'nova.pessoa', password: 'senha-forte-1' })).status, 400, 'termos');

  const ok = await acc({ name: 'Nova Pessoa', username: 'nova.pessoa', password: 'senha-forte-1', acceptTerms: true });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const cookie = (ok.headers.get('set-cookie') || '').split(';')[0];
  const me = await req('/api/me', { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  assert.equal(me.body.email, 'nova.pessoa@exemplo.com');
  assert.equal(me.body.role, 'Criação');
  assert.deepEqual(me.body.workspaces, [ws.body.id]);
  assert.equal(me.body.isAdmin, false);
  assert.ok(me.body.emailVerifiedAt);
  // Conta nova por convite abre os primeiros passos até concluir/pular
  assert.equal(me.body.onboardingPending, true);
  assert.equal(me.body.onboardingPendingAt, undefined);
  const obDone = await req('/api/me/onboarding/done', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(obDone.status, 200);
  assert.equal(obDone.body.user.onboardingPending, false);
  assert.equal((await req('/api/me', { headers: { Cookie: cookie } })).body.onboardingPending, false);

  // Link usado não serve de novo; o convite sai da lista
  const used = await req('/api/invites/public/' + token);
  assert.equal(used.status, 410);
  assert.equal(used.body.status, 'accepted');
  assert.equal((await acc({ name: 'X', username: 'outra.pessoa', password: 'senha-forte-1', acceptTerms: true })).status, 410);
  const list2 = await req('/api/invites', H);
  assert.ok(!list2.body.invites.some(i => i.email === 'nova.pessoa@exemplo.com'));

  // Entra pelo e-mail; quem não é admin não convida
  const c2 = await loginCookie('nova.pessoa@exemplo.com', 'senha-forte-1');
  const forbidden = await postJson('/api/invites', { email: 'x@exemplo.com', kind: 'equipe', workspaces: [ws.body.id] }, { headers: { Cookie: c2 } });
  assert.equal(forbidden.status, 403);

  // Perfil não troca o e-mail digitando (só com senha + link)
  const clash = await req('/api/me', { method: 'PUT', headers: { Cookie: c2, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@exemplo.com' }) });
  assert.equal(clash.status, 400);
});

test('Convite cancelado não abre', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const H = { headers: { Cookie: admin } };
  const r = await postJson('/api/invites', { email: 'cancelado@exemplo.com', kind: 'admin' }, H);
  assert.equal(r.status, 201);
  const token = r.body.link.split('/convite/')[1];
  const del = await req('/api/invites/' + r.body.invite.id, { method: 'DELETE', headers: { Cookie: admin } });
  assert.equal(del.status, 200);
  const pub = await req('/api/invites/public/' + token);
  assert.equal(pub.status, 410);
  assert.equal(pub.body.status, 'revoked');
});

test('Cadastro manual: e-mail repetido é recusado e senha curta também', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const H = { headers: { Cookie: admin } };
  let r = await postJson('/api/users', { username: 'repetido', password: 'senha-forte-1', name: 'R', email: 'admin@exemplo.com' }, H);
  assert.equal(r.status, 409);
  r = await postJson('/api/users', { username: 'curtinha', password: '123456', name: 'C' }, H);
  assert.equal(r.status, 400);
});

test('Trocar a senha no perfil encerra as outras sessões', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const other = await loginCookie('admin', 'admin123');
  const put = await req('/api/me', { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'admin12345' }) });
  assert.equal(put.status, 200);
  assert.equal((await req('/api/me', { headers: { Cookie: admin } })).status, 200, 'sessão atual continua');
  assert.equal((await req('/api/me', { headers: { Cookie: other } })).status, 401, 'outra sessão cai');
  // Volta a senha pros testes seguintes
  const back = await req('/api/me', { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'admin12345', newPassword: 'admin123' }) });
  assert.equal(back.status, 200);
});

/* ── reWork Console ── */
function totpAt(secretB32, step) {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const out = [];
  for (const ch of secretB32.replace(/\s/g, '')) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', Buffer.from(out)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
const nowStep = () => Math.floor(Date.now() / 30000);
let consoleCookie = null, consoleSecret = null, recoveryCodes = [];

test('Console: página separada e fechada sem login', async () => {
  const page = await fetch(baseUrl + '/console');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<meta name="robots" content="noindex/);
  const sub = await fetch(baseUrl + '/console/entrar');
  assert.equal(sub.status, 200);
  assert.match(sub.headers.get('x-robots-tag') || '', /noindex/);
  assert.equal((await req('/api/console/overview')).status, 401);
  assert.equal((await req('/api/console/status')).body.setupNeeded, false);
});

let defaultConsoleCookie = null;
test('Console: acesso padrão admin/admin123 entra sem verificação em duas etapas', async () => {
  // Outro IP: o login do console aceita 5 tentativas por minuto por IP.
  const IP = { headers: { 'X-Forwarded-For': '10.7.7.7' } };
  assert.equal((await postJson('/api/console/login', { email: 'admin', password: 'errada' }, IP)).status, 401);
  const l = await postJson('/api/console/login', { email: 'admin', password: 'admin123' }, IP);
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal(l.body.step, 'done');
  assert.equal(l.body.admin.twoFactorExempt, true);
  defaultConsoleCookie = (l.headers.get('set-cookie') || '').split(';')[0];
  assert.equal((await req('/api/console/me', { headers: { Cookie: defaultConsoleCookie } })).status, 200);
  // Sem app, não há códigos de recuperação pra gerar
  assert.equal((await req('/api/console/me/recovery-codes', { method: 'POST', headers: { Cookie: defaultConsoleCookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
});

test('Console: superadmin pessoal é convidado e ativa com o app autenticador', async () => {
  const H = { Cookie: defaultConsoleCookie, 'Content-Type': 'application/json' };
  const inv = await req('/api/console/admins', { method: 'POST', headers: H, body: JSON.stringify({ name: 'Root', email: 'root@exemplo.com' }) });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  const token = inv.body.link.split('/console/ativar/')[1];
  assert.equal((await postJson('/api/console/activate/' + token, { password: 'curta' })).status, 400);
  const act = await postJson('/api/console/activate/' + token, { password: 'senha-muito-forte' });
  assert.equal(act.status, 200);
  assert.equal(act.body.step, 'enroll');
  assert.match(act.body.qr, /^<svg/);
  consoleSecret = act.body.secret.replace(/\s/g, '');
  assert.equal((await postJson('/api/console/login/verify', { ticket: act.body.ticket, code: '000000' })).status, 400);
  const v = await postJson('/api/console/login/verify', { ticket: act.body.ticket, code: totpAt(consoleSecret, nowStep()) });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.recoveryCodes.length, 10, 'cadastro do app entrega 10 códigos de recuperação');
  assert.match(v.body.recoveryCodes[0], /^[a-z0-9]{4}-[a-z0-9]{4}$/);
  recoveryCodes = v.body.recoveryCodes;
  const sc = v.headers.get('set-cookie') || '';
  assert.match(sc, /rework_console=/);
  assert.match(sc, /SameSite=Strict/);
  consoleCookie = sc.split(';')[0];
  assert.equal((await req('/api/console/me', { headers: { Cookie: consoleCookie } })).status, 200);
  // O acesso padrão pode ser desativado (e deixa de entrar)
  const list = await req('/api/console/admins', { headers: { Cookie: consoleCookie } });
  const def = list.body.items.find(a => a.isDefaultAccount);
  const off = await req('/api/console/admins/' + def.id, { method: 'PATCH', headers: { Cookie: consoleCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ active: false }) });
  assert.equal(off.status, 200);
  assert.equal((await postJson('/api/console/login', { email: 'admin', password: 'admin123' }, { headers: { 'X-Forwarded-For': '10.7.7.7' } })).status, 401);
  assert.equal((await req('/api/console/me', { headers: { Cookie: defaultConsoleCookie } })).status, 401, 'sessão do acesso padrão cai');
});

test('Console: liga e desliga o reWork Arquivos por organização', async () => {
  const put = (id, body) => req(`/api/console/orgs/${id}/files`, { method: 'PUT', headers: { Cookie: consoleCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const org = (await req('/api/console/orgs', { headers: { Cookie: consoleCookie } })).body.items.find(o => o.isDefault);
  const card = async () => (await req('/api/console/orgs/' + org.id, { headers: { Cookie: consoleCookie } })).body.files;
  const cookie = await loginCookie('admin', 'admin123');
  const areas = () => req('/api/files/areas', { headers: { Cookie: cookie } });
  assert.equal((await card()).on, false);
  assert.equal((await areas()).status, 404, 'desligado por padrão');
  assert.equal((await put(org.id, { on: 'sim' })).status, 400);
  assert.equal((await put(org.id, { on: true })).body.field, 'noBackup', 'sem cópia, pede a confirmação');
  assert.equal((await areas()).status, 404);
  const on = await put(org.id, { on: true, noBackup: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.on, true);
  assert.ok(on.body.freeBytes > 0);
  const seen = await areas();
  assert.equal(seen.status, 200);
  assert.equal((await put(org.id, { on: false })).body.on, false);
  assert.equal((await areas()).status, 404);
  assert.equal((await req(`/api/console/orgs/${org.id}/files`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"on":true,"noBackup":true}' })).status, 401);
});

test('Console: cargos limitam o que cada conta vê e muda', async () => {
  const as = (m, p, c, b) => req(p, { method: m, headers: { Cookie: c, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  const list = (await req('/api/console/admins', { headers: { Cookie: consoleCookie } })).body;
  assert.ok(list.roles.some(r => r.id === 'role_suporte'), 'cargos padrão: Financeiro, Suporte, Comercial');
  const root = list.items.find(a => a.email === 'root@exemplo.com');
  assert.equal(root.roleId, 'superadmin', 'conta sem cargo = Superadmin');
  // Cargo novo: precisa de alguma área; "Equipe do console" vai no máximo até ver.
  assert.equal((await as('POST', '/api/console/roles', consoleCookie, { name: 'Vazio', perms: {} })).status, 400);
  const role = await as('POST', '/api/console/roles', consoleCookie, { name: 'Leitura', perms: { overview: 'view', orgs: 'view', billing: 'edit', admins: 'edit' } });
  assert.equal(role.status, 201, JSON.stringify(role.body));
  assert.equal(role.body.perms.admins, undefined, 'editar a equipe é só do Superadmin');
  // Conta com cargo Suporte.
  const inv = await as('POST', '/api/console/admins', consoleCookie, { name: 'Sara Suporte', email: 'sara@exemplo.com', roleId: 'role_suporte' });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  const ip = { headers: { 'X-Forwarded-For': '10.8.8.8' } };
  const act = await postJson('/api/console/activate/' + inv.body.link.split('/console/ativar/')[1], { password: 'senha-muito-forte-2' }, ip);
  assert.equal(act.status, 200, JSON.stringify(act.body));
  const v = await postJson('/api/console/login/verify', { ticket: act.body.ticket, code: totpAt(act.body.secret.replace(/\s/g, ''), nowStep()) }, ip);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const sara = (v.headers.get('set-cookie') || '').split(';')[0];
  const me = (await req('/api/console/me', { headers: { Cookie: sara } })).body;
  assert.equal(me.roleName, 'Suporte');
  assert.equal(me.isSuper, false);
  assert.equal(me.perms.support, 'edit');
  assert.equal((await req('/api/console/support', { headers: { Cookie: sara } })).status, 200);
  assert.equal((await req('/api/console/billing', { headers: { Cookie: sara } })).status, 403);
  const orgs = await req('/api/console/orgs', { headers: { Cookie: sara } });
  assert.equal(orgs.status, 200, 'vê as organizações');
  const blocked = await as('PUT', `/api/console/orgs/${orgs.body.items[0].id}/plan`, sara, { planId: 'essencial' });
  assert.equal(blocked.status, 403, 'mas não muda');
  assert.match(blocked.body.error, /Suporte/);
  assert.equal((await req('/api/console/admins', { headers: { Cookie: sara } })).status, 403, 'Suporte não vê a equipe');
  assert.equal((await as('POST', '/api/console/roles', sara, { name: 'Tudo', perms: { billing: 'edit' } })).status, 403);
  assert.equal((await req('/api/console/me', { headers: { Cookie: sara } })).status, 200, 'a própria conta sempre abre');
  // Superadmin troca o cargo e vale na hora; o próprio cargo não muda.
  const ch = await as('PATCH', `/api/console/admins/${inv.body.admin.id}`, consoleCookie, { roleId: role.body.id });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  assert.equal(ch.body.roleName, 'Leitura');
  assert.equal((await req('/api/console/billing', { headers: { Cookie: sara } })).status, 200);
  assert.equal((await req('/api/console/support', { headers: { Cookie: sara } })).status, 403);
  assert.equal((await as('PATCH', `/api/console/admins/${root.id}`, consoleCookie, { roleId: 'role_suporte' })).status, 400);
  // Cargo em uso não é apagado.
  assert.equal((await as('DELETE', `/api/console/roles/${role.body.id}`, consoleCookie)).status, 400);
  assert.equal((await as('PATCH', `/api/console/admins/${inv.body.admin.id}`, consoleCookie, { active: false })).status, 200);
  assert.equal((await as('DELETE', `/api/console/roles/${role.body.id}`, consoleCookie)).status, 200);
});

test('Console: sessões do reWork e do console não se misturam', async () => {
  const rw = await loginCookie('admin', 'admin123');
  assert.equal((await req('/api/console/me', { headers: { Cookie: rw } })).status, 401, 'sessão do reWork não abre o console');
  assert.equal((await req('/api/me', { headers: { Cookie: consoleCookie } })).status, 401, 'sessão do console não abre o reWork');
  // Superadmin não entra no reWork com a mesma senha
  assert.equal((await postJson('/api/login', { username: 'root@exemplo.com', password: 'senha-muito-forte' })).status, 401);
});

test('Console: entrar pede senha e código, e o código não pode ser reusado', async () => {
  assert.equal((await postJson('/api/console/login', { email: 'root@exemplo.com', password: 'errada-errada' })).status, 401);
  const l = await postJson('/api/console/login', { email: 'ROOT@exemplo.com', password: 'senha-muito-forte' });
  assert.equal(l.status, 200);
  assert.equal(l.body.step, 'totp');
  // O passo usado no cadastro já foi consumido: código antigo é recusado
  const reused = await postJson('/api/console/login/verify', { ticket: l.body.ticket, code: totpAt(consoleSecret, nowStep() - 1) });
  assert.equal(reused.status, 400);
  const ok = await postJson('/api/console/login/verify', { ticket: l.body.ticket, code: totpAt(consoleSecret, nowStep() + 1) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('Console: código de recuperação substitui o celular uma vez só', async () => {
  const l1 = await postJson('/api/console/login', { email: 'root@exemplo.com', password: 'senha-muito-forte' });
  const ok = await postJson('/api/console/login/verify', { ticket: l1.body.ticket, code: recoveryCodes[0].toUpperCase() });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.usedRecovery, true);
  assert.equal(ok.body.admin.recoveryLeft, 9);
  const l2 = await postJson('/api/console/login', { email: 'root@exemplo.com', password: 'senha-muito-forte' });
  assert.equal((await postJson('/api/console/login/verify', { ticket: l2.body.ticket, code: recoveryCodes[0] })).status, 400, 'código usado não vale de novo');
  assert.equal((await postJson('/api/console/login/verify', { ticket: l2.body.ticket, code: 'abcd-efgh' })).status, 400);
});

test('Console: gerar códigos novos e trocar senha pedem o código do app', async () => {
  const H = { Cookie: consoleCookie, 'Content-Type': 'application/json' };
  // O código do passo seguinte já foi usado no teste anterior: espera a
  // próxima janela de 30s pra ter um código novo (o reuso é recusado).
  await new Promise(r => setTimeout(r, 30000 - (Date.now() % 30000) + 100));
  const bad = await req('/api/console/me/recovery-codes', { method: 'POST', headers: H, body: JSON.stringify({ code: '000000' }) });
  assert.equal(bad.status, 400);
  const gen = await req('/api/console/me/recovery-codes', { method: 'POST', headers: H, body: JSON.stringify({ code: totpAt(consoleSecret, nowStep() + 1) }) });
  assert.equal(gen.status, 200, JSON.stringify(gen.body));
  assert.equal(gen.body.recoveryCodes.length, 10);
  // Os antigos deixam de valer
  const l = await postJson('/api/console/login', { email: 'root@exemplo.com', password: 'senha-muito-forte' });
  assert.equal((await postJson('/api/console/login/verify', { ticket: l.body.ticket, code: recoveryCodes[1] })).status, 400);
  recoveryCodes = gen.body.recoveryCodes;
  const wrongPw = await req('/api/console/me/password', { method: 'POST', headers: H, body: JSON.stringify({ current: 'errada', password: 'outra-senha-bem-forte', code: '123456' }) });
  assert.equal(wrongPw.status, 400);
  assert.equal(wrongPw.body.field, 'current');
});

test('Console: esqueci a senha sem e-mail configurado avisa', async () => {
  const r = await postJson('/api/console/forgot', { email: 'root@exemplo.com' });
  assert.equal(r.status, 200);
  assert.equal(r.body.emailEnabled, false);
});

test('Console: recuperação pelo servidor vale uma vez e redefine o acesso', async () => {
  assert.equal((await req('/api/console/status')).body.recoveryEnabled, true);
  assert.equal((await postJson('/api/console/recover', { token: 'errado-errado-errado', email: 'root@exemplo.com' })).status, 403);
  assert.equal((await postJson('/api/console/recover', { token: 'recuperacao-servidor-de-teste', email: 'ninguem@exemplo.com' })).status, 404);
  const r = await postJson('/api/console/recover', { token: 'recuperacao-servidor-de-teste', email: 'root@exemplo.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const token = r.body.link.split('/console/ativar/')[1];
  assert.equal((await postJson('/api/console/recover', { token: 'recuperacao-servidor-de-teste', email: 'root@exemplo.com' })).status, 410, 'mesmo valor não vale duas vezes');
  // Sessões antigas caem; o link cria senha nova e pede o app de novo
  assert.equal((await req('/api/console/me', { headers: { Cookie: consoleCookie } })).status, 401);
  const act = await postJson('/api/console/activate/' + token, { password: 'senha-nova-muito-forte' });
  assert.equal(act.status, 200);
  assert.equal(act.body.step, 'enroll');
  consoleSecret = act.body.secret.replace(/\s/g, '');
  const v = await postJson('/api/console/login/verify', { ticket: act.body.ticket, code: totpAt(consoleSecret, nowStep()) });
  assert.equal(v.status, 200);
  assert.equal(v.body.recoveryCodes.length, 10);
  consoleCookie = (v.headers.get('set-cookie') || '').split(';')[0];
  const audit = await req('/api/console/audit', { headers: { Cookie: consoleCookie } });
  assert.ok(audit.body.items.some(e => e.action === 'server_recovery'));
});

test('Lista de espera: formulário público e revisão no console', async () => {
  const H = { headers: { Cookie: consoleCookie } };
  const base = { name: 'Paula Reis', email: 'paula@agencia.com', company: 'Agência Norte', country: 'BR', teamSize: '6-15', consent: true, elapsedMs: 8000 };
  assert.equal((await postJson('/api/access-requests', { ...base, email: 'nao-e-email' })).status, 400);
  assert.equal((await postJson('/api/access-requests', { ...base, consent: false })).status, 400);
  assert.equal((await postJson('/api/access-requests', { ...base, email: 'robo@spam.com', company_site: 'x' })).status, 201, 'isca responde ok');
  assert.equal((await postJson('/api/access-requests', base)).status, 201);
  assert.equal((await postJson('/api/access-requests', { ...base, message: 'segunda vez' })).status, 201);
  const list = await req('/api/console/access-requests', H);
  assert.equal(list.status, 200);
  assert.ok(!list.body.items.some(r => r.email === 'robo@spam.com'), 'robô não é gravado');
  const mine = list.body.items.filter(r => r.email === 'paula@agencia.com');
  assert.equal(mine.length, 1, 'reenvio atualiza o mesmo pedido');
  assert.equal(mine[0].submissions, 2);
  const p = await req('/api/console/access-requests/' + mine[0].id, { method: 'PATCH', headers: { ...H.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'demo', note: 'Ligar na segunda.' }) });
  assert.equal(p.status, 200);
  assert.equal(p.body.status, 'demo');
  // Etapa que não existe no funil é recusada.
  assert.equal((await req('/api/console/access-requests/' + mine[0].id, { method: 'PATCH', headers: { ...H.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'xyz' }) })).status, 400);
  assert.equal(p.body.notes.length, 2);
  const ov = await req('/api/console/overview', H);
  assert.equal(ov.status, 200);
  assert.equal(ov.body.waitlist.counts.demo, 1);
  assert.equal(ov.body.series.created.length, 30);
  const audit = await req('/api/console/audit', H);
  assert.ok(audit.body.items.some(e => e.action === 'request_status'));
});

/* ── Organizações: isolamento entre duas organizações ── */
const J = (cookie) => ({ Cookie: cookie, 'Content-Type': 'application/json' });
const call = (method, p, cookie, body) => req(p, { method, headers: J(cookie), body: body !== undefined ? JSON.stringify(body) : undefined });
let betaCookie = null, wsiDemandId = null, betaOrgId = null;

test('Organizações: migração cria a WSI com o dono e o seletor', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const me = await req('/api/me', { headers: { Cookie: admin } });
  assert.equal(me.body.org.name, 'WSI');
  assert.equal(me.body.isOwner, true, 'o admin mais antigo vira dono');
  assert.equal(me.body.orgs.length, 1);
  assert.equal(me.body.orgRole, 'owner');
});

test('Organizações: aprovar pedido no console cria a organização e convida o dono', async () => {
  const pedido = { name: 'Bia Souza', email: 'bia@beta.com', company: 'Agência Beta', country: 'BR', teamSize: '1-5', consent: true, elapsedMs: 5000 };
  // Outro IP: o formulário tem limite de 5 pedidos a cada 10 min por IP.
  assert.equal((await postJson('/api/access-requests', pedido, { headers: { 'X-Forwarded-For': '10.9.9.9' } })).status, 201);
  const list = await req('/api/console/access-requests', { headers: { Cookie: consoleCookie } });
  const r = list.body.items.find(x => x.email === 'bia@beta.com');
  const c = await call('POST', `/api/console/access-requests/${r.id}/create-org`, consoleCookie, { name: 'Beta' });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal(c.body.request.status, 'trial', 'organização criada = lead em teste');
  assert.equal(c.body.org.name, 'Beta');
  betaOrgId = c.body.org.id;
  assert.equal((await call('POST', `/api/console/access-requests/${r.id}/create-org`, consoleCookie, { name: 'Beta 2' })).status, 409, 'não cria duas vezes');
  const token = c.body.link.split('/convite/')[1];
  const pub = await req('/api/invites/public/' + token);
  assert.equal(pub.body.orgName, 'Beta');
  assert.equal(pub.body.access, 'Dono da organização');
  const acc = await postJson(`/api/invites/public/${token}/accept`, { name: 'Bia Souza', username: 'bia.souza', password: 'senha-da-bia-1', acceptTerms: true });
  assert.equal(acc.status, 201, JSON.stringify(acc.body));
  betaCookie = (acc.headers.get('set-cookie') || '').split(';')[0];
  const me = await req('/api/me', { headers: { Cookie: betaCookie } });
  assert.equal(me.body.org.name, 'Beta');
  assert.equal(me.body.isOwner, true);
  const orgs = await req('/api/console/orgs', { headers: { Cookie: consoleCookie } });
  assert.equal(orgs.body.items.find(o => o.id === betaOrgId).owner.name, 'Bia Souza');
});

test('Prazo com dia que não existe é recusado, e não impede de salvar o resto', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body, flow = boot.flows[0], sid = flow.stages[0].id;
  const novo = (extra) => call('POST', '/api/demands', admin, { name: 'Prazo', projectId: boot.projects[0].id, flowId: flow.id, ...extra });
  for (const ruim of ['2026-02-31', '2026-13-01', '0000-00-00', 'amanhã']) assert.equal((await novo({ deadline: ruim })).status, 400, ruim);
  const d = await novo({ deadline: '2028-02-29', stageOverrides: { [sid]: { deadlineDate: '2026-02-32' } } }), url = '/api/demands/' + d.body.id;
  assert.equal(d.status, 201); assert.equal(d.body.deadline, '2028-02-29'); assert.notEqual(d.body.stageDueDate, '2026-02-32');
  for (const k of ['deadline', 'stageDueDate']) assert.equal((await call('PUT', url, admin, { name: 'Outro', [k]: '2026-02-32' })).status, 400, k);
  assert.equal((await call('GET', url, admin)).body.name, 'Prazo', 'recusado não salva pela metade');
  const ok = await call('PUT', url, admin, { stageDueDate: '2026-12-31', deadline: null });
  assert.equal(ok.status, 200); assert.equal(ok.body.stageDueDate, '2026-12-31'); assert.equal(ok.body.deadline, null);
  await call('DELETE', url, admin);
});

test('Demanda recorrente: guarda a configuração e gera a próxima no dia, uma vez só', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const nova = async (name, recurrence) => (await call('POST', '/api/demands', admin, { name, projectId: boot.projects[0].id, flowId: boot.flows[0].id, recurrence })).body;
  const geradas = async (id) => (await req('/api/demands', { headers: { Cookie: admin } })).body.filter(d => d.parentDemandId === id);
  const hoje = new Date(), dia = hoje.getDay(), outro = (dia + 3) % 7;
  const semanal = await nova('Semanal', { enabled: true, pattern: 'weekly', interval: 1, weekDays: [dia] });
  assert.equal(semanal.recurrence?.enabled, true, JSON.stringify(semanal.recurrence)); assert.deepEqual(semanal.recurrence.weekDays, [dia]); assert.ok(semanal.recurrence.createdBy);
  const mensal = await nova('Mensal', { enabled: true, pattern: 'monthly', interval: 1, monthDay: 5 });
  assert.equal(mensal.recurrence?.pattern, 'monthly'); assert.equal(mensal.recurrence.monthDay, 5);
  const depois = await nova('Outro dia', { enabled: true, pattern: 'weekly', interval: 1, weekDays: [outro] });
  const pausada = await nova('Pausada', { enabled: true, pattern: 'daily', interval: 1 });
  const p = await call('PUT', '/api/demands/' + pausada.id, admin, { recurrence: { ...pausada.recurrence, enabled: true, paused: true } });
  assert.equal(p.body.recurrence?.paused, true);
  const job = require('../server.js')._test.runRecurrenceJob; job(); job();
  const [g, ...mais] = await geradas(semanal.id);
  assert.ok(g, 'gerou a de hoje'); assert.equal(mais.length, 0, 'uma vez só'); assert.equal(g.name, 'Semanal'); assert.equal(g.recurrence, null);
  for (const d of [depois, pausada]) assert.equal((await geradas(d.id)).length, 0, d.name);
  assert.equal((await call('PUT', '/api/demands/' + semanal.id, admin, { recurrence: { enabled: false } })).body.recurrence, null);
  for (const d of [g, semanal, mensal, depois, pausada]) await call('DELETE', '/api/demands/' + d.id, admin);
});

test('Organizações: nada da WSI aparece na Beta (e vice-versa)', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const flow = boot.flows[0];
  const proj = boot.projects[0];
  const d = await call('POST', '/api/demands', admin, { name: 'Demanda secreta da WSI', projectId: proj.id, flowId: flow.id });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  wsiDemandId = d.body.id;

  const beta = (await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).body;
  assert.deepEqual(beta.workspaces.map(w => w.name), ['Geral']);
  assert.equal(beta.users.length, 1, 'só a própria dona');
  assert.equal(beta.demands.length, 0);
  assert.equal(beta.clients.length, 0);
  assert.equal(beta.projects.length, 0);
  assert.ok(!JSON.stringify(beta).includes('Demanda secreta'), 'nenhum rastro da WSI');
  assert.ok(!beta.workspaces.some(w => boot.workspaces.some(x => x.id === w.id)));

  assert.equal((await call('GET', '/api/demands/' + wsiDemandId, betaCookie)).status, 404);
  assert.equal((await call('PUT', '/api/demands/' + wsiDemandId, betaCookie, { name: 'hackeada' })).status, 404);
  assert.equal((await call('DELETE', '/api/demands/' + wsiDemandId, betaCookie)).status, 404);
  assert.equal((await call('POST', '/api/demands', betaCookie, { name: 'x', projectId: proj.id, flowId: flow.id })).status, 400);
  const wsiAdminId = boot.users.find(u => u.username === 'admin').id;
  assert.equal((await call('PUT', '/api/users/' + wsiAdminId, betaCookie, { name: 'hackeado' })).status, 404);
  assert.equal((await call('PUT', '/api/workspaces/' + boot.workspaces[0].id, betaCookie, { name: 'x' })).status, 404);
  const users = (await req('/api/users', { headers: { Cookie: betaCookie } })).body;
  assert.equal(users.length, 1);
  assert.equal((await req('/api/demands', { headers: { Cookie: betaCookie } })).body.length, 0);
  // Godmode da Beta só enxerga a Beta
  const gm = await call('GET', '/api/admin/godmode/overview', betaCookie);
  assert.equal(gm.status, 200, JSON.stringify(gm.body));
  assert.deepEqual(gm.body.users.map(u => u.username), ['bia.souza']);
  assert.equal((await call('GET', '/api/admin/godmode/user/' + wsiAdminId, betaCookie)).status, 404);
  const gmWsi = (await call('GET', '/api/admin/godmode/overview', admin)).body;
  assert.ok(!gmWsi.users.some(u => u.username === 'bia.souza'));

  // A WSI também não vê a Beta
  const again = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  assert.ok(!again.users.some(u => u.username === 'bia.souza'));
  assert.ok(!again.workspaces.some(w => beta.workspaces.some(x => x.id === w.id)));
});

test('Organizações: conta existente entra numa segunda organização e troca entre elas', async () => {
  // A dona da Beta convida o admin da WSI como Membro
  const betaBoot = (await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).body;
  const inv = await call('POST', '/api/invites', betaCookie, { email: 'admin@exemplo.com', kind: 'equipe', workspaces: [betaBoot.workspaces[0].id] });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  const token = inv.body.link.split('/convite/')[1];
  const pub = await req('/api/invites/public/' + token);
  assert.equal(pub.body.accountExists, true);
  assert.equal((await postJson(`/api/invites/public/${token}/join`, { password: 'errada', acceptTerms: true })).status, 401);
  const j = await postJson(`/api/invites/public/${token}/join`, { password: 'admin123', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  const cookie = (j.headers.get('set-cookie') || '').split(';')[0];
  let me = (await req('/api/me', { headers: { Cookie: cookie } })).body;
  assert.equal(me.org.name, 'Beta', 'entra direto na organização do convite');
  assert.equal(me.isAdmin, false, 'na Beta é Membro');
  assert.equal(me.orgs.length, 2);
  // Membro não convida nem exclui demanda dos outros
  assert.equal((await call('POST', '/api/invites', cookie, { email: 'x@y.com', kind: 'equipe', workspaces: [betaBoot.workspaces[0].id] })).status, 403);
  // Troca pra WSI: volta a ser dono e vê a demanda secreta
  const sw = await call('POST', '/api/orgs/switch', cookie, { orgId: me.orgs.find(o => o.name === 'WSI').id });
  assert.equal(sw.status, 200);
  me = (await req('/api/me', { headers: { Cookie: cookie } })).body;
  assert.equal(me.org.name, 'WSI');
  assert.equal(me.isOwner, true);
  assert.equal((await call('GET', '/api/demands/' + wsiDemandId, cookie)).status, 200);
  assert.equal((await call('POST', '/api/orgs/switch', cookie, { orgId: 'org_inexistente' })).status, 404);
  // A aba diz a organização pelo cabeçalho X-Org-Id (vem da URL /<id-da-org>/…):
  // responde por ela sem mexer na sessão; organização alheia é ignorada.
  const betaId = me.orgs.find(o => o.name === 'Beta').id;
  const orgName = async (headers) => (await req('/api/org', { headers: { Cookie: cookie, ...headers } })).body.name;
  assert.equal(await orgName({ 'X-Org-Id': betaId }), 'Beta');
  assert.equal(await orgName({}), 'WSI', 'sem cabeçalho segue a sessão');
  assert.notEqual((await req('/api/demands/' + wsiDemandId, { headers: { Cookie: cookie, 'X-Org-Id': betaId } })).status, 200, 'na Beta a demanda da WSI não aparece');
  assert.equal(await orgName({ 'X-Org-Id': 'org_inexistente' }), 'WSI');
  // Abrir o app (/me) numa organização faz dela a "última usada"
  assert.equal((await req('/api/me', { headers: { Cookie: cookie, 'X-Org-Id': betaId } })).body.org.name, 'Beta');
  assert.equal(await orgName({}), 'Beta');
  await call('POST', '/api/orgs/switch', cookie, { orgId: me.orgs.find(o => o.name === 'WSI').id });
  // A dona da Beta não pode mudar a senha de quem também está em outra organização
  const wsiAdminInBeta = (await req('/api/users', { headers: { Cookie: betaCookie } })).body.find(u => u.username === 'admin');
  assert.ok(wsiAdminInBeta, 'agora aparece na Beta');
  assert.equal((await call('PUT', '/api/users/' + wsiAdminInBeta.id, betaCookie, { password: 'senha-nova-123' })).status, 403);
});

test('Perfil: dados da conta valem em toda organização; produtividade só na atual', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const wsi = (await req('/api/me', { headers: { Cookie: admin } })).body;
  const betaId = wsi.orgs.find(o => o.name === 'Beta').id;
  const wsiHdr = { 'X-Org-Id': wsi.orgs.find(o => o.name === 'WSI').id };
  const get = (p, cookie, headers = {}) => req(p, { headers: { Cookie: cookie, ...wsiHdr, ...headers } });
  const t = await req('/api/demands/' + wsiDemandId + '/time', {
    method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json', ...wsiHdr }, body: JSON.stringify({ hours: 2.5 })
  });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const put = await req('/api/me', { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json', ...wsiHdr }, body: JSON.stringify({ bio: 'Cuido da operação', location: 'Curitiba' }) });
  assert.equal(put.status, 200, JSON.stringify(put.body));

  const range = `from=${encodeURIComponent(new Date(Date.now() - 864e5).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 6e4).toISOString())}`;
  const inWsi = await get(`/api/users/${wsi.id}/profile?${range}`, admin);
  assert.equal(inWsi.status, 200, JSON.stringify(inWsi.body));
  assert.equal(inWsi.body.hours.reduce((s, h) => s + h.hours, 0), 2.5);
  assert.equal(inWsi.body.types.reduce((s, x) => s + x.count, 0), 1);

  // Na Beta o mesmo perfil, sem nada da produtividade da WSI — para ele e para a dona da Beta.
  const inBeta = await get(`/api/users/${wsi.id}/profile?${range}`, admin, { 'X-Org-Id': betaId });
  assert.equal(inBeta.status, 200);
  assert.deepEqual([inBeta.body.hours, inBeta.body.deliveries, inBeta.body.types], [[], [], []]);
  const byOwner = await req(`/api/users/${wsi.id}/profile?${range}`, { headers: { Cookie: betaCookie } });
  assert.equal(byOwner.status, 200);
  assert.equal(byOwner.body.hours.length, 0);
  assert.ok(!JSON.stringify(byOwner.body).includes('Demanda secreta'));
  const seenInBeta = (await req('/api/users', { headers: { Cookie: betaCookie } })).body.find(u => u.id === wsi.id);
  assert.equal(seenInBeta.bio, 'Cuido da operação');
  assert.equal(seenInBeta.location, 'Curitiba');

  // Quem não é da organização e período inválido.
  const betaOwner = (await req('/api/me', { headers: { Cookie: betaCookie } })).body;
  assert.equal((await get(`/api/users/${betaOwner.id}/profile?${range}`, admin)).status, 404);
  assert.equal((await get(`/api/users/${wsi.id}/profile?from=2020-01-01&to=2026-01-01`, admin)).status, 400);
});

test('Exclusão definitiva: admin exclui em Usuários e a pessoa exclui a própria conta', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const ws = boot.workspaces[0].id;
  const novo = async (username, extra = {}) => {
    const r = await call('POST', '/api/users', admin, { username, password: 'senha-de-teste-1', name: 'Pessoa ' + username, workspaces: [ws], ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const listed = async (cookie, id) => (await req('/api/users', { headers: { Cookie: cookie } })).body.some(u => u.id === id);

  // 1) Admin exclui alguém que só existe nesta organização: a conta some.
  const a = await novo('apagar.um');
  const d = await call('POST', '/api/demands', admin, { name: 'Demanda de quem vai sair', projectId: boot.projects[0].id, flowId: boot.flows[0].id, ownerId: a.id });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.body.ownerId, a.id);
  assert.equal((await call('DELETE', '/api/users/' + a.id, admin, {})).status, 400, 'pede a senha do admin');
  assert.equal((await call('DELETE', '/api/users/' + a.id, admin, { password: 'errada' })).status, 400);
  assert.equal(await listed(admin, a.id), true, 'senha errada não exclui');
  const del = await call('DELETE', '/api/users/' + a.id, admin, { password: 'admin123' });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.accountDeleted, true);
  assert.equal(await listed(admin, a.id), false);
  assert.equal((await postJson('/api/login', { username: 'apagar.um', password: 'senha-de-teste-1' }, { headers: { 'X-Forwarded-For': '10.9.9.1' } })).status, 401);
  assert.equal((await call('GET', '/api/demands/' + d.body.id, admin)).body.ownerId, null, 'demanda aberta fica sem responsável');
  assert.equal((await call('DELETE', '/api/users/' + a.id, admin, { password: 'admin123' })).status, 404);
  await flushed();
  const again = await novo('apagar.um'); // o nome de usuário fica livre
  assert.equal((await call('DELETE', '/api/users/' + again.id, admin, { password: 'admin123' })).status, 200);

  // 2) Dono e a própria conta não saem por aqui.
  const me = (await req('/api/me', { headers: { Cookie: admin } })).body;
  assert.equal((await call('DELETE', '/api/users/' + me.id, admin, { password: 'admin123' })).status, 400);
  const own = await call('DELETE', '/api/me', admin, { password: 'admin123', confirm: 'admin' });
  assert.equal(own.status, 409, 'dono transfere a organização antes');
  assert.equal(own.body.code, 'org_owner');
  // Só administrador exclui
  const b = await novo('apagar.dois', { email: 'apagar.dois@exemplo.com' });
  const bCookie = await loginCookie('apagar.dois', 'senha-de-teste-1');
  assert.equal((await call('DELETE', '/api/users/' + me.id, bCookie, { password: 'senha-de-teste-1' })).status, 403);

  // 3) Quem também está em outra organização só perde o vínculo com esta.
  const betaBoot = (await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).body;
  const inv = await call('POST', '/api/invites', betaCookie, { email: 'apagar.dois@exemplo.com', kind: 'equipe', workspaces: [betaBoot.workspaces[0].id] });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  const j = await postJson(`/api/invites/public/${inv.body.link.split('/convite/')[1]}/join`, { password: 'senha-de-teste-1', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  const del2 = await call('DELETE', '/api/users/' + b.id, admin, { password: 'admin123' });
  assert.equal(del2.status, 200, JSON.stringify(del2.body));
  assert.equal(del2.body.accountDeleted, false);
  assert.equal(await listed(admin, b.id), false, 'saiu da WSI');
  assert.equal(await listed(betaCookie, b.id), true, 'continua na Beta');
  const bMe = (await req('/api/me', { headers: { Cookie: bCookie } })).body;
  assert.equal(bMe.org.name, 'Beta');
  assert.equal(bMe.orgs.length, 1);

  // 4) A própria pessoa exclui a conta: nome de usuário + senha.
  assert.equal((await call('DELETE', '/api/me', bCookie, { password: 'senha-de-teste-1', confirm: 'outro.nome' })).status, 400);
  assert.equal((await call('DELETE', '/api/me', bCookie, { password: 'errada', confirm: 'apagar.dois' })).status, 400);
  const bye = await call('DELETE', '/api/me', bCookie, { password: 'senha-de-teste-1', confirm: 'apagar.dois' });
  assert.equal(bye.status, 200, JSON.stringify(bye.body));
  assert.equal((await req('/api/me', { headers: { Cookie: bCookie } })).status, 401, 'sessão cai');
  assert.equal(await listed(betaCookie, b.id), false);
  assert.equal((await postJson('/api/login', { username: 'apagar.dois', password: 'senha-de-teste-1' }, { headers: { 'X-Forwarded-For': '10.9.9.2' } })).status, 401);
  // Depois de reiniciar o servidor a conta não pode voltar: confere no banco.
  await flushed();
  const rows = await _cleanupPool.query("SELECT id FROM entities WHERE type = 'users' AND id = ANY($1)", [[a.id, again.id, b.id]]);
  assert.equal(rows.rowCount, 0, 'contas apagadas do banco');
  const mrows = await _cleanupPool.query("SELECT id FROM entities WHERE type = 'memberships' AND data->>'userId' = ANY($1)", [[a.id, again.id, b.id]]);
  assert.equal(mrows.rowCount, 0, 'vínculos apagados do banco');
});

test('Perfil: "Esqueci minha senha" manda o link pro e-mail da conta, e a exclusão avisa por e-mail', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  // Sem e-mail na conta não há pra onde mandar
  const semMail = await call('POST', '/api/users', admin, { username: 'reset.sem.mail', password: 'senha-de-teste-1', name: 'Sem Mail', workspaces: [boot.workspaces[0].id] });
  assert.equal(semMail.status, 201, JSON.stringify(semMail.body));
  const semMailCookie = await loginCookie('reset.sem.mail', 'senha-de-teste-1');
  const none = await call('POST', '/api/me/password-reset', semMailCookie, {});
  assert.equal(none.status, 400);
  assert.equal(none.body.code, 'no_email');
  assert.equal((await call('DELETE', '/api/users/' + semMail.body.id, admin, { password: 'admin123' })).status, 200);
  assert.equal((await req('/api/me/password-reset', { method: 'POST' })).status, 401, 'só logado');

  // Contas criadas por convite na Beta: o e-mail já entra confirmado.
  const betaWs = (await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).body.workspaces[0].id;
  const entrar = async (email, username) => {
    const inv = await call('POST', '/api/invites', betaCookie, { email, kind: 'equipe', workspaces: [betaWs] });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    const acc = await postJson(`/api/invites/public/${inv.body.link.split('/convite/')[1]}/accept`, { name: 'Pessoa ' + username, username, password: 'senha-de-teste-1', acceptTerms: true });
    assert.equal(acc.status, 201, JSON.stringify(acc.body));
    return (acc.headers.get('set-cookie') || '').split(';')[0];
  };
  const c1 = await entrar('reset.um@exemplo.com', 'reset.um');
  const c2 = await entrar('reset.dois@exemplo.com', 'reset.dois');
  const id1 = (await req('/api/me', { headers: { Cookie: c1 } })).body.id;

  const outbox = [];
  app._test.setMailTransport({ sendMail: async (m) => { outbox.push(m); } });
  const para = (email, re) => outbox.filter(m => String(m.to).includes(email) && re.test(m.subject));
  try {
    // Esqueci minha senha, de dentro do perfil
    const r = await call('POST', '/api/me/password-reset', c1, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.email, 'reset.um@exemplo.com');
    await flushed();
    const [mail] = para('reset.um@exemplo.com', /Redefinir sua senha/);
    assert.ok(mail, 'e-mail de redefinição enviado pro endereço da conta');
    assert.equal(outbox.filter(m => /Redefinir sua senha/.test(m.subject)).length, 1, 'só pra ela');
    const token = (String(mail.text).match(/\/reset\/([a-f0-9]+)/) || [])[1];
    assert.ok(token);
    const rp = await postJson('/api/reset-password', { token, newPassword: 'senha-nova-pelo-link-1' }, { headers: { 'X-Forwarded-For': '10.9.9.3' } });
    assert.equal(rp.status, 200, JSON.stringify(rp.body));
    assert.equal((await req('/api/me', { headers: { Cookie: c1 } })).status, 401, 'senha nova encerra as sessões');

    // Admin exclui: a pessoa é avisada
    const del = await call('DELETE', '/api/users/' + id1, betaCookie, { password: 'senha-da-bia-1' });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.accountDeleted, true);
    await flushed();
    const [byAdmin] = para('reset.um@exemplo.com', /Sua conta foi excluída/);
    assert.ok(byAdmin, 'aviso de exclusão pelo admin');
    assert.match(byAdmin.text, /administrador da organização Beta/);

    // A própria pessoa exclui: também recebe o aviso
    const bye = await call('DELETE', '/api/me', c2, { password: 'senha-de-teste-1', confirm: 'reset.dois' });
    assert.equal(bye.status, 200, JSON.stringify(bye.body));
    await flushed();
    const [self] = para('reset.dois@exemplo.com', /Sua conta foi excluída/);
    assert.ok(self, 'aviso de exclusão da própria conta');
    assert.match(self.text, /como você pediu/);
  } finally {
    app._test.setMailTransport(undefined);
  }
});

test('Permissões: equipe só exclui o que criou; moderador exclui do squad', async () => {
  const admin = await loginCookie('admin', 'admin123');
  await call('POST', '/api/orgs/switch', admin, { orgId: (await req('/api/me', { headers: { Cookie: admin } })).body.orgs.find(o => o.name === 'WSI').id });
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const ws = boot.projects[0].workspaceId;
  const flowWs = boot.flows[0].workspaceId;
  const mk = async (username, kind) => {
    const u = await call('POST', '/api/users', admin, { username, password: 'senha-forte-1', name: username, workspaces: [ws, flowWs], isModerator: kind === 'mod' });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    return loginCookie(username, 'senha-forte-1');
  };
  const eq = await mk('pessoa.equipe', 'equipe');
  const mod = await mk('pessoa.mod', 'mod');
  const del = await call('DELETE', '/api/demands/' + wsiDemandId, eq);
  assert.equal(del.status, 403, 'equipe não exclui demanda de outra pessoa');
  const mine = await call('POST', '/api/demands', eq, { name: 'Minha demanda', projectId: boot.projects[0].id, flowId: boot.flows[0].id });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  assert.equal((await call('DELETE', '/api/demands/' + mine.body.id, eq)).status, 200, 'exclui a que criou');
  // Moderador convida só Membro/Freelancer nas equipes dele
  assert.equal((await call('POST', '/api/invites', mod, { email: 'novo.adm@exemplo.com', kind: 'admin' })).status, 400);
  assert.equal((await call('POST', '/api/invites', mod, { email: 'novo.eq@exemplo.com', kind: 'equipe', workspaces: [ws] })).status, 201);
  assert.equal((await call('DELETE', '/api/demands/' + wsiDemandId, mod)).status, 200, 'moderador exclui do squad');
  // Admin não mexe no dono
  const ownerId = boot.users.find(u => u.username === 'admin').id;
  const adm2 = await call('POST', '/api/users', admin, { username: 'outro.admin', password: 'senha-forte-1', name: 'Outro Admin', isAdmin: true });
  assert.equal(adm2.status, 201);
  const a2 = await loginCookie('outro.admin', 'senha-forte-1');
  assert.equal((await call('PUT', '/api/users/' + ownerId, a2, { isAdmin: false })).status, 403);
});

test('Comentários em thread: resposta, aviso pra quem participou e placeholder', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const eq = await loginCookie('pessoa.equipe', 'senha-forte-1');
  const mod = await loginCookie('pessoa.mod', 'senha-forte-1');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const dem = await call('POST', '/api/demands', admin, { name: 'Demanda com thread', projectId: boot.projects[0].id, flowId: boot.flows[0].id });
  assert.equal(dem.status, 201, JSON.stringify(dem.body));
  const url = '/api/demands/' + dem.body.id + '/comment';
  const root = (await call('POST', url, eq, { text: 'Raiz da thread' })).body.comments.at(-1);
  // Resposta à raiz e resposta a uma resposta caem na mesma thread
  let r = await call('POST', url, admin, { text: 'Primeira resposta', parentId: root.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const reply1 = r.body.comments.at(-1);
  assert.equal(reply1.parentId, root.id);
  r = await call('POST', url, mod, { text: 'Resposta da resposta', parentId: reply1.id });
  assert.equal(r.body.comments.at(-1).parentId, root.id, 'um nível só');
  assert.equal(r.body.comments.at(-1).replyTo, reply1.id, 'guarda a quem respondeu');
  assert.equal((await call('POST', url, admin, { text: 'x', parentId: 'nao-existe' })).status, 404);
  // Espaço/Enter sobrando no fim some ao salvar
  r = await call('POST', url, admin, { format: 'html', text: '<div>Oi&nbsp;<br></div><div><br></div><div><br></div> ', parentId: root.id });
  assert.equal(r.body.comments.at(-1).text, '<div>Oi</div>');
  // Quem participou (autor da raiz) recebe o aviso da resposta
  let notifs = [];
  for (let i = 0; i < 20 && !notifs.some(n => n.type === 'thread_reply'); i++) {
    await new Promise(ok => setTimeout(ok, 50));
    notifs = (await req('/api/notifications', { headers: { Cookie: eq } })).body;
  }
  assert.ok(notifs.some(n => n.type === 'thread_reply' && n.demandId === dem.body.id), 'autor da raiz é avisado');
  // Moderador apaga a raiz com respostas: vira placeholder, respostas ficam
  r = await call('DELETE', url + '/' + root.id, mod);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ph = r.body.comments.find(c => c.id === root.id);
  assert.ok(ph && ph.deleted, 'raiz vira placeholder');
  assert.equal(ph.deletedBy, 'moderator');
  assert.equal(ph.text, '');
  assert.equal(r.body.comments.filter(c => c.parentId === root.id).length, 3);
  assert.equal((await call('POST', url + '/' + root.id + '/react', admin, { emoji: '👍' })).status, 400, 'placeholder não recebe reação');
  // Saindo a última resposta, a thread removida some junto
  const ids = r.body.comments.filter(c => c.parentId === root.id).map(c => c.id);
  for (const id of ids.slice(0, -1)) await call('DELETE', url + '/' + id, admin);
  r = await call('DELETE', url + '/' + ids.at(-1), mod);
  assert.equal(r.body.comments.length, 0);
  // Autor apagando a própria raiz com resposta: placeholder "pelo autor"
  const own = (await call('POST', url, eq, { text: 'Outra raiz' })).body.comments.at(-1);
  await call('POST', url, admin, { text: 'Resposta', parentId: own.id });
  r = await call('DELETE', url + '/' + own.id, eq);
  assert.equal(r.body.comments.find(c => c.id === own.id).deletedBy, 'author');
});

test('Comentário excluído leva a notificação junto', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const eq = await loginCookie('pessoa.equipe', 'senha-forte-1');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const dem = await call('POST', '/api/demands', admin, { name: 'Demanda notif some', projectId: boot.projects[0].id, flowId: boot.flows[0].id });
  const url = '/api/demands/' + dem.body.id + '/comment';
  const root = (await call('POST', url, eq, { text: 'Raiz pra notificar' })).body.comments.at(-1);
  const reply = (await call('POST', url, admin, { text: 'Resposta que vai sumir', parentId: root.id })).body.comments.at(-1);
  const mine = () => req('/api/notifications', { headers: { Cookie: eq } }).then(r => r.body.filter(n => n.demandId === dem.body.id));
  let notifs = [];
  for (let i = 0; i < 20 && !notifs.length; i++) { await new Promise(ok => setTimeout(ok, 50)); notifs = await mine(); }
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].commentId, reply.id, 'notificação guarda o comentário');
  assert.equal((await call('DELETE', url + '/' + reply.id, admin)).status, 200);
  for (let i = 0; i < 20 && notifs.length; i++) { await new Promise(ok => setTimeout(ok, 50)); notifs = await mine(); }
  assert.equal(notifs.length, 0, 'notificação some com o comentário');
});

test('Organização: ajustes, exportação e quem pode mudar', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const me = (await req('/api/me', { headers: { Cookie: admin } })).body;
  await call('POST', '/api/orgs/switch', admin, { orgId: me.orgs.find(o => o.name === 'WSI').id });
  let r = await call('PUT', '/api/org', admin, { settings: { dailyHours: 6 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.settings.dailyHours, 6);
  assert.equal((await call('PUT', '/api/org', admin, { settings: { dailyHours: 30 } })).status, 400);
  // Moderador não convida quando a organização desliga
  assert.equal((await call('PUT', '/api/org', admin, { settings: { modsCanInvite: false } })).status, 200);
  const mod = await loginCookie('pessoa.mod', 'senha-forte-1');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  assert.equal((await call('POST', '/api/invites', mod, { email: 'mais.um@exemplo.com', kind: 'equipe', workspaces: [boot.projects[0].workspaceId] })).status, 403);
  assert.equal((await call('PUT', '/api/org', mod, { settings: { dailyHours: 7 } })).status, 403, 'moderador não muda ajustes');
  // Admin que não é dono não muda nome
  const a2 = await loginCookie('outro.admin', 'senha-forte-1');
  assert.equal((await call('PUT', '/api/org', a2, { name: 'Outro nome' })).status, 403);
  // Exportação: só da organização ativa, sem cofre de senhas
  const ex = await fetch(baseUrl + '/api/org/export', { headers: { Cookie: admin } });
  assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-disposition') || '', /attachment; filename="rework-wsi-/);
  const data = await ex.json();
  assert.equal(data.organization.name, 'WSI');
  assert.ok(!('passwords' in data));
  assert.ok(!data.people.some(p => p.username === 'bia.souza'), 'ninguém de outra organização');
  assert.equal((await fetch(baseUrl + '/api/org/export', { headers: { Cookie: mod } })).status, 403);
  // Jornada por dia: seg–qui 9h–18h30 e sex 9h–16h, com 1h de intervalo
  const week = [1, 2, 3, 4].map(day => ({ day, on: true, start: '09:00', end: '18:30', breakMinutes: 60 }))
    .concat([{ day: 5, on: true, start: '09:00', end: '16:00', breakMinutes: 60 }, { day: 6, on: false }, { day: 0, on: false }]);
  r = await call('PUT', '/api/org', admin, { settings: { schedule: { mode: 'custom', week } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.settings.schedule.mode, 'custom');
  assert.equal(r.body.settings.weeklyHours, 40);
  const fri = r.body.settings.schedule.week.find(w => w.day === 5);
  assert.equal(fri.hours, 6);
  assert.equal(r.body.settings.schedule.week.find(w => w.day === 1).hours, 8.5);
  assert.equal(r.body.settings.schedule.week.find(w => w.day === 6).on, false);
  assert.equal((await call('PUT', '/api/org', admin, { settings: { schedule: { mode: 'custom', week: [{ day: 1, on: true, start: '18:00', end: '09:00' }] } } })).status, 400);
  assert.equal((await call('PUT', '/api/org', admin, { settings: { schedule: { mode: 'custom', week: [{ day: 1, on: false }] } } })).status, 400, 'pelo menos um dia');
  await call('PUT', '/api/org', admin, { settings: { dailyHours: 8, modsCanInvite: true, schedule: { mode: 'simple' } } });
});

test('Nomes de etapa: lista padrão, moderador edita, equipe não', async () => {
  const admin = await loginCookie('admin', 'admin123');
  let org = (await req('/api/org', { headers: { Cookie: admin } })).body;
  assert.ok(org.settings.stagePresets.length >= 10, 'começa com a lista sugerida');
  assert.ok(org.settings.stagePresets.some(p => p.label === 'Criação'));
  const mod = await loginCookie('pessoa.mod', 'senha-forte-1');
  const eq = await loginCookie('pessoa.equipe', 'senha-forte-1');
  const list = [{ label: 'Briefing', color: '#0EA5E9' }, { label: 'Criação', color: '#7A00FF' }, { label: 'Aprovação do cliente', color: '#F97316' }];
  assert.equal((await call('PUT', '/api/org/stage-presets', eq, { presets: list })).status, 403, 'equipe não edita');
  assert.equal((await call('PUT', '/api/org/stage-presets', mod, { presets: [...list, { label: 'criação' }] })).status, 400, 'nome repetido');
  assert.equal((await call('PUT', '/api/org/stage-presets', mod, { presets: [] })).status, 400);
  const r = await call('PUT', '/api/org/stage-presets', mod, { presets: list });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.settings.stagePresets.map(p => p.label), ['Briefing', 'Criação', 'Aprovação do cliente']);
  org = (await req('/api/org', { headers: { Cookie: eq } })).body;
  assert.equal(org.settings.stagePresets.length, 3, 'todo mundo recebe a lista nova');
});

test('Fluxos: etapa de conclusão não tem responsável', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const someone = boot.users.find(u => u.active !== false).id;
  const f = await call('POST', '/api/flows', admin, {
    name: 'Fluxo com conclusão', workspaceId: boot.workspaces[0].id,
    stages: [
      { label: 'Produção', responsibleId: someone },
      { label: 'Concluída', done: true, responsibleId: someone, responsibleRole: 'Criação' }
    ]
  });
  assert.equal(f.status, 201, JSON.stringify(f.body));
  const done = f.body.stages.find(s => s.done);
  assert.equal(done.responsibleId, null);
  assert.equal(done.responsibleRole, null);
  assert.equal(f.body.stages.find(s => !s.done).responsibleId, someone);
  // Demanda que chega na conclusão fica sem responsável
  const proj = boot.projects.find(p => p.workspaceId === boot.workspaces[0].id) || boot.projects[0];
  const d = await call('POST', '/api/demands', admin, { name: 'Vai concluir', projectId: proj.id, flowId: f.body.id, stageResponsibles: { [done.id]: someone } });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.ok(!d.body.stageResponsibles || !d.body.stageResponsibles[done.id], 'não guarda responsável na conclusão');
  const moved = await call('PUT', '/api/demands/' + d.body.id, admin, { status: done.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.ownerId, null);
  assert.ok(moved.body.completedAt);
});

test('E-mail: vincular pede senha e link, e passado o prazo a conta sem e-mail só vê a confirmação', async () => {
  const admin = await loginCookie('admin', 'admin123');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: admin } })).body;
  const created = await call('POST', '/api/users', admin, { username: 'sem.email', password: 'senha-forte-1', name: 'Sem Email', workspaces: [boot.workspaces[0].id] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const c = await loginCookie('sem.email', 'senha-forte-1');
  // Conta com e-mail cadastrado pelo admin (ainda não confirmado)
  assert.equal((await call('POST', '/api/users', admin, { username: 'com.email', password: 'senha-forte-1', name: 'Com Email', email: 'com.email@exemplo.com', workspaces: [boot.workspaces[0].id] })).status, 201);
  const c3 = await loginCookie('com.email', 'senha-forte-1');
  const outbox = [];
  app._test.setMailTransport({ sendMail: async (m) => { outbox.push(m); } });
  const tokenOf = (m) => (String(m.text).match(/confirmar-email\/([A-Za-z0-9_-]+)/) || [])[1];
  const tiny = 'data:text/plain;base64,' + Buffer.from('oi').toString('base64');
  try {
    let me = (await req('/api/me', { headers: { Cookie: c } })).body;
    assert.equal(me.emailVerified, false);
    assert.equal(me.emailRequired, true, 'prazo passou');
    const blocked = await call('POST', '/api/uploads', c, { name: 'a.txt', data: tiny });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'email_required');
    // Acesso restrito: nem leitura, só o necessário pra confirmar
    const bootBlocked = await req('/api/bootstrap', { headers: { Cookie: c } });
    assert.equal(bootBlocked.status, 403);
    assert.equal(bootBlocked.body.code, 'email_required');
    assert.equal((await req('/api/demands', { headers: { Cookie: c } })).status, 403);
    assert.equal((await call('PUT', '/api/me', c, { name: 'Outro nome' })).status, 403);
    assert.equal((await req('/api/me', { headers: { Cookie: c } })).status, 200);
    assert.equal((await call('POST', '/api/me/email', c, { email: 'sem.email@exemplo.com' })).status, 400, 'pede a senha');
    assert.equal((await call('POST', '/api/me/email', c, { email: 'sem.email@exemplo.com', password: 'errada' })).status, 400);
    assert.equal((await call('POST', '/api/me/email', c, { email: 'admin@exemplo.com', password: 'senha-forte-1' })).status, 409, 'e-mail de outra conta');
    let r = await call('POST', '/api/me/email', c, { email: 'Sem.Email@Exemplo.com', password: 'senha-forte-1' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.user.email, null, 'só muda depois do link');
    assert.equal(r.body.user.pendingEmail.email, 'sem.email@exemplo.com');
    assert.ok(!JSON.stringify(r.body).includes('tokenHash'));
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, 'sem.email@exemplo.com');
    const token = tokenOf(outbox[0]);
    assert.ok(token);
    const users = (await req('/api/users', { headers: { Cookie: admin } })).body;
    assert.ok(!JSON.stringify(users).includes('tokenHash'), 'lista de pessoas não vaza o pedido');
    // Confirmar (sem login) vincula; o link não vale duas vezes
    assert.equal((await postJson('/api/email/confirm', { token })).status, 200);
    assert.equal((await postJson('/api/email/confirm', { token })).status, 410);
    me = (await req('/api/me', { headers: { Cookie: c } })).body;
    assert.equal(me.email, 'sem.email@exemplo.com');
    assert.equal(me.emailVerified, true);
    assert.equal(me.emailRequired, false);
    assert.equal((await call('POST', '/api/uploads', c, { name: 'a.txt', data: tiny })).status, 200, 'volta a gravar');
    assert.equal((await req('/api/bootstrap', { headers: { Cookie: c } })).status, 200, 'e a ler');
    assert.equal((await call('PUT', '/api/me', c, { email: 'x@exemplo.com' })).status, 400, 'não troca digitando');
    await loginCookie('sem.email@exemplo.com', 'senha-forte-1');
    // Trocar e-mail confirmado: só pelas etapas (senha → código no atual →
    // e-mail novo 2x → senha → código no novo). Erro cancela; e-mails
    // diferentes só voltam pra corrigir.
    assert.equal((await call('POST', '/api/me/email', c, { email: 'novo.email@exemplo.com', password: 'senha-forte-1' })).body.code, 'use_change_flow');
    const codeTo = (to) => (String(([...outbox].reverse().find(m => m.to === to) || {}).text).match(/(\d{6})/) || [])[1];
    const chg = (step, body) => call('POST', '/api/me/email/change/' + step, c, body);
    assert.equal((await chg('start', { password: 'errada' })).body.code, 'cancelled');
    let tk = (await chg('start', { password: 'senha-forte-1' })).body.ticket;
    const wrong = codeTo('sem.email@exemplo.com') === '000000' ? '111111' : '000000';
    assert.equal((await chg('code', { ticket: tk, code: wrong })).body.code, 'cancelled');
    assert.equal((await chg('code', { ticket: tk, code: codeTo('sem.email@exemplo.com') })).status, 410, 'ticket cancelado não volta');
    async function changeEmail(from, to) {
      outbox.length = 0;
      const t = (await chg('start', { password: 'senha-forte-1' })).body.ticket;
      assert.equal((await chg('code', { ticket: t, code: codeTo(from) })).body.step, 'email');
      const diff = await chg('email', { ticket: t, email: to, confirm: 'x' + to });
      assert.equal(diff.status, 400); assert.equal(diff.body.field, 'confirm'); assert.ok(!diff.body.code, 'não cancela');
      assert.equal((await chg('email', { ticket: t, email: to, confirm: to })).body.step, 'password');
      assert.equal((await chg('password', { ticket: t, password: 'senha-forte-1' })).body.step, 'newcode');
      const done = await chg('confirm', { ticket: t, code: codeTo(to) });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(done.body.user.email, to);
      await flushed();
      assert.ok(outbox.some(m => m.to === from && /foi trocado/.test(m.subject)), 'aviso pro antigo');
    }
    await changeEmail('sem.email@exemplo.com', 'novo.email@exemplo.com');
    assert.equal((await req('/api/me', { headers: { Cookie: c } })).body.email, 'novo.email@exemplo.com');
    await changeEmail('novo.email@exemplo.com', 'sem.email@exemplo.com');
    // Confirmar o e-mail que já está na conta dispensa a senha
    outbox.length = 0;
    assert.equal((await call('POST', '/api/me/email', c3, { email: 'com.email@exemplo.com' })).status, 200);
    assert.equal((await postJson('/api/email/confirm', { token: tokenOf(outbox[0]) })).status, 200);
    assert.equal((await req('/api/me', { headers: { Cookie: c3 } })).body.emailVerified, true);
    // Admin não troca o e-mail de quem já tem
    const sem = users.find(u => u.username === 'sem.email');
    assert.equal((await call('PUT', '/api/users/' + sem.id, admin, { email: 'outro@exemplo.com' })).status, 403);
  } finally {
    app._test.setMailTransport(undefined);
  }
});

test('Duas etapas: código por e-mail obrigatório, app autenticador e recuperação', async () => {
  const outbox = [];
  app._test.setMailTransport({ sendMail: async (m) => { outbox.push(m); } });
  const codeOf = (m) => (String(m && m.text).match(/(\d{6})/) || [])[1];
  const lastCode = () => codeOf([...outbox].reverse().find(m => /código de acesso/i.test(m.subject)));
  const login = (username, password = 'senha-forte-1') => postJson('/api/login', { username, password });
  const cookieOf = (r) => (r.headers.get('set-cookie') || '').split(';')[0];
  // Entra passando pelo código do e-mail
  async function loginWithCode(username, password) {
    const lg = await login(username, password);
    assert.equal(lg.status, 200, JSON.stringify(lg.body));
    assert.equal(lg.body.twoFactor && lg.body.twoFactor.method, 'email', 'e-mail confirmado = código obrigatório');
    const ok = await postJson('/api/login/2fa', { ticket: lg.body.twoFactor.ticket, code: lastCode() });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    return cookieOf(ok);
  }
  try {
    // E-mail confirmado: o código por e-mail já vem ligado, sem ativar nada
    let lg = await login('sem.email');
    assert.equal(lg.body.twoFactor.method, 'email');
    assert.ok(!cookieOf(lg), 'sem sessão antes do código');
    assert.ok(!lg.body.user);
    const t1 = lg.body.twoFactor.ticket;
    const code = lastCode();
    assert.ok(code);
    assert.equal((await postJson('/api/login/2fa', { ticket: t1, code: code === '111111' ? '222222' : '111111' })).status, 400);
    let ok = await postJson('/api/login/2fa', { ticket: t1, code });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    let c = cookieOf(ok);
    assert.ok(c);
    assert.equal((await postJson('/api/login/2fa', { ticket: t1, code })).status, 410, 'o ticket vale uma vez');
    let me = (await req('/api/me', { headers: { Cookie: c } })).body;
    assert.equal(me.twoFactor.method, 'email');
    assert.equal(me.twoFactor.app, false);
    // Não dá pra desligar o código por e-mail nem "ativar" ele de novo
    assert.equal((await call('POST', '/api/me/2fa/disable', c, { password: 'senha-forte-1' })).status, 400);
    assert.equal((await call('POST', '/api/me/2fa/start', c, { method: 'email', password: 'senha-forte-1' })).status, 400);
    // App autenticador (opcional) substitui o e-mail
    assert.equal((await call('POST', '/api/me/2fa/start', c, { method: 'totp', password: 'errada' })).status, 400);
    let r = await call('POST', '/api/me/2fa/start', c, { method: 'totp', password: 'senha-forte-1' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.qr, /<svg/);
    const secret = r.body.secret.replace(/\s/g, '');
    assert.equal((await call('POST', '/api/me/2fa/confirm', c, { code: '000000' })).status, 400);
    const s0 = nowStep(); // fixa o passo: evita falhar na virada dos 30s
    r = await call('POST', '/api/me/2fa/confirm', c, { code: totpAt(secret, s0) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.recoveryCodes.length, 10);
    assert.equal(r.body.user.twoFactor.method, 'totp');
    assert.ok(!/secretEnc|"hash"/.test(JSON.stringify(r.body)), 'nada de segredo na resposta');
    const rc = r.body.recoveryCodes;
    // Login com o app (o código já usado no cadastro não vale de novo)
    outbox.length = 0;
    lg = await login('sem.email@exemplo.com');
    assert.equal(lg.body.twoFactor.method, 'totp');
    assert.equal(outbox.filter(m => /código de acesso/i.test(m.subject)).length, 0, 'com o app, não manda e-mail');
    assert.equal((await postJson('/api/login/2fa', { ticket: lg.body.twoFactor.ticket, code: totpAt(secret, s0) })).status, 400, 'código reusado');
    ok = await postJson('/api/login/2fa', { ticket: lg.body.twoFactor.ticket, code: totpAt(secret, s0 + 1) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // QR Code com app autenticador: o celular libera, mas o computador ainda pede o código do app
    const qr = (await postJson('/api/login/qr', {})).body;
    assert.equal((await call('POST', `/api/me/qr-login/${qr.token}/approve`, cookieOf(ok))).body.twoFactor, true);
    const qp = await postJson('/api/login/qr/poll', { token: qr.token, pollKey: qr.pollKey });
    assert.equal(qp.body.status, 'approved');
    assert.equal(qp.body.twoFactor && qp.body.twoFactor.method, 'totp');
    assert.ok(!cookieOf(qp), 'sem sessão antes do código do app');
    // Código de recuperação vale uma vez só
    lg = await login('sem.email');
    ok = await postJson('/api/login/2fa', { ticket: lg.body.twoFactor.ticket, code: rc[0], recovery: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.usedRecovery, true);
    assert.equal(ok.body.user.twoFactor.recoveryLeft, 9);
    lg = await login('sem.email');
    assert.equal((await postJson('/api/login/2fa', { ticket: lg.body.twoFactor.ticket, code: rc[0], recovery: true })).status, 400);
    // Admin tira o app de quem perdeu o celular: volta o código por e-mail
    const admin = await loginWithCode('admin', 'admin123');
    const sem = (await req('/api/users', { headers: { Cookie: admin } })).body.find(u => u.username === 'sem.email');
    assert.equal(sem.twoFactorMethod, 'totp');
    assert.ok(!JSON.stringify(sem).includes('secretEnc'));
    assert.equal((await call('POST', `/api/users/${sem.id}/2fa/reset`, admin, {})).status, 200);
    await loginWithCode('sem.email');
  } finally {
    app._test.setMailTransport(undefined);
  }
  // Sem envio de e-mail no servidor, fica só a senha (ninguém fica trancado)
  const plain = await login('sem.email');
  assert.ok(!plain.body.twoFactor);
  assert.ok(cookieOf(plain));
});

test('Planos: limites de pessoas e de armazenamento definidos no console', async () => {
  const put = (body) => call('PUT', `/api/console/orgs/${betaOrgId}/plan`, consoleCookie, body);
  // Nasce no Teste; os 30 dias começaram quando a dona aceitou o convite
  const beta = (await req('/api/console/orgs', { headers: { Cookie: consoleCookie } })).body.items.find(o => o.id === betaOrgId);
  assert.equal(beta.usage.plan.id, 'teste');
  assert.ok(beta.usage.plan.trialEndsAt);
  assert.equal(beta.usage.plan.trialDaysLeft, 30);
  assert.equal(beta.usage.plan.users, 5);
  // Beta tem 2 pessoas (Bia e o admin da WSI). Personalizado: 3 pessoas, ~1 MB.
  let r = await put({ planId: 'custom', users: 3, storageGb: 0.001 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.usage.plan.users, 3);
  assert.equal(r.body.usage.seats.members, 2);
  assert.equal((await put({ planId: 'custom', users: -1 })).status, 400);
  assert.equal((await put({ planId: 'ouro' })).status, 400);
  const ws = (await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).body.workspaces[0].id;
  const i1 = await call('POST', '/api/invites', betaCookie, { email: 'terceira@beta.com', kind: 'equipe', workspaces: [ws] });
  assert.equal(i1.status, 201, JSON.stringify(i1.body));
  const i2 = await call('POST', '/api/invites', betaCookie, { email: 'quarta@beta.com', kind: 'equipe', workspaces: [ws] });
  assert.equal(i2.status, 403);
  assert.equal(i2.body.code, 'seat_limit');
  assert.match(i2.body.error, /limite de 3 pessoas/);
  assert.equal((await call('POST', '/api/users', betaCookie, { username: 'manual.beta', password: 'senha-forte-1', name: 'Manual', workspaces: [ws] })).status, 403, 'cadastro manual também conta');
  const org = (await req('/api/org', { headers: { Cookie: betaCookie } })).body;
  assert.equal(org.usage.seats.used, 3, '2 pessoas + 1 convite');
  assert.equal(org.usage.plan.name, 'Personalizado');
  // O limite baixou depois do convite: o aceite é barrado
  await put({ planId: 'custom', users: 2, storageGb: 0.001 });
  const pub = await req('/api/invites/public/' + i1.body.link.split('/convite/')[1]);
  assert.equal(pub.status, 403);
  assert.equal(pub.body.status, 'seat_limit');
  // Armazenamento: o 2º arquivo de 600 KB passa do limite
  const file = 'data:application/octet-stream;base64,' + Buffer.alloc(600 * 1024, 7).toString('base64');
  const up1 = await call('POST', '/api/uploads', betaCookie, { name: 'a.bin', data: file });
  assert.equal(up1.status, 200, JSON.stringify(up1.body));
  const up2 = await call('POST', '/api/uploads', betaCookie, { name: 'b.bin', data: file });
  assert.equal(up2.status, 507);
  assert.equal(up2.body.code, 'storage_limit');
  // Plano de catálogo usa os limites dele
  // Limite por arquivo (Personalizado com 1 MB por arquivo)
  await put({ planId: 'custom', fileMb: 1 });
  const big = 'data:application/octet-stream;base64,' + Buffer.alloc(1200 * 1024, 7).toString('base64');
  const up3 = await call('POST', '/api/uploads', betaCookie, { name: 'grande.bin', data: big });
  assert.equal(up3.status, 413);
  assert.equal(up3.body.code, 'file_limit');
  assert.equal((await call('POST', '/api/uploads', betaCookie, { name: 'b.bin', data: file })).status, 200);
  r = await put({ planId: 'agencia' });
  assert.equal(r.body.usage.plan.users, 30);
  assert.equal(r.body.usage.plan.storageGb, 30);
  assert.equal(r.body.usage.plan.fileMb, 100);
  assert.equal((await call('POST', '/api/uploads', betaCookie, { name: 'b.bin', data: file })).status, 200);
  const audit = (await req('/api/console/audit', { headers: { Cookie: consoleCookie } })).body.items;
  assert.ok(audit.some(e => e.action === 'org_plan_changed'));
});

test('Teste grátis vencido: a organização fica só para consulta', async () => {
  const put = (body) => call('PUT', `/api/console/orgs/${betaOrgId}/plan`, consoleCookie, body);
  let r = await put({ planId: 'teste', trialDays: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.usage.plan.readOnly, true);
  const me = (await req('/api/me', { headers: { Cookie: betaCookie } })).body;
  assert.equal(me.org.planInfo.readOnly, true);
  assert.equal((await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).status, 200, 'lê normalmente');
  const w = await call('PUT', '/api/org', betaCookie, { name: 'Beta Nova' });
  assert.equal(w.status, 403);
  assert.equal(w.body.code, 'read_only');
  assert.equal((await call('POST', '/api/invites', betaCookie, { email: 'x@beta.com', kind: 'equipe' })).status, 403);
  assert.equal((await call('POST', '/api/me/ping', betaCookie, {})).status !== 403, true, 'o que é da própria pessoa continua');
  // Reabrir o teste por mais 3 dias libera de novo
  r = await put({ planId: 'teste', trialDays: 3 });
  assert.equal(r.body.usage.plan.readOnly, false);
  assert.equal(r.body.usage.plan.trialDaysLeft, 3);
  assert.equal((await call('PUT', '/api/org', betaCookie, { name: 'Beta' })).status, 200);
});

test('Cobrança (Asaas): conectar pelo console, assinar, webhook, trocar plano e cancelar', async () => {
  // Asaas falso: responde o mínimo e guarda o que recebeu.
  const http = require('node:http');
  const got = [];
  const subs = {};
  let nSub = 0, nUp = 0;
  let checkoutError = null;
  const fake = http.createServer((rq, rs) => {
    let raw = '';
    rq.on('data', c => { raw += c; });
    rq.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      got.push({ method: rq.method, url: rq.url, body, key: rq.headers['access_token'] });
      const send = (code, obj) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(obj)); };
      if (rq.headers['access_token'] !== '$aact_hmlg_chave_de_teste') return send(401, { errors: [{ description: 'Chave inválida' }] });
      const u = rq.url;
      if (u === '/finance/balance') return send(200, { balance: 0 });
      if (u === '/webhooks' && rq.method === 'GET') return send(200, { data: [] });
      if (u === '/webhooks' && rq.method === 'POST') return send(200, { id: 'wh_1', ...body });
      if (u === '/webhooks/wh_1') return send(200, { id: 'wh_1', enabled: true, interrupted: false, url: 'x' });
      if (u === '/customers' && rq.method === 'POST') return send(200, { id: 'cus_1' });
      if (u.startsWith('/customers/')) return send(200, { id: 'cus_1' });
      if (u === '/subscriptions' && rq.method === 'POST') { const id = 'sub_' + (++nSub); subs[id] = body; return send(200, { id, ...body }); }
      let m;
      if ((m = u.match(/^\/subscriptions\/([^/]+)\/payments$/))) return send(200, { data: [{ id: 'pay_' + m[1], status: 'PENDING', invoiceUrl: 'https://asaas.test/i/' + m[1], dueDate: subs[m[1]].nextDueDate }] });
      if ((m = u.match(/^\/subscriptions\/([^/]+)$/))) return send(200, { id: m[1], deleted: rq.method === 'DELETE', ...(rq.method === 'GET' ? { creditCard: { creditCardNumber: '4242', creditCardBrand: 'VISA' } } : {}) });
      if (u === '/checkouts') return checkoutError ? send(400, { errors: [{ description: checkoutError }] }) : send(200, { id: 'chk_1' });
      if (u === '/pix/automatic/authorizations' && rq.method === 'POST') return send(200, { id: 'auth_1', status: 'CREATED', ...body, payload: '00020126pixcopiaecola', encodedImage: 'iVBORw0KGgo=', immediateQrCode: { ...body.immediateQrCode, expirationDate: '2099-01-01 12:00:00' } });
      if ((m = u.match(/^\/pix\/automatic\/authorizations\/([^/]+)$/))) return send(200, { id: m[1], status: 'CANCELLED' });
      if (u === '/myAccount/commercialInfo/') return send(200, { site: 'https://outro-site.com.br' });
      if (u === '/payments' && rq.method === 'POST') return send(200, { id: 'pay_up_' + (++nUp), invoiceUrl: 'https://asaas.test/i/up' + nUp, status: 'PENDING', ...body });
      if (/^\/payments\/[^/?]+$/.test(u) && rq.method === 'DELETE') return send(200, { deleted: true });
      if (u.startsWith('/payments')) return send(200, { data: [{ id: 'pay_sub_1', status: 'RECEIVED', value: 79, dueDate: '2026-01-01', billingType: 'PIX', invoiceUrl: 'https://asaas.test/i/1' }] });
      send(404, { errors: [{ description: 'não achei ' + u }] });
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  process.env.ASAAS_API_BASE = `http://127.0.0.1:${fake.address().port}`;
  try {
    // Sem configurar: página mostra, mas não assina.
    let b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.enabled, false);
    assert.equal(b.canManage, true, 'a Bia é dona da Beta');
    assert.equal(b.catalog.find(p => p.id === 'equipe').name, 'Profissional');
    const pix = { planId: 'essencial', cycle: 'MONTHLY', method: 'PIX', name: 'Agência Beta LTDA', cpfCnpj: '529.982.247-25', email: 'financeiro@beta.com' };
    assert.equal((await call('POST', '/api/billing/checkout', betaCookie, pix)).status, 503);

    // Console: chave errada é recusada; a certa conecta e cadastra o webhook.
    assert.equal((await call('PUT', '/api/console/billing', consoleCookie, { env: 'sandbox', apiKey: '$aact_hmlg_errada' })).status, 400);
    const cfgR = await call('PUT', '/api/console/billing', consoleCookie, { env: 'sandbox', apiKey: '$aact_hmlg_chave_de_teste', founderSlots: 20 });
    assert.equal(cfgR.status, 200, JSON.stringify(cfgR.body));
    assert.equal(cfgR.body.configured, true);
    assert.equal(cfgR.body.apiKeyLast4, 'este');
    const hook = got.find(g => g.url === '/webhooks' && g.method === 'POST').body;
    assert.ok(hook.authToken.length >= 32 && hook.events.includes('PAYMENT_RECEIVED'));
    assert.ok(!JSON.stringify((await req('/api/console/billing', { headers: { Cookie: consoleCookie } })).body).includes('chave_de_teste'), 'a chave nunca volta');
    const hookToken = hook.authToken;
    const webhook = (ev, token = hookToken) => req('/api/billing/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'asaas-access-token': token }, body: JSON.stringify(ev) });

    // Só o dono assina; CPF inválido é recusado.
    const admin = await loginCookie('admin', 'admin123');
    assert.equal((await call('POST', '/api/billing/checkout', betaCookie, { ...pix, cpfCnpj: '111.111.111-11' })).body.field, 'cpfCnpj');
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.enabled, true);
    assert.equal(b.founder.open, true);
    assert.equal(b.catalog.find(p => p.id === 'essencial').prices.MONTHLY, 79);

    // Pix: assinatura criada na hora, fatura devolvida; durante o teste o plano já vale.
    const co = await call('POST', '/api/billing/checkout', betaCookie, pix);
    assert.equal(co.status, 200, JSON.stringify(co.body));
    assert.equal(co.body.kind, 'invoice');
    assert.equal(subs.sub_1.billingType, 'PIX');
    assert.equal(subs.sub_1.value, 79);
    assert.equal(subs.sub_1.cycle, 'MONTHLY');
    assert.equal(subs.sub_1.customer, 'cus_1');
    const cust = got.find(g => g.url === '/customers' && g.method === 'POST').body;
    assert.equal(cust.cpfCnpj, '52998224725');
    assert.equal(cust.externalReference, betaOrgId);

    // Período vencido e fatura em aberto: subir de plano espera o pagamento.
    const realNow = Date.now;
    Date.now = () => realNow() + 4 * 864e5;
    try {
      const late = await call('POST', '/api/billing/plan', betaCookie, { planId: 'agencia' });
      assert.equal(late.status, 200, JSON.stringify(late.body));
      assert.equal(late.body.plan.id, 'essencial', 'vencido não sobe antes de pagar');
      assert.equal(late.body.billing.nextPlanId, 'agencia');
      assert.equal((await call('POST', '/api/billing/plan', betaCookie, { planId: 'essencial' })).status, 200);
    } finally { Date.now = realNow; }

    // Webhook: sem token não entra; pagamento confirmado estende o "pago até".
    assert.equal((await webhook({ id: 'evt_x', event: 'PAYMENT_RECEIVED', payment: {} }, 'x'.repeat(64))).status, 401);
    const due = subs.sub_1.nextDueDate;
    const ev = { id: 'evt_1', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_sub_1', customer: 'cus_1', subscription: 'sub_1', value: 79, dueDate: due, billingType: 'PIX', status: 'RECEIVED' } };
    assert.equal((await webhook(ev)).body.result, 'ok');
    assert.equal((await webhook(ev)).body.result, 'duplicate', 'o Asaas pode mandar de novo');
    let org = (await req('/api/org', { headers: { Cookie: betaCookie } })).body;
    assert.equal(org.planInfo.id, 'essencial');
    assert.equal(org.planInfo.readOnly, false);
    assert.ok(Date.parse(org.planInfo.paidUntil) > Date.parse(due) + 27 * 864e5, 'pago por um mês a partir do vencimento');
    assert.equal(org.billingStatus, 'active');

    // Subir de plano no período pago: cobra a diferença e só libera quando ela é paga.
    const planNow = async () => (await req('/api/org', { headers: { Cookie: betaCookie } })).body.planInfo;
    const pv = (await call('POST', '/api/billing/plan', betaCookie, { planId: 'agencia', preview: true })).body;
    assert.ok(pv.charge > 200 && pv.charge <= 220, 'um mês inteiro pela frente: perto de 299 - 79, veio ' + pv.charge);
    assert.ok(!got.some(g => g.url === '/payments' && g.method === 'POST'), 'a prévia não cobra');
    const up = await call('POST', '/api/billing/plan', betaCookie, { planId: 'agencia' });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal(up.body.plan.id, 'essencial', 'sem pagar a diferença, não sobe');
    assert.equal(up.body.url, 'https://asaas.test/i/up1');
    assert.equal(got.find(g => g.url === '/payments' && g.method === 'POST').body.value, pv.charge);
    const again = await call('POST', '/api/billing/plan', betaCookie, { planId: 'agencia' });
    assert.equal(again.body.url, up.body.url, 'clicar de novo não gera outra cobrança');
    // Trocou pro plano do meio: a cobrança antiga some e, se for paga mesmo assim, não libera nem estende.
    const mid = await call('POST', '/api/billing/plan', betaCookie, { planId: 'equipe' });
    assert.ok(mid.body.value < pv.charge);
    assert.ok(got.some(g => g.url === '/payments/pay_up_1' && g.method === 'DELETE'));
    const upPaid = (id, n, event = 'PAYMENT_RECEIVED') => webhook({ id: n, event, payment: { id, customer: 'cus_1', value: 1, billingType: 'PIX', externalReference: 'upgrade:' + betaOrgId } });
    const until0 = (await planNow()).paidUntil;
    await upPaid('pay_up_1', 'evt_u1');
    assert.equal((await planNow()).id, 'essencial');
    await call('POST', '/api/billing/upgrade/discard', betaCookie, {});
    assert.equal((await req('/api/billing', { headers: { Cookie: betaCookie } })).body.billing.upgrade, null);
    await call('POST', '/api/billing/plan', betaCookie, { planId: 'agencia' });
    await upPaid('pay_up_3', 'evt_u2', 'PAYMENT_CONFIRMED');
    await upPaid('pay_up_3', 'evt_u3');
    assert.equal((await planNow()).id, 'agencia', 'pagou a diferença: liberou');
    assert.equal((await planNow()).paidUntil, until0, 'a diferença não estende o período');
    // Marcar descida e desistir não cobra de novo: o período do maior já está pago.
    await call('POST', '/api/billing/plan', betaCookie, { planId: 'essencial' });
    const back = await call('POST', '/api/billing/plan', betaCookie, { planId: 'agencia' });
    assert.equal(back.body.kind, undefined);
    assert.equal(back.body.billing.nextPlanId, null);
    assert.equal(got.filter(g => g.url === '/subscriptions/sub_1' && g.method === 'PUT').pop().body.value, 299);

    // Atraso: marca, mas não trava antes da carência.
    await webhook({ id: 'evt_2', event: 'PAYMENT_OVERDUE', payment: { id: 'pay_2', customer: 'cus_1', subscription: 'sub_1', value: 299, invoiceUrl: 'https://asaas.test/i/2' } });
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.billing.status, 'past_due');
    assert.equal(b.billing.pendingInvoiceUrl, 'https://asaas.test/i/2');
    assert.equal(b.plan.readOnly, false);

    // Faturas vêm do Asaas; só o dono vê.
    assert.equal((await req('/api/billing/payments', { headers: { Cookie: betaCookie } })).body.items.length, 1);

    // Cancelar: apaga no Asaas; funciona até o fim do pago.
    const cancel = await call('POST', '/api/billing/cancel', betaCookie, {});
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    assert.ok(got.some(g => g.url === '/subscriptions/sub_1' && g.method === 'DELETE'));
    org = (await req('/api/org', { headers: { Cookie: betaCookie } })).body;
    assert.equal(org.planInfo.canceled, true);
    assert.equal(org.planInfo.readOnly, false);

    // Assinar de novo no cartão: página do Asaas; a assinatura chega pelo webhook.
    // Cartão: o checkout do Asaas recusa cliente sem telefone e endereço — o reWork pede antes.
    const noPhone = await call('POST', '/api/billing/checkout', betaCookie, { ...pix, method: 'CREDIT_CARD', cycle: 'YEARLY', planId: 'equipe' });
    assert.equal(noPhone.status, 400);
    assert.equal(noPhone.body.field, 'phone');
    const addr = { phone: '(11) 98765-4321', postalCode: '01310-100', address: 'Avenida Paulista', addressNumber: '1000', complement: '', province: 'Bela Vista', city: 'São Paulo', state: 'SP' };
    assert.equal((await call('POST', '/api/billing/checkout', betaCookie, { ...pix, ...addr, addressNumber: '', method: 'CREDIT_CARD', cycle: 'YEARLY', planId: 'equipe' })).body.field, 'addressNumber');
    const card = await call('POST', '/api/billing/checkout', betaCookie, { ...pix, ...addr, method: 'CREDIT_CARD', cycle: 'YEARLY', planId: 'equipe' });
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(card.body.kind, 'checkout');
    assert.ok(card.body.url.endsWith('chk_1'));
    const chk = got.find(g => g.url === '/checkouts').body;
    assert.deepEqual(chk.chargeTypes, ['RECURRENT']);
    const custPut = got.filter(g => g.url === '/customers/cus_1' && g.method === 'PUT').pop().body;
    assert.equal(custPut.phone, '11987654321');
    assert.equal(custPut.postalCode, '01310100');
    assert.equal(custPut.addressNumber, '1000');
    assert.equal(custPut.province, 'Bela Vista');
    assert.equal(chk.subscription.cycle, 'YEARLY');
    // Cancelou com período pago sobrando: a assinatura nova só cobra quando ele acabar (nada de cobrar em dobro).
    assert.equal(chk.subscription.nextDueDate, require('../billing')._test.ymdBr(Date.parse(org.planInfo.paidUntil) + 60e3) + ' 12:00:00');
    assert.equal(chk.items[0].value, 1790);
    assert.ok(chk.items[0].imageBase64 && chk.items[0].imageBase64.length > 100, 'o checkout de produção exige imagem no item');
    assert.ok(chk.items[0].description.length <= 150);
    await webhook({ id: 'evt_3', event: 'SUBSCRIPTION_CREATED', subscription: { id: 'sub_card', customer: 'cus_1', value: 1790, cycle: 'YEARLY' } });
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.billing.method, 'CREDIT_CARD');
    assert.equal(b.billing.cycle, 'YEARLY');
    assert.equal(b.billing.planId, 'equipe');
    assert.equal(b.billing.founder, true);
    assert.equal(b.billing.status, 'active', 'assinar de novo antes do fim do pago reativa na hora');
    assert.equal(b.plan.canceled, false);
    // Bandeira e final do cartão vêm da assinatura no Asaas.
    await new Promise(r => setTimeout(r, 150));
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.deepEqual(b.billing.paymentMethod.card, { brand: 'VISA', last4: '4242' });
    assert.equal(b.billing.paymentMethod.type, 'CREDIT_CARD');

    // Recusa do Asaas (ex.: domínio do retorno diferente do site da conta) volta como 400 com a explicação, não 502.
    checkoutError = 'O domínio da URL de sucesso não é o mesmo cadastrado em sua conta.';
    assert.equal(b.billing.customer.addr.postalCode, '01310100');
    const bad = await call('POST', '/api/billing/checkout', betaCookie, { ...pix, method: 'CREDIT_CARD' });
    checkoutError = null;
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.match(bad.body.error, /Minha Conta › Informações/);
    const test1 = (await call('POST', '/api/console/billing/test', consoleCookie, {})).body;
    assert.equal(test1.site.ok, false, 'o console avisa que o site cadastrado no Asaas é outro');
    assert.equal(test1.site.registered, 'outro-site.com.br');

    // Pix Automático: desligado não entra; ligado no console, o webhook passa a receber os avisos.
    const pa = { ...pix, method: 'PIX_AUTOMATIC' };
    assert.equal((await call('POST', '/api/billing/checkout', betaCookie, pa)).body.field, 'method');
    const on = await call('PUT', '/api/console/billing', consoleCookie, { env: 'sandbox', pixAutomatic: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.ok(got.filter(g => g.url === '/webhooks/wh_1' && g.method === 'PUT').pop().body.events.includes('PIX_AUTOMATIC_RECURRING_AUTHORIZATION_ACTIVATED'));
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.ok(b.methods.includes('PIX_AUTOMATIC'));
    const qr = await call('POST', '/api/billing/checkout', betaCookie, pa);
    assert.equal(qr.status, 200, JSON.stringify(qr.body));
    assert.equal(qr.body.kind, 'pix_auto');
    assert.equal(qr.body.qr.payload, '00020126pixcopiaecola');
    const authBody = got.filter(g => g.url === '/pix/automatic/authorizations').pop().body;
    assert.equal(authBody.paymentCreationMode, 'SUBSCRIPTION');
    assert.equal(authBody.frequency, 'MONTHLY');
    assert.equal(authBody.immediateQrCode.originalValue, 79);
    assert.equal(authBody.startDate, require('../billing')._test.addMonths(qr.body.coverFrom, 1), 'o débito automático começa um ciclo depois do 1º Pix');
    assert.ok(authBody.contractId.length <= 35 && authBody.description.length <= 35);
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.billing.pending.method, 'PIX_AUTOMATIC');
    assert.equal(b.billing.pending.qr.payload, '00020126pixcopiaecola');
    // 1º Pix pago: paga o período, liga o Pix Automático e apaga a assinatura do cartão.
    await webhook({ id: 'evt_pa1', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_pa1', customer: 'cus_1', billingType: 'PIX', value: 79, dueDate: qr.body.coverFrom, status: 'RECEIVED', pixAutomaticAuthorizationId: 'auth_1' } });
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.billing.method, 'PIX_AUTOMATIC');
    assert.equal(b.plan.id, 'agencia', 'pago adiantado: até o fim do que já estava pago, segue o plano de antes');
    assert.equal(b.billing.nextPlan.id, pa.planId);
    const goOn = Date.now;
    Date.now = () => goOn() + (Date.parse(b.billing.nextPlan.from) - goOn()) + 60e3;
    try {
      // a sessão de agora não dura até lá: entra de novo
      const later = await loginFrom('198.18.5.20', 'bia.souza', 'senha-da-bia-1');
      assert.equal((await req('/api/org', { headers: { Cookie: later } })).body.planInfo.id, pa.planId, 'o plano pago começa no dia certo');
    } finally { Date.now = goOn; }
    assert.equal(b.billing.pending, null);
    assert.equal(b.billing.planId, 'essencial');
    assert.equal(b.billing.paymentMethod.pixAuto.status, 'CREATED');
    assert.ok(got.some(g => g.url === '/subscriptions/sub_card' && g.method === 'DELETE'), 'a assinatura do cartão sai');
    assert.ok(Date.parse(b.plan.paidUntil) > Date.parse(qr.body.coverFrom) + 27 * 864e5);
    await webhook({ id: 'evt_pa2', event: 'PIX_AUTOMATIC_RECURRING_AUTHORIZATION_ACTIVATED', authorization: { id: 'auth_1', customerId: 'cus_1', status: 'ACTIVE', subscriptionId: 'sub_pa' } });
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.billing.paymentMethod.pixAuto.status, 'ACTIVE');
    // Mudar de plano com Pix Automático pede autorização nova.
    assert.equal((await call('POST', '/api/billing/plan', betaCookie, { planId: 'equipe' })).body.code, 'reauthorize');
    assert.equal((await call('POST', '/api/billing/intro-done', betaCookie, {})).status, 200);

    // Console vê a assinatura e o fundador.
    const cv = (await req('/api/console/billing', { headers: { Cookie: consoleCookie } })).body;
    assert.equal(cv.founder.used, 1);
    const od = (await req('/api/console/orgs/' + betaOrgId, { headers: { Cookie: consoleCookie } })).body;
    assert.equal(od.billing.subscriptionId, 'sub_pa');
    assert.ok(od.billing.log.length >= 4);

    // Quem não é dono não mexe.
    await call('POST', '/api/orgs/switch', admin, { orgId: (await req('/api/me', { headers: { Cookie: admin } })).body.orgs.find(o => o.name === 'WSI').id });
    assert.equal((await call('POST', '/api/billing/cancel', admin, {})).status, 400, 'a WSI não tem assinatura');
    // Cancelar com Pix Automático também cancela a autorização no banco.
    const cancel2 = await call('POST', '/api/billing/cancel', betaCookie, {});
    assert.equal(cancel2.status, 200, JSON.stringify(cancel2.body));
    assert.ok(got.some(g => g.url === '/pix/automatic/authorizations/auth_1' && g.method === 'DELETE'));
    assert.ok(got.some(g => g.url === '/subscriptions/sub_pa' && g.method === 'DELETE'));

    // Nunca pagou: gerar a fatura e trocar de plano não libera nada.
    const planBefore = (await req('/api/org', { headers: { Cookie: admin } })).body.planInfo;
    assert.equal(planBefore.paidUntil, null);
    assert.equal((await call('POST', '/api/billing/checkout', admin, { ...pix, planId: 'equipe' })).status, 200);
    const unpaid = await call('POST', '/api/billing/plan', admin, { planId: 'agencia' });
    assert.equal(unpaid.status, 200, JSON.stringify(unpaid.body));
    assert.equal(unpaid.body.billing.planId, 'agencia', 'a fatura em aberto passa a ser do plano novo');
    assert.deepEqual((await req('/api/org', { headers: { Cookie: admin } })).body.planInfo, planBefore, 'sem pagamento, o plano da organização não muda');
    assert.equal((await call('POST', '/api/billing/cancel', admin, {})).status, 200);

    // Planos (console › Planos): preço de fundador acima de 12 mensalidades é recusado; o resto vale na hora no catálogo.
    const plansList = (await req('/api/console/plans', { headers: { Cookie: consoleCookie } })).body;
    assert.ok(plansList.items.some(p => p.kind === 'trial') && plansList.items.some(p => p.kind === 'custom'), 'Teste e Personalizado são fixos');
    const essBefore = plansList.items.find(p => p.id === 'essencial');
    const tooMuch = await call('PUT', '/api/console/plans/essencial', consoleCookie, { founderPrices: { MONTHLY: 89, YEARLY: 1100 } });
    assert.equal(tooMuch.status, 400);
    assert.equal(tooMuch.body.field, 'founderPrices.YEARLY');
    const upd = await call('PUT', '/api/console/plans/essencial', consoleCookie, { prices: { MONTHLY: 99, YEARLY: 950 }, founderPrices: { MONTHLY: 89, YEARLY: 801.5 } });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    const ess = b.catalog.find(p => p.id === 'essencial');
    assert.deepEqual(ess.prices, { MONTHLY: 89, YEARLY: 801.5 }, 'fundador vê o preço de fundador');
    assert.equal(ess.standard.MONTHLY, 99);
    // Plano novo: aparece à venda; "Mais escolhido" é um só; sem uso, dá para apagar.
    const created = await call('POST', '/api/console/plans', consoleCookie, { name: 'Startup', users: 3, storageGb: 1.5, fileMb: 10, prices: { MONTHLY: 39, YEARLY: 390 }, founderPrices: null, featured: true });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.id, 'startup');
    assert.equal((await call('POST', '/api/console/plans', consoleCookie, { name: 'startup', users: 3, storageGb: 1, fileMb: 10, prices: { MONTHLY: 39, YEARLY: 390 } })).body.field, 'name', 'nome repetido');
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.catalog[0].id, 'startup', 'do mais barato ao mais caro');
    assert.deepEqual(b.catalog.filter(p => p.featured).map(p => p.id), ['startup']);
    // Tirar da venda: some da página de planos e não dá para assinar.
    assert.equal((await call('PUT', '/api/console/plans/startup', consoleCookie, { archived: true })).status, 200);
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.ok(!b.catalog.some(p => p.id === 'startup'));
    assert.equal((await call('POST', '/api/billing/checkout', betaCookie, { ...pix, planId: 'startup' })).body.field, 'planId');
    assert.equal((await call('DELETE', '/api/console/plans/startup', consoleCookie)).status, 200);
    // Plano em uso não é apagado; fixos também não.
    const inUse = await call('DELETE', '/api/console/plans/essencial', consoleCookie);
    assert.equal(inUse.status, 409, 'a Beta está no Essencial');
    assert.equal((await call('DELETE', '/api/console/plans/teste', consoleCookie)).status, 400);
    // Duração do teste.
    const trialUpd = await call('PUT', '/api/console/plans/teste', consoleCookie, { trialDays: 21 });
    assert.equal(trialUpd.status, 200, JSON.stringify(trialUpd.body));
    assert.equal(trialUpd.body.trialDays, 21);
    assert.equal((await call('PUT', '/api/console/plans/teste', consoleCookie, { trialDays: 0 })).body.field, 'trialDays');
    // Volta ao padrão (os próximos testes contam com os preços e o teste de lançamento).
    await call('PUT', '/api/console/plans/essencial', consoleCookie, { prices: essBefore.prices, founderPrices: null });
    await call('PUT', '/api/console/plans/equipe', consoleCookie, { featured: true });
    await call('PUT', '/api/console/plans/teste', consoleCookie, { trialDays: 30 });

    // Enterprise: o dono conta o que precisa e vira lead de upsell no CRM (sem duplicar).
    assert.equal((await call('POST', '/api/billing/enterprise', betaCookie, { people: 40, message: 'curto' })).body.field, 'message');
    const ent = await call('POST', '/api/billing/enterprise', betaCookie, { people: 40, phone: '11999990000', message: 'Somos 40 pessoas em duas unidades e precisamos de 80 GB para vídeos.' });
    assert.equal(ent.status, 201, JSON.stringify(ent.body));
    assert.equal(ent.body.enterprise.people, 40);
    assert.equal((await call('POST', '/api/billing/enterprise', betaCookie, { people: 45, message: 'Atualizando: agora são 45 pessoas e três unidades.' })).status, 201);
    const leads = (await req('/api/console/access-requests', { headers: { Cookie: consoleCookie } })).body.items.filter(r => r.kind === 'upsell' && r.orgId === betaOrgId);
    assert.equal(leads.length, 1, 'pedido aberto é atualizado, não duplicado');
    assert.equal(leads[0].people, 45);
    assert.equal(leads[0].status, 'new');
    assert.equal(leads[0].submissions, 2);
    b = (await req('/api/billing', { headers: { Cookie: betaCookie } })).body;
    assert.equal(b.enterprise.people, 45);
    assert.equal(b.canRequestEnterprise, true);
  } finally {
    delete process.env.ASAAS_API_BASE;
    await new Promise(r => fake.close(r));
    // Volta a Beta pro teste (os próximos testes contam com isso).
    await call('PUT', `/api/console/orgs/${betaOrgId}/plan`, consoleCookie, { planId: 'teste', trialDays: 3 });
  }
});

test('Suporte: abrir chamado com anexo, console responde, cliente vê e responde', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  // Validação
  assert.equal((await call('POST', '/api/support/tickets', betaCookie, { category: 'x', subject: 'Teste', message: 'mensagem longa o bastante' })).body.field, 'category');
  assert.equal((await call('POST', '/api/support/tickets', betaCookie, { category: 'problema', subject: 'Teste', message: 'curta' })).body.field, 'message');
  assert.equal((await call('POST', '/api/support/tickets', betaCookie, { category: 'problema', subject: 'Anexo ruim', message: 'mensagem longa o bastante', files: [{ name: 'a.html', dataUrl: 'data:text/html;base64,PGgxPg==' }] })).body.field, 'files');
  // Abre
  const c = await call('POST', '/api/support/tickets', betaCookie, {
    category: 'problema', subject: 'Não consigo anexar arquivo', message: 'Quando anexo um PDF na demanda dá erro.',
    files: [{ name: 'print.png', dataUrl: png }], context: { path: '/demands/abc', screen: '1440×900' }
  });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const n = c.body.number;
  assert.ok(n > 1000);
  assert.equal(c.body.status, 'open');
  assert.equal(c.body.orgName, 'Beta');
  assert.equal(c.body.messages[0].files.length, 1);
  const fileId = c.body.messages[0].files[0].id;
  // Lista só os meus
  assert.ok((await req('/api/support/tickets', { headers: { Cookie: betaCookie } })).body.items.some(t => t.number === n));
  const admin = await loginCookie('admin', 'admin123');
  assert.equal((await req('/api/support/tickets/' + n, { headers: { Cookie: admin } })).status, 404, 'chamado de outra pessoa não aparece');
  // Anexo: dono e console veem; outros não
  const f1 = await fetch(baseUrl + `/api/support/tickets/${n}/files/${fileId}`, { headers: { Cookie: betaCookie } });
  assert.equal(f1.status, 200);
  assert.equal(f1.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(baseUrl + `/api/support/tickets/${n}/files/${fileId}`, { headers: { Cookie: admin } })).status, 404);

  // Console: vê com quem abriu, organização e contexto
  const list = (await req('/api/console/support', { headers: { Cookie: consoleCookie } })).body;
  const row = list.items.find(t => t.number === n);
  assert.ok(row && row.unread);
  assert.equal(row.username, 'bia.souza');
  assert.equal(row.orgName, 'Beta');
  assert.ok(list.counts.open >= 1);
  const det = (await req('/api/console/support/' + row.id, { headers: { Cookie: consoleCookie } })).body;
  assert.equal(det.context.path, '/demands/abc');
  assert.equal(det.email, 'bia@beta.com');
  assert.equal((await fetch(baseUrl + `/api/console/support/${row.id}/files/${fileId}`, { headers: { Cookie: consoleCookie } })).status, 200);
  assert.equal((await req('/api/console/support/' + row.id)).status, 401, 'sem sessão do console, nada');

  // Console responde → respondido, aviso no sino da pessoa
  const r = await call('POST', `/api/console/support/${row.id}/reply`, consoleCookie, { message: 'Oi Bia! Já corrigimos, tenta de novo?' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'answered');
  await new Promise(res => setTimeout(res, 150));
  const notifs = (await req('/api/notifications', { headers: { Cookie: betaCookie } })).body;
  assert.ok(notifs.some(x => x.type === 'support_reply' && x.ticketNumber === n));
  const mine = (await req('/api/support/tickets/' + n, { headers: { Cookie: betaCookie } })).body;
  assert.equal(mine.messages[1].authorName, 'Equipe reWork', 'o cliente vê "Equipe reWork", não o nome do superadmin');

  // Cliente responde → volta pra equipe; resolve; responder reabre
  assert.equal((await call('POST', `/api/support/tickets/${n}/messages`, betaCookie, { message: 'Funcionou, obrigada!' })).body.status, 'open');
  assert.equal((await call('POST', `/api/support/tickets/${n}/close`, betaCookie, {})).body.status, 'closed');
  assert.equal((await call('POST', `/api/support/tickets/${n}/messages`, betaCookie, { message: 'Voltou a dar erro.' })).body.status, 'open');
  assert.equal((await call('POST', `/api/console/support/${row.id}/status`, consoleCookie, { status: 'closed' })).body.status, 'closed');

  // Excluir: quem abriu apaga o próprio (some pros dois lados, com os anexos)
  assert.equal((await req('/api/support/tickets/' + n, { method: 'DELETE', headers: { Cookie: admin } })).status, 404, 'outra pessoa não exclui');
  assert.equal((await req('/api/support/tickets/' + n, { method: 'DELETE', headers: { Cookie: betaCookie } })).status, 200);
  assert.equal((await req('/api/support/tickets/' + n, { headers: { Cookie: betaCookie } })).status, 404);
  assert.equal((await req('/api/console/support/' + row.id, { headers: { Cookie: consoleCookie } })).status, 404);
  assert.equal((await fetch(baseUrl + `/api/console/support/${row.id}/files/${fileId}`, { headers: { Cookie: consoleCookie } })).status, 404);
  // Console exclui qualquer um
  const c2 = await call('POST', '/api/support/tickets', betaCookie, { category: 'duvida', subject: 'Outro chamado', message: 'Mais uma dúvida de teste aqui.' });
  const id2 = (await req('/api/console/support?status=all', { headers: { Cookie: consoleCookie } })).body.items.find(x => x.number === c2.body.number).id;
  assert.equal((await req('/api/console/support/' + id2, { method: 'DELETE', headers: { Cookie: consoleCookie } })).status, 200);
  assert.equal((await req('/api/support/tickets/' + c2.body.number, { headers: { Cookie: betaCookie } })).status, 404);
});

/* O módulo em si (isolamento, prazo, token) é coberto em prototypes.test.js;
   aqui vai a ligação com o servidor: sessão, organização, plano e espaço. */
test('Protótipos: equipe envia, plano libera o link, prévia sai isolada e fora da sessão', async () => {
  const b64 = (s) => Buffer.from(s).toString('base64');
  const putPlan = (body) => call('PUT', `/api/console/orgs/${betaOrgId}/plan`, consoleCookie, body);
  const usedBytes = async () => (await req('/api/console/orgs', { headers: { Cookie: consoleCookie } })).body.items.find(o => o.id === betaOrgId).usage.storage.bytes;
  assert.equal((await req('/api/prototypes')).status, 401);
  const wsId = (await req('/api/bootstrap', { headers: { Cookie: betaCookie } })).body.workspaces[0].id;
  const before = await usedBytes();

  const created = await call('POST', '/api/prototypes', betaCookie, { name: 'LP de teste', workspaceId: wsId });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const up = (await call('POST', `/api/prototypes/${id}/upload`, betaCookie, {})).body.uploadId;
  const html = '<!doctype html><link rel="stylesheet" href="css/style.css"><h1>Oi</h1>';
  // 300 KB: só passa porque a rota de envio usa o limite grande do JSON.
  const css = 'body{margin:0}' + ' '.repeat(300 * 1024);
  assert.equal((await call('POST', `/api/prototypes/${id}/upload/${up}/file`, betaCookie, { path: 'index.html', data: b64(html) })).status, 200);
  assert.equal((await call('POST', `/api/prototypes/${id}/upload/${up}/file`, betaCookie, { path: 'css/style.css', data: b64(css) })).status, 200);
  const done = await call('POST', `/api/prototypes/${id}/upload/${up}/finish`, betaCookie, {});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(await usedBytes(), before + html.length + css.length, 'o peso conta no armazenamento do plano');
  const url = new URL(done.body.url).pathname;

  // A WSI não enxerga o protótipo da Beta.
  const wsi = await req('/api/prototypes', { headers: { Cookie: 'kastor_session=' + LEGACY_TOKEN } });
  if (wsi.status === 200) assert.ok(!wsi.body.items.some(p => p.id === id));

  // Sem link: de fora não abre (e não cai no SPA); logada, a equipe vê.
  const outside = await fetch(baseUrl + url);
  assert.equal(outside.status, 410);
  assert.ok(!(await outside.text()).includes('id="app"'));
  const inside = await fetch(baseUrl + url, { headers: { Cookie: betaCookie } });
  assert.equal(inside.status, 200);
  const src = /<iframe src="([^"]+)"/.exec(await inside.text())[1];
  const file = await fetch(baseUrl + src);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.ok(!file.headers.get('content-security-policy').includes('allow-same-origin'));

  // Plano de teste não gera link externo; plano pago gera, com teto de 7 dias.
  assert.equal((await call('POST', `/api/prototypes/${id}/link`, betaCookie, { days: 7 })).body.code, 'plan');
  try {
    await putPlan({ planId: 'agencia' });
    const link = await call('POST', `/api/prototypes/${id}/link`, betaCookie, { days: 30 });
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.ok(Date.parse(link.body.link.expiresAt) - Date.now() <= 7 * 864e5);
    const shell = await fetch(baseUrl + url);
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /Este link expira/);
    const pub = await fetch(`${baseUrl}${url}/f/css/style.css`);
    assert.equal(pub.status, 200);
    assert.match(pub.headers.get('content-security-policy'), /^sandbox allow-scripts/);
    assert.ok(pub.headers.get('content-type').startsWith('text/css'));
  } finally {
    await putPlan({ planId: 'teste', trialDays: 3 });
  }

  // Página isolada assina com Origin: null — a API recusa mutação vinda de lá.
  const forged = await req('/api/org', { method: 'PUT', headers: { ...J(betaCookie), Origin: 'null' }, body: JSON.stringify({ name: 'Invadida' }) });
  assert.equal(forged.status, 403);
  assert.equal((await req('/api/me', { headers: { Cookie: betaCookie, Origin: 'null' } })).status, 200, 'leitura não é afetada');

  assert.equal((await call('DELETE', `/api/prototypes/${id}`, betaCookie)).status, 200);
  assert.equal(await usedBytes(), before);
  assert.equal((await fetch(baseUrl + url)).status, 404);
});

test('Organização excluída: some na hora, fica 30 dias, restaura e apaga de vez', async () => {
  const H = { headers: { Cookie: consoleCookie } };
  const wsi = (await req('/api/console/orgs', H)).body.items.find(o => o.name === 'WSI');
  assert.equal((await call('POST', `/api/console/orgs/${wsi.id}/delete`, consoleCookie, { confirm: 'WSI' })).status, 400, 'a principal não sai');
  assert.equal((await call('POST', `/api/console/orgs/${betaOrgId}/delete`, consoleCookie, { confirm: 'Outra' })).status, 400, 'nome errado');
  let r = await call('POST', `/api/console/orgs/${betaOrgId}/delete`, consoleCookie, { confirm: 'beta', reason: 'teste' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.daysLeft, 30);
  // Quem só está na Beta perde o acesso na hora
  assert.equal((await req('/api/me', { headers: { Cookie: betaCookie } })).status, 401);
  const lg = await postJson('/api/login', { username: 'bia.souza', password: 'senha-da-bia-1' });
  assert.equal(lg.status, 403);
  assert.match(lg.body.error, /não está mais disponível/);
  // Quem também está na WSI continua, só com a WSI
  const admin = await loginCookie('admin', 'admin123');
  assert.deepEqual((await req('/api/me', { headers: { Cookie: admin } })).body.orgs.map(o => o.name), ['WSI']);
  // Console: sai da lista, entra nas excluídas, backup disponível
  const list = (await req('/api/console/orgs', H)).body;
  assert.ok(!list.items.some(o => o.id === betaOrgId));
  assert.ok(list.deleted.some(o => o.id === betaOrgId && o.reason === 'teste'));
  const bk = await fetch(baseUrl + `/api/console/orgs/${betaOrgId}/export`, H);
  assert.equal(bk.status, 200);
  const data = await bk.json();
  assert.equal(data.organization.name, 'Beta');
  assert.ok(data.people.some(p => p.username === 'bia.souza'));
  // Restaurar devolve tudo
  assert.equal((await call('POST', `/api/console/orgs/${betaOrgId}/restore`, consoleCookie)).status, 200);
  await loginCookie('bia.souza', 'senha-da-bia-1');
  // Apagar de vez: só excluída, com o nome
  assert.equal((await call('DELETE', `/api/console/orgs/${betaOrgId}`, consoleCookie, { confirm: 'Beta' })).status, 404);
  await call('POST', `/api/console/orgs/${betaOrgId}/delete`, consoleCookie, { confirm: 'Beta' });
  assert.equal((await call('DELETE', `/api/console/orgs/${betaOrgId}`, consoleCookie, { confirm: 'x' })).status, 400);
  r = await call('DELETE', `/api/console/orgs/${betaOrgId}`, consoleCookie, { confirm: 'Beta' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.items > 0);
  assert.equal(r.body.accounts, 1, 'só a conta da Bia (o admin segue na WSI)');
  assert.equal((await postJson('/api/login', { username: 'bia.souza', password: 'senha-da-bia-1' })).status, 401, 'conta apagada');
  await loginCookie('admin', 'admin123');
  assert.equal((await req(`/api/console/orgs/${betaOrgId}`, H)).status, 404);
  await flushed();
  const left = await _cleanupPool.query("SELECT type FROM entities WHERE data->>'orgId' = $1 OR id = $1", [betaOrgId]);
  assert.ok(left.rows.length >= 1 && left.rows.every(x => x.type === 'accessRequests'), 'da Beta só sobram os leads do CRM (histórico: pedido de acesso e de Enterprise)');
});

// Mantido por último pra não interferir nos testes acima (5 falhas zeram em sucesso).
test('Entrar com Google e com Discord: vincula pelo e-mail confirmado e não pede o código', async () => {
  const gl = require('../google-login');
  const dc = require('../discord-oauth');
  const ENV = {
    GOOGLE_LOGIN_CLIENT_ID: 'gid.apps.googleusercontent.com', GOOGLE_LOGIN_CLIENT_SECRET: 'gsecret',
    GOOGLE_LOGIN_REDIRECT_URI: 'http://127.0.0.1/api/auth/google/callback',
    DISCORD_OAUTH_CLIENT_ID: '1', DISCORD_OAUTH_CLIENT_SECRET: 'dsecret',
    DISCORD_OAUTH_REDIRECT_URI: 'http://127.0.0.1/api/auth/discord/callback'
  };
  const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]));
  const origG = gl.exchangeCodeForProfile, origD = dc.exchangeCodeForProfile;
  const gProfiles = {
    ninguem: { sub: 'g-0', email: 'ninguem@exemplo.com', emailVerified: true },
    naoverif: { sub: 'g-1', email: 'nova.pessoa@exemplo.com', emailVerified: false },
    nova: { sub: 'g-2', email: 'nova.pessoa@exemplo.com', emailVerified: true },
    adminNova: { sub: 'g-2', email: 'nova.pessoa@exemplo.com', emailVerified: true },
    admin: { sub: 'g-9', email: 'admin.pessoal@gmail.com', emailVerified: true }
  };
  gl.exchangeCodeForProfile = async (code) => gProfiles[code];
  dc.exchangeCodeForProfile = async () => ({ id: '424242424242424242', username: 'nova' });
  Object.assign(process.env, ENV);
  const outbox = [];
  const manual = (p, cookie) => fetch(baseUrl + p, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  const stateFrom = async (p, cookie) => {
    const r = await manual(p, cookie);
    assert.equal(r.status, 302);
    return new URL(r.headers.get('location')).searchParams.get('state');
  };
  const callback = async (kind, code, state) => {
    const r = await manual(`/api/auth/${kind}/callback?code=${code}&state=${state}`);
    return { location: r.headers.get('location'), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  try {
    assert.equal((await req('/api/auth/google/status')).body.configured, true);
    // Discord vinculado ainda sem envio de e-mail (senha pura), pra entrar depois
    const nova = await loginCookie('nova.pessoa', 'senha-forte-1');
    let st = await stateFrom('/api/auth/discord/link/start', nova);
    assert.equal((await callback('discord', 'x', st)).location, '/profile?discord=linked');
    // Com e-mail ativo a conta tem o código obrigatório no login por senha...
    app._test.setMailTransport({ sendMail: async (m) => { outbox.push(m); } });
    const pw = await postJson('/api/login', { username: 'nova.pessoa', password: 'senha-forte-1' });
    assert.ok(pw.body.twoFactor, 'senha pede o código');
    // ...mas pelo Discord entra direto
    st = await stateFrom('/api/auth/discord/start');
    let cb = await callback('discord', 'x', st);
    assert.equal(cb.location, '/?discord=logged-in');
    assert.ok(cb.cookie, 'Discord abre a sessão sem código');

    // Google: e-mail que não é de ninguém / não verificado no Google → sem conta
    const start = await manual('/api/auth/google/start');
    assert.match(start.headers.get('location'), /^https:\/\/accounts\.google\.com\//);
    const s1 = new URL(start.headers.get('location')).searchParams.get('state');
    assert.equal((await callback('google', 'ninguem', s1)).location, '/?google-login=error&reason=no-account');
    st = await stateFrom('/api/auth/google/start');
    assert.equal((await callback('google', 'naoverif', st)).location, '/?google-login=error&reason=no-account');
    // E-mail verificado igual ao confirmado da conta: vincula e entra, sem código
    outbox.length = 0;
    st = await stateFrom('/api/auth/google/start');
    cb = await callback('google', 'nova', st);
    assert.equal(cb.location, '/?google-login=logged-in');
    assert.ok(cb.cookie);
    assert.equal(outbox.length, 0, 'nenhum código mandado');
    let me = (await req('/api/me', { headers: { Cookie: cb.cookie } })).body;
    assert.equal(me.username, 'nova.pessoa');
    assert.equal(me.googleLogin.email, 'nova.pessoa@exemplo.com');
    assert.ok(!JSON.stringify(me).includes('g-2'), 'o sub não sai do servidor');
    // State inválido e cancelamento
    assert.equal((await callback('google', 'nova', 'nao-existe')).location, '/?google-login=error&reason=invalid-state');
    assert.equal((await manual('/api/auth/google/callback?error=access_denied')).headers.get('location'), '/?google-login=error&reason=cancelled');

    // Vincular pelo Perfil: conta Google de outra pessoa é recusada
    app._test.setMailTransport(undefined);
    const admin = await loginCookie('admin', 'admin123');
    st = await stateFrom('/api/auth/google/link/start', admin);
    assert.equal((await callback('google', 'adminNova', st)).location, '/profile?aba=security&google-login=error&reason=already-linked');
    st = await stateFrom('/api/auth/google/link/start', admin);
    assert.equal((await callback('google', 'admin', st)).location, '/profile?aba=security&google-login=linked');
    me = (await req('/api/me', { headers: { Cookie: admin } })).body;
    assert.equal(me.googleLogin.email, 'admin.pessoal@gmail.com');
    const un = await call('POST', '/api/me/google-login/unlink', admin, {});
    assert.equal(un.status, 200);
    assert.equal(un.body.user.googleLogin, null);
  } finally {
    app._test.setMailTransport(undefined);
    gl.exchangeCodeForProfile = origG;
    dc.exchangeCodeForProfile = origD;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('Agenda: permissão hierárquica Dono > Admin > Moderador > Membro', async () => {
  const owner = await loginCookie('admin', 'admin123');
  const meOwner = (await req('/api/me', { headers: { Cookie: owner } })).body;
  const wsiOrg = meOwner.orgs.find(o => o.name === 'WSI');
  await call('POST', '/api/orgs/switch', owner, { orgId: wsiOrg.id });

  const admin2 = await loginCookie('outro.admin', 'senha-forte-1');
  const mod = await loginCookie('pessoa.mod', 'senha-forte-1');
  const eq = await loginCookie('pessoa.equipe', 'senha-forte-1');
  const boot = (await req('/api/bootstrap', { headers: { Cookie: owner } })).body;
  const wsId = boot.projects[0].workspaceId;
  const byUser = (uname) => boot.users.find(u => u.username === uname);
  const uOwner = byUser('admin');
  const uAdmin2 = byUser('outro.admin');
  const uMod = byUser('pessoa.mod');
  const uEq = byUser('pessoa.equipe');

  const mk = (cookie, targetUserId, title) => call('POST', '/api/schedules', cookie, {
    userId: targetUserId, workspaceId: wsId, demandId: null,
    title, kind: 'meeting', date: '2026-11-26', startMin: 540, endMin: 600
  });

  // Dono agenda para si, Admin, Moderador e Membro
  const sOwner = await mk(owner, uOwner.id, 'Bloco dono');
  assert.equal(sOwner.status, 201);
  const sAdminByOwner = await mk(owner, uAdmin2.id, 'Bloco admin');
  assert.equal(sAdminByOwner.status, 201);
  const sModByOwner = await mk(owner, uMod.id, 'Bloco mod');
  assert.equal(sModByOwner.status, 201);

  // Admin não cria na agenda do Dono, nem edita/remove bloco do Dono
  assert.equal((await mk(admin2, uOwner.id, 'Bloqueado')).status, 403);
  assert.equal((await call('PUT', '/api/schedules/' + sOwner.body.id, admin2, { title: 'X' })).status, 403);
  assert.equal((await call('DELETE', '/api/schedules/' + sOwner.body.id, admin2)).status, 403);

  // Admin cria/edita/remove na agenda do Moderador e do Membro
  const sMod = await mk(admin2, uMod.id, 'Para mod');
  assert.equal(sMod.status, 201);
  assert.equal((await call('PUT', '/api/schedules/' + sMod.body.id, admin2, { title: 'Editado' })).status, 200);
  assert.equal((await call('DELETE', '/api/schedules/' + sMod.body.id, admin2)).status, 200);

  // Moderador não agenda para Dono nem Admin, mas agenda/edita/remove para Membro e para si
  assert.equal((await mk(mod, uOwner.id, 'Bloqueado')).status, 403);
  assert.equal((await mk(mod, uAdmin2.id, 'Bloqueado')).status, 403);
  const sEqByMod = await mk(mod, uEq.id, 'Para membro');
  assert.equal(sEqByMod.status, 201);
  assert.equal((await call('PUT', '/api/schedules/' + sEqByMod.body.id, mod, { title: 'Mod editou' })).status, 200);
  assert.equal((await call('DELETE', '/api/schedules/' + sEqByMod.body.id, mod)).status, 200);
  const sModOwn = await mk(mod, uMod.id, 'Próprio mod');
  assert.equal(sModOwn.status, 201);

  // Membro agenda para si, mas não edita/remove nem cria para Moderador/Admin/Dono
  const sEqOwn = await mk(eq, uEq.id, 'Próprio membro');
  assert.equal(sEqOwn.status, 201);
  assert.equal((await mk(eq, uMod.id, 'Bloqueado')).status, 403);
  assert.equal((await call('PUT', '/api/schedules/' + sModOwn.body.id, eq, { title: 'X' })).status, 403);
  assert.equal((await call('DELETE', '/api/schedules/' + sModOwn.body.id, eq)).status, 403);

  // Mesmo nível não mexe no outro: Admin × Admin, Moderador × Moderador, Membro × Membro
  const mkUser = async (username, extra) => {
    const u = await call('POST', '/api/users', owner, { username, password: 'senha-forte-1', name: username, workspaces: [wsId], ...extra });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    return { id: u.body.id, cookie: await loginCookie(username, 'senha-forte-1') };
  };
  const admin3 = await mkUser('agenda.admin', { isAdmin: true });
  const mod2 = await mkUser('agenda.mod', { isModerator: true });
  const eq2 = await mkUser('agenda.equipe', {});
  assert.equal((await mk(admin3.cookie, uAdmin2.id, 'Bloqueado')).status, 403);
  assert.equal((await call('PUT', '/api/schedules/' + sAdminByOwner.body.id, admin3.cookie, { title: 'X' })).status, 403);
  assert.equal((await call('DELETE', '/api/schedules/' + sAdminByOwner.body.id, admin3.cookie)).status, 403);
  assert.equal((await mk(mod2.cookie, uMod.id, 'Bloqueado')).status, 403);
  assert.equal((await call('PUT', '/api/schedules/' + sModOwn.body.id, mod2.cookie, { title: 'X' })).status, 403);
  assert.equal((await mk(eq2.cookie, uEq.id, 'Bloqueado')).status, 403);
  assert.equal((await call('DELETE', '/api/schedules/' + sEqOwn.body.id, eq2.cookie)).status, 403);

  // Freelancer não mexe em agenda nenhuma, nem na própria; e ninguém acima dele é barrado
  const free = await mkUser('agenda.free', { isFreelancer: true });
  assert.equal((await mk(free.cookie, free.id, 'Bloqueado')).status, 403);
  assert.equal((await mk(free.cookie, uEq.id, 'Bloqueado')).status, 403);
  assert.equal((await call('PUT', '/api/schedules/' + sEqOwn.body.id, free.cookie, { title: 'X' })).status, 403);
  const sFreeByMod = await mk(mod, free.id, 'Para freelancer');
  assert.equal(sFreeByMod.status, 201);
  assert.equal((await call('DELETE', '/api/schedules/' + sFreeByMod.body.id, free.cookie)).status, 403);
  assert.equal((await call('DELETE', '/api/schedules/' + sFreeByMod.body.id, mod)).status, 200);

  // Limpeza
  for (const b of [sOwner.body, sAdminByOwner.body, sModByOwner.body, sModOwn.body, sEqOwn.body]) {
    await call('DELETE', '/api/schedules/' + b.id, owner);
  }
});

test('Rate limit: 6ª tentativa errada seguida devolve 429', async () => {
  for (let i = 0; i < 5; i++) {
    await postJson('/api/login', { username: 'admin', password: 'errada-' + i });
  }
  const r = await postJson('/api/login', { username: 'admin', password: 'mais-uma' });
  assert.equal(r.status, 429);
  assert.ok(r.headers.get('retry-after'), 'esperava header Retry-After');
});

/* ── Segurança: vínculo do Discord, limite por conta e HTML salvo ── */
// IP próprio: o limite de login por IP pode ter estourado nos testes de cima.
const loginFrom = async (ip, username, password) => {
  const r = await postJson('/api/login', { username, password }, { headers: { 'X-Forwarded-For': ip } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.headers.get('set-cookie') || '').split(';')[0];
};
test('Discord: ID digitado serve pra avisos, mas não pra entrar; e ninguém troca o de quem está em outra organização', async () => {
  const H = { 'Content-Type': 'application/json' };
  const call = (m, p, cookie, body) => req(p, { method: m, headers: { ...H, Cookie: cookie }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const admin = await loginFrom('198.18.5.9', 'admin', 'admin123');
  const mk = await call('POST', '/api/users', admin, { username: 'disc.alvo', password: 'senha-forte-1', name: 'Alvo', discordId: '111111111111111111' });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  assert.equal(mk.body.discordLinked, false, 'criado pelo admin: não libera o login');
  const up = await call('PUT', '/api/users/' + mk.body.id, admin, { discordId: '222222222222222222' });
  assert.equal(up.status, 200);
  assert.equal(up.body.discordId, '222222222222222222');
  assert.equal(up.body.discordLinked, false);
  const own = await call('PUT', '/api/me', await loginFrom('198.18.5.9', 'disc.alvo', 'senha-forte-1'), { discordId: '333333333333333333' });
  assert.equal(own.status, 200);
  assert.equal(own.body.discordLinked, false);
});

test('Login: limite por conta vale mesmo trocando de IP, sem barrar quem já entrou daquele IP', async () => {
  const at = (ip, password) => postJson('/api/login', { username: 'disc.alvo', password }, { headers: { 'X-Forwarded-For': ip } });
  assert.equal((await at('198.18.5.1', 'senha-forte-1')).status, 200);
  const got = [];
  for (let i = 0; i < 22; i++) got.push((await at('198.18.6.' + i, 'errada-errada')).status);
  assert.deepEqual([got[0], got[19], got[20], got[21]], [401, 401, 429, 429]);
  assert.equal((await at('198.18.7.7', 'senha-forte-1')).status, 429, 'IP novo espera, mesmo com a senha certa');
  assert.equal((await at('198.18.5.1', 'senha-forte-1')).status, 200, 'IP conhecido entra');
});

test('HTML: código escondido em post não é gravado', async () => {
  const admin = await loginFrom('198.18.5.9', 'admin', 'admin123');
  const r = await postJson('/api/posts', { title: 'XSS', content: '<p>oi</p><svg/onload=alert(1)>' }, { headers: { Cookie: admin } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.content, '<p>oi</p>');
});
