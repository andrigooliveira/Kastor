/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — fundação (files.js, files-storage.js, files-backup.js)
   Roda com: npm test. Precisa de TEST_DATABASE_URL (pulado sem ela).

   Confere o que não pode falhar quando o reWork é a única casa dos arquivos:
   envio que sobrevive a queda e reinício, isolamento entre organizações,
   cópia de segurança e restauração. Usa um schema próprio no banco de teste,
   para não brigar com o smoke.test.js, que roda em paralelo.
   ─────────────────────────────────────────────────────────────── */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DB_URL) {
  console.warn('\n⚠️  TEST_DATABASE_URL não definida — testes do reWork Arquivos pulados.\n');
  process.exit(0);
}
const express = require('express');
const { Pool } = require('pg');
const { setupFiles, createFiles, optionsFromEnv, orgsFromEnv } = require('../files');
const { dirTarget, s3Target, signV4, targetFromEnv } = require('../files-backup');

const SCHEMA = 'files_test';
const PART = 64 * 1024;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rework-files-test-'));
const dir = path.join(root, 'disco'), copyDir = path.join(root, 'copia');
fs.mkdirSync(copyDir);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const quiet = { error() {}, warn() {} };
const limit = { error: null }, off = { org: null }, avisos = [];
let pool, server, base, api;

async function boot(extra = {}) {
  const app = express();
  app.use(express.json());
  api = setupFiles(app, {
    pool, dir, target: dirTarget(copyDir), minFreeBytes: 0, partSize: PART, log: quiet, orgs: new Set(['org_a', 'org_b']),
    requireAuth: (req, res, next) => { const [org, id, fl, app] = String(req.get('x-who') || 'org_a:u1').split(':'); req.org = { id: org }; req.user = { id, isFreelancer: !!fl }; req.desktop = !!app; next(); },
    blockFreelancer: (req, res, next) => (req.user.isFreelancer ? res.status(403).json({}) : next()),
    storageLimitError: () => limit.error, orgActive: (id) => id !== off.org, onShare: (userId, node, by) => avisos.push([userId, node.name, by.id]),
    orgPeople: () => [{ id: 'u1' }, { id: 'u2' }, { id: 'u3', isFreelancer: true }],
    // u2 só vê o cliente c2; os demais, tudo da organização (o c1 de cada uma é outro).
    canAccess: (u, area) => (u.id === 'u2' ? area === 'c:c2' : ['c:c1', 'c:c2', 'w:w1'].includes(area)),
    areaInfo: (u) => (u.id === 'u2' ? ['c:c2'] : ['c:c1', 'c:c2', 'w:w1']),
    mime: { png: 'image/png', mp4: 'video/mp4' }, inlineSafe: new Set(['png', 'mp4']),
    areaName: (a) => 'Nome ' + a, syncInfo: (req) => ({ user: { id: req.user.id } }),
    makeThumb: async (src, dest) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, 'mini'); }, ...extra
  });
  await api.init();
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
}
async function shutdown() { server.closeAllConnections(); await new Promise(r => server.close(r)); }

test.before(async () => {
  pool = new Pool({ connectionString: TEST_DB_URL, options: `-c search_path=${SCHEMA}` });
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.query(`CREATE SCHEMA ${SCHEMA}`);
  await boot();
});
test.after(async () => {
  await api.tick();
  await shutdown();
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.end();
  fs.rmSync(root, { recursive: true, force: true });
});

async function call(method, p, body, who) {
  if (p === '/api/files/uploads' && body) body = { area: 'c:c1', ...body };
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { 'x-who': who } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function part(id, n, data, headers, who) {
  const r = await fetch(`${base}/api/files/uploads/${id}/parts/${n}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...(who ? { 'x-who': who } : {}), ...headers }, body: data });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const slice = (data, n) => data.subarray(n * PART, (n + 1) * PART);
async function send(data, name, who, where = {}) {
  const u = (await call('POST', '/api/files/uploads', { name, size: data.length, ...where }, who)).body;
  for (let n = 0; n < u.parts; n++) assert.equal((await part(u.id, n, slice(data, n), {}, who)).status, 200);
  return call('POST', `/api/files/uploads/${u.id}/finish`, {}, who);
}
const blob = (org, data) => api.storage.blobPath(org, sha(data));

test('Envio: queda no meio de uma parte e reinício do servidor, e continua', async () => {
  const data = crypto.randomBytes(PART * 3 + 1234);
  const up = await call('POST', '/api/files/uploads', { name: 'campanha/../final.psd', size: data.length });
  assert.equal(up.status, 201);
  assert.equal(up.body.parts, 4);
  assert.equal(up.body.name, 'campanha..final.psd', 'barra não entra no nome');
  const id = up.body.id;
  assert.equal((await part(id, 2, slice(data, 2))).status, 200, 'fora de ordem');

  // Metade da parte 0 e a conexão cai.
  await new Promise((resolve) => {
    const req = http.request(`${base}/api/files/uploads/${id}/parts/0`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': PART } });
    req.on('error', () => {});
    req.on('close', resolve);
    req.write(slice(data, 0).subarray(0, PART / 2), () => setTimeout(() => req.destroy(), 50));
  });
  assert.deepEqual((await call('GET', `/api/files/uploads/${id}`)).body.received, [2], 'parte pela metade não conta');
  assert.equal((await call('POST', `/api/files/uploads/${id}/finish`)).status, 409);

  await shutdown();
  await boot();
  const back = await call('GET', `/api/files/uploads/${id}`);
  assert.deepEqual(back.body.received, [2], 'continua depois do reinício');
  for (const n of [0, 1, 3]) assert.equal((await part(id, n, slice(data, n), { 'x-part-sha256': sha(slice(data, n)) })).status, 200);
  const done = await call('POST', `/api/files/uploads/${id}/finish`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, 'done');
  assert.ok(fs.readFileSync(blob('org_a', data)).equals(data), 'conteúdo idêntico');
  assert.equal((await call('POST', `/api/files/uploads/${id}/finish`)).status, 200, 'repetir é seguro');
  assert.equal((await part(id, 0, slice(data, 0))).status, 409, 'concluído não aceita mais partes');
});

test('Envio: queda do servidor durante a conferência é retomada', async () => {
  const data = crypto.randomBytes(PART + 7);
  const u = (await call('POST', '/api/files/uploads', { name: 'a.bin', size: data.length })).body;
  for (const n of [0, 1]) await part(u.id, n, slice(data, n));
  // Estado de quem caiu depois de mover o arquivo e antes de registrar.
  await api.storage.place('org_a', api.storage.tmpPath('org_a', u.id), sha(data));
  await pool.query(`UPDATE file_uploads SET status = 'checking', hash = $2 WHERE id = $1`, [u.id, sha(data)]);
  assert.equal((await call('POST', `/api/files/uploads/${u.id}/finish`)).body.status, 'done');
});

test('Partes erradas são recusadas com resposta clara', async () => {
  const u = (await call('POST', '/api/files/uploads', { name: 'a.bin', size: PART * 2 })).body;
  const full = crypto.randomBytes(PART);
  assert.equal((await part(u.id, 0, full.subarray(1))).status, 400, 'curta');
  assert.equal((await part(u.id, 0, Buffer.concat([full, full, full]))).status, 400, 'longa');
  const chunked = await fetch(`${base}/api/files/uploads/${u.id}/parts/0`, { method: 'PUT', duplex: 'half', headers: { 'Content-Type': 'application/octet-stream' }, body: new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(full); c.close(); } }) });
  assert.equal(chunked.status, 400, 'longa, sem tamanho declarado');
  assert.equal((await part(u.id, 0, full, { 'x-part-sha256': sha('outra coisa') })).status, 400, 'corrompida');
  assert.equal((await part(u.id, 2, full)).status, 400, 'fora do arquivo');
  assert.equal((await part(u.id, 0, '{}', { 'Content-Type': 'application/json' })).status, 415);
  assert.deepEqual((await call('GET', `/api/files/uploads/${u.id}`)).body.received, []);
  assert.equal((await call('DELETE', `/api/files/uploads/${u.id}`)).status, 200);
  assert.equal(fs.existsSync(api.storage.tmpPath('org_a', u.id)), false);
  assert.equal((await part(u.id, 0, full)).status, 404);
});

test('Quem não pode: outra organização, outra pessoa, freelancer e módulo desligado', async () => {
  const u = (await call('POST', '/api/files/uploads', { name: 'a.bin', size: PART })).body;
  for (const who of ['org_b:u1', 'org_a:u2']) {
    assert.equal((await call('GET', `/api/files/uploads/${u.id}`, null, who)).status, 404);
    assert.equal((await part(u.id, 0, crypto.randomBytes(PART), {}, who)).status, 404);
    assert.equal((await call('DELETE', `/api/files/uploads/${u.id}`, null, who)).status, 404);
  }
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1 }, 'org_a:u3:fl')).status, 404);
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1 }, 'org_c:u1')).status, 404);
  await call('DELETE', `/api/files/uploads/${u.id}`);
  // Ninguém ligado: responde 404 (link público incluído) e não cria pasta.
  assert.equal(orgsFromEnv({}).size, 0);
  const app = express(), longe = path.join(root, 'desligado');
  setupFiles(app, { pool, dir: longe, target: null, orgs: new Set(), requireAuth: (req, res, next) => { req.org = { id: 'org_a' }; req.user = { id: 'u1' }; next(); }, canAccess: () => true, areaInfo: () => [] });
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  for (const p of ['/api/files/areas', '/api/share/' + 'a'.repeat(32)]) assert.equal((await fetch(`http://127.0.0.1:${srv.address().port}${p}`)).status, 404, p);
  assert.equal(fs.existsSync(longe), false);
  srv.closeAllConnections(); await new Promise(r => srv.close(r));
});

test('O mesmo arquivo ocupa uma vez por organização, e cada uma tem o seu', async () => {
  const data = crypto.randomBytes(5000), before = api.orgUsage('org_a');
  await send(data, '1.png'); await send(data, '2.png'); await send(data, '1.png', 'org_b:u1');
  assert.equal(api.orgUsage('org_a').bytes - before.bytes, 5000);
  assert.equal(api.orgUsage('org_b').bytes, 5000);
  assert.notEqual(blob('org_a', data), blob('org_b', data));
  assert.equal((await send(Buffer.alloc(0), 'vazio.txt')).body.status, 'done');
});

test('Limites: plano, disco cheio e cópia não configurada', async () => {
  limit.error = 'Sem espaço no plano';
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1 })).status, 507);
  limit.error = null;
  for (const size of [-1, 1.5, '10', null]) assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size })).status, 400);
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 60 * 1024 ** 3 })).status, 413);
  await shutdown(); await boot({ minFreeBytes: Number.MAX_SAFE_INTEGER });
  const full = await call('POST', '/api/files/uploads', { name: 'a', size: 1 });
  assert.equal(full.status, 507); assert.equal(full.body.code, 'disk_full');
  await shutdown(); await boot({ target: null });
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1 })).status, 503);
  await shutdown(); await boot();
});

test('Cópia e restauração: arquivo apagado e arquivo corrompido voltam idênticos', async () => {
  const lost = crypto.randomBytes(PART * 2 + 9), rotten = crypto.randomBytes(PART + 3);
  await send(lost, 'logo.psd'); await send(rotten, 'kv.psd');
  await api.tick(); // espera a rodada que o finish já iniciou
  assert.equal((await api.backupPending()).failed, 0);
  assert.equal((await api.status()).waitingBackup, 0);
  const drill = await api.drill(100);
  assert.ok(drill.ok >= 2); assert.deepEqual(drill.failed, []);

  fs.unlinkSync(blob('org_a', lost));
  const bytes = fs.readFileSync(blob('org_a', rotten)); bytes[10] ^= 1; fs.writeFileSync(blob('org_a', rotten), bytes);
  assert.deepEqual((await api.verify()).bad.map(b => b.problem).sort(), ['corrompido', 'sumiu']);
  assert.equal((await api.verify({ restore: true })).restored, 2);
  assert.ok(fs.readFileSync(blob('org_a', lost)).equals(lost));
  assert.ok(fs.readFileSync(blob('org_a', rotten)).equals(rotten));
  assert.deepEqual((await api.verify()).bad, []);
});

test('Conferência semanal: acha o defeito, avisa sem cópia, conserta com cópia ou reenvio', async () => {
  const old = () => pool.query('UPDATE file_blobs SET checked_at = 1, created_at = 1');
  const x = crypto.randomBytes(PART + 77), y = crypto.randomBytes(900);
  await send(x, 'semana.psd'); await send(y, 'sumido.psd');
  await api.tick(); await api.backupPending();
  assert.equal((await api.checkSome()).checked, 0, 'recém-chegado já foi conferido');
  const spoil = () => { const b = fs.readFileSync(blob('org_a', x)); b[5] ^= 1; fs.writeFileSync(blob('org_a', x), b); fs.unlinkSync(blob('org_a', y)); };

  spoil(); await old();
  const r = await api.checkSome();
  assert.equal(r.restored, 2); assert.equal(r.bad, 0);
  assert.ok(fs.readFileSync(blob('org_a', x)).equals(x));

  const alone = createFiles({ pool, dir, target: null, minFreeBytes: 0, partSize: PART, log: quiet });
  await alone.init();
  spoil(); await old();
  assert.equal((await alone.checkSome()).bad, 2);
  assert.equal((await alone.checkSome()).checked, 0, 'não relê tudo a cada minuto');
  const h = await api.health('org_a');
  assert.equal(h.bad, 2);
  assert.deepEqual(h.items.map(i => [i.name, i.problem]).sort(), [['semana.psd', 'corrompido'], ['sumido.psd', 'sumiu']]);
  assert.equal((await api.health('org_b')).bad, 0);

  await send(x, 'semana.psd'); await send(y, 'sumido.psd');
  assert.equal((await api.health('org_a')).bad, 0, 'reenviar o original conserta');
  assert.ok(fs.readFileSync(blob('org_a', x)).equals(x));
  assert.deepEqual((await api.verify()).bad, []);
});

test('Cópia estragada nunca substitui nada, e arquivo corrompido nunca vai para a cópia', async () => {
  const a = crypto.randomBytes(3000), b = crypto.randomBytes(3000);
  await send(a, 'a.bin'); await api.tick(); await api.backupPending();
  const copy = path.join(copyDir, 'org_a', sha(a));
  fs.writeFileSync(copy, Buffer.alloc(3000)); fs.unlinkSync(blob('org_a', a));
  const r = await api.verify({ restore: true });
  assert.equal(r.restored, 0); assert.match(r.bad[0].error, /não confere/);
  assert.equal((await api.drill(1000)).failed.length, 1, 'o ensaio aponta a cópia ruim');
  fs.writeFileSync(copy, a); assert.equal((await api.verify({ restore: true })).restored, 1);

  const alone = createFiles({ pool, dir, target: null, minFreeBytes: 0, partSize: PART, log: quiet });
  const u = await alone.startUpload({ orgId: 'org_a', userId: 'u1', name: 'b', size: b.length });
  await alone.putPart(u, 0, require('node:stream').Readable.from([b])); await alone.finishUpload(u);
  fs.writeFileSync(blob('org_a', b), Buffer.alloc(3000));
  assert.equal((await api.backupPending()).failed, 1);
  assert.equal(fs.existsSync(path.join(copyDir, 'org_a', sha(b))), false);
  await pool.query('DELETE FROM file_blobs WHERE hash = $1', [sha(b)]);
});

test('NAS desmontado: a cópia falha e tenta de novo depois, sem gravar no servidor', async () => {
  const off = copyDir + '-fora';
  fs.renameSync(copyDir, off);
  await send(crypto.randomBytes(100), 'x.bin'); await api.tick();
  assert.equal((await api.backupPending()).failed, 1);
  assert.equal(fs.existsSync(copyDir), false);
  fs.renameSync(off, copyDir);
  assert.deepEqual(await api.backupPending(), { copied: 1, failed: 0 });
});

test('Sem cópia de propósito (off): aceita envio; ao configurar depois, copia o que já existia', async () => {
  assert.deepEqual([{}, { FILES_BACKUP: 'off' }].map(e => optionsFromEnv(e, root).allowNoBackup), [false, true]);
  await shutdown(); await boot({ target: null, allowNoBackup: true });
  const data = crypto.randomBytes(4000);
  assert.equal((await send(data, 'sem-copia.psd')).body.status, 'done');
  assert.equal((await api.status()).backup, null);
  assert.match((await api.verify({ restore: true })).bad.map(b => b.error).join(), /^$/);
  await shutdown(); await boot();
  await api.tick();
  assert.ok(fs.readFileSync(path.join(copyDir, 'org_a', sha(data))).equals(data));
});

test('S3: assinatura confere com o exemplo oficial da AWS', () => {
  const r = signV4({
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', pathname: '/test.txt', headers: { range: 'bytes=0-9' }, payloadHash: sha(''),
    region: 'us-east-1', keyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', date: new Date('2013-05-24T00:00:00Z')
  });
  assert.match(r.headers.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test('S3: arquivo pequeno, grande em partes, recusa e chave errada', async () => {
  const objects = new Map(), multi = new Map();
  let failPart = 0;
  const s3 = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), url = new URL(req.url, 'http://x'), id = url.searchParams.get('uploadId');
    const reply = (code, text = '', h = {}) => { res.writeHead(code, h); res.end(text); };
    if (!/Credential=chave\//.test(req.headers.authorization)) return reply(403, '<Error><Code>InvalidAccessKeyId</Code></Error>');
    if (req.headers['x-amz-content-sha256'] !== sha(body)) return reply(400, '<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
    if (req.method === 'POST' && url.searchParams.has('uploads')) { multi.set('m1', []); return reply(200, '<R><UploadId>m1</UploadId></R>'); }
    if (req.method === 'PUT' && id) { const n = Number(url.searchParams.get('partNumber')); if (n === failPart) return reply(500, '<Error><Code>InternalError</Code></Error>'); multi.get(id)[n - 1] = body; return reply(200, '', { ETag: `"e${n}"` }); }
    if (req.method === 'POST' && id) { assert.match(body.toString(), /<PartNumber>1<\/PartNumber><ETag>"e1"<\/ETag>/); objects.set(url.pathname, Buffer.concat(multi.get(id))); multi.delete(id); return reply(200, '<Ok/>'); }
    if (req.method === 'DELETE' && id) { multi.delete(id); return reply(204); }
    if (req.method === 'DELETE') { objects.delete(url.pathname); return reply(204); }
    if (req.method === 'PUT') { objects.set(url.pathname, body); return reply(200); }
    const o = objects.get(url.pathname);
    if (!o) return reply(404);
    reply(200, req.method === 'HEAD' ? '' : o, { 'Content-Length': o.length });
  });
  await new Promise(r => s3.listen(0, '127.0.0.1', r));
  try {
    const cfg = { endpoint: `http://127.0.0.1:${s3.address().port}`, region: 'r', bucket: 'balde', keyId: 'chave', secret: 's', prefix: 'rework', partSize: 100000 };
    const t = s3Target(cfg), src = path.join(root, 'src'), out = path.join(root, 'out');
    for (const size of [0, 10, 100000, 350001]) {
      const data = crypto.randomBytes(size); fs.writeFileSync(src, data);
      await t.put('org_a/k', src, { size, hash: sha(data) });
      assert.ok(objects.has('/balde/rework/org_a/k'));
      await t.get('org_a/k', out);
      assert.ok(fs.readFileSync(out).equals(data), `${size} bytes`);
    }
    failPart = 2;
    await assert.rejects(t.put('org_a/k2', src, { size: 350001, hash: 'x' }), /Parte 2.*500/);
    assert.equal(multi.size, 0, 'envio que falhou é cancelado no destino');
    await assert.rejects(t.get('org_a/nada', out), /404/);
    await t.remove('org_a/k'); assert.equal(await t.size('org_a/k'), null);
    await assert.rejects(s3Target({ ...cfg, keyId: 'outra' }).put('k', src, { size: 10, hash: 'x' }), /403/);
  } finally { s3.closeAllConnections(); s3.close(); }
  assert.throws(() => s3Target({ endpoint: 'http://exemplo.com', bucket: 'b' }), /https/);
  assert.throws(() => targetFromEnv({ FILES_BACKUP: 's3' }), /FILES_S3_ENDPOINT/);
  assert.equal(optionsFromEnv({}, '/dados').target, null);
});

test('Envio abandonado sai em 7 dias; organização apagada some do disco e da cópia', async () => {
  const u = (await call('POST', '/api/files/uploads', { name: 'a', size: 10 })).body;
  await pool.query('UPDATE file_uploads SET updated_at = $2 WHERE id = $1', [u.id, Date.now() - 8 * 864e5]);
  await api.dropStaleUploads();
  assert.equal((await call('GET', `/api/files/uploads/${u.id}`)).status, 404);
  assert.equal(fs.existsSync(api.storage.tmpPath('org_a', u.id)), false);

  await api.tick(); await api.backupPending();
  assert.ok(fs.readdirSync(path.join(copyDir, 'org_b')).length);
  await api.purgeOrg('org_b');
  assert.equal(fs.existsSync(path.join(dir, 'org_b')), false);
  assert.deepEqual(fs.readdirSync(path.join(copyDir, 'org_b')), []);
  assert.equal(api.orgUsage('org_b').bytes, 0);
  assert.ok(api.orgUsage('org_a').bytes > 0, 'a outra organização segue intacta');
  assert.deepEqual((await api.verify()).bad, []);
});

/* ── Pastas (files-tree.js) ── */
const list = async (area = 'c:c2', folder = '', who) => call('GET', `/api/files/list?area=${area}&folder=${folder}`, null, who);
const names = (r) => r.body.items.map(i => i.name).sort();
const raw = (p, headers) => fetch(base + p, { headers });

test('Área do cliente nasce com as pastas padrão, uma vez só', async () => {
  const first = await list();
  assert.deepEqual(names(first), ['Campanhas', 'Entregas', 'Marca', 'Recebidos']);
  const rec = first.body.items.find(i => i.name === 'Recebidos');
  assert.equal((await call('DELETE', `/api/files/nodes/${rec.id}`)).status, 200);
  assert.equal((await list()).body.items.length, 3, 'pasta apagada não volta sozinha');
  assert.deepEqual((await list('w:w1')).body.items, [], 'área da equipe começa vazia');
});

test('Enviar para pasta, criar subpastas e gerar versão ao repetir o nome', async () => {
  const camp = (await list()).body.items.find(i => i.name === 'Campanhas');
  const v1 = crypto.randomBytes(PART + 5), v2 = crypto.randomBytes(900);
  const where = { area: 'c:c2', parentId: camp.id, path: ['Lançamento', 'Feed'] };
  const a = await send(v1, 'Peça 1.png', undefined, where);
  assert.equal((await send(v1, 'peça 1.png', undefined, where)).body.nodeId, a.body.nodeId, 'mesmo conteúdo não vira versão');
  assert.equal((await send(v2, 'Peça 1.png', undefined, where)).body.nodeId, a.body.nodeId);
  const launch = (await list('c:c2', camp.id)).body.items;
  assert.equal(launch.length, 1, 'a mesma pasta foi aproveitada');
  const feed = (await list('c:c2', launch[0].id)).body.items[0];
  const inside = await list('c:c2', feed.id);
  assert.deepEqual(inside.body.path.map(p => p.name), ['Campanhas', 'Lançamento', 'Feed']);
  assert.equal(inside.body.items[0].version, 2);
  const id = a.body.nodeId;
  const bytes = async (q) => Buffer.from(await (await raw(`/api/files/nodes/${id}/content${q}`)).arrayBuffer());
  assert.ok((await bytes('')).equals(v2)); assert.ok((await bytes('?v=1')).equals(v1));
  assert.deepEqual((await call('GET', `/api/files/nodes/${id}/versions`)).body.items.map(v => v.n), [2, 1]);
  assert.equal((await call('POST', `/api/files/nodes/${id}/versions/1/restore`)).body.version, 3, 'voltar cria uma versão nova');
  assert.ok((await bytes('')).equals(v1));
  assert.equal((await raw(`/api/files/nodes/${id}/content?v=9`)).status, 404);
});

test('Download: nome com acento, trecho de vídeo, e página nunca abre no app', async () => {
  const data = crypto.randomBytes(2000);
  const id = (await send(data, 'Vídeo "ação".mp4', undefined, { area: 'c:c2' })).body.nodeId;
  const part1 = await raw(`/api/files/nodes/${id}/content`, { Range: 'bytes=100-199' });
  assert.equal(part1.status, 206); assert.ok(Buffer.from(await part1.arrayBuffer()).equals(data.subarray(100, 200)));
  const dl = await raw(`/api/files/nodes/${id}/content?dl=1`);
  assert.match(dl.headers.get('content-disposition'), /^attachment; .*filename\*=UTF-8''V%C3%ADdeo%20a%C3%A7%C3%A3o\.mp4$/);
  assert.equal((await raw(`/api/files/nodes/${id}/content`, { 'If-None-Match': dl.headers.get('etag') })).status, 304);
  for (const name of ['x.html', 'x.svg', 'semextensao']) {
    const n = (await send(Buffer.from('<script>1</script>' + name), name, undefined, { area: 'c:c2' })).body.nodeId;
    const r = await raw(`/api/files/nodes/${n}/content`);
    assert.match(r.headers.get('content-disposition'), /^attachment/); assert.equal(r.headers.get('content-type'), 'application/octet-stream'); assert.equal(r.headers.get('content-security-policy'), 'sandbox');
  }
});

test('Acesso: ninguém chega a um item pela área errada', async () => {
  const id = (await send(crypto.randomBytes(50), 'secreto.png', undefined, { area: 'c:c1' })).body.nodeId;
  for (const who of ['org_a:u2', 'org_b:u1']) {
    for (const p of ['content', 'thumb', 'versions']) assert.equal((await raw(`/api/files/nodes/${id}/${p}`, { 'x-who': who })).status, 404, who + ' ' + p);
    assert.equal((await call('PATCH', `/api/files/nodes/${id}`, { name: 'x' }, who)).status, 404);
    assert.equal((await call('DELETE', `/api/files/nodes/${id}`, null, who)).status, 404);
  }
  assert.equal((await list('c:c1', '', 'org_a:u2')).status, 404);
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1, area: 'c:c1' }, 'org_a:u2')).status, 404);
  const other = (await list('c:c2')).body.items.find(i => i.kind === 'folder');
  assert.equal((await call('PATCH', `/api/files/nodes/${id}`, { parentId: other.id })).status, 404, 'não muda de cliente');
  assert.equal((await list('c:c1', other.id)).status, 404);
  assert.deepEqual(Object.keys((await call('GET', '/api/files/areas', null, 'org_a:u2')).body.areas), ['c:c2']);
  assert.equal((await raw(`/api/files/nodes/${id}/thumb?w=480`)).headers.get('content-type'), 'image/webp');
});

test('Mover, renomear, excluir e restaurar', async () => {
  const mk = async (name, parentId) => (await call('POST', '/api/files/folders', { area: 'w:w1', name, parentId })).body;
  const a = await mk('A'), b = await mk('B', a.id), c = await mk('C', b.id);
  assert.equal((await call('POST', '/api/files/folders', { area: 'w:w1', name: 'a' })).status, 409, 'nome repetido, sem diferenciar maiúscula');
  assert.equal((await call('POST', '/api/files/folders', { area: 'w:w1', name: ' ../ ' })).status, 400);
  assert.equal((await call('PATCH', `/api/files/nodes/${a.id}`, { parentId: c.id })).status, 400, 'pasta dentro dela mesma');
  assert.equal((await call('PATCH', `/api/files/nodes/${c.id}`, { parentId: null, name: 'C2' })).body.parentId, null);
  const file = (await send(crypto.randomBytes(40), 'f.png', undefined, { area: 'w:w1', parentId: b.id })).body.nodeId;
  await call('DELETE', `/api/files/nodes/${a.id}`);
  assert.equal((await raw(`/api/files/nodes/${file}/content`)).status, 404, 'some junto com a pasta');
  assert.deepEqual(names(await list('w:w1')), ['C2']);
  assert.equal((await call('GET', '/api/files/areas')).body.areas['w:w1'].files, 0);
  await mk('A');
  const trash = await call('GET', '/api/files/list?area=w:w1&trash=1');
  assert.deepEqual(names(trash), ['A']);
  assert.equal((await call('POST', `/api/files/nodes/${a.id}/restore`)).body.name, 'A (2)', 'nome ocupado');
  assert.equal((await raw(`/api/files/nodes/${file}/content`)).status, 200, 'o conteúdo volta junto');
});

test('Pasta excluída durante o envio: o arquivo cai na raiz, não se perde', async () => {
  const f = (await call('POST', '/api/files/folders', { area: 'w:w1', name: 'Temp' })).body;
  const data = crypto.randomBytes(30);
  const u = (await call('POST', '/api/files/uploads', { name: 'tarde.png', size: 30, area: 'w:w1', parentId: f.id })).body;
  await part(u.id, 0, data); await call('DELETE', `/api/files/nodes/${f.id}`);
  assert.equal((await call('POST', `/api/files/uploads/${u.id}/finish`)).body.status, 'done');
  assert.ok(names(await list('w:w1')).includes('tarde.png'));
});

test('Envios simultâneos com o mesmo nome viram versões, sem perder nenhum', async () => {
  const ids = await Promise.all([...Array(8)].map(() => send(crypto.randomBytes(60), 'junto.png', undefined, { area: 'w:w1', path: ['Nova'] })));
  assert.equal(new Set(ids.map(r => r.body.nodeId)).size, 1);
  assert.equal((await call('GET', `/api/files/nodes/${ids[0].body.nodeId}/versions`)).body.items.length, 8);
});

test('Lixeira vence em 30 dias e só apaga conteúdo que mais ninguém usa', async () => {
  const shared = crypto.randomBytes(70), only = crypto.randomBytes(70);
  const a = (await send(shared, 's1.png', undefined, { area: 'w:w1' })).body.nodeId;
  await send(shared, 's2.png', undefined, { area: 'w:w1' });
  const b = (await send(only, 'o.png', undefined, { area: 'w:w1' })).body.nodeId;
  await api.tick(); await api.backupPending();
  await pool.query('UPDATE file_blobs SET created_at = 1 WHERE hash = ANY($1)', [[sha(shared), sha(only)]]);
  for (const id of [a, b]) await call('DELETE', `/api/files/nodes/${id}`);
  await api.cleanUp();
  assert.ok(fs.existsSync(blob('org_a', only)), 'na lixeira, continua guardado');
  await pool.query('UPDATE file_nodes SET deleted_at = $2 WHERE id = ANY($1)', [[a, b], Date.now() - 31 * 864e5]);
  const before = api.orgUsage('org_a').bytes;
  await api.cleanUp();
  assert.equal(fs.existsSync(blob('org_a', only)), false);
  assert.equal(fs.existsSync(path.join(copyDir, 'org_a', sha(only))), false);
  assert.ok(fs.existsSync(blob('org_a', shared)), 'o outro arquivo usa o mesmo conteúdo');
  assert.equal(before - api.orgUsage('org_a').bytes, 70);
  assert.equal((await send(only, 'o.png', undefined, { area: 'w:w1' })).status, 200, 'enviar de novo funciona');
  await api.cleanUp(); assert.ok(fs.existsSync(blob('org_a', only)));
});

test('Busca: ignora acento e maiúscula, mostra o caminho e respeita o acesso', async () => {
  await send(crypto.randomBytes(20), 'Campanha Páscoa 100%.png', undefined, { area: 'c:c1', path: ['Promoções'] });
  const find = async (q, who, area = '') => (await call('GET', `/api/files/search?q=${encodeURIComponent(q)}&area=${area}`, null, who)).body.items;
  const hit = await find('PASCOA');
  assert.deepEqual([hit.length, hit[0].area, hit[0].where], [1, 'c:c1', ['Promoções']]);
  assert.equal((await find('promocoes'))[0].kind, 'folder');
  assert.equal((await find('0%')).length, 1, 'símbolos são texto comum');
  assert.equal((await find('pascoa', 'org_a:u2')).length, 0);
  assert.equal((await find('pascoa', 'org_a:u2', 'c:c1')).length, 0);
  assert.equal((await find('pascoa', 'org_b:u1')).length, 0);
  await call('DELETE', '/api/files/nodes/' + hit[0].parentId);
  assert.equal((await find('pascoa')).length, 0, 'dentro de pasta excluída não aparece');
});

/* Lê o .zip pelo índice do fim, como Windows e macOS, e confere o CRC. */
function unzip(b) {
  const zlib = require('node:zlib'), end = b.length - 22, outz = {};
  assert.equal(b.readUInt32LE(end), 0x06054b50);
  let p = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    const size = b.readUInt32LE(p + 24), nl = b.readUInt16LE(p + 28), at = b.readUInt32LE(p + 42), name = b.toString('utf8', p + 46, p + 46 + nl);
    const from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28), data = b.subarray(from, from + size);
    assert.equal(zlib.crc32(data), b.readUInt32LE(p + 16), name);
    outz[name] = data; p += 46 + nl + b.readUInt16LE(p + 30);
  }
  assert.equal(p, end);
  return outz;
}
const zipOf = async (ids, who) => {
  const z = await call('POST', '/api/files/zip', { ids }, who);
  if (z.status !== 200) return z;
  const r = await raw('/api/files/zip/' + z.body.code, who ? { 'x-who': who } : {}), b = Buffer.from(await r.arrayBuffer());
  assert.equal(b.length, Number(r.headers.get('content-length')));
  return { status: r.status, name: z.body.name, code: z.body.code, files: unzip(b) };
};

test('ZIP: pasta inteira com acentos e vazias, só a versão atual, sem o que foi excluído', async () => {
  const top = (await call('POST', '/api/files/folders', { area: 'w:w1', name: 'Verão çãé' })).body;
  const where = { area: 'w:w1', parentId: top.id }, big = crypto.randomBytes(PART * 2 + 7), v2 = crypto.randomBytes(300);
  await send(big, 'grande.mp4', undefined, where);
  await send(crypto.randomBytes(9), 'peça.png', undefined, { ...where, path: ['Feed'] });
  await send(v2, 'peça.png', undefined, { ...where, path: ['Feed'] });
  await send(Buffer.alloc(0), 'zero.txt', undefined, where);
  await call('POST', '/api/files/folders', { area: 'w:w1', name: 'Vazia', parentId: top.id });
  const gone = (await send(crypto.randomBytes(9), 'fora.png', undefined, where)).body.nodeId;
  await call('DELETE', '/api/files/nodes/' + gone);
  const z = await zipOf([top.id]);
  assert.equal(z.name, 'Verão çãé.zip');
  assert.deepEqual(Object.keys(z.files).sort(), ['Verão çãé/', 'Verão çãé/Feed/', 'Verão çãé/Feed/peça.png', 'Verão çãé/Vazia/', 'Verão çãé/grande.mp4', 'Verão çãé/zero.txt'].sort());
  assert.ok(z.files['Verão çãé/grande.mp4'].equals(big)); assert.ok(z.files['Verão çãé/Feed/peça.png'].equals(v2));
});

test('ZIP: nomes iguais de pastas diferentes não se sobrepõem, e o código é de quem pediu', async () => {
  const a = (await send(Buffer.from('a'), 'igual.png', undefined, { area: 'c:c1', path: ['ZA'] })).body.nodeId;
  const b = (await send(Buffer.from('b'), 'igual.png', undefined, { area: 'c:c1', path: ['ZB'] })).body.nodeId;
  const z = await zipOf([a, b]);
  assert.deepEqual(Object.keys(z.files), ['igual.png', 'igual (2).png']);
  for (const who of ['org_a:u2', 'org_b:u1']) {
    assert.equal((await raw('/api/files/zip/' + z.code, { 'x-who': who })).status, 404);
    assert.equal((await zipOf([a], who)).status, 404);
  }
  assert.equal((await zipOf([])).status, 400);
  await call('DELETE', '/api/files/nodes/' + a); await call('DELETE', '/api/files/nodes/' + b);
  assert.equal((await raw('/api/files/zip/' + z.code)).status, 404, 'confere de novo na hora de baixar');
});

test('Em lote: faz o que dá, avisa o que não deu e respeita o acesso', async () => {
  const dir = (await call('POST', '/api/files/folders', { area: 'c:c1', name: 'Destino' })).body;
  const ids = [];
  for (const n of ['l1.png', 'l2.png', 'l3.png']) ids.push((await send(Buffer.from(n), n, undefined, { area: 'c:c1' })).body.nodeId);
  await send(Buffer.from('outro'), 'l2.png', undefined, { area: 'c:c1', parentId: dir.id });
  const batch = (action, x, who) => call('POST', '/api/files/batch', { action, ids, ...x }, who);
  const denied = (await batch('trash', {}, 'org_a:u2')).body;
  assert.deepEqual([denied.done.length, denied.failed.length], [0, 3]);
  const mv = (await batch('move', { parentId: dir.id })).body;
  assert.deepEqual([mv.done, mv.failed.map(f => f.id)], [[ids[0], ids[2]], [ids[1]]]);
  assert.equal((await batch('move', { ids: [dir.id], parentId: dir.id })).body.failed.length, 1, 'pasta nela mesma');
  assert.equal((await batch('trash')).body.done.length, 3);
  assert.equal((await batch('restore')).body.done.length, 3);
  assert.equal((await batch('constructor')).status, 400);
});

/* u2 é de outra equipe (só c:c2) e u3 é freelancer: os dois só entram em c:c1 pelo que for compartilhado. */
test('Compartilhar com pessoas: ver, editar, limites e fim do acesso', async () => {
  const mk = async (name, parentId) => (await call('POST', '/api/files/folders', { area: 'c:c1', name, parentId })).body;
  const up = async (name, parentId, who, area = 'c:c1') => (await send(Buffer.from(name), name, who, { area, parentId })).body.nodeId;
  const pai = await mk('Campanha X'), dentro = await mk('Feed', pai.id), outra = await mk('Segredo');
  const f1 = await up('um.png', pai.id), f2 = await up('dois.png', dentro.id), fora = await up('fora.png', outra.id);
  const s = 's:' + pai.id, U2 = 'org_a:u2', FL = 'org_a:u3:fl', url = (id) => '/api/files/nodes/' + id;
  const get = async (u, who) => (await raw(u, { 'x-who': who })).status;

  for (const who of [U2, FL]) assert.equal((await call('GET', '/api/files/list?area=' + s, null, who)).status, 404);
  for (const [m, u, b] of [['GET', '/shares'], ['PUT', '/shares/u3', { role: 'edit' }], ['PUT', '/link', { days: null }]]) assert.equal((await call(m, url(pai.id) + u, b, U2)).status, 404, 'quem é de fora não compartilha');
  assert.equal((await call('PUT', url(pai.id) + '/shares/u1', { role: 'view' })).status, 409, 'já é da equipe');
  assert.equal((await call('PUT', url(pai.id) + '/shares/zzz', { role: 'view' })).status, 404);
  assert.equal((await call('PUT', url(pai.id) + '/shares/u2', { role: 'dono' })).status, 400);
  assert.equal((await call('PUT', url(f1) + '/shares/u2', { role: 'view' })).status, 400, 'só pastas');

  // Ver
  assert.equal((await call('PUT', url(pai.id) + '/shares/u3', { role: 'view' })).status, 200);
  await call('PUT', url(pai.id) + '/shares/u3', { role: 'view' });
  assert.deepEqual(avisos.splice(0), [['u3', 'Campanha X', 'u1']], 'avisa uma vez só');
  const home = (await call('GET', '/api/files/areas', null, FL)).body;
  assert.deepEqual([Object.keys(home.areas), home.shared.map(x => [x.name, x.role])], [[], [['Campanha X', 'view']]]);
  const l = (await call('GET', '/api/files/list?area=' + s, null, FL)).body;
  assert.deepEqual([l.role, l.name, l.path, l.items.map(i => i.parentId)], ['view', 'Campanha X', [], [null, null]]);
  assert.deepEqual((await call('GET', `/api/files/list?area=${s}&folder=${dentro.id}`, null, FL)).body.path.map(p => p.name), ['Feed'], 'não mostra o que há acima');
  assert.equal(await get(url(f2) + '/content', FL), 200);
  assert.equal(await get(url(fora) + '/content', FL), 404);
  assert.equal((await call('GET', `/api/files/list?area=${s}&folder=${outra.id}`, null, FL)).status, 404);
  assert.equal((await call('GET', `/api/files/list?area=${s}&trash=1`, null, FL)).status, 404);
  assert.equal((await call('GET', '/api/files/search?q=png', null, FL)).body.items.length, 0);
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1, area: s }, FL)).status, 403);
  assert.equal((await call('POST', '/api/files/folders', { area: s, name: 'x' }, FL)).status, 403);
  for (const [m, u, b] of [['PATCH', '', { name: 'x' }], ['DELETE', ''], ['GET', '/versions']]) assert.equal((await call(m, url(f1) + u, b, FL)).status, 403, m);
  assert.equal((await call('POST', '/api/files/batch', { action: 'trash', ids: [f1] }, FL)).body.failed.length, 1);
  assert.deepEqual(Object.keys((await zipOf([pai.id], FL)).files).length, 4);
  assert.equal((await call('POST', '/api/files/zip', { ids: [fora] }, FL)).status, 404);
  await send(Buffer.from('versão 2'), 'um.png', undefined, { parentId: pai.id });
  assert.equal(await (await raw(url(f1) + '/content?v=1', { 'x-who': FL })).text(), 'versão 2', 'quem só vê recebe a versão atual');

  // Editar
  await call('PUT', url(pai.id) + '/shares/u2', { role: 'edit' });
  const novo = await up('novo.png', null, U2, s);
  assert.deepEqual((await pool.query('SELECT area, parent_id FROM file_nodes WHERE id = $1', [novo])).rows[0], { area: 'c:c1', parent_id: pai.id }, 'sem pasta, cai na compartilhada e nunca na raiz do cliente');
  assert.equal((await call('POST', '/api/files/uploads', { name: 'a', size: 1, area: s, parentId: outra.id }, U2)).status, 404);
  assert.deepEqual((await call('GET', '/api/files/folders?area=' + s, null, U2)).body.folders, [{ id: dentro.id, parentId: null, name: 'Feed' }]);
  const batch = async (b) => (await call('POST', '/api/files/batch', { area: s, ...b }, U2)).body.done.length;
  assert.equal(await batch({ action: 'move', ids: [novo], parentId: dentro.id }), 1);
  assert.equal(await batch({ action: 'move', ids: [novo], parentId: null }), 1);
  assert.equal((await pool.query('SELECT parent_id FROM file_nodes WHERE id = $1', [novo])).rows[0].parent_id, pai.id);
  assert.equal(await batch({ action: 'move', ids: [novo], parentId: outra.id }), 0, 'não leva para fora');
  assert.equal((await call('PATCH', url(novo), { parentId: outra.id }, U2)).status, 404);
  assert.equal((await call('PATCH', url(pai.id), { name: 'Minha' }, U2)).status, 403, 'a pasta em si é da equipe');
  assert.equal(await batch({ action: 'trash', ids: [pai.id] }), 0);
  assert.equal(await batch({ action: 'trash', ids: [novo] }), 1);
  assert.equal(await batch({ action: 'restore', ids: [novo] }), 1);
  await call('DELETE', url(fora));
  assert.equal(await batch({ action: 'restore', ids: [fora] }), 0, 'não mexe na lixeira dos outros');

  // Quem é da equipe vai para o lugar da pasta; pastas dentro mostram de onde vem o acesso.
  assert.deepEqual((await call('GET', '/api/files/list?area=' + s)).body.go, { area: 'c:c1', folder: pai.id });
  assert.deepEqual((await call('GET', url(dentro.id) + '/shares')).body.above.map(x => [x.folder, x.userId, x.role]), [['Campanha X', 'u3', 'view'], ['Campanha X', 'u2', 'edit']]);
  assert.deepEqual((await call('GET', url(pai.id) + '/shares')).body.team, ['u1']);

  // Fim do acesso
  await call('DELETE', url(pai.id) + '/shares/u2');
  assert.equal(await get(url(f2) + '/content', U2), 404);
  await call('DELETE', url(pai.id));
  assert.equal(await get(url(f2) + '/content', FL), 404, 'pasta na lixeira some para quem recebeu');
  assert.equal((await call('GET', '/api/files/areas', null, FL)).body.shared.length, 0);
});

test('Compartilhar: ver na pasta de fora e editar na de dentro não dá poder sobre a própria pasta de dentro', async () => {
  const mk = async (name, parentId) => (await call('POST', '/api/files/folders', { area: 'c:c1', name, parentId })).body;
  const fora = await mk('Só ver'), dentro = await mk('Editar', fora.id), U2 = 'org_a:u2', url = (id) => '/api/files/nodes/' + id;
  await call('PUT', url(fora.id) + '/shares/u2', { role: 'view' }); await call('PUT', url(dentro.id) + '/shares/u2', { role: 'edit' });
  assert.equal((await call('PATCH', url(dentro.id), { name: 'Minha' }, U2)).status, 403);
  assert.equal((await call('DELETE', url(dentro.id), null, U2)).status, 403);
  assert.equal((await call('DELETE', '/api/files/sync/nodes/' + dentro.id + '?seen=x', null, U2)).status, 403);
  assert.equal((await call('POST', '/api/files/batch', { action: 'trash', ids: [dentro.id] }, U2)).body.done.length, 0);
  const sub = (await call('POST', '/api/files/folders', { area: 's:' + dentro.id, name: 'Nova' }, U2)).body;
  assert.equal((await call('PATCH', url(sub.id), { name: 'Outra' }, U2)).status, 200, 'o que há dentro, sim');
});

test('Envio: quem perde o acesso no meio não conclui, nem cai fora da pasta compartilhada', async () => {
  const mk = async (name) => (await call('POST', '/api/files/folders', { area: 'c:c1', name })).body;
  const U2 = 'org_a:u2', url = (id) => '/api/files/nodes/' + id, data = crypto.randomBytes(33);
  const start = async (id, x) => {
    const u = (await call('POST', '/api/files/uploads', { name: 'tarde.bin', size: data.length, area: 's:' + id, ...x }, U2)).body;
    assert.equal((await part(u.id, 0, data, {}, U2)).status, 200);
    return u.id;
  };
  const end = async (id) => (await call('POST', `/api/files/uploads/${id}/finish`, {}, U2)).status;
  const a = await mk('Perde'), b = await mk('Some'), c = await mk('Vira leitura');
  for (const f of [a, b, c]) await call('PUT', url(f.id) + '/shares/u2', { role: 'edit' });
  const alvo = (await send(Buffer.from('v1'), 'alvo.bin', undefined, { area: 'c:c1', parentId: a.id })).body.nodeId;
  const ua = await start(a.id), ub = await start(b.id), uc = await start(c.id);
  const us = await start(a.id, { sync: { hash: sha(data), baseId: alvo, baseHash: sha(Buffer.from('v1')) } });
  await call('DELETE', url(a.id) + '/shares/u2'); await call('DELETE', url(b.id)); await call('PUT', url(c.id) + '/shares/u2', { role: 'view' });
  assert.deepEqual([await end(ua), await end(ub), await end(uc), await end(us)], [410, 410, 410, 410]);
  assert.ok(!names(await list('c:c1')).includes('tarde.bin'));
  assert.equal((await call('GET', url(alvo) + '/versions')).body.items.length, 1);
});

test('Mover não passa do limite de pastas nem fecha um círculo', async () => {
  const chain = async (tag) => {
    const top = (await call('POST', '/api/files/folders', { area: 'w:w1', name: tag + '0' })).body.id;
    let at = top;
    for (let i = 1; i < 12; i++) at = (await call('POST', '/api/files/folders', { area: 'w:w1', name: tag + i, parentId: at })).body.id;
    return { top, end: at };
  };
  const a = await chain('fa'), b = await chain('fb');
  assert.equal((await call('PATCH', '/api/files/nodes/' + b.top, { parentId: a.end })).status, 400);
  assert.equal((await call('PATCH', '/api/files/nodes/' + b.top, { parentId: a.top })).status, 200, 'dentro do limite');
});

test('Lixeira: excluir de vez apaga só o que está nela, com o conteúdo e a cópia', async () => {
  const only = crypto.randomBytes(71), shared = crypto.randomBytes(72), W = { area: 'w:w1' };
  const dir = (await call('POST', '/api/files/folders', { ...W, name: 'Adeus' })).body.id;
  const a = (await send(only, 'a.bin', undefined, { ...W, parentId: dir })).body.nodeId;
  const b = (await send(shared, 'b.bin', undefined, W)).body.nodeId, twin = (await send(shared, 'gemeo.bin', undefined, W)).body.nodeId;
  await api.tick(); await api.backupPending();
  await pool.query('UPDATE file_blobs SET created_at = 1 WHERE hash = ANY($1)', [[sha(only), sha(shared)]]);
  const purge = (ids, who) => call('POST', '/api/files/batch', { action: 'purge', ids }, who);
  assert.equal((await purge([dir, b])).body.done.length, 0, 'fora da lixeira não exclui de vez');
  assert.equal((await raw(`/api/files/nodes/${b}/content`)).status, 200);
  for (const id of [dir, b]) await call('DELETE', '/api/files/nodes/' + id);
  for (const who of ['org_a:u2', 'org_b:u1', 'org_a:u3:fl']) assert.equal((await purge([dir, b], who)).body.done.length, 0, who);
  assert.equal((await purge([a])).body.done.length, 0, 'o que está dentro sai com a pasta');
  const used = api.orgUsage('org_a').bytes;
  assert.deepEqual((await purge([dir, b])).body.done, [dir, b]);
  await api.tick(); await api.cleanUp();
  assert.equal((await call('POST', `/api/files/nodes/${b}/restore`)).status, 404);
  assert.equal((await pool.query('SELECT 1 FROM file_nodes WHERE id = ANY($1)', [[dir, a, b]])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM file_versions WHERE node_id = ANY($1)', [[a, b]])).rowCount, 0);
  assert.equal(fs.existsSync(blob('org_a', only)), false);
  assert.equal(fs.existsSync(path.join(copyDir, 'org_a', sha(only))), false);
  assert.equal(used - api.orgUsage('org_a').bytes, 71);
  assert.equal((await raw(`/api/files/nodes/${twin}/content`)).status, 200, 'outro arquivo com o mesmo conteúdo continua');
});

test('Lixeira: quem recebeu a pasta e o app do computador não excluem de vez', async () => {
  const dir = (await call('POST', '/api/files/folders', { area: 'c:c1', name: 'Da equipe' })).body.id;
  await call('PUT', `/api/files/nodes/${dir}/shares/u2`, { role: 'edit' });
  const id = (await send(Buffer.from('z'), 'z.bin', undefined, { area: 'c:c1', parentId: dir })).body.nodeId;
  await call('DELETE', '/api/files/nodes/' + id);
  const purge = (who) => call('POST', '/api/files/batch', { action: 'purge', ids: [id] }, who);
  assert.equal((await purge('org_a:u2')).body.failed.length, 1);
  assert.equal((await purge('org_a:u1::app')).status, 403);
  assert.equal((await call('POST', `/api/files/nodes/${id}/restore`)).status, 200);
});

test('Link público: só leitura, só o que está dentro, com validade e fim imediato', async () => {
  const dir = (await call('POST', '/api/files/folders', { area: 'c:c1', name: 'Entrega' })).body, irma = (await call('POST', '/api/files/folders', { area: 'c:c1', name: 'Interno' })).body;
  const ok = (await send(Buffer.from('arte'), 'arte.png', undefined, { area: 'c:c1', parentId: dir.id, path: ['Feed'] })).body.nodeId;
  const no = (await send(Buffer.from('não'), 'nao.png', undefined, { area: 'c:c1', parentId: irma.id })).body.nodeId;
  const link = (b) => call(b ? 'PUT' : 'DELETE', `/api/files/nodes/${dir.id}/link`, b);
  assert.equal((await link({ days: 5 })).status, 400);
  const t = (await link({ days: null })).body.link.token, pub = '/api/share/' + t, code = async (u) => (await raw(u)).status;
  assert.equal((await link({ days: 7 })).body.link.token, t, 'mudar a validade mantém o link');
  const r = await (await raw(pub)).json();
  assert.deepEqual([r.path, r.items.map(i => i.name)], [[{ id: dir.id, name: 'Entrega' }], ['Feed']]);
  assert.deepEqual([Object.keys(r), Object.keys(r.items[0])], [['path', 'items'], ['id', 'kind', 'name', 'version', 'size', 'children', 'updatedAt']], 'nada de cliente, pessoa ou organização');
  assert.equal(await (await raw(`${pub}/nodes/${ok}/content`)).text(), 'arte');
  assert.equal(await code(`${pub}/nodes/${ok}/thumb`), 200);
  for (const id of [no, irma.id, 'x']) for (const w of ['content', 'thumb', 'story', 'zip']) assert.equal(await code(`${pub}/nodes/${id}/${w}`), 404, w);
  assert.equal(await code(`${pub}?folder=${irma.id}`), 404);
  assert.deepEqual(Object.keys(unzip(Buffer.from(await (await raw(`${pub}/nodes/${dir.id}/zip`)).arrayBuffer()))), ['Entrega/', 'Entrega/Feed/', 'Entrega/Feed/arte.png']);
  for (const x of ['', 'a'.repeat(24), t.slice(1)]) assert.notEqual(await code('/api/share/' + x), 200);
  off.org = 'org_a'; assert.equal(await code(pub), 404, 'organização suspensa'); off.org = null;
  await pool.query('UPDATE file_shares SET expires_at = $2 WHERE token = $1', [t, Date.now() - 1]);
  assert.equal(await code(pub), 404); assert.equal(await code(`${pub}/nodes/${ok}/content`), 404);
  await link({ days: 30 }); assert.equal(await code(pub), 200);
  await link(); assert.equal(await code(pub), 404);
  assert.notEqual((await link({ days: null })).body.link.token, t, 'ligar de novo cria outro link');
  await call('DELETE', '/api/files/nodes/' + dir.id);
});

test('Miniaturas: texto, PDF, Office e vídeo; arquivo estranho fica sem', async (t) => {
  const { createThumbs, kindOf } = require('../files-thumbs'), { createStorage } = require('../files-storage'), { spawnSync } = require('node:child_process');
  const sharp = require('sharp').cache(false) && require('sharp'), st = createStorage(path.join(root, 'mini')), avisosLog = [];
  // LibreOffice de mentira: confere que recebeu a extensão certa e devolve um PDF.
  const office = path.join(root, 'soffice.js');
  fs.writeFileSync(office, `const a=process.argv,fs=require('fs'),p=require('path'),d=a[a.indexOf('--outdir')+1],i=a.at(-1);if(!i.endsWith('.docx'))process.exit(2);fs.mkdirSync(d,{recursive:true});fs.copyFileSync(i,p.join(d,'doc.pdf'))`);
  const th = createThumbs({ storage: st, findSoffice: () => [process.execPath, office], log: { warn: (...a) => avisosLog.push(a.join(' ')) },
    imageThumb: async (src, dest, w) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); await sharp(src).resize({ width: w, height: w, fit: 'inside', withoutEnlargement: true }).webp().toFile(dest); } });
  const put = (data) => { const h = sha(data), b = st.blobPath('org_a', h); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.writeFileSync(b, data); return h; };
  const mini = async (data, name) => { const f = await th.thumb('org_a', put(data), name, data.length, 480); return f && sharp(f).metadata(); };
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]>>endobj\ntrailer<</Root 1 0 R>>');
  assert.equal((await mini(Buffer.from('Olá <b> & ção \u0001'), 'nota.txt')).height, 480);
  assert.equal((await mini(pdf, 'a.pdf')).width, 360);
  assert.equal((await mini(Buffer.concat([pdf, Buffer.from('\n')]), 'a.docx')).width, 360);
  assert.equal(await mini(Buffer.from('%PDF nada'), 'ruim.pdf'), null);
  assert.equal(await mini(Buffer.from([1, 0, 2, 0]), 'binario.txt'), null);
  assert.equal(kindOf('a.exe', 5), null); assert.equal(kindOf('vazio.txt', 0), null);
  if (spawnSync('ffmpeg', ['-version']).error) return t.diagnostic('sem ffmpeg: vídeo não conferido');
  const file = path.join(root, 'v.mp4');
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:d=4:r=10', '-pix_fmt', 'yuv420p', file]);
  const v = fs.readFileSync(file), h = put(v);
  assert.equal((await mini(v, 'v.mp4')).width, 320);
  const s = await th.story('org_a', h, 'v.mp4', v.length);
  assert.deepEqual([s.meta.count, s.meta.cols, (await sharp(s.img).metadata()).width], [4, 10, 1600]);
  // Lista de reprodução disfarçada de vídeo não pode fazer o servidor abrir outro arquivo.
  assert.equal(await mini(Buffer.from('#EXTM3U\n#EXTINF:4,\n' + file.replace(/\\/g, '/') + '\n#EXT-X-ENDLIST\n'), 'falso.mp4'), null);
  await st.removeBlob('org_a', h);
  assert.equal(fs.readdirSync(path.join(root, 'mini', 'org_a', 'thumbs')).some(x => x.startsWith(h)), false);
});

test('Copiar e mover entre clientes: pasta inteira, nomes, versão atual e acesso', async () => {
  const folder = async (name, parentId, area = 'c:c1') => (await call('POST', '/api/files/folders', { area, name, parentId })).body;
  const ls = async (area, f) => (await call('GET', `/api/files/list?area=${area}${f ? '&folder=' + f : ''}`)).body.items;
  const act = async (action, ids, x, who) => (await call('POST', '/api/files/batch', { action, ids, ...x }, who)).body;
  const src = await folder('Origem copia'), sub = await folder('Dentro', src.id), d1 = crypto.randomBytes(700), d2 = crypto.randomBytes(800);
  const f = (await send(d1, 'logo.txt', undefined, { parentId: sub.id })).body.nodeId;
  await send(d2, 'logo.txt', undefined, { parentId: sub.id });
  const used = api.orgUsage('org_a').bytes;

  // Na mesma pasta ganha outro nome; a cópia começa na versão 1, com o conteúdo atual.
  const dup = await act('copy', [f], { area: 'c:c1', parentId: sub.id });
  assert.equal(dup.made.length, 1);
  assert.deepEqual((await ls('c:c1', sub.id)).map(i => [i.name, i.version]).sort(), [['logo (2).txt', 1], ['logo.txt', 2]]);
  assert.ok(Buffer.from(await (await fetch(`${base}/api/files/nodes/${dup.made[0]}/content`)).arrayBuffer()).equals(d2));
  assert.equal(api.orgUsage('org_a').bytes, used, 'não ocupa espaço de novo');

  // Pasta inteira para outro cliente, e para dentro dela mesma.
  const [c2] = (await act('copy', [src.id], { area: 'c:c2', parentId: null })).made;
  const inner = (await ls('c:c2', c2))[0];
  assert.equal(inner.name, 'Dentro'); assert.equal((await ls('c:c2', inner.id)).length, 2);
  assert.equal((await act('copy', [src.id], { area: 'c:c1', parentId: sub.id })).made.length, 1);
  assert.equal((await ls('c:c1', sub.id)).length, 3);

  // Mover para outro cliente leva tudo, e some da origem.
  assert.equal((await act('move', [src.id], { area: 'c:c2', parentId: c2 })).done.length, 1);
  assert.ok(!(await ls('c:c1')).some(i => i.id === src.id));
  assert.equal((await ls('c:c2', sub.id)).length, 3, 'o que está dentro mudou junto');
  assert.equal((await act('move', [c2], { area: 'c:c2', parentId: sub.id })).failed.length, 1, 'pasta para dentro dela mesma');

  // Quem só vê o c2 não copia do c1, nem cola lá.
  const mine = await folder('So do c1');
  assert.equal((await act('copy', [mine.id], { area: 'c:c2', parentId: null }, 'org_a:u2')).made.length, 0);
  assert.equal((await act('copy', [c2], { area: 'c:c1', parentId: null }, 'org_a:u2')).made.length, 0);
  assert.equal((await act('move', [c2], { area: 'c:c1', parentId: null }, 'org_a:u2')).done.length, 0);
  assert.equal((await act('copy', [mine.id], { area: 'c:c1', parentId: null }, 'org_b:u1')).made.length, 0);

  // Recebeu só para ver: leva uma cópia para onde pode editar, mas não cola ali.
  assert.ok((await call('PUT', `/api/files/nodes/${mine.id}/shares/u2`, { role: 'view' })).status < 300);
  assert.equal((await act('copy', [mine.id], { area: 'c:c2', parentId: null }, 'org_a:u2')).made.length, 1);
  assert.equal((await act('copy', [c2], { area: 's:' + mine.id, parentId: null }, 'org_a:u2')).made.length, 0);
  assert.equal((await act('move', [mine.id], { area: 'c:c2', parentId: null }, 'org_a:u2')).done.length, 0);

  // Link do item: acha onde ele está depois de movido, e cada um vê só até onde tem acesso.
  const place = (id, who) => call('GET', `/api/files/nodes/${id}/place`, null, who);
  assert.deepEqual((await place(f)).body, { area: 'c:c2', folder: sub.id, file: f });
  assert.deepEqual((await place(mine.id)).body, { area: 'c:c1', folder: mine.id, file: null });
  assert.deepEqual((await place(mine.id, 'org_a:u2')).body, { area: 's:' + mine.id, folder: null, file: null });
  const nota = (await send(Buffer.from('nota'), 'nota.txt', undefined, { parentId: mine.id })).body.nodeId;
  assert.deepEqual((await place(nota, 'org_a:u2')).body, { area: 's:' + mine.id, folder: null, file: nota });
  assert.equal((await place((await folder('Fechada')).id, 'org_a:u2')).status, 404);
  assert.equal((await place(mine.id, 'org_b:u1')).status, 404);
});

test('Sincronização: revisão, árvore, conflito sem substituir e exclusão só do que a pessoa viu', async () => {
  const get = async (p, who) => (await call('GET', '/api/files/sync/' + p, null, who)).body;
  const rev = async (a = 'c:c1', who) => (await get('revs?areas=' + a, who)).revs[a];
  const d = (await call('POST', '/api/files/folders', { area: 'c:c1', name: 'Sincro' })).body;
  const v1 = Buffer.from('um'), v2 = Buffer.from('dois'), v3 = Buffer.from('tres');
  const up = async (data, name, sync, who) => {
    const u = (await call('POST', '/api/files/uploads', { name, size: data.length, parentId: d.id, sync: { hash: sha(data), conflictName: 'a (conflito).txt', ...sync } }, who)).body;
    await part(u.id, 0, data, {}, who);
    return call('POST', `/api/files/uploads/${u.id}/finish`, {}, who);
  };
  const names = async () => (await get('tree?area=c:c1')).items.filter(i => i.parentId === d.id).map(i => [i.name, i.hash]).sort();
  let before = (await rev()).rev;
  const bump = async (msg) => { const r = (await rev()).rev; assert.ok(r > before, msg); before = r; };

  const a = (await up(v1, 'a.txt')).body.nodeId; await bump('criar');
  assert.equal((await rev()).rev, before, 'sem mudança, o número fica');
  assert.equal((await up(v2, 'a.txt', { baseId: a, baseHash: sha(v1) })).body.nodeId, a, 'versão nova');
  const c = (await up(v3, 'a.txt', { baseId: a, baseHash: sha(v1) })).body.nodeId; // partiu da versão velha
  assert.notEqual(c, a);
  assert.deepEqual(await names(), [['a (conflito).txt', sha(v3)], ['a.txt', sha(v2)]]);
  assert.equal((await up(v2, 'a.txt')).body.nodeId, a, 'mesmo conteúdo não duplica');
  await up(v1, 'a.txt'); // arquivo novo com nome que já existe
  assert.equal((await names()).length, 3);
  const bad = (await call('POST', '/api/files/uploads', { name: 'x.txt', size: 2, parentId: d.id, sync: { hash: sha(v2) } })).body;
  await part(bad.id, 0, v1);
  assert.equal((await call('POST', `/api/files/uploads/${bad.id}/finish`, {})).body.code, 'mismatch');
  assert.equal((await call('DELETE', '/api/files/uploads/' + bad.id)).status, 200);

  // Editou um arquivo que outra pessoa renomeou: a versão vai para ele, com o nome novo.
  await call('PATCH', '/api/files/nodes/' + a, { name: 'b.txt' }); await bump('renomear');
  assert.equal((await up(v3, 'a.txt', { baseId: a, baseHash: sha(v2) })).body.nodeId, a);

  const seen = async () => sha(Buffer.from((await get('tree?area=c:c1')).items.filter(i => i.id === d.id || i.parentId === d.id).map(i => `${i.id}:${i.hash || ''}`).sort().join('\n')));
  const old = await seen();
  await call('POST', '/api/files/folders', { area: 'c:c1', name: 'De outra pessoa', parentId: d.id });
  assert.equal((await call('DELETE', `/api/files/sync/nodes/${d.id}?seen=${old}`)).body.code, 'changed');
  assert.equal((await call('DELETE', `/api/files/sync/nodes/${d.id}?seen=${await seen()}`)).status, 200); await bump('excluir');

  // Acesso: área de outro vira null, e a pasta compartilhada não mostra o que há acima.
  assert.equal(await rev('c:c1', 'org_a:u2'), null);
  const s = (await call('POST', '/api/files/folders', { area: 'c:c1', name: 'So ver' })).body;
  await call('PUT', `/api/files/nodes/${s.id}/shares/u3`, { role: 'view' });
  const inner = (await send(v1, 'dentro.txt', undefined, { parentId: s.id })).body.nodeId, FL = 'org_a:u3:fl';
  assert.deepEqual((await get('roots', FL)).roots.filter(r => r.name === 'So ver'), [{ area: 's:' + s.id, name: 'So ver', type: 'shared', role: 'view' }]);
  assert.deepEqual((await get('tree?area=s:' + s.id, FL)).items.map(i => [i.id, i.parentId]), [[inner, null]]);
  assert.equal((await rev('s:' + s.id, FL)).role, 'view');
  assert.equal((await call('DELETE', `/api/files/sync/nodes/${inner}?seen=x`, null, FL)).status, 403);
  assert.equal((await call('POST', '/api/files/uploads', { area: 's:' + s.id, name: 'dentro.txt', size: 2, sync: { hash: sha(v2), baseId: inner } }, FL)).status, 403);
});
