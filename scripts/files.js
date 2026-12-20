#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────
   reWork Arquivos — manutenção, para rodar dentro do container:

     node scripts/files.js status            quanto há guardado e o que falta copiar
     node scripts/files.js test-backup       grava, lê e apaga um arquivo de teste no destino
     node scripts/files.js drill [N]         baixa N arquivos da cópia e confere (padrão 10)
     node scripts/files.js verify            relê tudo do disco e aponta o que sumiu ou corrompeu
     node scripts/files.js verify --restore  idem, e conserta pela cópia de segurança

   Só o --restore grava alguma coisa no disco do servidor. Sai com código 1
   quando encontra problema, para poder ir num agendador.
   ───────────────────────────────────────────────────────────── */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../db-store');
const { createFiles, optionsFromEnv } = require('../files');

async function testBackup(target) {
  if (!target) throw new Error('FILES_BACKUP não está configurado');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rework-files-'));
  const key = `_teste/${crypto.randomBytes(8).toString('hex')}`;
  try {
    const data = crypto.randomBytes(256 * 1024), src = path.join(dir, 'a'), back = path.join(dir, 'b');
    fs.writeFileSync(src, data);
    await target.put(key, src, { size: data.length, hash: crypto.createHash('sha256').update(data).digest('hex') });
    await target.get(key, back);
    if (!fs.readFileSync(back).equals(data)) throw new Error('O arquivo voltou diferente');
    await target.remove(key);
    return { ok: true, destino: target.id };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function main([cmd, ...args]) {
  const options = optionsFromEnv(process.env, process.env.KASTOR_DATA_DIR || path.join(__dirname, '..', 'data'));
  if (cmd === 'test-backup') return { result: await testBackup(options.target), bad: false };
  if (!['status', 'drill', 'verify'].includes(cmd)) throw new Error('Use: status | test-backup | drill [N] | verify [--restore]');
  const store = createStore({ connectionString: process.env.DATABASE_URL });
  try {
    const files = createFiles({ pool: store._pool, ...options });
    await files.init();
    if (cmd === 'status') { const s = await files.status(); return { result: s, bad: s.backupErrors > 0 || !s.backup }; }
    if (cmd === 'drill') { const r = await files.drill(Math.max(1, parseInt(args[0], 10) || 10)); return { result: r, bad: r.failed.length > 0 || r.ok === 0 }; }
    const r = await files.verify({ restore: args.includes('--restore') });
    return { result: r, bad: r.bad.some(b => !b.restored) };
  } finally { await store.close(); }
}

main(process.argv.slice(2)).then(({ result, bad }) => {
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = bad ? 1 : 0;
}).catch(e => { console.error('Erro:', e.message); process.exitCode = 1; });
