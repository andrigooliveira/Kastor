/* ───────────────────────────────────────────────────────────────
   Motor de sincronização de UMA pasta (um cliente, equipe ou pasta
   compartilhada). Não conhece Electron: recebe a API, a pasta e os ganchos.

   Cada rodada compara três retratos:
     base    como estava na última vez em que os dois lados eram iguais
     local   o que há no computador agora
     remoto  o que há no reWork agora
   O que difere da base mudou; quem mudou sozinho vence; se os dois mudaram o
   conteúdo, ficam os dois. Uma rodada pode cair em qualquer ponto: a próxima
   compara de novo e continua, sem precisar de um diário do que faltava.

   Regras que protegem os arquivos:
   - Pasta que sumiu inteira, disco desconectado ou erro de leitura nunca são
     lidos como "a pessoa excluiu".
   - Nada do computador é apagado de vez: vai para a Lixeira.
   - Excluir no servidor só vale se lá ainda estiver o que a pessoa tinha.
   - Muitas exclusões de uma vez esperam a pessoa confirmar.
   - Um download só entra no lugar depois de conferido byte a byte.
   ─────────────────────────────────────────────────────────────── */
const fs = require('fs');
const path = require('path');
const { ApiError, hashFile, sha256 } = require('./api');
const { nfc, keyOf, okOnServer, okOnWindows, ignored, withSuffix, conflictName } = require('./names');

const fsp = fs.promises;
const META = '.rework';
const SETTLE_MS = 2000;       // arquivo mexido há menos que isso ainda pode estar sendo gravado
const FREE_MIN = 1024 ** 3;   // deixa 1 GB livre no disco
const STAT_BATCH = 64;
const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY']);

const depthSort = (list, depth) => list.map(x => [depth(x), x]).sort((a, b) => a[0] - b[0]).map(x => x[1]);

// No Mac, oculto é o que começa com ponto.
const dotted = (name) => process.platform === 'darwin' && name.startsWith('.');

class SyncRoot {
  constructor({ api, area, dir, who = '', trash, onChange = () => {}, transfers = 3, settleMs = SETTLE_MS, holdMin = 50, log = () => {}, hidden = dotted }) {
    Object.assign(this, { api, area, dir: path.resolve(dir), who, trashItem: trash, onChange, transfers, settleMs, holdMin, log, hidden });
    this.meta = path.join(this.dir, META);
    this.base = new Map();     // id → { p: pai, n: nome, k: 'd' | 'f', h, s, m, i }
    this.uploads = {};         // envio pela metade: `${caminho}|${hash}` → id
    this.issues = new Map();   // caminho → motivo
    this.active = new Map();   // caminho → { dir, done, size }
    this.hashes = new Map();   // `${caminho}|${stat}` → hash
    this.hold = null;          // { count } esperando a pessoa confirmar exclusões
    this.allowed = false;
    this.rev = null; this.role = null; this.remote = null; this.status = 'idle';
  }

  /* ── Estado em disco ── */
  async load() {
    const s = await fsp.readFile(path.join(this.meta, 'state.json'), 'utf8').then(JSON.parse).catch(e => { if (e.code === 'ENOENT' || e instanceof SyntaxError) return null; throw e; });
    if (s && s.area === this.area) { this.base = new Map(Object.entries(s.base)); this.uploads = s.uploads || {}; }
    this.loaded = true;
  }
  async save(force) {
    if (!force && Date.now() - (this.savedAt || 0) < 2000) { this.dirty = true; return; }
    // Um de cada vez, e sempre por troca: queda no meio não deixa o arquivo pela metade.
    this.saving = (this.saving || Promise.resolve()).catch(() => {}).then(async () => {
      this.savedAt = Date.now(); this.dirty = false;
      const f = path.join(this.meta, 'state.json'), tmp = f + '.new';
      const h = await fsp.open(tmp, 'w');
      try { await h.writeFile(JSON.stringify({ v: 1, area: this.area, base: Object.fromEntries(this.base), uploads: this.uploads })); await h.sync(); } finally { await h.close(); }
      await this.retry(() => fsp.rename(tmp, f));
    });
    return this.saving;
  }
  // Antivírus e indexador seguram um arquivo por instantes.
  async retry(fn, times = 6) {
    for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (!LOCKED.has(e.code) || i >= times) throw e; await new Promise(r => setTimeout(r, 60 * 2 ** i)); } }
  }
  /* Primeira vez nesta pasta: cria e marca. Depois, a marca prova que é ela mesma. */
  async prepare() {
    await fsp.mkdir(path.join(this.meta, 'tmp'), { recursive: true });
    await fsp.writeFile(path.join(this.meta, 'pasta.json'), JSON.stringify({ area: this.area, aviso: 'Pasta de controle do reWork. Não apague nem edite.' }));
    if (process.platform === 'win32') await new Promise(r => require('child_process').execFile('attrib', ['+h', this.meta], { windowsHide: true }, () => r()));
  }
  async present() {
    const m = await fsp.readFile(path.join(this.meta, 'pasta.json'), 'utf8').then(JSON.parse).catch(() => null);
    return !!m && m.area === this.area;
  }
  /* A pasta sumiu e a pessoa pediu para baixar de novo. */
  async reset() { this.base.clear(); this.uploads = {}; this.hold = null; this.remote = null; await this.prepare(); await this.save(true); }
  answerHold(doDelete) {
    if (!this.hold) return;
    if (doDelete) this.allowed = true;
    else for (const id of this.hold.ids) this.base.delete(id); // sem a base, a próxima rodada baixa de novo
    this.hold = null;
  }

  /* ── Rodada ── repete até os dois lados ficarem iguais. */
  async sync({ signal } = {}) {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        if (!this.loaded) await this.load();
        for (let i = 0; i < 12; i++) {
          this.again = false; this.did = 0; this.waitMs = 0;
          this.set('syncing');
          if (!(await this.present())) { this.set('missing'); return 'missing'; }
          await this.round(signal);
          await this.save(this.did > 0 || this.dirty);
          if (!this.did && !this.again) break;
        }
        this.set(this.hold ? 'hold' : 'ok');
        return this.status;
      } catch (e) {
        if (this.loaded) await this.save(true).catch(() => {});
        if (signal?.aborted) { this.set('idle'); return 'idle'; }
        if (e instanceof ApiError && (e.status === 404 || e.code === 'no_edit')) { this.remote = null; this.set(e.status === 404 ? 'gone' : 'error'); return this.status; } // perdeu o acesso: nada é apagado aqui
        this.remote = null;
        this.error = e;
        this.set(e.code === 'offline' ? 'offline' : e.status === 401 ? 'signedout' : 'error');
        if (this.status === 'error') this.log(`[${this.dir}] ${e.stack || e.message}`);
        return this.status;
      } finally { this.running = null; }
    })();
    return this.running;
  }
  set(s) { this.status = s; this.onChange(this); }
  issue(node, text) { this.issues.set(typeof node === 'string' ? node : this.rel(node), text); }
  later(ms) { this.waitMs = this.waitMs ? Math.min(this.waitMs, ms) : ms; }

  async round(signal) {
    this.signal = signal;
    await this.readRemote();
    await this.scan();
    this.issues = new Map();
    this.downs = []; this.ups = [];
    const canEdit = this.role !== 'view';
    for (const id of [...this.base.keys()]) if (!this.L.has(id) && !this.R.has(id)) this.base.delete(id);
    await this.remoteGone();
    if (canEdit) await this.holdCheck();
    await this.pull(canEdit);
    if (canEdit) { await this.push(); await this.localGone(); } else this.viewOnly();
    await this.transfer();
  }

  async readRemote() {
    if (!this.remote || this.stale) {
      const t = await this.api.json('GET', '/api/files/sync/tree?area=' + encodeURIComponent(this.area), undefined, { signal: this.signal });
      this.remote = t.items; this.rev = t.rev; this.role = t.role; this.stale = false;
    }
    this.R = new Map(this.remote.map(i => [i.id, { id: i.id, p: i.parentId, n: nfc(i.name), k: i.kind === 'folder' ? 'd' : 'f', h: i.hash, s: i.size, at: i.at }]));
  }
  // Avisado pelo número de revisão; ou depois de mudar algo lá.
  touch() { this.stale = true; }

  /* ── Retrato do computador ── */
  full(node) { return path.join(this.dir, this.rel(node)); }
  rel(node) { const out = []; for (let n = node; n && n !== this.top; n = n.parent) out.unshift(n.name); return out.join(path.sep); }
  async stat(full) {
    const st = await fsp.lstat(full, { bigint: true });
    return { s: Number(st.size), m: Number(st.mtimeMs), i: String(st.ino), dir: st.isDirectory(), file: st.isFile() };
  }
  async list(node, hid) {
    const ents = (await fsp.readdir(this.full(node), { withFileTypes: true })).filter(e => !ignored(e.name) && (e.isDirectory() || e.isFile()));
    const out = [];
    for (let i = 0; i < ents.length; i += STAT_BATCH) {
      out.push(...await Promise.all(ents.slice(i, i + STAT_BATCH).map(async e => {
        const child = { id: null, parent: node, name: e.name, k: e.isDirectory() ? 'd' : 'f', kids: new Map() };
        try { child.st = await this.stat(this.full(child)); } catch (x) { if (x.code === 'ENOENT') return null; throw x; }
        if (this.hidden(e.name, this.full(child))) { hid?.(child); return null; }
        return child;
      })));
    }
    return out.filter(Boolean);
  }
  attach(node, parent) { node.parent = parent; parent.kids.set(keyOf(node.name), node); }
  detach(node) { const k = keyOf(node.name); if (node.parent.kids.get(k) === node) node.parent.kids.delete(k); }
  async scan() {
    const top = this.top = { id: null, parent: null, name: '', k: 'd', kids: new Map(), top: true };
    this.L = new Map();
    const kidsOf = new Map(), byIno = new Map();
    for (const [id, b] of this.base) {
      const k = b.p || ''; if (!kidsOf.has(k)) kidsOf.set(k, new Map());
      kidsOf.get(k).set(keyOf(b.n), id);
      if (b.i) byIno.set(b.k + b.i, id);
    }
    const claim = (node, id) => { node.id = id; this.L.set(id, node); };
    const loose = [], queue = [[top, '']], hidIno = new Set();
    /* Primeiro pelo caminho (programa que grava por cima troca a identidade do
       arquivo, e continua sendo ele); o que sobrar, pela identidade no disco,
       que é como se reconhece um item movido ou renomeado. */
    for (;;) {
      while (queue.length) {
        const [node, baseId] = queue.shift(), known = baseId === null ? null : kidsOf.get(baseId);
        node.hid = new Set(); // nomes ocupados por itens ocultos, que não sincronizam
        for (const c of await this.list(node, c => { node.hid.add(keyOf(c.name)); hidIno.add(c.k + c.st.i); })) {
          this.signal?.throwIfAborted();
          this.attach(c, node);
          const id = known && known.get(keyOf(c.name));
          if (id && !this.L.has(id) && this.base.get(id).k === c.k) { claim(c, id); if (c.k === 'd') queue.push([c, id]); } else loose.push(c);
        }
      }
      const c = loose.shift();
      if (!c) break;
      const id = byIno.get(c.k + c.st.i);
      if (id && !this.L.has(id)) claim(c, id);
      if (c.k === 'd') queue.push([c, c.id]);
    }
    /* Já sincronizava e foi ocultado: para de acompanhar, com o que há dentro. Sem
       a base, não conta como excluído aqui, e o que está no reWork fica como está. */
    const out = [...this.base].filter(([id, b]) => !this.L.has(id) && ((b.p ? this.L.get(b.p) : top)?.hid?.has(keyOf(b.n)) || (b.i && hidIno.has(b.k + b.i)))).map(([id]) => id);
    while (out.length) {
      const id = out.pop();
      if (this.base.delete(id)) { this.dirty = true; for (const k of kidsOf.get(id)?.values() || []) if (!this.L.has(k)) out.push(k); }
    }
    this.files = 0;
    for (const n of this.each(top)) if (n.k === 'f') this.files++;
  }
  *each(node) { for (const c of [...node.kids.values()]) { yield c; if (c.k === 'd') yield* this.each(c); } }

  same(a, b) { return a.s === b.s && a.m === b.m && a.i === b.i; }
  /* Mudou o conteúdo desde a base? Data ou identidade diferentes só levam a conferir. */
  async edited(node) {
    const b = this.base.get(node.id);
    if (this.same(b, node.st)) return false;
    const h = await this.hash(node);
    if (h === null) return null; // aberto por outro programa, ou ainda gravando
    if (h !== b.h) return true;
    Object.assign(b, { s: node.st.s, m: node.st.m, i: node.st.i }); this.dirty = true;
    return false;
  }
  async hash(node) {
    if (node.h) return node.h;
    const full = this.full(node), key = [full, node.st.s, node.st.m, node.st.i].join('|');
    if (this.hashes.has(key)) return (node.h = this.hashes.get(key));
    const age = Date.now() - node.st.m;
    if (age >= 0 && age < this.settleMs) { this.later(this.settleMs - age + 200); return null; }
    try {
      const h = await hashFile(full, this.signal);
      if (!this.same(await this.stat(full), node.st)) { this.later(this.settleMs); return null; }
      if (this.hashes.size > 5000) this.hashes.clear();
      this.hashes.set(key, h);
      return (node.h = h);
    } catch (e) {
      if (this.signal?.aborted) throw e;
      if (e.code === 'ENOENT') { this.later(500); return null; }
      if (!LOCKED.has(e.code)) throw e;
      this.issue(node, 'Aberto em outro programa. Sincroniza quando ele for fechado.'); this.later(15000);
      return null;
    }
  }

  /* ── Mexer no computador ── */
  freeName(parent, name) { for (let i = 2; ; i++) { const n = withSuffix(name, ` (${i})`); if (!parent.kids.has(keyOf(n)) && !parent.hid?.has(keyOf(n))) return n; } }
  async moveLocal(node, parent, name) {
    const from = this.full(node);
    // Só muda maiúscula e minúscula: é o mesmo arquivo, então não há o que proteger.
    const to = path.join(this.full(parent), name), samePlace = node.parent === parent && keyOf(node.name) === keyOf(name);
    if (!samePlace && await fsp.lstat(to).then(() => true, () => false)) throw Object.assign(new Error('destino ocupado'), { code: 'EEXIST' });
    await this.retry(() => fsp.rename(from, to), 3);
    this.detach(node); node.name = name; this.attach(node, parent);
    this.did++;
  }
  // Tira do caminho sem perder nada. O que já é conhecido volta para o lugar certo depois.
  async evict(node, name, parent = node.parent) {
    const want = name || (parent !== node.parent && node.name), to = want && !parent.kids.has(keyOf(want)) && !parent.hid?.has(keyOf(want)) ? want : this.freeName(parent, want || node.name);
    await this.moveLocal(node, parent, to);
    if (node.id) { const b = this.base.get(node.id); b.n = nfc(to); b.p = node.parent.id || null; }
    this.again = true;
  }
  async guardLocal(node, fn) {
    try { await fn(); return true; } catch (e) {
      if (this.signal?.aborted) throw e;
      if (LOCKED.has(e.code)) { this.issue(node, 'Aberto em outro programa. Sincroniza quando ele for fechado.'); this.later(15000); return false; }
      if (['EEXIST', 'ENOENT', 'ENOTEMPTY'].includes(e.code)) { this.later(1000); return false; }
      if (e.code === 'ENAMETOOLONG') { this.issue(node, 'O caminho ficou longo demais para o Windows.'); return false; }
      throw e;
    }
  }

  /* ── Excluído no servidor ── */
  async remoteGone() {
    const gone = [...this.L.values()].filter(n => !this.R.has(n.id));
    if (!gone.length) return;
    const set = new Set(gone);
    const clean = async (n) => { // tudo aqui dentro também saiu de lá e ninguém mexeu
      if (!n.id || !set.has(n)) return false;
      if (n.k === 'f') return (await this.edited(n)) === false;
      for (const c of n.kids.values()) if (!(await clean(c))) return false;
      return true;
    };
    const remove = async (n) => {
      if (await clean(n)) {
        const full = this.full(n), known = [n, ...this.each(n)];
        const ok = await this.guardLocal(n, async () => {
          if (!(await this.unchanged(n))) { this.later(1000); throw Object.assign(new Error('mudou agora'), { code: 'ENOENT' }); }
          await this.trashItem(full);
        });
        if (ok) { this.did++; this.detach(n); for (const x of known) { this.base.delete(x.id); this.L.delete(x.id); } }
        return;
      }
      if (n.k === 'f' && (await this.edited(n)) === null) return; // espera parar de ser gravado
      if (n.k === 'd') for (const c of [...n.kids.values()]) if (set.has(c)) await remove(c);
      // Sobrou trabalho da pessoa: vira item novo e volta para o reWork.
      if (this.L.get(n.id) === n) { this.base.delete(n.id); this.L.delete(n.id); n.id = null; this.did++; }
    };
    for (const n of gone) if (!set.has(n.parent)) await remove(n);
  }
  async unchanged(n) {
    const st = await this.stat(this.full(n)).catch(() => null);
    if (!st) return false;
    if (n.k === 'f') return this.same(st, n.st);
    const now = await this.list(n);
    if (now.length !== n.kids.size) return false;
    for (const c of now) { const was = n.kids.get(keyOf(c.name)); if (!was || was.k !== c.k || !(await this.unchanged(was))) return false; }
    return true;
  }

  /* ── Freio ── */
  async holdCheck() {
    const ids = [...this.base.keys()].filter(id => !this.L.has(id) && this.R.has(id));
    const files = ids.filter(id => this.base.get(id).k === 'f').length, total = [...this.base.values()].filter(b => b.k === 'f').length;
    const many = files >= this.holdMin || (files >= 10 && files >= total / 2);
    if (!ids.length) this.allowed = false;
    this.hold = many && !this.allowed ? { count: files, ids } : null;
  }

  /* ── Trazer do servidor ── */
  async pull(canEdit) {
    const depth = (r) => { let d = 0; for (let x = r; x && x.p; x = this.R.get(x.p)) d++; return d; };
    const skip = new Set(); // pastas que não descem: o que há nelas também não
    for (const r of depthSort([...this.R.values()], depth)) {
      this.signal?.throwIfAborted();
      const b = this.base.get(r.id), node = this.L.get(r.id), parent = r.p ? this.L.get(r.p) : this.top;
      if (b && !node) {
        // Excluído aqui. Se lá o conteúdo mudou depois, o trabalho da outra pessoa vence.
        if (this.hold || (canEdit && !(r.k === 'f' && r.h !== b.h))) continue;
        this.base.delete(r.id);
      }
      if (node) {
        const movedThere = r.p !== b.p || r.n !== b.n;
        if (movedThere && parent) await this.follow(node, r, parent);
        if (r.k === 'f' && r.h !== b.h) this.downs.push({ r, node });
        continue;
      }
      if (r.p && skip.has(r.p)) { skip.add(r.id); continue; }
      if (!parent) { if (!(r.p && this.base.has(r.p))) this.later(1000); continue; } // a pasta de cima não entrou; volta com ela
      if (ignored(r.n) || this.hidden(r.n, path.join(this.full(parent), r.n)) || parent.hid?.has(keyOf(r.n))) { skip.add(r.id); continue; }
      if (!okOnWindows(r.n)) { this.issue(path.join(this.rel(parent), r.n), 'O Windows não aceita este nome. Renomeie pelo reWork.'); continue; }
      await this.arrive(r, parent);
    }
  }
  async follow(node, r, parent) {
    const b = this.base.get(r.id);
    if (!okOnWindows(r.n)) return this.issue(node, 'O Windows não aceita o novo nome. Renomeie pelo reWork.');
    if (parent.hid?.has(keyOf(r.n))) return this.issue(node, 'O novo nome já é de um item oculto neste computador.');
    await this.guardLocal(node, async () => {
      for (let x = parent; x; x = x.parent) {
        if (x !== node) continue;
        // Cada lado pôs uma pasta dentro da outra: tira daqui a que foi movida aqui, e vale o de lá.
        let out = parent;
        while (out !== node && out.id && this.pid(out) === this.R.get(out.id).p) out = out.parent;
        if (out === node) return;
        await this.evict(out, null, this.top);
        return;
      }
      if (node.parent !== parent || nfc(node.name) !== r.n) {
        const there = parent.kids.get(keyOf(r.n));
        if (there && there !== node) await this.evict(there, there.id ? null : conflictName(there.name, this.who));
        await this.moveLocal(node, parent, r.n);
      }
      b.p = r.p; b.n = r.n; this.dirty = true;
    });
  }
  async arrive(r, parent) {
    const there = parent.kids.get(keyOf(r.n));
    if (there) {
      if (!there.id && there.k === r.k) {
        if (r.k === 'd') { await this.adopt(there, r); return; }
        if (there.st.s === r.s) {
          const h = await this.hash(there);
          if (h === null) return;
          if (h === r.h) { await this.adopt(there, r); return; }
        } else if ((await this.hash(there)) === null) return;
      }
      if (!(await this.guardLocal(there, () => this.evict(there, there.id ? null : conflictName(there.name, this.who))))) return;
    }
    if (r.k === 'f') { this.downs.push({ r, parent }); return; }
    const node = { id: null, parent, name: r.n, k: 'd', kids: new Map() };
    await this.guardLocal(path.join(this.rel(parent), r.n), async () => {
      await fsp.mkdir(this.full(node));
      node.st = await this.stat(this.full(node));
      this.attach(node, parent);
      await this.adopt(node, r);
      this.did++;
    });
  }
  /* Os dois lados já têm o mesmo item: passa a acompanhar. */
  async adopt(node, r) {
    node.id = r.id; this.L.set(r.id, node);
    this.base.set(r.id, { p: r.p, n: r.n, k: r.k, h: r.h, s: node.st.s, m: node.st.m, i: node.st.i });
    this.dirty = true;
    if (nfc(node.name) !== r.n) this.again = true; // só a caixa das letras difere: acerta na próxima
  }

  /* ── Levar para o servidor ── */
  pid(node) { return node.parent.top ? null : node.parent.id; }
  async call(method, p, body) { const r = await this.api.json(method, p, body, { signal: this.signal }); this.touch(); this.did++; return r; }
  allowedName(node) {
    if (okOnServer(node.name)) return true;
    this.issue(node, node.name.length > 180 ? 'Nome longo demais. O limite é de 180 caracteres.' : 'O reWork não aceita este nome. Renomeie para sincronizar.');
    return false;
  }
  async push() {
    const refused = (e) => e instanceof ApiError && [400, 403, 404, 409].includes(e.status);
    // Pastas novas, de cima para baixo.
    for (const n of this.each(this.top)) {
      if (n.id || n.k !== 'd' || (!n.parent.top && !n.parent.id)) continue;
      if (!this.allowedName(n)) continue;
      try {
        const made = await this.call('POST', '/api/files/folders', { area: this.area, parentId: this.pid(n), name: nfc(n.name) });
        await this.adopt(n, { id: made.id, p: this.pid(n), n: nfc(made.name), k: 'd' });
      } catch (e) {
        if (!refused(e)) throw e;
        this.touch();
        if (e.code === 'exists' || e.status === 404) this.later(1000); else this.issue(n, e.message);
      }
    }
    // Movidos e renomeados. Nome ocupado pode vagar com o próximo: tenta até parar de andar.
    let todo = [...this.L.values()].filter(n => { const b = this.base.get(n.id), r = this.R.get(n.id); return b && r && r.p === b.p && r.n === b.n && (n.parent.top || n.parent.id) && (this.pid(n) !== b.p || nfc(n.name) !== b.n) && this.allowedName(n); });
    const tell = async (n, name) => {
      await this.call('PATCH', '/api/files/nodes/' + n.id, { name, ...(this.pid(n) !== this.base.get(n.id).p ? { parentId: this.pid(n), area: this.area } : {}) });
      for (const x of [this.base.get(n.id), this.R.get(n.id)]) Object.assign(x, { p: this.pid(n), n: name });
    };
    while (todo.length) {
      const left = [];
      for (const n of todo) {
        // Primeiro o lugar, depois o nome, para um não barrar o outro.
        try { await tell(n, nfc(n.name)); } catch (e) { if (!refused(e)) throw e; this.touch(); if (e.code === 'exists') left.push(n); else this.later(1000); }
      }
      if (left.length === todo.length) {
        // Troca de nomes em círculo: passa um deles por um nome livre. Se quem
        // ocupa o nome não é um deles, só espera (exclusões aguardando resposta, item ainda chegando).
        const who = (n) => [...this.R.values()].find(r => r.p === this.pid(n) && keyOf(r.n) === keyOf(n.name)), ring = left.find(n => left.some(x => x.id === who(n)?.id));
        if (!ring) { for (const n of left) this.issue(n, 'Já existe outro item com este nome no reWork.'); this.later(5000); break; }
        try { await tell(ring, withSuffix(nfc(ring.name), ` (${Date.now().toString(36)})`)); } catch (e) { if (!refused(e)) throw e; this.later(3000); }
        this.again = true;
        break;
      }
      todo = left;
    }
    // Arquivos novos e alterados.
    for (const n of this.each(this.top)) {
      if (n.k !== 'f' || (!n.parent.top && !n.parent.id)) continue;
      if (!n.id) { if (this.allowedName(n) && (await this.hash(n)) !== null) this.ups.push(n); continue; }
      const r = this.R.get(n.id), b = this.base.get(n.id);
      if (r && b && await this.edited(n)) this.ups.push(n);
    }
  }
  digest(id) {
    const kids = new Map();
    for (const [k, b] of this.base) { const p = b.p || ''; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(k); }
    const rows = [], walk = (x) => { if (this.R.has(x)) rows.push(`${x}:${this.base.get(x).h || ''}`); for (const c of kids.get(x) || []) walk(c); };
    walk(id);
    return { seen: sha256(rows.sort().join('\n')), ids: rows.map(r => r.split(':')[0]), kids: kids.get(id) || [] };
  }
  async localGone() {
    if (this.hold) return;
    const gone = (id) => this.base.has(id) && !this.L.has(id) && this.R.has(id);
    const drop = async (id) => {
      const d = this.digest(id);
      try {
        await this.call('DELETE', `/api/files/sync/nodes/${id}?seen=${d.seen}`);
        for (const x of d.ids) { this.base.delete(x); this.R.delete(x); }
      } catch (e) {
        if (!(e instanceof ApiError) || ![403, 404, 409].includes(e.status)) throw e;
        this.touch(); this.again = true;
        // Outra pessoa mexeu ali dentro: tira só o que era igual, e o resto volta para cá.
        if (e.status === 409) for (const k of d.kids) if (gone(k)) await drop(k);
        this.base.delete(id);
      }
    };
    for (const id of [...this.base.keys()]) if (gone(id) && !gone(this.base.get(id).p)) await drop(id);
  }
  /* Só pode ver: avisa o que não vai subir, e o que foi excluído aqui volta (pull). */
  viewOnly() {
    for (const n of this.each(this.top)) {
      const b = n.id && this.base.get(n.id);
      if (!b || (n.k === 'f' && !this.same(b, n.st)) || this.pid(n) !== b.p || nfc(n.name) !== b.n) this.issue(n, 'Você só pode ver esta pasta. Esta mudança fica só no seu computador.');
    }
  }

  /* ── Transferências ── */
  async transfer() {
    const uploading = new Set(this.ups);
    const jobs = [...this.ups.map(n => () => this.send(n)), ...this.downs.filter(d => !d.node || !uploading.has(d.node)).map(d => () => this.fetchFile(d))];
    this.left = { files: jobs.length, bytes: this.ups.reduce((t, n) => t + n.st.s, 0) + this.downs.reduce((t, d) => t + d.r.s, 0) };
    const run = async () => { for (let j; (j = jobs.shift());) { this.signal?.throwIfAborted(); await j(); this.left.files = jobs.length; await this.save(); } };
    const all = await Promise.allSettled(Array.from({ length: this.transfers }, () => run().catch(e => { jobs.length = 0; throw e; })));
    const bad = all.find(r => r.status === 'rejected');
    this.left = null;
    if (bad) throw bad.reason;
  }
  track(key, dir, size) {
    const a = { dir, done: 0, size }; this.active.set(key, a);
    return { add: (n) => { a.done += n; if (this.left) this.left.bytes = Math.max(0, this.left.bytes - n); this.onChange(this); }, end: () => { this.active.delete(key); this.onChange(this); } };
  }
  async send(node) {
    const full = this.full(node), rel = this.rel(node), b = node.id && this.base.get(node.id), key = `${rel}|${node.h}`, before = node.st;
    const t = this.track(rel, 'up', before.s);
    try {
      const u = await this.api.upload(full, {
        area: this.area, parentId: this.pid(node), name: nfc(node.name), size: before.s, hash: node.h, signal: this.signal, resume: this.uploads[key],
        sync: { baseId: b ? node.id : undefined, baseHash: b ? b.h : undefined, conflictName: conflictName(nfc(node.name), this.who) },
        onStart: (id) => { this.uploads[key] = id; this.save(true).catch(() => {}); }, onBytes: t.add
      });
      delete this.uploads[key];
      this.touch(); this.did++; this.onSent?.(rel);
      if (u.nodeId !== node.id) {
        // Entrou como item novo ou ao lado do de outra pessoa. O nome certo vem do servidor.
        if (b) this.base.delete(node.id);
        this.L.delete(node.id);
        const place = await this.api.json('GET', '/api/files/sync/tree?area=' + encodeURIComponent(this.area), undefined, { signal: this.signal });
        const r = place.items.find(i => i.id === u.nodeId);
        if (!r) { node.id = null; return; }
        node.id = r.id; this.L.set(r.id, node);
        // A base diz o que é verdade aqui; o nome ou lugar diferente de lá é acertado na próxima rodada.
        this.base.set(r.id, { p: this.pid(node), n: nfc(node.name), k: 'f', h: node.h, s: before.s, m: before.m, i: before.i });
        if (nfc(r.name) !== nfc(node.name)) {
          await this.guardLocal(node, async () => { if (!node.parent.kids.has(keyOf(nfc(r.name)))) { await this.moveLocal(node, node.parent, nfc(r.name)); this.base.get(r.id).n = nfc(r.name); } });
          this.onConflict?.(this.rel(node));
        }
      } else Object.assign(b, { h: node.h, s: before.s, m: before.m, i: before.i });
    } catch (e) {
      if (this.signal?.aborted) throw e;
      if (e.code === 'ENOENT') { this.later(1000); return; }
      if (LOCKED.has(e.code)) { this.issue(node, 'Aberto em outro programa. Sincroniza quando ele for fechado.'); this.later(15000); return; }
      if (!(e instanceof ApiError) || e.code === 'offline' || e.status === 401) throw e;
      const id = this.uploads[key];
      if (['mismatch', 'lost', 'part_hash', 'incomplete', 'gone', 'closed'].includes(e.code)) {
        delete this.uploads[key];
        if (id) await this.api.json('DELETE', '/api/files/uploads/' + id).catch(() => {});
        this.touch(); this.later(1500); return;
      }
      if (e.status === 404) { this.touch(); this.later(2000); return; } // a pasta saiu de lá no meio do envio
      this.issue(node, e.message); this.later(60000); // sem espaço, limite do plano, sem permissão
    } finally { t.end(); }
  }
  async fetchFile({ r, node, parent }) {
    const rel = node ? this.rel(node) : path.join(this.rel(parent), r.n), full = path.join(this.dir, rel), tmp = path.join(this.meta, 'tmp', r.h);
    if (this.active.has('#' + r.h)) { this.again = true; return; } // o mesmo conteúdo já está descendo para outro lugar
    this.active.set('#' + r.h, { hidden: true });
    if (node && (await this.edited(node)) !== false) { // os dois mudaram: o envio resolve (só pode ver: fica o de cada um)
      this.active.delete('#' + r.h);
      if (this.role === 'view' && node.h) { if (node.h === r.h) await this.adopt(node, r); else await this.guardLocal(node, async () => { const id = node.id; node.id = null; this.L.delete(id); this.base.delete(id); await this.evict(node, conflictName(node.name, this.who)); this.again = true; }); }
      return;
    }
    const t = this.track(rel, 'down', r.s);
    try {
      const disk = await fsp.statfs(this.dir);
      if (disk.bavail * disk.bsize - r.s < FREE_MIN) { this.issue(rel, 'Falta espaço neste computador para baixar.'); this.later(60000); return; }
      await this.api.download(r.id, { hash: r.h, size: r.s, tmp, signal: this.signal, onBytes: t.add });
      // Só troca se ninguém mexeu enquanto baixava.
      const now = await this.stat(full).catch(() => null);
      if (node ? !now || !this.same(now, node.st) : now) { this.later(1000); return; }
      if (r.at) await fsp.utimes(tmp, new Date(r.at), new Date(r.at)).catch(() => {});
      await this.retry(() => fsp.rename(tmp, full), 3);
      const n = node || { id: null, parent, name: r.n, k: 'f', kids: new Map() };
      n.st = await this.stat(full); n.h = r.h;
      if (!node) this.attach(n, parent);
      const b = this.base.get(r.id);
      n.id = r.id; this.L.set(r.id, n);
      this.base.set(r.id, { p: b ? b.p : r.p, n: b ? b.n : r.n, k: 'f', h: r.h, s: n.st.s, m: n.st.m, i: n.st.i });
      this.did++; this.onArrive?.(rel);
    } catch (e) {
      if (this.signal?.aborted) throw e;
      if (LOCKED.has(e.code)) { this.issue(rel, 'Aberto em outro programa. Atualiza quando ele for fechado.'); this.later(15000); return; }
      if (e.code === 'ENOSPC') { this.issue(rel, 'Falta espaço neste computador para baixar.'); this.later(60000); return; }
      if (e.code === 'ENOENT') { this.later(1000); return; }
      if (!(e instanceof ApiError) || e.code === 'offline' || e.status === 401) throw e;
      this.touch();
      if (e.status === 404 || e.code === 'changed') { this.later(1000); return; }
      this.issue(rel, e.code === 'corrupt' ? 'O download chegou com defeito. Vai tentar de novo.' : e.message); this.later(60000);
    } finally { t.end(); this.active.delete('#' + r.h); }
  }

  snapshot() {
    return {
      area: this.area, status: this.status, role: this.role, files: this.files || 0, hold: this.hold && { count: this.hold.count }, left: this.left || null,
      issues: [...this.issues].map(([file, text]) => ({ file, text })),
      active: [...this.active].filter(([, a]) => !a.hidden).map(([file, a]) => ({ file, ...a }))
    };
  }
  // O que já está igual nos dois lados, com o caminho no computador: busca e link para a web.
  entries() {
    const paths = new Map(), out = [];
    const pathOf = (id) => {
      if (paths.has(id)) return paths.get(id);
      const b = this.base.get(id); if (!b) return null;
      paths.set(id, null); // ciclo: sem caminho
      const up = this.base.has(b.p) ? pathOf(b.p) : '';
      const p = up === null ? null : up ? up + path.sep + b.n : b.n;
      paths.set(id, p); return p;
    };
    for (const [id, b] of this.base) { const file = pathOf(id); if (file) out.push({ id, file, dir: b.k === 'd', size: b.s || 0, at: b.m || 0 }); }
    return out;
  }
}
module.exports = { dotted, SyncRoot, META };
