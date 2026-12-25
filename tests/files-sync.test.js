/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — motor de sincronização do app do Windows (desktop/lib)
   Roda com: npm test. Precisa de TEST_DATABASE_URL (pulado sem ela).

   Dois "computadores" de verdade (duas pastas no disco) contra o servidor e o
   banco de verdade. O último teste sorteia centenas de ações e quedas de
   conexão e confere as duas promessas: todo mundo termina igual, e nada que
   alguém escreveu some. SYNC_SEED repete um sorteio; SYNC_RUNS faz mais deles.
   SYNC_ENGINE=rust roda tudo com o motor de desktop-tauri/core, e nuvem, com
   os arquivos sob demanda do Windows.
   ─────────────────────────────────────────────────────────────── */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DB_URL) { console.warn('\n⚠️  TEST_DATABASE_URL não definida — testes de sincronização pulados.\n'); process.exit(0); }
const express = require('express');
const { Pool } = require('pg');
const { setupFiles } = require('../files');
const { Api } = require('../desktop/lib/api');
const { SyncRoot } = require('../desktop/lib/engine');
const names = require('../desktop/lib/names');
const { cleanName } = require('../files-tree');
const rust = ['rust', 'nuvem'].includes(process.env.SYNC_ENGINE) ? require('./rust-engine') : null, nuvem = !!rust?.CLOUD;

const SCHEMA = 'files_sync_test' + Number(process.env.SYNC_FIRST || 0), root = fs.mkdtempSync(path.join(os.tmpdir(), 'rework-sync-test-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let pool, server, base, files, n = 0;

test.before(async () => {
  pool = new Pool({ connectionString: TEST_DB_URL, options: `-c search_path=${SCHEMA}` });
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.query(`CREATE SCHEMA ${SCHEMA}`);
  const app = express();
  app.use(express.json());
  files = setupFiles(app, {
    pool, dir: path.join(root, 'servidor'), allowNoBackup: true, minFreeBytes: 0, partSize: 64 * 1024, log: { error() {}, warn() {} }, orgs: new Set(['org_a']),
    requireAuth: (req, res, next) => { const [id, fl] = String(req.get('x-who')).split(':'); req.org = { id: 'org_a' }; req.user = { id, isFreelancer: !!fl }; next(); },
    blockFreelancer: (req, res, next) => next(), storageLimitError: () => null, onShare() {},
    orgPeople: () => [{ id: 'ana' }, { id: 'bia' }, { id: 'caio', isFreelancer: true }],
    canAccess: (u, area) => area.startsWith('c:'), areaInfo: () => [], mime: {}, inlineSafe: new Set()
  });
  await files.init();
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await rust?.stop();
  server.closeAllConnections(); await new Promise(r => server.close(r));
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end();
  fs.rmSync(root, { recursive: true, force: true });
});

/* Um computador: a pasta, a lixeira e o motor. `net` deixa o teste derrubar a conexão. */
async function pc(who, area, opt = {}) {
  if (area[0] === 'c') await pool.query(`INSERT INTO file_areas (org_id, area, created_at) VALUES ('org_a', $1, 0) ON CONFLICT DO NOTHING`, [area]); // sem as pastas padrão
  const dir = path.join(root, `pc${++n}-${who.replace(':', '')}`), bin = dir + '-lixeira', net = { before: null, after: null };
  fs.mkdirSync(dir); fs.mkdirSync(bin);
  const via = rust && await rust.proxy(base, who, net);
  const make = () => rust ? new rust.RustRoot({ area, dir, bin, base: via, who: who.split(':')[0], ...opt }) : new SyncRoot({
    area, dir, who: who.split(':')[0], settleMs: 0, ...opt,
    api: new Api({ base, fetchImpl: async (u, o) => { await net.before?.(u, o); const r = await fetch(u, { ...o, headers: { ...o.headers, 'x-who': who } }); await net.after?.(u, o); return r; } }),
    trash: async (full) => fs.renameSync(full, path.join(bin, `${++n}-${path.basename(full)}`))
  });
  const c = { dir, bin, net, s: make(), p: (f) => path.join(dir, f) };
  await c.s.prepare();
  c.restart = () => { c.s = make(); };
  c.sync = async () => { c.s.touch(); return c.s.sync(); };
  c.write = (f, d) => { fs.mkdirSync(path.dirname(c.p(f)), { recursive: true }); fs.writeFileSync(c.p(f), d); };
  c.read = (f) => nuvem ? Buffer.from(c.ls()[f], 'latin1').toString('utf8') : fs.readFileSync(c.p(f), 'utf8');
  c.bytes = (f) => fs.promises.readFile(c.p(f)); // sem travar o Node: no modo sob demanda, é ele quem serve o download
  c.ls = () => listDir(dir);
  return c;
}
function listDir(dir, pre = '') {
  const out = {};
  if (nuvem) {
    for (const [f, i] of Object.entries(rust.peek(dir))) out[f + (i.dir ? '/' : '')] = i.dir ? '' : fs.readFileSync(i.away ? files.storage.blobPath('org_a', i.hash) : path.join(dir, f)).toString('latin1').slice(0, 60);
    return out;
  }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (names.ignored(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { out[pre + e.name + '/'] = ''; Object.assign(out, listDir(full, pre + e.name + '/')); } else out[pre + e.name] = fs.readFileSync(full).toString('latin1').slice(0, 60);
  }
  return out;
}
const api = (who = 'ana') => new Api({ base, fetchImpl: (u, o) => fetch(u, { ...o, headers: { ...o.headers, 'x-who': who } }) });
async function remote(area) {
  const { items } = await api().json('GET', '/api/files/sync/tree?area=' + area), by = new Map(items.map(i => [i.id, i])), out = {};
  const full = (i) => (i.parentId ? full(by.get(i.parentId)) + '/' : '') + i.name;
  for (const i of items) out[full(i) + (i.kind === 'folder' ? '/' : '')] = i.kind === 'folder' ? '' : fs.readFileSync(files.storage.blobPath('org_a', i.hash)).toString('latin1').slice(0, 60);
  return out;
}
const pair = async (area, opt) => [await pc('ana', area, opt), await pc('bia', area, opt)];
async function settle(...pcs) { for (let i = 0; i < 4; i++) for (const c of pcs) assert.ok(['ok', 'hold'].includes(await c.sync()), c.s.status + ' ' + (c.s.error?.stack || '')); }
async function equal(area, ...pcs) { const r = await remote(area); for (const c of pcs) assert.deepEqual(c.ls(), r); return r; }

test('Nomes: o app aceita exatamente o que o servidor aceita', async () => {
  if (rust) for (const s of ['a.txt', ' a.txt', 'a. ', 'a<b>.txt', 'c\u0327a\u0303o.psd', 'ção.psd', 'x'.repeat(200) + '.psd', 'é'.repeat(178) + '.a', '😀'.repeat(100), '...', 'a\tb', '.env', 'con.txt', 'con', 'COM1.x', 'com10', 'lpt²', 'a.', '\ufeffa\u00a0', 'x.tmp', '~$a.docx', '._a', '.~lock.a#', 'Thumbs.db', 'A.PSD.CRDOWNLOAD', 'a.tar.gz', 'a.extensãolonga'])
    assert.deepEqual(await rust.name(s), [names.serverName(s), names.okOnServer(s), names.okOnWindows(s), names.ignored(s), names.withSuffix(s, ' (2)')], 'Rust: ' + JSON.stringify(s));
  for (const s of ['a.txt', ' a.txt', 'a. ', 'a<b>.txt', 'ção.psd', 'ção.psd', 'x'.repeat(200) + '.psd', '...', 'a\tb', '.env', 'con.txt']) assert.equal(names.serverName(s), cleanName(s), JSON.stringify(s));
  assert.ok(names.okOnServer('ção.psd'), 'acento decomposto não é nome inválido');
  for (const s of ['con', 'NUL.txt', 'a.', 'a:b']) assert.ok(!names.okOnWindows(s), s);
  for (const s of ['~$relatorio.docx', 'x.tmp', 'Thumbs.db', '~ai-123.tmp']) assert.ok(names.ignored(s), s);
  for (const s of ['tmp', 'relatorio~1.docx', 'a.tmp.psd', '~rascunho.txt']) assert.ok(!names.ignored(s), s);
});

test('Ida e volta: criar, editar, renomear, mover e excluir, com pastas', async () => {
  const A = 'c:ida', [a, b] = await pair(A);
  a.write('Campanha/Peças/final.psd', 'v1'); a.write('leia.txt', 'oi'); a.write('vazio.txt', ''); a.write('grande.bin', crypto.randomBytes(200000)); a.write('~$leia.txt', 'trava');
  await settle(a, b); await equal(A, a, b);
  assert.equal(b.read('Campanha/Peças/final.psd'), 'v1');
  const was = (await api().json('GET', '/api/files/sync/tree?area=' + A)).items;

  b.write('Campanha/Peças/final.psd', 'v2');
  fs.renameSync(b.p('leia.txt'), b.p('Campanha/LEIA-ME.txt'));
  await settle(b, a); await equal(A, a, b);
  fs.renameSync(a.p('Campanha'), a.p('Campanha 2026'));
  await settle(a, b);
  fs.renameSync(a.p('Campanha 2026'), a.p('campanha 2026')); // só a caixa das letras
  fs.writeFileSync(a.p('grande.tmp'), 'novo'); fs.rmSync(a.p('grande.bin')); fs.renameSync(a.p('grande.tmp'), a.p('grande.bin')); // como o Photoshop grava
  await settle(a, b); const r = await equal(A, a, b);
  assert.ok('campanha 2026/Peças/final.psd' in r);
  const now = (await api().json('GET', '/api/files/sync/tree?area=' + A)).items, id = (l, nm) => l.find(i => i.name === nm)?.id;
  for (const [x, y] of [['Campanha', 'campanha 2026'], ['leia.txt', 'LEIA-ME.txt'], ['final.psd', 'final.psd'], ['grande.bin', 'grande.bin']]) assert.equal(id(was, x), id(now, y), 'mesmo item, com o histórico: ' + y);

  fs.rmSync(b.p('campanha 2026'), { recursive: true });
  await settle(b, a); assert.deepEqual(Object.keys(await equal(A, a, b)).sort(), ['grande.bin', 'vazio.txt']);
  assert.equal(fs.readdirSync(a.bin).length, 1, 'no outro computador foi para a Lixeira');
  const before = a.s.rev; await a.sync(); assert.equal(a.s.rev, before, 'parado não mexe em nada');
});

test('Conflito: os dois editam, criam com o mesmo nome, e editar vence excluir', async () => {
  const A = 'c:conflito', [a, b] = await pair(A);
  a.write('peça.psd', 'base'); a.write('apagar/x.txt', 'x'); a.write('apagar/y.txt', 'y'); await settle(a, b);
  a.write('peça.psd', 'da Ana'); b.write('peça.psd', 'da Bia');
  a.write('novo.txt', 'novo da Ana'); b.write('novo.txt', 'novo da Bia'); a.write('igual.txt', 'igual'); b.write('igual.txt', 'igual');
  fs.rmSync(a.p('apagar'), { recursive: true }); b.write('apagar/x.txt', 'x editado'); b.write('apagar/z.txt', 'z');
  await settle(a, b);
  const r = await equal(A, a, b), vals = Object.values(r);
  for (const v of ['da Ana', 'da Bia', 'novo da Ana', 'novo da Bia', 'x editado', 'z']) assert.equal(vals.filter(x => x === v).length, 1, v);
  assert.equal(r['peça.psd'], 'da Ana'); assert.equal(r['novo.txt'], 'novo da Ana');
  assert.ok(Object.keys(r).some(k => /^peça \(conflito de bia \d{4}-\d\d-\d\d\)\.psd$/.test(k)), Object.keys(r).join());
  assert.equal(vals.filter(v => v === 'igual').length, 1);
  assert.ok(!('apagar/y.txt' in r));
  fs.rmSync(b.p('novo.txt')); a.write('novo.txt', 'ainda quero'); await settle(a, b);
  assert.equal((await equal(A, a, b))['novo.txt'], 'ainda quero');
});

test('Troca de nomes, e pasta movida de um lado enquanto o outro edita dentro', async () => {
  const A = 'c:troca', [a, b] = await pair(A);
  a.write('1.txt', 'um'); a.write('2.txt', 'dois'); a.write('P/Q/f.txt', 'f'); a.write('R/g.txt', 'g'); await settle(a, b);
  fs.renameSync(a.p('1.txt'), a.p('t')); fs.renameSync(a.p('2.txt'), a.p('1.txt')); fs.renameSync(a.p('t'), a.p('2.txt'));
  fs.renameSync(a.p('P/Q'), a.p('R/Q')); b.write('P/Q/f.txt', 'editado'); b.write('P/Q/novo.txt', 'novo');
  await settle(a, b);
  const r = await equal(A, a, b);
  assert.equal(r['1.txt'] + r['2.txt'], 'umdois'.slice(2) + 'um');
  assert.equal(r['R/Q/f.txt'], 'editado'); assert.equal(r['R/Q/novo.txt'], 'novo');
  // Cada um põe uma pasta dentro da outra.
  fs.renameSync(a.p('P'), a.p('R/P')); fs.renameSync(b.p('R'), b.p('P/R')); await settle(a, b);
  const z = Object.values(await equal(A, a, b)); for (const v of ['editado', 'novo', 'g']) assert.ok(z.includes(v), v);
});

test('Pasta sumida, disco vazio e erro de leitura nunca viram exclusão', async () => {
  const A = 'c:sumiu', [a, b] = await pair(A);
  for (let i = 0; i < 5; i++) a.write(`f${i}.txt`, 'c' + i); await settle(a, b);
  const all = await remote(A);
  const solta = async () => { if (nuvem) await a.s.off(true); }; // registrada, a pasta raiz nem pode ser renomeada
  await solta(); fs.renameSync(a.dir, a.dir + '-x'); assert.equal(await a.sync(), 'missing');
  fs.mkdirSync(a.dir); assert.equal(await a.sync(), 'missing', 'pasta vazia no lugar (HD trocado)');
  a.restart(); assert.equal(await a.sync(), 'missing', 'depois de reabrir o app também');
  assert.deepEqual(await remote(A), all);
  await solta(); fs.rmdirSync(a.dir); fs.renameSync(a.dir + '-x', a.dir); if (nuvem) a.restart(); assert.equal(await a.sync(), 'ok');
  const rd = fs.promises.readdir; if (rust) await a.s.failRead(true); else fs.promises.readdir = async (p, o) => { if (String(p) === a.dir) throw Object.assign(new Error('leitura'), { code: 'EIO' }); return rd(p, o); };
  try { assert.equal(await a.sync(), 'error'); } finally { fs.promises.readdir = rd; if (rust) await a.s.failRead(false); }
  assert.deepEqual(await remote(A), all);
  // Perdeu o controle local (state.json apagado ou estragado): reconhece pelo conteúdo.
  fs.writeFileSync(a.p('.rework/state.json'), '{"v":1,"ba'); a.restart(); await settle(a, b);
  assert.deepEqual(await equal(A, a, b), all);
  fs.rmSync(a.p('.rework'), { recursive: true }); a.restart(); assert.equal(await a.sync(), 'missing');
  await a.s.reset(); await settle(a); assert.deepEqual(await equal(A, a, b), all);
});

test('Exclusão em massa espera a pessoa decidir', async () => {
  const A = 'c:massa', [a, b] = await pair(A);
  for (let i = 0; i < 12; i++) a.write(`pasta/f${i}.txt`, 'c' + i); a.write('fica.txt', 'fica'); await settle(a, b);
  const all = await remote(A);
  fs.rmSync(a.p('pasta'), { recursive: true }); a.write('outra.txt', 'segue');
  assert.equal(await a.sync(), 'hold'); assert.equal(a.s.snapshot().hold.count, 12);
  assert.deepEqual(await remote(A), { ...all, 'outra.txt': 'segue' }, 'o resto continua sincronizando');
  a.restart(); assert.equal(await a.sync(), 'hold', 'reabrir o app não libera');
  a.s.answerHold(false); await settle(a, b); assert.equal(Object.keys(await equal(A, a, b)).length, 15, 'voltou tudo');
  fs.rmSync(a.p('pasta'), { recursive: true }); assert.equal(await a.sync(), 'hold');
  a.s.answerHold(true); await settle(a, b); assert.deepEqual(Object.keys(await equal(A, a, b)).sort(), ['fica.txt', 'outra.txt']);
  // A permissão vale para aquela vez só.
  for (let i = 0; i < 12; i++) a.write(`g${i}.txt`, 'd' + i); await settle(a, b);
  for (let i = 0; i < 12; i++) fs.rmSync(a.p(`g${i}.txt`)); assert.equal(await a.sync(), 'hold');
});

test('Só ver: baixa, nada sobe, e o que a pessoa mexeu não se perde', async () => {
  const A = 'c:ver', a = await pc('ana', A);
  a.write('Entrega/doc.txt', 'v1'); await settle(a);
  const id = (await api().json('GET', '/api/files/sync/tree?area=' + A)).items.find(i => i.name === 'Entrega').id;
  await api().json('PUT', `/api/files/nodes/${id}/shares/caio`, { role: 'view' });
  const c = await pc('caio:fl', 's:' + id); await c.sync();
  assert.deepEqual(c.ls(), { 'doc.txt': 'v1' });
  c.write('doc.txt', 'mexi'); c.write('meu.txt', 'meu'); a.write('Entrega/doc.txt', 'v2'); await settle(a, c);
  assert.deepEqual(await remote(A), { 'Entrega/': '', 'Entrega/doc.txt': 'v2' });
  assert.equal(c.read('doc.txt'), 'v2'); assert.ok(Object.values(c.ls()).includes('mexi'));
  fs.rmSync(c.p('doc.txt')); await settle(c); assert.equal(c.read('doc.txt'), 'v2', 'excluído aqui volta');
  // Pode editar; depois perde o acesso: os arquivos ficam no computador.
  await api().json('PUT', `/api/files/nodes/${id}/shares/caio`, { role: 'edit' });
  c.write('dele.txt', 'subiu'); await c.sync(); assert.equal((await remote(A))['Entrega/dele.txt'], 'subiu');
  await api().json('DELETE', `/api/files/nodes/${id}/shares/caio`);
  assert.equal(await c.sync(), 'gone'); assert.equal(c.read('doc.txt'), 'v2');
});

test('Queda no meio: envio e download continuam, e arquivo mudando não sobe misturado', async () => {
  const A = 'c:queda', [a, b] = await pair(A), big = crypto.randomBytes(64 * 1024 * 5 + 9);
  a.write('grande.bin', big);
  let parts = 0; a.net.before = (u) => { if (/\/parts\//.test(u) && ++parts > 3) throw new Error('caiu'); };
  assert.equal(await a.sync(), 'offline'); assert.equal(parts >= 3, true);
  a.net.before = (u) => { if (/\/parts\//.test(u)) parts++; }; parts = 0; a.restart();
  await settle(a); assert.equal(parts, 3, 'só as partes que faltavam');
  const id = (await api().json('GET', '/api/files/sync/tree?area=' + A)).items[0];
  fs.mkdirSync(b.p('.rework/tmp'), { recursive: true }); fs.writeFileSync(b.p('.rework/tmp/' + id.hash + (nuvem ? '.abrir' : '')), big.subarray(0, 100000));
  let range; b.net.before = (u, o) => { if (/content/.test(u)) range = o.headers.Range; };
  await settle(b); assert.ok((await b.bytes('grande.bin')).equals(big)); assert.equal(range, 'bytes=100000-');
  // Pedaço estragado: descarta e baixa de novo.
  const big2 = crypto.randomBytes(64 * 1024 * 2); a.write('grande.bin', big2); b.net.before = null; await settle(a);
  fs.writeFileSync(b.p('.rework/tmp/' + sha(big2) + (nuvem ? '.abrir' : '')), 'lixo'); await settle(b);
  // O Windows pode recusar ou pedir de novo sozinho: o que não pode é abrir estragado.
  if (nuvem) { const x = await b.bytes('grande.bin').catch(() => big2); assert.ok(x.equals(big2), 'pedaço estragado não abre'); } assert.ok((await b.bytes('grande.bin')).equals(big2));
  // Muda durante o envio.
  a.write('vivo.bin', crypto.randomBytes(64 * 1024 * 2)); let once = true;
  a.net.before = (u) => { if (once && /\/parts\/0/.test(u)) { once = false; a.write('vivo.bin', Buffer.alloc(64 * 1024 * 2, 7)); } };
  await settle(a, b); assert.ok((await b.bytes('vivo.bin')).equals(Buffer.alloc(64 * 1024 * 2, 7)));
  const v = await pool.query(`SELECT count(*)::int AS n FROM file_versions v JOIN file_nodes f ON f.id = v.node_id WHERE f.name = 'vivo.bin'`); assert.equal(v.rows[0].n, 1);
});

test('Nome que o reWork não aceita avisa, e o resto sincroniza', async () => {
  const A = 'c:nomes', [a, b] = await pair(A);
  a.write(' espaço.txt', 'x'); a.write('bom.txt', 'y');
  await api().json('POST', '/api/files/folders', { area: A, name: 'con' });
  await settle(a, b); assert.deepEqual(b.ls(), { 'bom.txt': 'y' });
  assert.equal(a.s.snapshot().issues.length, 2);
  fs.renameSync(a.p(' espaço.txt'), a.p('espaço.txt')); await settle(a, b); assert.equal(b.read('espaço.txt'), 'x'); assert.equal(a.s.snapshot().issues.length, 1);
});

test('Oculto não sincroniza: não sobe, e ocultar o que já subiu não apaga nada no reWork', async () => {
  const A = 'c:ocultos', set = new Set(), [a, b] = await pair(A, rust ? {} : { hidden: (_, full) => set.has(full) });
  const hide = (c, f, on = true) => { if (rust) require('child_process').execFileSync('attrib', [on ? '+h' : '-h', c.p(f)]); else set[on ? 'add' : 'delete'](c.p(f)); };
  const lixeira = async () => (await pool.query('SELECT count(*)::int AS n FROM file_nodes WHERE area = $1 AND deleted_at IS NOT NULL', [A])).rows[0].n;
  a.write('Segredo/dentro.txt', 'x'); a.write('oculto.txt', 'x'); a.write('Peças/um.txt', 'um'); a.write('Peças/Sub/dois.txt', 'dois'); a.write('solto.txt', 'v1');
  hide(a, 'Segredo'); hide(a, 'oculto.txt'); await settle(a, b);
  const all = { 'Peças/': '', 'Peças/Sub/': '', 'Peças/Sub/dois.txt': 'dois', 'Peças/um.txt': 'um', 'solto.txt': 'v1' };
  assert.deepEqual(await remote(A), all); await equal(A, b); assert.equal(a.s.snapshot().issues.length, 0);
  // Já sincronizado: ocultar, mudar, renomear e até apagar não mexe no reWork nem no outro computador.
  hide(a, 'Peças'); hide(a, 'solto.txt'); await settle(a, b); assert.deepEqual(await remote(A), all); await equal(A, b);
  a.write('Peças/novo.txt', 'so aqui'); fs.rmSync(a.p('Peças/um.txt')); fs.renameSync(a.p('solto.txt'), a.p('outro.txt')); if (!rust) hide(a, 'outro.txt');
  await settle(a, b); assert.deepEqual(await remote(A), all); await equal(A, b);
  // Renomeado e ocultado de uma vez, entre duas rodadas.
  b.write('par.txt', 'par'); await settle(b, a); fs.renameSync(a.p('par.txt'), a.p('par2.txt')); hide(a, 'par2.txt'); await settle(a, b);
  assert.equal((await remote(A))['par.txt'], 'par'); assert.equal(await lixeira(), 0);
  // Mudou lá: quem ocultou fica com o que tem. Reexibir volta a sincronizar, sem perder nada.
  b.write('Peças/Sub/dois.txt', 'dois v2'); await settle(b, a); assert.equal(a.read('Peças/Sub/dois.txt'), 'dois');
  hide(a, 'Peças', false); await settle(a, b); const r = await equal(A, b);
  assert.equal(r['Peças/novo.txt'], 'so aqui'); assert.equal(r['Peças/um.txt'], 'um'); assert.equal(r['Peças/Sub/dois.txt'], 'dois v2'); assert.equal(a.read('Peças/Sub/dois.txt'), 'dois v2'); assert.equal(await lixeira(), 0);
});

test('Gerenciador: escolhe, sincroniza sozinho nos dois sentidos, pausa, guarda a conta e para quando é desconectado', async () => {
  const A = 'c:gerente', home = path.join(root, 'casa', 'reWork'), b = await pc('bia', A), avisos = [];
  b.write('Campanha/um.txt', 'um'); b.write('solto.txt', 'solto'); await settle(b);
  let status = null; const { Manager } = require('../desktop/lib/manager');
  const fake = (p) => status ? { status, body: { error: 'fora' } } : p === '/api/files/sync/me' ? { body: { user: { id: 'ana', name: 'Ana' }, orgs: [{ id: 'org_a', name: 'WSI' }] } } : p === '/api/files/sync/roots' ? { body: { roots: [{ area: A, name: 'Gerente: Ltda', type: 'client', role: 'team' }] } } : null;
  const make = () => rust ? new rust.RustManager({ configFile: path.join(root, 'casa', 'config.json'), home, target: base, who: 'ana', fake }) : new Manager({
    configFile: path.join(root, 'casa', 'config.json'), home, pollMs: 200, engine: { settleMs: 0 }, seal: (s) => 'x' + s, open: (s) => s.slice(1), trash: async (f) => fs.rmSync(f, { recursive: true }),
    fetchImpl: async (u, o) => {
      if (status) return new Response('{"error":"fora"}', { status });
      const p = new URL(u).pathname;
      if (p === '/api/files/sync/me') return Response.json({ user: { id: 'ana', name: 'Ana' }, orgs: [{ id: 'org_a', name: 'WSI' }] });
      if (p === '/api/files/sync/roots') return Response.json({ roots: [{ area: A, name: 'Gerente: Ltda', type: 'client', role: 'team' }] });
      return fetch(u, { ...o, headers: { ...o.headers, 'x-who': 'ana' } });
    }
  });
  let m = make(); m.on('notify', (t) => avisos.push(t));
  const until = async (fn, what) => { for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 80)); } assert.fail('não aconteceu: ' + what + ' ' + JSON.stringify(m.state())); };
  m.cfg.server = base; await m.start(); assert.equal(m.state().phase, 'signedout'); await m.signedIn('chave');
  try {
    const sub = (await m.folders('org_a', A)).find(x => x.name === 'Campanha');
    await m.choose([{ org: 'org_a', area: sub.area, name: sub.name, parent: { area: A, name: 'Gerente: Ltda' } }]);
    const one = path.join(home, 'Gerente Ltda', 'Campanha', 'um.txt'); await until(() => fs.existsSync(one), 'baixar só a pasta');
    assert.ok(!fs.existsSync(path.join(home, 'Gerente Ltda', 'solto.txt')));
    assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'casa', 'config.json'), 'utf8')).token).includes('"chave"'));
    await m.choose([{ org: 'org_a', area: A, name: 'Gerente: Ltda' }]); // da pasta avulsa para o cliente inteiro
    const dir = path.join(home, 'Gerente Ltda'); await until(() => fs.existsSync(path.join(dir, 'solto.txt')), 'o resto do cliente');
    assert.equal(fs.readdirSync(path.join(dir, 'Campanha')).filter(x => x !== '.rework').join(), 'um.txt', 'reaproveita o que já tinha');
    fs.writeFileSync(path.join(dir, 'daqui.txt'), 'subiu'); await until(async () => (await remote(A))['daqui.txt'] === 'subiu', 'subir sozinho');
    b.write('de lá.txt', 'desceu'); await settle(b); await until(() => fs.existsSync(path.join(dir, 'de lá.txt')), 'descer sozinho');
    await m.pause(true); b.write('na pausa.txt', 'x'); await settle(b); await new Promise(r => setTimeout(r, 600)); assert.ok(!fs.existsSync(path.join(dir, 'na pausa.txt')));
    await m.pause(false); await until(() => fs.existsSync(path.join(dir, 'na pausa.txt')), 'continuar');
    fs.writeFileSync(path.join(home, 'perdido.txt'), '?'); await until(() => m.state().loose.join() === 'perdido.txt', 'avisar do que está solto');
    if (rust) { // busca e endereço, pelo mesmo caminho do menu do Explorer
      assert.deepEqual((await m.search('LA')).map(x => x.file), ['de lá.txt']);
      assert.match(await m.url(path.join(dir, 'Campanha', 'um.txt')), /\/org_a\/files\/item\/\w+/); assert.match(await m.url(dir), /\/org_a\/files\/clients\/gerente$/); assert.equal(await m.url(path.join(home, 'perdido.txt')), null);
    }
    if (nuvem) { // o registro da pasta some com o app fechado, e o Windows leva junto o que está só online
      const era = await remote(A); await m.close(); assert.ok(await m.unlink()); assert.ok(!fs.existsSync(path.join(dir, 'na pausa.txt')) && fs.existsSync(path.join(dir, 'daqui.txt')));
      m = make(); await m.start(); await until(() => fs.existsSync(path.join(dir, 'na pausa.txt')) && m.state().roots[0].status === 'ok', 'voltar sem excluir'); assert.deepEqual(await remote(A), era);
    }
    await m.close(); m = make(); m.on('notify', (t) => avisos.push(t)); await m.start(); assert.equal(m.state().roots.length, 1);
    status = 503; await until(() => m.state().phase === 'offline', 'sem conexão');
    status = null; await until(() => m.online, 'voltar'); await until(() => m.state().roots[0].status === 'ok', 'ok');
    // Parar e voltar com a mesma pasta: o que o app tirou daqui não é exclusão da pessoa.
    const antes = await remote(A); await m.choose([]); assert.deepEqual(m.state().loose.filter(x => x !== 'perdido.txt'), []); await m.choose([{ org: 'org_a', area: A, name: 'Gerente: Ltda' }]);
    await until(() => m.state().roots[0]?.status === 'ok' && fs.existsSync(path.join(dir, 'de lá.txt')), 'voltar com a pasta'); assert.deepEqual(await remote(A), antes);
    const r = await m.choose([], { trash: true }); assert.deepEqual(r.kept, []); assert.ok(!fs.existsSync(dir)); assert.equal(Object.keys(await remote(A)).length, 6, 'no reWork nada muda');
    await m.choose([{ org: 'org_a', area: A, name: 'Gerente: Ltda' }]); status = 401; await until(() => m.state().phase === 'signedout', 'desconectado pelo reWork'); assert.ok(avisos.includes('Este computador foi desconectado'));
  } finally { await m.close(); }
});

test('Desinstalar apagando os arquivos daqui: nada muda no reWork, aconteça o que acontecer', { skip: !rust && 'só com SYNC_ENGINE' }, async () => {
  const A = 'c:apagar', b = await pc('bia', A), casa = path.join(root, 'apagar'), home = path.join(casa, 'reWork'), dir = path.join(home, 'Cliente'), config = path.join(casa, 'config.json'), pick = [{ org: 'org_a', area: A, name: 'Cliente' }], p = (f) => path.join(dir, f);
  const fake = (u) => u === '/api/files/sync/me' ? { body: { user: { id: 'ana', name: 'Ana' }, orgs: [{ id: 'org_a', name: 'WSI' }] } } : u === '/api/files/sync/roots' ? { body: { roots: [{ area: A, name: 'Cliente', type: 'client', role: 'team' }] } } : null;
  const make = () => new rust.RustManager({ configFile: config, home, target: base, who: 'ana', fake });
  const until = async (fn, what) => { for (let i = 0; i < 120; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 80)); } assert.fail('não aconteceu: ' + what); };
  const wait = () => new Promise(r => setTimeout(r, 900)), tree = async () => JSON.stringify(await api().json('GET', '/api/files/sync/tree?area=' + A));
  for (let i = 0; i < 14; i++) b.write(`Peças/${i}.psd`, 'peca ' + i); b.write('Vazia/x/y.txt', 'y'); await settle(b);
  let m = make(); m.cfg.server = base; await m.start(); await m.signedIn('chave'); await m.choose(pick);
  const ok = (what) => until(() => m.state().roots[0]?.status === 'ok' && fs.existsSync(p('Peças/13.psd')) && fs.existsSync(p('Vazia/x/y.txt')), what); await ok('baixar');
  fs.writeFileSync(p('daqui.txt'), 'daqui'); await until(async () => (await remote(A))['daqui.txt'] === 'daqui', 'subir');  await ok('assentar'); await wait(); await m.close();
  // Com o app fechado: um novo, um editado, e um atalho para uma pasta de fora.
  const fora = path.join(casa, 'fora'); fs.mkdirSync(fora); fs.writeFileSync(path.join(fora, 'meu.txt'), 'meu'); fs.symlinkSync(fora, p('atalho'), 'junction');
  fs.writeFileSync(p('novo.txt'), 'nunca subiu'); fs.writeFileSync(p('daqui.txt'), 'editado e não subiu'); fs.writeFileSync(p('desktop.ini'), 'x'); fs.writeFileSync(path.join(home, 'solto.txt'), 'fora das pastas');
  const era = await tree(), velha = fs.readFileSync(config), names = (r) => r.kept.map(f => path.basename(f)).sort();
  const conta = await m.erase(true); assert.equal(conta.files, 15); assert.deepEqual(names(conta), ['atalho', 'daqui.txt', 'novo.txt', 'solto.txt']); assert.ok(fs.existsSync(p('Peças/13.psd')) && fs.existsSync(config), 'contar não apaga');
  const r = await m.erase(); assert.deepEqual([r.files, names(r)], [15, names(conta)]); assert.equal(await tree(), era);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['atalho', 'daqui.txt', 'novo.txt'], 'só fica o que ainda não subiu'); assert.equal(fs.readFileSync(p('novo.txt'), 'utf8'), 'nunca subiu'); assert.equal(fs.readFileSync(path.join(fora, 'meu.txt'), 'utf8'), 'meu'); assert.ok(!fs.existsSync(config));
  // Pior caso: a configuração antiga volta e o app abre. A pasta está "sumida", não "esvaziada".
  fs.writeFileSync(config, velha); m = make(); await m.start(); await until(() => m.state().roots[0]?.status === 'missing', 'pasta sumida'); await wait(); assert.equal(await tree(), era); await m.close(); if (nuvem) await m.unlink();
  // Instalar de novo e escolher a mesma pasta: tudo volta, e o que tinha ficado sobe.
  fs.rmSync(config); fs.unlinkSync(p('atalho')); m = make(); m.cfg.server = base; await m.start(); await m.signedIn('chave'); await m.choose(pick);
  const d2 = path.join(home, fs.readdirSync(home).filter(x => x !== 'solto.txt').sort().pop()); await until(() => m.state().roots[0]?.status === 'ok' && fs.existsSync(path.join(d2, 'Peças/13.psd')), 'voltar'); await wait();
  const agora = await remote(A); for (let i = 0; i < 14; i++) assert.equal(agora[`Peças/${i}.psd`], 'peca ' + i); assert.equal(agora['daqui.txt'], 'daqui', 'a versão do reWork não é trocada');
  // Apagar com o app aberto (o desinstalador fecha antes; aqui, se falhasse): também não chega lá.
  const antes = await remote(A); await m.erase(); await wait(); await wait(); assert.deepEqual(await remote(A), antes); await m.close();
});

test('Troca de app: o motor em Rust continua a pasta do Electron, e o contrário', { skip: !rust && 'só com SYNC_ENGINE' }, async () => {
  const A = 'c:troca-app', a = await pc('ana', A), novo = a.s;
  const velho = new SyncRoot({ area: A, dir: a.dir, who: 'ana', settleMs: 0, api: api(), trash: async (f) => fs.renameSync(f, path.join(a.bin, path.basename(f))) });
  a.write('Peças/ção.psd', 'v1'); a.write('b.txt', 'b'); assert.equal(await velho.sync(), 'ok');
  const tree = async () => (await api().json('GET', '/api/files/sync/tree?area=' + A)), was = await tree(), base = () => JSON.parse(fs.readFileSync(a.p('.rework/state.json'), 'utf8')).base, b0 = base();
  assert.equal(await novo.sync(), 'ok'); assert.equal((await tree()).rev, was.rev, 'nada sobe nem desce de novo');
  fs.renameSync(a.p('b.txt'), a.p('Peças/c.txt')); assert.equal(await novo.sync(), 'ok');
  const now = await tree(); assert.equal(now.items.find(i => i.name === 'c.txt').id, was.items.find(i => i.name === 'b.txt').id, 'mesmo item, movido');
  const b1 = base(); for (const id in b0) assert.deepEqual([b1[id].s, b1[id].m, b1[id].i, b1[id].h], [b0[id].s, b0[id].m, b0[id].i, b0[id].h], 'mesma leitura do disco');
  const volta = new SyncRoot({ area: A, dir: a.dir, who: 'ana', settleMs: 0, api: api(), trash: async () => assert.fail('nada a excluir') });
  assert.equal(await volta.sync(), 'ok'); assert.equal((await tree()).rev, now.rev); assert.deepEqual(a.ls(), await remote(A));
});

test('Sob demanda: aparece sem baixar, desce ao abrir, fica offline ou volta a ser só online', { skip: !nuvem && 'só com SYNC_ENGINE=nuvem' }, async () => {
  const A = 'c:demanda', [a, b] = await pair(A), baixou = [], attrib = (f, ...x) => require('node:child_process').execFileSync('attrib', [...x, c2(f)]), c2 = (f) => b.p(f).replaceAll('/', '\\');
  b.net.before = (u) => { if (/content/.test(u)) baixou.push(u); };
  const at = (f) => rust.peek(b.dir)[f], away = (f) => at(f).away, big = crypto.randomBytes(300001);
  a.write('Peças/um.psd', 'um'); a.write('Peças/dois.psd', 'dois'); a.write('video.bin', big); a.write('vazio.txt', ''); await settle(a, b);
  assert.deepEqual(baixou, [], 'escolher a pasta não baixa nada');
  assert.ok(away('video.bin') && away('Peças/um.psd')); assert.equal(fs.statSync(b.p('video.bin')).size, big.length, 'mostra o tamanho de verdade');
  assert.ok(at('video.bin').insync && at('Peças').insync && at('vazio.txt').insync, 'marcado como igual ao reWork'); assert.ok(rust.peek(a.dir)['video.bin'].insync && !rust.peek(a.dir)['video.bin'].away, 'quem enviou continua com o arquivo');
  // Abrir.
  assert.ok((await b.bytes('video.bin')).equals(big)); assert.equal(baixou.length, 1); assert.ok(!away('video.bin'));
  assert.ok((await b.bytes('video.bin')).equals(big)); await settle(b); assert.equal(baixou.length, 1, 'aberto uma vez, fica no computador'); assert.deepEqual(fs.readdirSync(b.p('.rework/tmp')), []);
  // Editar o que estava só online, e receber a edição do outro lado.
  await b.bytes('Peças/um.psd'); b.write('Peças/um.psd', 'um editado'); assert.ok(!at('Peças/um.psd').insync, 'editado deixa de estar igual'); await settle(b, a); await equal(A, a, b);
  assert.equal(String(await a.bytes('Peças/um.psd')), 'um editado'); assert.ok(at('Peças/um.psd').insync);
  // Somente online: libera agora, e abrir de novo deixa aqui.
  attrib('video.bin', '-P', '+U'); await settle(b); assert.ok(away('video.bin')); assert.ok(!at('video.bin').unpinned);
  assert.ok((await b.bytes('video.bin')).equals(big)); await settle(b); assert.ok(!away('video.bin'));
  // Editado e "somente online" antes de sincronizar: primeiro sobe.
  b.write('video.bin', 'trabalho novo'); attrib('video.bin', '-P', '+U'); await settle(b, a); await equal(A, a, b); assert.ok(away('video.bin')); assert.equal(String(await b.bytes('video.bin')), 'trabalho novo');
  // Disponível offline: a pasta inteira, o que chegar nela e as versões novas.
  for (const f of ['Peças', 'Peças/um.psd', 'Peças/dois.psd']) attrib(f, '+P', '-U');
  a.write('Peças/tres.psd', 'três'); await settle(a, b); for (const f of ['um', 'dois', 'tres']) assert.ok(!away(`Peças/${f}.psd`), f);
  a.write('Peças/dois.psd', 'dois v2'); await settle(a, b); assert.ok(!away('Peças/dois.psd') && at('Peças/dois.psd').pinned); assert.equal(fs.readFileSync(b.p('Peças/dois.psd'), 'utf8'), 'dois v2');
  // Mover o que está só online não baixa e é o mesmo item.
  a.write('mover.txt', 'mover'); await settle(a, b); const id = async (n) => (await api().json('GET', '/api/files/sync/tree?area=' + A)).items.find(i => i.name === n).id, was = await id('mover.txt'), antes = baixou.length;
  fs.renameSync(b.p('mover.txt'), b.p('movido.txt')); await settle(b, a); assert.equal(await id('movido.txt'), was); assert.ok(away('movido.txt')); assert.equal(baixou.length, antes);
  // Versão nova no servidor antes de o app saber: não abre errado, e se acerta sozinho.
  a.write('movido.txt', 'versão 2'); await settle(a); await assert.rejects(b.bytes('movido.txt')); await settle(b); assert.equal(String(await b.bytes('movido.txt')), 'versão 2');
  // Sem conexão, e com o app fechado: não abre, e nada vira exclusão ou arquivo vazio.
  a.write('longe.txt', 'longe'); await settle(a, b); const ligado = b.net.before; b.net.before = () => { throw new Error('caiu'); };
  await assert.rejects(b.bytes('longe.txt')); b.net.before = ligado; await b.s.off(); await assert.rejects(b.bytes('longe.txt'));
  const tudo = await remote(A); fs.writeFileSync(b.p('.rework/state.json'), '{"v'); b.restart(); const n0 = baixou.length; await settle(b, a); assert.deepEqual(await equal(A, a, b), tudo, 'sem o controle local, reconhece tudo'); assert.equal(baixou.length, n0, 'e não baixa de novo');
  assert.equal(String(await b.bytes('longe.txt')), 'longe');
  // Excluído lá: o que está só online sai; o que tem conteúdo aqui vai para a Lixeira.
  a.write('Fora/x.txt', 'x'); a.write('Fora/y.txt', 'y'); await settle(a, b); await b.bytes('Fora/x.txt'); fs.rmSync(a.p('Fora'), { recursive: true }); await settle(a, b); await equal(A, a, b);
  const lixo = fs.readdirSync(b.bin); assert.equal(lixo.length, 1); assert.deepEqual(fs.readdirSync(path.join(b.bin, lixo[0])), ['x.txt']); assert.equal(fs.readFileSync(path.join(b.bin, lixo[0], 'x.txt'), 'utf8'), 'x');
});

/* ── Sorteio ── */
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
async function chaos(seed, steps) {
  const R = rng(seed), pick = (l) => l[Math.floor(R() * l.length)], A = 'c:sorteio' + seed, pcs = await pair(A, { holdMin: 1e9, noHold: true });
  for (const c of pcs) { c.s.holdCheck = async () => { c.s.hold = null; }; c.mine = new Set(); c.log = []; }
  let k = 0; const NAMES = ['a', 'b', 'c', 'D', 'd'];
  const act = (c) => {
    const l = Object.keys(c.ls()), dirs = ['', ...l.filter(x => x.endsWith('/'))], fl = l.filter(x => !x.endsWith('/')), x = R();
    // Sobrescrever ou excluir de propósito: aquele conteúdo deixa de ser esperado.
    const here = c.ls(), forget = (p) => { for (const f of l) if (f.toLowerCase() === p || (p.endsWith('/') && f.toLowerCase().startsWith(p))) c.mine.delete(here[f]); };
    const key = (p) => p.toLowerCase();
    try {
      if (x < 0.4) { const f = R() < 0.4 && fl.length ? pick(fl) : pick(dirs) + pick(NAMES) + '.txt', v = `s${seed}-${++k}`; if (fs.existsSync(c.p(f)) && fs.statSync(c.p(f)).isDirectory()) return; fs.writeFileSync(c.p(f), v); forget(key(f)); c.mine.add(v); c.log.push('write ' + f + ' ' + v); }
      else if (x < 0.55) { const d = pick(dirs) + pick(NAMES); if (!fs.existsSync(c.p(d))) { fs.mkdirSync(c.p(d)); c.log.push('mkdir ' + d); } }
      else if (x < 0.85 && l.length) { // renomear ou mover
        const f = pick(l), dir = f.endsWith('/'), src = dir ? f.slice(0, -1) : f, to = pick(dirs) + pick(NAMES) + (dir ? '' : '.txt');
        if (key(to + '/').startsWith(key(src + '/')) && key(to) !== key(src)) return;
        if (fs.existsSync(c.p(to)) && key(to) !== key(src)) return;
        fs.renameSync(c.p(src), c.p(to)); c.log.push(`move ${src} -> ${to}`);
      } else if (l.length && x < 0.95) { const f = pick(l); fs.rmSync(c.p(f), { recursive: true }); forget(key(f)); c.log.push('rm ' + f); }
    } catch (e) { if (!['EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(e.code)) throw e; }
  };
  const wrote = new Set();
  /* Depois de cada rodada: o que a pessoa escreveu e não apagou tem de existir
     em algum lugar dela ou no servidor. */
  const check = async () => {
    const onServer = new Set((await pool.query('SELECT hash FROM file_versions')).rows.map(r => r.hash));
    for (const c of pcs) { const here = new Set(Object.values(c.ls())); for (const v of c.mine) wrote.add(v), assert.ok(onServer.has(sha(v)) || here.has(v), `sumiu ${v} de ${path.basename(c.dir)}`); }
  };
  try {
    for (let i = 0; i < steps; i++) {
      for (const c of pcs) for (let j = Math.floor(R() * 4); j > 0; j--) act(c);
      for (const c of pcs) {
        const f = R();
        if (f < 0.3) { let left = Math.floor(R() * 12), lost = R() < 0.5; const boom = () => { if (--left < 0) throw new Error('caiu'); }; c.net[lost ? 'after' : 'before'] = boom; } // a resposta também pode se perder
        if (f > 0.9) c.restart(), c.s.holdCheck = async () => { c.s.hold = null; };
      }
      const run = (c) => (R() < 0.8 ? c.sync().then(s => c.log.push('— ' + s)) : null);
      if (R() < 0.5) await Promise.all(pcs.map(run)); else for (const c of pcs) await run(c);
      for (const c of pcs) { c.net.before = c.net.after = null; assert.notEqual(c.s.status, 'error', c.s.error?.stack); }
      await check();
    }
    for (let i = 0; i < 3; i++) await settle(...pcs);
    await equal(A, ...pcs); await check();
    const have = new Set((await pool.query('SELECT hash FROM file_versions')).rows.map(r => r.hash));
    for (const c of pcs) for (const v of c.mine) assert.ok(have.has(sha(v)), 'não chegou ao servidor: ' + v);
  } catch (e) { console.log(`SYNC_SEED=${seed}`);
    if (process.env.SYNC_SEED) for (const c of pcs) console.log(c.dir, c.s.status, c.log.join('\n  '), [...c.s.base || []].map(([id, b]) => [id.slice(0, 5), b.p?.slice(0, 5), b.n, c.s.R?.get(id)?.p?.slice(0, 5), c.s.R?.get(id)?.n, c.s.L?.get(id) && c.s.rel(c.s.L.get(id))].join(' | ')), c.s.snapshot().issues);
    throw e;
  }
}
test('Sorteio: ações e quedas ao acaso terminam iguais, sem perder nada', async () => {
  if (process.env.SYNC_SEED) return chaos(Number(process.env.SYNC_SEED), 12);
  const first = Number(process.env.SYNC_FIRST || 1), runs = Number(process.env.SYNC_RUNS || 8);
  for (let i = 0; i < runs; i += 4) await Promise.all(Array.from({ length: Math.min(4, runs - i) }, (_, j) => chaos(first + i + j, 12)));
});
