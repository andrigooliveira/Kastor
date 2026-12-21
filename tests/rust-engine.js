/* Põe o motor em Rust (desktop-tauri/core) no lugar do SyncRoot nos testes de
   sincronização: SYNC_ENGINE=rust, ou SYNC_ENGINE=nuvem com os arquivos sob
   demanda (só Windows). Cada "computador" passa por um intermediário
   local, que diz quem é a pessoa e deixa o teste derrubar a conexão. */
const { spawn, execFileSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

const EXE = path.join(__dirname, '..', 'desktop-tauri', 'target', process.env.SYNC_PROFILE || 'debug', 'rework-harness' + (process.platform === 'win32' ? '.exe' : ''));
const CLOUD = process.env.SYNC_ENGINE === 'nuvem';
const managers = new Map();
let child, seq = 0; const dirs = new Set(); const waiting = new Map(), servers = [];
function send(cmd) {
  if (!child) {
    child = spawn(EXE, { stdio: ['pipe', 'pipe', 'inherit'] });
    const fail = (e) => { for (const w of waiting.values()) w.no(e); waiting.clear(); };
    child.on('error', fail); child.on('exit', (c) => fail(new Error('o motor em Rust fechou: ' + c)));
    readline.createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); if (m.event) return managers.get(m.key)?.on_(m.event, m.data); const w = waiting.get(m.id); waiting.delete(m.id); w.ok(m.ok); });
  }
  const id = ++seq;
  return new Promise((ok, no) => { waiting.set(id, { ok, no }); child.stdin.write(JSON.stringify({ id, ...cmd }) + '\n'); });
}
async function proxy(target, who, net, fake) {
  const s = http.createServer(async (req, res) => {
    try {
      const parts = []; for await (const b of req) parts.push(b);
      const u = target + req.url, headers = { 'x-who': who };
      for (const [k, v] of [['Range', 'range'], ['If-Range', 'if-range'], ['Content-Type', 'content-type'], ['X-Part-Sha256', 'x-part-sha256'], ['Accept-Encoding', 'accept-encoding']]) if (req.headers[v]) headers[k] = req.headers[v];
      const o = { method: req.method, headers, body: parts.length ? Buffer.concat(parts) : undefined };
      const f = fake?.(req.url.split('?')[0]); if (f) { res.writeHead(f.status || 200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(f.body)); }
      await net.before?.(u, o);
      const r = await fetch(u, o), body = Buffer.from(await r.arrayBuffer());
      await net.after?.(u, o);
      const out = { 'content-length': body.length }; for (const k of ['etag', 'content-type', 'content-range']) if (r.headers.get(k)) out[k] = r.headers.get(k);
      res.writeHead(r.status, out); res.end(body);
    } catch { req.socket.destroy(); }
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s);
  return `http://127.0.0.1:${s.address().port}`;
}
class RustRoot {
  constructor(o) { this.key = 'r' + (++seq); this.snap = { status: 'idle', issues: [], hold: null }; this.dir = o.dir; if (CLOUD) dirs.add(o.dir); this.made = this.send({ do: 'new', cloud: CLOUD, ...o }).then(e => { if (e) this.bad = new Error('sob demanda: ' + e); }, () => {}); }
  send(c) { return send({ root: this.key, ...c }); }
  async prepare() { await this.made; if (this.bad) throw this.bad; return this.send({ do: 'prepare' }); }
  reset() { return this.send({ do: 'reset' }); }
  touch() { this.send({ do: 'touch' }); }
  off(end) { return this.send({ do: 'off', dir: this.dir, end }); }
  failRead(on) { return this.send({ do: 'failRead', on }); }
  answerHold(del) { this.send({ do: 'answer', delete: del }); }
  async sync() { this.snap = await this.send({ do: 'sync' }); return this.snap.status; }
  snapshot() { return this.snap; }
  get status() { return this.snap.status; }
  get rev() { return this.snap.rev; }
  get error() { return this.snap.error && { stack: this.snap.error }; }
}
/* O gerenciador, com a mesma cara do de desktop/lib. `fake(caminho)` responde no
   lugar do servidor ({ status, body }) ou deixa passar (null). */
class RustManager {
  constructor({ configFile, home, target, who, fake }) { Object.assign(this, { configFile, home, target, who, fake, key: 'm' + (++seq), last: null, subs: [] }); this.cfg = { server: '' }; managers.set(this.key, this); dirs.add(home); }
  async send(c) { const r = await send({ root: this.key, ...c }); if (r?.falhou) throw new Error(r.falhou); return r; }
  on(name, fn) { this.subs.push([name, fn]); }
  on_(name, data) { if (name === 'state') this.last = data; for (const [n, fn] of this.subs) if (n === name) fn(data); }
  async start() {
    const fs = require('node:fs');
    if (this.cfg.server) { fs.mkdirSync(path.dirname(this.configFile), { recursive: true }); fs.writeFileSync(this.configFile, JSON.stringify({ server: await proxy(this.target, this.who, {}, this.fake), home: this.home })); }
    this.last = await this.send({ do: 'manager', config: this.configFile, home: this.home, cloud: CLOUD });
  }
  signedIn(token) { return this.send({ do: 'signin', token }); }
  folders(org, area) { return this.send({ do: 'folders', org, area }); }
  choose(picks, o = {}) { return this.send({ do: 'choose', picks, ...o }); }
  pause(on) { return this.send({ do: 'pause', on }); }
  search(q) { return this.send({ do: 'search', q }); }
  url(full) { return this.send({ do: 'url', full }); }
  close() { return this.send({ do: 'close' }); }
  erase(dry) { return this.send({ do: 'erase', config: this.configFile, dry }); }
  unlink() { return send({ do: 'off', dir: this.home, end: true }); }
  state() { return this.last; }
  get online() { return this.last.phase !== 'offline'; }
}
// Olha a pasta sem baixar nada (o Node abriria os arquivos e os traria de volta).
const peek = (dir) => JSON.parse(execFileSync(EXE, ['--peek', dir], { encoding: 'utf8', maxBuffer: 1 << 28 }));
module.exports = { RustRoot, RustManager, proxy, CLOUD, peek, name: (n) => send({ do: 'name', name: n }), async stop() { for (const dir of dirs) await send({ do: 'off', dir, end: true }).catch(() => {}); child?.stdin.end(); for (const s of servers) { s.closeAllConnections(); s.close(); } } };
