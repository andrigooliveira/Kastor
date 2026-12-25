/* ───────────────────────────────────────────────────────────────
   Junta tudo o que é do computador: a conta, as pastas escolhidas, quando
   sincronizar e o que mostrar. Não conhece Electron, para poder ser testado.

   Cada pasta escolhida é um SyncRoot. Sincroniza quando algo muda no disco,
   quando o número de revisão muda no servidor (consulta leve, a cada 15 s) e,
   por garantia, a cada 10 minutos.
   ─────────────────────────────────────────────────────────────── */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Api, ApiError } = require('./api');
const { SyncRoot, META, dotted } = require('./engine');
const { serverName, okOnWindows, ignored, withSuffix, keyOf } = require('./names');

const POLL_MS = 15000, FULL_MS = 10 * 60000, DEBOUNCE_MS = 1500, SLOTS = 3, ACTIVITY_MAX = 200, NOTICES_MAX = 50;
const fsp = fs.promises;
const localName = (name) => { const n = serverName(name) || 'Sem nome'; return okOnWindows(n) ? n : n + ' -'; };

class Manager extends EventEmitter {
  constructor({ configFile, home = path.join(os.homedir(), 'reWork'), seal = (s) => s, open = (s) => s, trash, agent, log = () => {}, pollMs = POLL_MS, fetchImpl, engine = {} }) {
    super();
    Object.assign(this, { configFile, seal, open, trashFile: trash, agent, log, pollMs, fetchImpl, engine });
    this.cfg = { server: '', home, paused: false, roots: [] };
    this.roots = new Map(); // `${org} ${area}` → { r, sync, timer, watcher, queued }
    this.token = null; this.user = null; this.orgs = []; this.online = true; this.activity = []; this.notices = []; this.okAt = 0; this.loose = []; this.slots = 0; this.line = [];
    this.stopper = new AbortController();
  }
  key(r) { return `${r.org} ${r.area}`; }
  api(org) { return new Api({ base: this.cfg.server, token: this.token, org, agent: this.agent, ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}) }); }

  /* ── Configuração ── */
  async start() {
    const c = await fsp.readFile(this.configFile, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') this.log('config: ' + e.message); return null; });
    if (c) {
      Object.assign(this.cfg, c);
      try { this.token = c.token ? this.open(c.token) : null; } catch { this.token = null; } // outro usuário do Windows: entra de novo
      this.user = c.user || null;
    }
    const h = await fsp.readFile(this.historyFile(), 'utf8').then(JSON.parse).catch(() => null);
    if (h && this.token) { this.activity = h.activity || []; this.notices = h.notices || []; this.okAt = h.okAt || 0; }
    for (const r of this.cfg.roots) this.mount(r);
    if (this.token) await this.refresh().catch(() => {});
    this.loop();
  }
  async saveCfg() {
    const out = { server: this.cfg.server, home: this.cfg.home, paused: this.cfg.paused, roots: this.cfg.roots, user: this.user, token: this.token ? this.seal(this.token) : null };
    this.writing = (this.writing || Promise.resolve()).catch(() => {}).then(async () => {
      await fsp.mkdir(path.dirname(this.configFile), { recursive: true });
      await fsp.writeFile(this.configFile + '.new', JSON.stringify(out, null, 2)); await fsp.rename(this.configFile + '.new', this.configFile);
    });
    return this.writing;
  }
  /* Histórico (Atividade e Notificações) sobrevive a reabrir o app. */
  historyFile() { return path.join(path.dirname(this.configFile), 'historico.json'); }
  saveHistory() {
    if (this.histTimer) return;
    this.histTimer = setTimeout(() => {
      this.histTimer = null; const f = this.historyFile();
      fsp.writeFile(f + '.new', JSON.stringify({ activity: this.activity, notices: this.notices, okAt: this.okAt })).then(() => fsp.rename(f + '.new', f)).catch(e => this.log('histórico: ' + e.message));
    }, 1000);
  }
  notify(title, body) {
    this.notices.unshift({ title, body, at: Date.now(), read: false }); this.notices.length = Math.min(this.notices.length, NOTICES_MAX);
    this.saveHistory(); this.emit('notify', title, body); this.changed();
  }
  clearNotices() { this.notices = []; this.saveHistory(); this.changed(); }
  markRead() { if (!this.notices.some(n => !n.read)) return; for (const n of this.notices) n.read = true; this.saveHistory(); this.changed(); }
  // Busca pelo nome no que já está sincronizado, em todas as pastas.
  search(q, limit = 60) {
    const flat = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const words = flat(q).split(/\s+/).filter(Boolean); if (!words.length) return [];
    const out = [];
    for (const [key, x] of this.roots) for (const e of x.sync.entries()) {
      const n = flat(path.basename(e.file)); if (!words.every(w => n.includes(w))) continue;
      out.push({ key, root: x.r.name, file: e.file, dir: e.dir, size: e.size, at: e.at, full: path.join(x.r.dir, e.file), score: n.startsWith(words[0]) ? 0 : 1 });
    }
    return out.sort((a, b) => a.score - b.score || a.dir - b.dir || b.at - a.at).slice(0, limit);
  }
  // Endereço do item no reWork (web), para "Abrir no reWork".
  webUrl(key, file) {
    const x = this.roots.get(key); if (!x) return null;
    const rel = path.normalize(String(file || '')), e = rel && rel !== '.' ? x.sync.entries().find(i => i.file === rel) : null;
    const s = this.cfg.server + '/' + encodeURIComponent(x.r.org);
    if (e) return s + '/files/item/' + encodeURIComponent(e.id);
    // A própria pasta sincronizada: a área dela no reWork (cliente, equipe ou compartilhada).
    const a = String(x.r.area || ''), id = encodeURIComponent(a.slice(2));
    if (!rel || rel === '.') return s + (a[0] === 's' ? '/files/shared/' + id : a[0] === 'w' ? '/files/teams/' + id : a[0] === 'c' ? '/files/clients/' + id : '/files');
    return s + '/files';
  }
  async refresh() {
    const me = await this.api().json('GET', '/api/files/sync/me');
    if (this.user && this.user.id !== me.user.id) { // outra conta: as pastas da anterior ficam no disco, sem sincronizar
      for (const k of [...this.roots.keys()]) this.unmount(k);
      this.cfg.roots = [];
    }
    this.user = me.user; this.orgs = me.orgs;
    this.loadPhoto(me.user.avatar);
    await this.saveCfg(); this.changed();
  }

  /* ── Conectar este computador ── pelo navegador, onde a pessoa já está logada. */
  static cleanServer(raw) {
    const s = String(raw || '').trim(), u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('O endereço precisa começar com https.');
    return u.origin;
  }
  async connect(server, openUrl) {
    this.cancelConnect();
    const c = this.connecting = { stop: new AbortController() };
    let base; try { base = Manager.cleanServer(server); } catch (e) { throw new Error(e.code === 'ERR_INVALID_URL' ? 'Confira o endereço do reWork.' : e.message); }
    this.cfg.server = base;
    const api = new Api({ base, agent: this.agent, ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}) });
    const q = await api.json('POST', '/api/login/qr', { app: 'desktop', name: os.hostname() });
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(q.token || '')) throw new Error('Este endereço não parece ser do reWork.');
    openUrl(`${base}/qr/${q.token}`);
    while (this.connecting === c) {
      await new Promise(r => setTimeout(r, 2000));
      if (this.connecting !== c) break;
      let r;
      try { r = await api.json('POST', '/api/login/qr/poll', { token: q.token, pollKey: q.pollKey }); } catch (e) {
        if (e.code === 'offline') continue;
        throw new Error(e.status === 410 ? 'O pedido expirou. Tente de novo.' : e.message);
      }
      if (r.status === 'denied') throw new Error('O acesso foi recusado.');
      if (r.twoFactor) { c.ticket = r.twoFactor.ticket; c.api = api; return { twoFactor: true }; }
      if (r.token) { await this.signedIn(r.token); return { ok: true }; }
    }
    return { canceled: true };
  }
  async code(code, recovery) {
    const c = this.connecting;
    if (!c || !c.ticket) throw new Error('O pedido expirou. Tente de novo.');
    const r = await c.api.json('POST', '/api/login/2fa', { ticket: c.ticket, code: String(code || '').trim(), recovery: !!recovery });
    await this.signedIn(r.token);
    return { ok: true };
  }
  cancelConnect() { this.connecting = null; }
  async signedIn(token) { this.connecting = null; this.token = token; this.online = true; await this.refresh(); for (const x of this.roots.values()) this.soon(x, 0); }
  async signOut() {
    const api = this.api();
    for (const k of [...this.roots.keys()]) this.unmount(k);
    this.cfg.roots = []; this.token = null; this.user = null; this.photo = null; this.photoSrc = null; this.orgs = []; this.activity = []; this.notices = []; this.okAt = 0; this.saveHistory();
    await this.saveCfg(); this.changed();
    await api.json('POST', '/api/logout', {}).catch(() => {});
  }
  expired() { if (!this.token) return; this.token = null; this.saveCfg().catch(() => {}); this.notify('Este computador foi desconectado', 'Entre de novo para voltar a sincronizar.'); this.changed(); }

  /* ── Escolha das pastas ── */
  async choices() {
    const out = [];
    for (const o of this.orgs) {
      const { roots } = await this.api(o.id).json('GET', '/api/files/sync/roots');
      out.push({ ...o, roots: roots.map(r => ({ ...r, on: this.roots.has(`${o.id} ${r.area}`) })) });
    }
    return out;
  }
  async folders(org, area) {
    const { folders } = await this.api(org).json('GET', '/api/files/folders?area=' + encodeURIComponent(area));
    return folders.filter(f => !f.parentId).map(f => ({ area: 's:' + f.id, name: f.name, on: this.roots.has(`${org} s:${f.id}`) }));
  }
  /* picks: [{ org, area, name, parent?: { area, name } }]. O que sair da lista
     para de sincronizar; `trash` manda a cópia local para a Lixeira. */
  async choose(picks, { trash = false } = {}) {
    const want = new Map(picks.map(p => [this.key(p), p])), kept = [];
    for (const [k, x] of [...this.roots]) {
      if (want.has(k)) continue;
      if (trash && !(await this.safeToTrash(x))) { kept.push(x.r.name); this.unmount(k); continue; }
      this.unmount(k);
      if (trash) await this.trash(x.r.dir).catch(() => kept.push(x.r.name));
    }
    this.cfg.roots = this.cfg.roots.filter(r => want.has(this.key(r)));
    await fsp.mkdir(this.cfg.home, { recursive: true });
    for (const p of want.values()) {
      if (this.roots.has(this.key(p))) continue;
      const dir = this.place(p), r = { org: p.org, area: p.area, name: p.parent ? `${p.parent.name} / ${p.name}` : p.name, parent: p.parent ? p.parent.area : undefined, dir };
      await fsp.mkdir(dir, { recursive: true });
      const x = this.mount(r);
      await x.sync.prepare();
      this.cfg.roots.push(r); this.watch(x); this.soon(x, 0);
    }
    await this.saveCfg(); this.changed();
    return { kept };
  }
  // Pasta que já foi deste mesmo cliente é reaproveitada; a de outro, não.
  place(p) {
    const used = (d) => [...this.roots.values()].some(x => keyOf(x.r.dir) === keyOf(d)), owner = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, META, 'pasta.json'), 'utf8')).area; } catch { return null; } };
    let base = this.cfg.home;
    if (p.parent) {
      // Dentro da pasta do cliente, como no reWork.
      const brother = [...this.roots.values()].find(x => x.r.org === p.org && x.r.parent === p.parent.area);
      base = brother ? path.dirname(brother.r.dir) : free(path.join(base, localName(p.parent.name)), d => [...this.roots.values()].some(x => keyOf(x.r.dir) === keyOf(d) || (x.r.parent && x.r.parent !== p.parent.area && keyOf(path.dirname(x.r.dir)) === keyOf(d))));
    }
    return free(path.join(base, localName(p.name)), d => used(d) || (owner(d) && owner(d) !== p.area) || (!p.parent && [...this.roots.values()].some(x => x.r.parent && x.r.parent !== p.area && keyOf(path.dirname(x.r.dir)) === keyOf(d))));
    function free(d, taken) { let out = d; for (let i = 2; taken(out); i++) out = path.join(path.dirname(d), withSuffix(path.basename(d), ` (${i})`)); return out; }
  }
  async safeToTrash(x) {
    if (!fs.existsSync(x.r.dir)) return false;
    const s = await this.run(x);
    return s === 'ok' && !x.sync.issues.size && !x.sync.waitMs;
  }
  async trash(full) {
    try { await this.trashFile(full); } catch (e) {
      // Disco sem Lixeira (pendrive, rede): guarda na pasta de controle em vez de apagar.
      const x = [...this.roots.values()].find(v => full.startsWith(v.r.dir + path.sep));
      if (!x || ['EBUSY', 'EPERM'].includes(e.code) || !fs.existsSync(full)) throw e;
      const bin = path.join(x.r.dir, META, 'removidos'); await fsp.mkdir(bin, { recursive: true });
      await fsp.rename(full, path.join(bin, `${Date.now()} ${path.basename(full)}`));
    }
  }
  async setHome(dir) {
    if (this.cfg.roots.length) throw new Error('Para trocar de lugar, primeiro desmarque as pastas.');
    this.cfg.home = /^rework$/i.test(path.basename(dir)) ? dir : path.join(dir, 'reWork');
    await this.saveCfg(); this.changed();
  }
  async repair(key) { const x = this.roots.get(key); if (!x) return; await fsp.mkdir(x.r.dir, { recursive: true }); await x.sync.reset(); this.watch(x); this.soon(x, 0); }
  async forget(key) { this.unmount(key); this.cfg.roots = this.cfg.roots.filter(r => this.key(r) !== key); await this.saveCfg(); this.changed(); }
  answerHold(key, del) { const x = this.roots.get(key); if (x) { x.sync.answerHold(del); x.held = false; this.soon(x, 0); } }
  async pause(on) { this.cfg.paused = on; if (on) { this.stopper.abort(new Error('pausado')); this.stopper = new AbortController(); } else for (const x of this.roots.values()) this.soon(x, 0); await this.saveCfg(); this.changed(); }

  /* ── Agenda ── */
  mount(r) {
    const x = { r };
    x.sync = new SyncRoot({
      area: r.area, dir: r.dir, who: this.user?.name || '', trash: (f) => this.trash(f), onChange: () => this.changed(), log: this.log, ...this.engine,
      api: { json: (...a) => this.api(r.org).json(...a), download: (...a) => this.api(r.org).download(...a), upload: (...a) => this.api(r.org).upload(...a) }
    });
    const note = (kind) => (file) => {
      const a = { kind, file, key: this.key(r), root: r.name, full: path.join(r.dir, file), at: Date.now(), size: null };
      this.activity.unshift(a); this.activity.length = Math.min(this.activity.length, ACTIVITY_MAX); this.saveHistory();
      fsp.stat(a.full).then(st => { a.size = st.size; this.saveHistory(); this.changed(); }, () => {});
    };
    x.sync.onSent = note('up'); x.sync.onArrive = note('down');
    x.sync.onConflict = (f) => { note('conflict')(f); this.notify('Duas pessoas mexeram no mesmo arquivo', `Guardamos as duas versões. A sua ficou como "${path.basename(f)}".`); };
    this.roots.set(this.key(r), x); this.watch(x);
    return x;
  }
  unmount(k) { const x = this.roots.get(k); if (!x) return; this.roots.delete(k); x.gone = true; x.stop?.abort(new Error('parado')); clearTimeout(x.timer); x.watcher?.close(); }
  watch(x) {
    x.watcher?.close(); x.watcher = null;
    try {
      x.watcher = fs.watch(x.r.dir, { recursive: true }, (ev, f) => { const top = f && String(f).split(path.sep); if (top && (top[0] === META || ignored(top[top.length - 1]))) return; this.soon(x, DEBOUNCE_MS); });
      x.watcher.on('error', () => { x.watcher?.close(); x.watcher = null; });
    } catch { /* a pasta sumiu: a próxima rodada mostra */ }
  }
  soon(x, ms) {
    if (x.gone) return;
    // Pasta enorme: a espera cresce com o tempo que a última leitura levou.
    const at = Date.now() + Math.max(ms, ms ? Math.min(60000, (x.took || 0) * 3) : 0);
    if (x.timer && x.at <= at) return;
    clearTimeout(x.timer); x.at = at;
    x.timer = setTimeout(() => { x.timer = null; this.run(x); }, at - Date.now());
  }
  async run(x) {
    if (this.cfg.paused || !this.token || x.gone) return null;
    if (x.running) { x.more = true; return x.running; }
    return (x.running = (async () => {
      while (this.slots >= SLOTS) await new Promise(r => this.line.push(r));
      this.slots++;
      const t = Date.now(); let s;
      x.stop = new AbortController();
      try {
        if (!x.watcher) this.watch(x);
        s = await x.sync.sync({ signal: AbortSignal.any([this.stopper.signal, x.stop.signal]) });
      } finally { this.slots--; this.line.shift()?.(); x.running = null; x.full = Date.now(); x.took = s === 'ok' && !x.sync.did ? Date.now() - t : x.took; }
      if (x.gone || this.cfg.paused) return s;
      if (s === 'signedout') this.expired();
      if (s !== 'offline') this.online = true; else this.online = false;
      if (s === 'hold' && !x.held) { x.held = true; this.notify('Muitos arquivos foram excluídos', `${x.sync.hold.count} arquivos saíram de "${x.r.name}". Abra o reWork para confirmar.`); }
      if (s !== 'hold') x.held = false;
      if (s === 'ok') { this.okAt = Date.now(); this.saveHistory(); }
      const wait = s === 'offline' || s === 'error' ? 30000 : x.more ? DEBOUNCE_MS : x.sync.waitMs;
      x.more = false;
      if (wait) this.soon(x, wait);
      this.changed();
      return s;
    })());
  }
  async loop() { while (!this.closed) { await this.poll().catch(e => this.log('poll: ' + e.message)); await new Promise(r => { this.wake = r; this.pollTimer = setTimeout(r, this.pollMs); }); } }
  async poll() {
    if (!this.token || this.cfg.paused) return;
    const orgs = new Map(); for (const x of this.roots.values()) { if (!orgs.has(x.r.org)) orgs.set(x.r.org, []); orgs.get(x.r.org).push(x); }
    for (const [org, list] of orgs) {
      let revs;
      try { ({ revs } = await this.api(org).json('GET', '/api/files/sync/revs?areas=' + encodeURIComponent(list.map(x => x.r.area).join(',')))); } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        if (e.status === 401) return this.expired();
        if (e.code === 'offline') { this.online = false; this.changed(); return; }
        for (const x of list) { x.sync.touch(); this.soon(x, 0); } // o módulo foi desligado, por exemplo: a rodada mostra o motivo
        continue;
      }
      const back = !this.online; this.online = true;
      for (const x of list) {
        const now = revs[x.r.area];
        if (!now || now.rev !== x.sync.rev || now.role !== x.sync.role) x.sync.touch();
        if (x.sync.stale || back || !x.full || Date.now() - x.full > FULL_MS) { if (now || x.sync.status !== 'gone') this.soon(x, 0); }
      }
    }
    await this.findLoose(); this.changed();
  }
  // O que a pessoa põe fora das pastas dos clientes não sobe. Ela precisa saber.
  async findLoose() {
    const ours = [...this.roots.values()].map(x => keyOf(x.r.dir)), out = [];
    const look = async (dir) => { for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) { const full = path.join(dir, e.name), k = keyOf(full); if (ignored(e.name) || dotted(e.name) || ours.includes(k)) continue; if (e.isDirectory() && ours.some(o => o.startsWith(k + path.sep))) await look(full); else if (!(e.isDirectory() && fs.existsSync(path.join(full, META)))) out.push(path.relative(this.cfg.home, full)); } };
    if (this.roots.size) await look(this.cfg.home);
    this.loose = out.slice(0, 20);
  }
  close() {
    if (this.histTimer) { clearTimeout(this.histTimer); this.histTimer = null; try { fs.writeFileSync(this.historyFile(), JSON.stringify({ activity: this.activity, notices: this.notices, okAt: this.okAt })); } catch { /* sem histórico */ } }
    this.closed = true; clearTimeout(this.pollTimer); this.wake?.(); this.stopper.abort(new Error('fechando')); for (const k of [...this.roots.keys()]) this.unmount(k); }

  /* ── O que a tela mostra ── */
  // Foto de perfil (rota do servidor só para o app). Fica na memória; vem de novo quando muda.
  async loadPhoto(src) {
    if (!src) { this.photo = null; this.photoSrc = null; return this.changed(); }
    if (src === this.photoSrc) return;
    this.photoSrc = src;
    try {
      const r = await this.api().raw('GET', src, { timeout: 20000 }), type = r.headers.get('content-type') || '';
      if (!/^image\/(png|jpeg|webp|gif)/.test(type)) throw new Error('tipo ' + type);
      const b = Buffer.from(await r.arrayBuffer()); if (b.length > 3e6) throw new Error('grande demais');
      this.photo = `data:${type.split(';')[0]};base64,${b.toString('base64')}`; this.changed();
    } catch (e) { this.photoSrc = null; this.log('foto: ' + e.message); }
  }
  changed() { if (this.tick) return; this.tick = setTimeout(() => { this.tick = null; this.emit('state', this.state()); }, 200); }
  state() {
    const roots = [...this.roots].map(([key, x]) => ({ key, org: x.r.org, name: x.r.name, dir: x.r.dir, ...x.sync.snapshot() }));
    const any = (...s) => roots.some(r => s.includes(r.status)), issues = roots.reduce((n, r) => n + r.issues.length, 0);
    const phase = !this.token ? 'signedout' : this.cfg.paused ? 'paused' : !this.online ? 'offline' : !roots.length ? 'empty' : any('missing', 'hold', 'gone') ? 'attention'
      : roots.some(r => r.active.length || r.left?.files) || any('syncing') && roots.some(r => !r.files) ? 'syncing' : any('error') || issues || this.loose.length ? 'attention' : 'ok';
    return { phase, server: this.cfg.server, home: this.cfg.home, user: this.user, photo: this.photo || null, orgs: this.orgs, roots, issues, loose: this.loose, activity: this.activity, notices: this.notices, unread: this.notices.filter(n => !n.read).length, okAt: this.okAt, left: roots.reduce((t, r) => ({ files: t.files + (r.left ? r.left.files + r.active.length : 0), bytes: t.bytes + (r.left?.bytes || 0) }), { files: 0, bytes: 0 }) };
  }
}
module.exports = { Manager, localName };
