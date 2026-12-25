//! Junta tudo o que é do computador: a conta, as pastas escolhidas, quando
//! sincronizar e o que mostrar. Não conhece a janela, para poder ser testado.
//! Mesmo papel de desktop/lib/manager.js, com os arquivos sob demanda.
//!
//! Cada pasta escolhida é um SyncRoot. Sincroniza quando algo muda no disco,
//! quando o número de revisão muda no servidor (consulta leve, a cada 15 s) e,
//! por garantia, a cada 10 minutos.
use crate::api::{Api, Error, Res, Stop};
use crate::cloud::{self, Ident, Source};
use crate::disk::{self, now_ms, why, Why};
use crate::engine::{encode, Erased, Hooks, Opts, Status, SyncRoot, META};
use crate::names::{ignored, key_of, ok_on_windows, server_name, with_suffix};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf, MAIN_SEPARATOR};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::thread;
use std::time::{Duration, Instant};
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

const FULL: Duration = Duration::from_secs(600);
const DEBOUNCE: Duration = Duration::from_millis(1500);
const SLOTS: usize = 3;
const ACTIVITY_MAX: usize = 200;
const NOTICES_MAX: usize = 50;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
fn oops<T>(msg: &str) -> Res<T> {
    Err(Error::api(msg, 0, "app"))
}
fn local_name(name: &str) -> String {
    let n = server_name(name);
    let n = if n.is_empty() { "Sem nome".to_string() } else { n };
    if ok_on_windows(&n) { n } else { n + " -" }
}

/// O que o gerenciador pede para quem tem a janela.
pub trait Host: Send + Sync {
    fn trash(&self, full: &Path) -> io::Result<()>;
    fn seal(&self, secret: &str) -> io::Result<String>;
    fn open(&self, sealed: &str) -> io::Result<String>;
    fn notify(&self, title: &str, body: &str);
    fn state(&self, state: Value);
    fn log(&self, text: &str);
    /// Liga a pasta aos arquivos sob demanda. Falso: aqui não dá (baixa tudo).
    fn on_demand(&self, _home: &Path) -> io::Result<bool> {
        Ok(false)
    }
}
pub struct Setup {
    pub config: PathBuf,
    pub home: PathBuf,
    pub agent: String,
    pub poll: Duration,
    pub settle_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Root {
    pub org: String,
    pub area: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub dir: PathBuf,
}
impl Root {
    fn key(&self) -> String {
        format!("{} {}", self.org, self.area)
    }
}
#[derive(Clone, Debug, Deserialize)]
pub struct Pick {
    pub org: String,
    pub area: String,
    #[serde(default)]
    pub name: String,
    pub parent: Option<PickParent>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct PickParent {
    pub area: String,
    pub name: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    server: String,
    #[serde(default)]
    home: PathBuf,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    roots: Vec<Root>,
    #[serde(default)]
    user: Option<Value>,
    #[serde(default)]
    token: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Activity {
    pub kind: String,
    pub file: String,
    pub key: String,
    pub root: String,
    pub full: PathBuf,
    pub at: i64,
    pub size: Option<u64>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Notice {
    title: String,
    body: String,
    at: i64,
    read: bool,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    #[serde(default)]
    activity: VecDeque<Activity>,
    #[serde(default)]
    notices: VecDeque<Notice>,
    #[serde(default)]
    ok_at: i64,
}

struct Mounted {
    r: Root,
    sync: SyncRoot,
    stop: Stop,
    gone: AtomicBool,
    t: Mutex<Times>,
    watcher: Mutex<Option<RecommendedWatcher>>,
}
#[derive(Default)]
struct Times {
    due: Option<Instant>,
    running: bool,
    more: bool,
    held: bool,
    full: Option<Instant>,
    took: Duration,
}
#[derive(Default)]
struct St {
    server: String,
    home: PathBuf,
    paused: bool,
    token: Option<String>,
    user: Option<Value>,
    orgs: Vec<Value>,
    photo: Option<String>,
    photo_src: Option<String>,
    offline: bool,
    loose: Vec<String>,
    roots: Vec<Arc<Mounted>>,
    hist: History,
    /// Pedido de login em andamento, depois da senha: (servidor, bilhete).
    ticket: Option<(Api, String)>,
}
impl St {
    fn root(&self, key: &str) -> Option<Arc<Mounted>> {
        self.roots.iter().find(|x| x.r.key() == key).cloned()
    }
}

pub struct Manager {
    me: Weak<Manager>,
    host: Arc<dyn Host>,
    o: Setup,
    st: Mutex<St>,
    /// A pasta já está ligada aos arquivos sob demanda, e em qual endereço.
    conn: Mutex<Option<(PathBuf, Option<LiveConn>)>>,
    login: AtomicU64,
    closed: AtomicBool,
    changed: AtomicBool,
    hist: AtomicBool,
    /// Vez de escolher pastas: uma mudança por vez.
    turn: Mutex<()>,
    file: Mutex<()>,
    clock: (Mutex<bool>, Condvar),
    poller: (Mutex<bool>, Condvar),
}
#[cfg(windows)]
type LiveConn = cloud::Conn;
#[cfg(not(windows))]
type LiveConn = ();

struct RootHooks {
    m: Weak<Manager>,
    r: Root,
}
impl RootHooks {
    fn note(&self, kind: &str, file: &str) {
        let Some(m) = self.m.upgrade() else { return };
        let full = self.r.dir.join(file);
        let size = disk::stat(&full).ok().map(|s| s.s);
        let mut st = lock(&m.st);
        st.hist.activity.push_front(Activity { kind: kind.into(), file: file.into(), key: self.r.key(), root: self.r.name.clone(), full, at: now_ms(), size });
        st.hist.activity.truncate(ACTIVITY_MAX);
        drop(st);
        m.hist.store(true, SeqCst);
        m.changed();
    }
}
impl Hooks for RootHooks {
    fn trash(&self, full: &Path) -> io::Result<()> {
        let Some(m) = self.m.upgrade() else { return Err(io::Error::other("fechando")) };
        m.trash(&self.r.dir, full)
    }
    fn changed(&self) {
        if let Some(m) = self.m.upgrade() {
            m.changed();
        }
    }
    fn sent(&self, rel: &str) {
        self.note("up", rel);
    }
    fn arrived(&self, rel: &str) {
        self.note("down", rel);
    }
    fn conflict(&self, rel: &str) {
        self.note("conflict", rel);
        if let Some(m) = self.m.upgrade() {
            let name = Path::new(rel).file_name().unwrap_or_default().to_string_lossy().into_owned();
            m.notify("Duas pessoas mexeram no mesmo arquivo", &format!("Guardamos as duas versões. A sua ficou como \"{name}\"."));
        }
    }
    fn log(&self, text: &str) {
        if let Some(m) = self.m.upgrade() {
            m.host.log(text);
        }
    }
}
/// Uma ligação só com o Windows, para a pasta toda: acha de quem é o arquivo.
struct Router(Weak<Manager>);
impl Router {
    fn owner(&self, p: &Path) -> Option<Arc<Mounted>> {
        let m = self.0.upgrade()?;
        let k = key_of(&p.to_string_lossy());
        let st = lock(&m.st);
        st.roots.iter().find(|x| under(&k, &key_of(&x.r.dir.to_string_lossy()))).cloned()
    }
}
fn under(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with(MAIN_SEPARATOR))
}
impl Source for Router {
    fn open(&self, full: &Path, ident: &Ident, size: u64, stop: &Stop, beat: &dyn Fn(u64)) -> Res<PathBuf> {
        match self.owner(full) {
            Some(x) => x.sync.source().open(full, ident, size, stop, beat),
            None => oops("Esta pasta não está sincronizando."),
        }
    }
    /// Para fora da pasta do cliente só vai o que tem conteúdo aqui: o atalho de um
    /// arquivo só online não abriria em outro lugar. Excluir pode.
    fn may_move(&self, from: &Path, to: &Path) -> bool {
        let same = match (self.owner(from), self.owner(to)) {
            (Some(a), Some(b)) => Arc::ptr_eq(&a, &b),
            (None, _) => true,
            _ => false,
        };
        same || key_of(&to.to_string_lossy()).contains("$recycle.bin") || !any_away(from)
    }
}
#[cfg(windows)]
fn any_away(p: &Path) -> bool {
    cloud::any_away(p)
}
#[cfg(not(windows))]
fn any_away(_: &Path) -> bool {
    false
}

fn mark_pins(p: &Path, to: cloud::Pin) -> usize {
    let mut bad = usize::from(cloud::pin(p, to).is_err());
    if p.is_dir() {
        for e in fs::read_dir(p).into_iter().flatten().flatten() {
            if e.file_name() != META {
                bad += mark_pins(&e.path(), to);
            }
        }
    }
    bad
}
/// Desinstalação: tira os atalhos do que está só online (sem o app não abririam) e
/// deixa o que já foi baixado como arquivo comum. Nada muda no reWork.
pub fn detach(config: &Path) -> Res<()> {
    let mut last = Ok(());
    for x in parked(config)?.1 {
        if let Err(e) = x.release() {
            last = Err(e);
        }
    }
    last
}
/// Desinstalação com "apagar os arquivos deste computador": ver `SyncRoot::erase`.
/// O app tem que estar fechado. Com `dry`, só conta.
pub fn erase(config: &Path, dry: bool, step: &dyn Fn(u64)) -> Res<Erased> {
    let (c, roots) = parked(config)?;
    let (mut all, mut bad) = (Erased::default(), Ok(()));
    for x in &roots {
        let before = all.files;
        match x.erase(dry, &|n| step(before + n)) {
            Ok(e) => {
                all.files += e.files;
                all.bytes += e.bytes;
                all.kept.extend(e.kept);
            }
            Err(e) => bad = Err(e),
        }
    }
    bad?;
    // O que a pessoa pôs na pasta reWork, fora das pastas que sincronizam: nunca subiu.
    for f in fs::read_dir(&c.home).into_iter().flatten().flatten() {
        if !ignored(&f.file_name().to_string_lossy()) && !c.roots.iter().any(|r| r.dir.starts_with(f.path())) {
            all.kept.push(f.path());
        }
    }
    if !dry {
        detach(config)?;
        for r in c.roots.iter().filter(|_| !c.home.as_os_str().is_empty()) {
            // A pasta do cliente que só guardava uma compartilhada, e a do reWork: só vazias.
            for d in r.dir.ancestors().skip(1).take_while(|d| d.starts_with(&c.home)) {
                let _ = fs::remove_dir(d);
            }
        }
        for f in [config.to_path_buf(), config.with_file_name("historico.json")] {
            match fs::remove_file(f) {
                Err(e) if why(&e) != Why::Missing => return Err(e.into()),
                _ => {}
            }
        }
    }
    Ok(all)
}
/// Onde ficam os arquivos, segundo a configuração.
pub fn home_of(config: &Path) -> Option<PathBuf> {
    let c: Config = serde_json::from_slice(&fs::read(config).ok()?).ok()?;
    (!c.home.as_os_str().is_empty()).then_some(c.home)
}
/// As pastas da configuração, com o app fechado. Sem servidor: daqui nada sobe.
fn parked(config: &Path) -> Res<(Config, Vec<SyncRoot>)> {
    struct Quiet;
    impl Hooks for Quiet {
        fn trash(&self, _: &Path) -> io::Result<()> {
            Err(io::ErrorKind::Unsupported.into())
        }
        fn changed(&self) {}
        fn sent(&self, _: &str) {}
        fn arrived(&self, _: &str) {}
        fn conflict(&self, _: &str) {}
        fn log(&self, _: &str) {}
    }
    let b = match fs::read(config) {
        Err(e) if why(&e) == Why::Missing => return Ok(Default::default()),
        b => b?,
    };
    let c: Config = serde_json::from_slice(&b).map_err(io::Error::from)?;
    let roots = c.roots.iter().map(|r| {
        let mut o = Opts::new(&r.area, &r.dir, "");
        o.cloud = true;
        SyncRoot::new(Api::new("", None, None, ""), o, Arc::new(Quiet))
    }).collect();
    Ok((c, roots))
}

impl Manager {
    pub fn new(o: Setup, host: Arc<dyn Host>) -> Arc<Self> {
        Arc::new_cyclic(|me| Manager {
            me: me.clone(),
            st: Mutex::new(St { home: o.home.clone(), ..Default::default() }),
            host,
            o,
            conn: Mutex::new(None),
            login: 0.into(),
            closed: false.into(),
            changed: false.into(),
            hist: false.into(),
            turn: Mutex::default(),
            file: Mutex::default(),
            clock: Default::default(),
            poller: Default::default(),
        })
    }
    fn api(&self, org: Option<&str>) -> Api {
        let st = lock(&self.st);
        Api::new(&st.server, st.token.as_deref(), org, &self.o.agent)
    }

    /* ── Configuração ── */
    pub fn start(&self) {
        match fs::read(&self.o.config).map(|b| serde_json::from_slice::<Config>(&b)) {
            Ok(Ok(c)) => {
                let token = c.token.as_deref().and_then(|t| self.host.open(t).ok()); // outro usuário do Windows: entra de novo
                {
                    let mut st = lock(&self.st);
                    (st.server, st.paused, st.user) = (c.server, c.paused, c.user);
                    if !c.home.as_os_str().is_empty() {
                        st.home = c.home;
                    }
                    if token.is_some() {
                        if let Some(h) = fs::read(self.history_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
                            st.hist = h;
                        }
                    }
                    st.token = token;
                }
                if !c.roots.is_empty() {
                    self.check_link(&c.roots);
                    self.link();
                }
                for r in c.roots {
                    self.mount(r);
                }
            }
            Ok(Err(e)) => self.host.log(&format!("config: {e}")),
            Err(e) if why(&e) == Why::Missing => {}
            Err(e) => self.host.log(&format!("config: {e}")),
        }
        let me = self.me.clone();
        thread::spawn(move || while me.upgrade().is_some_and(|m| m.tick()) {});
        let me = self.me.clone();
        thread::spawn(move || {
            if let Some(m) = me.upgrade() {
                if lock(&m.st).token.is_some() {
                    if let Err(e) = m.refresh() {
                        m.host.log(&format!("conta: {e}"));
                    }
                }
            }
            while me.upgrade().is_some_and(|m| m.poll_turn()) {}
        });
        self.changed();
    }
    fn save(&self) -> io::Result<()> {
        let _one = lock(&self.file);
        let c = {
            let st = lock(&self.st);
            Config { server: st.server.clone(), home: st.home.clone(), paused: st.paused, roots: st.roots.iter().map(|x| x.r.clone()).collect(), user: st.user.clone(), token: st.token.as_deref().map(|t| self.host.seal(t)).transpose()? }
        };
        if let Some(d) = self.o.config.parent() {
            fs::create_dir_all(d)?;
        }
        disk::write_swap(&self.o.config, &serde_json::to_vec_pretty(&c)?)
    }
    /// Histórico (Atividade e Notificações) sobrevive a reabrir o app.
    fn history_file(&self) -> PathBuf {
        self.o.config.with_file_name("historico.json")
    }
    fn save_history(&self) {
        if self.hist.swap(false, SeqCst) {
            let _one = lock(&self.file);
            let b = serde_json::to_vec(&lock(&self.st).hist).unwrap_or_default();
            if let Err(e) = disk::write_swap(&self.history_file(), &b) {
                self.host.log(&format!("histórico: {e}"));
            }
        }
    }
    pub fn notify(&self, title: &str, body: &str) {
        {
            let mut st = lock(&self.st);
            st.hist.notices.push_front(Notice { title: title.into(), body: body.into(), at: now_ms(), read: false });
            st.hist.notices.truncate(NOTICES_MAX);
        }
        self.hist.store(true, SeqCst);
        self.host.notify(title, body);
        self.changed();
    }
    pub fn clear_notices(&self) {
        lock(&self.st).hist.notices.clear();
        self.hist.store(true, SeqCst);
        self.changed();
    }
    pub fn mark_read(&self) {
        let mut any = false;
        for n in &mut lock(&self.st).hist.notices {
            any |= !n.read;
            n.read = true;
        }
        if any {
            self.hist.store(true, SeqCst);
            self.changed();
        }
    }

    /* ── Busca e endereços ── */
    /// Busca pelo nome no que já está sincronizado, em todas as pastas.
    pub fn search(&self, q: &str, limit: usize) -> Value {
        let flat = |t: &str| t.nfd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase();
        let q = flat(q);
        let words: Vec<&str> = q.split_whitespace().collect();
        let Some(first) = words.first() else { return json!([]) };
        let roots = lock(&self.st).roots.clone();
        let mut out = vec![];
        for x in roots {
            for e in x.sync.entries().iter() {
                let n = flat(e.file.rsplit(MAIN_SEPARATOR).next().unwrap_or(""));
                if words.iter().all(|w| n.contains(w)) {
                    out.push((!n.starts_with(first), e.dir, -e.at, json!({ "key": x.r.key(), "root": x.r.name, "file": e.file, "dir": e.dir, "size": e.size, "at": e.at })));
                }
            }
        }
        out.sort_by_key(|a| (a.0, a.1, a.2));
        Value::Array(out.into_iter().take(limit).map(|x| x.3).collect())
    }
    /// Endereço do item no reWork (web). `None`: ainda não foi enviado.
    pub fn web_url(&self, key: &str, file: &str) -> Option<String> {
        let (x, server) = {
            let st = lock(&self.st);
            (st.root(key)?, st.server.clone())
        };
        let s = format!("{server}/{}", encode(&x.r.org));
        if file.is_empty() || file == "." {
            // A própria pasta sincronizada: a área dela no reWork (cliente, equipe ou compartilhada).
            let id = encode(x.r.area.get(2..).unwrap_or(""));
            return Some(match x.r.area.as_bytes().first() {
                Some(b's') => format!("{s}/files/shared/{id}"),
                Some(b'w') => format!("{s}/files/teams/{id}"),
                Some(b'c') => format!("{s}/files/clients/{id}"),
                _ => format!("{s}/files"),
            });
        }
        let k = key_of(file);
        x.sync.entries().iter().find(|e| key_of(&e.file) == k).map(|e| format!("{s}/files/item/{}", encode(&e.id)))
    }
    pub fn server(&self) -> String {
        lock(&self.st).server.clone()
    }
    pub fn home(&self) -> PathBuf {
        lock(&self.st).home.clone()
    }
    pub fn root_dir(&self, key: &str) -> Option<PathBuf> {
        lock(&self.st).root(key).map(|x| x.r.dir.clone())
    }
    pub fn activity(&self, i: usize) -> Option<Activity> {
        lock(&self.st).hist.activity.get(i).cloned()
    }
    /// Item sincronizado num caminho do computador: chave da pasta e caminho nela.
    pub fn item_at(&self, full: &Path) -> Option<(String, String)> {
        let k = key_of(&full.to_string_lossy());
        lock(&self.st).roots.iter().find_map(|x| {
            under(&k, &key_of(&x.r.dir.to_string_lossy())).then(|| {
                let deep = x.r.dir.components().count();
                (x.r.key(), full.components().skip(deep).collect::<PathBuf>().to_string_lossy().into_owned())
            })
        })
    }

    /* ── Conta ── */
    fn refresh(&self) -> Res<()> {
        let me = self.api(None).json("GET", "/api/files/sync/me", None)?;
        let other = lock(&self.st).user.as_ref().is_some_and(|u| u["id"] != me["user"]["id"]);
        if other {
            self.drop_all(); // outra conta: o que já desceu fica no disco, sem sincronizar
        }
        {
            let mut st = lock(&self.st);
            st.user = Some(me["user"].clone());
            st.orgs = me["orgs"].as_array().cloned().unwrap_or_default();
        }
        self.save()?;
        self.changed();
        let (src, had) = (me["user"]["avatar"].as_str().map(String::from), lock(&self.st).photo_src.clone());
        if src != had {
            // Foto de perfil (rota do servidor só para o app). Fica na memória.
            let photo = src.as_deref().and_then(|s| self.load_photo(s).map_err(|e| self.host.log(&format!("foto: {e}"))).ok());
            let mut st = lock(&self.st);
            st.photo_src = src.filter(|_| photo.is_some());
            st.photo = photo;
            drop(st);
            self.changed();
        }
        Ok(())
    }
    fn load_photo(&self, src: &str) -> Res<String> {
        use base64::Engine;
        if !src.starts_with('/') {
            return oops("endereço de foto inesperado");
        }
        let r = self.api(None).raw("GET", src, &[], None, Some(Duration::from_secs(20)))?;
        let kind = r.content_type().to_string();
        if !matches!(kind.as_str(), "image/png" | "image/jpeg" | "image/webp" | "image/gif") {
            return oops(&format!("tipo {kind}"));
        }
        let mut b = vec![];
        r.into_reader().take(3_000_001).read_to_end(&mut b)?;
        if b.len() > 3_000_000 {
            return oops("grande demais");
        }
        Ok(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
    }
    fn clean_server(raw: &str) -> Res<String> {
        let s = raw.trim();
        let s = if s.contains("://") { s.to_string() } else { format!("https://{s}") };
        let Ok(u) = url::Url::parse(&s) else { return oops("Confira o endereço do reWork.") };
        let host = u.host_str().unwrap_or("");
        if host.is_empty() {
            return oops("Confira o endereço do reWork.");
        }
        if u.scheme() != "https" && !(u.scheme() == "http" && matches!(host, "localhost" | "127.0.0.1")) {
            return oops("O endereço precisa começar com https.");
        }
        Ok(u.origin().ascii_serialization())
    }
    /// Conecta este computador pelo navegador, onde a pessoa já está logada.
    /// Espera a resposta: chame fora da linha da janela.
    pub fn connect(&self, server: &str, open_url: &dyn Fn(&str)) -> Res<Value> {
        let turn = self.login.fetch_add(1, SeqCst) + 1;
        let base = Self::clean_server(server)?;
        lock(&self.st).server = base.clone();
        let api = Api::new(&base, None, None, &self.o.agent);
        let pc = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "Computador".into());
        let q = api.json("POST", "/api/login/qr", Some(&json!({ "app": "desktop", "name": pc })))?;
        let token = q["token"].as_str().unwrap_or("");
        if !(10..=64).contains(&token.len()) || !token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return oops("Este endereço não parece ser do reWork.");
        }
        open_url(&format!("{base}/qr/{token}"));
        loop {
            thread::sleep(Duration::from_secs(2));
            if self.login.load(SeqCst) != turn || self.closed.load(SeqCst) {
                return Ok(json!({ "canceled": true }));
            }
            let r = match api.json("POST", "/api/login/qr/poll", Some(&json!({ "token": token, "pollKey": q["pollKey"] }))) {
                Ok(r) => r,
                Err(e) if e.code() == "offline" => continue,
                Err(e) if e.status() == 410 => return oops("O pedido expirou. Tente de novo."),
                Err(e) => return Err(e),
            };
            if self.login.load(SeqCst) != turn {
                return Ok(json!({ "canceled": true }));
            }
            if r["status"] == "denied" {
                return oops("O acesso foi recusado.");
            }
            if let Some(t) = r["twoFactor"]["ticket"].as_str() {
                lock(&self.st).ticket = Some((api, t.into()));
                return Ok(json!({ "twoFactor": true }));
            }
            if let Some(t) = r["token"].as_str() {
                self.signed_in(t)?;
                return Ok(json!({ "ok": true }));
            }
        }
    }
    pub fn code(&self, code: &str, recovery: bool) -> Res<Value> {
        let Some((api, ticket)) = lock(&self.st).ticket.clone() else { return oops("O pedido expirou. Tente de novo.") };
        let r = api.json("POST", "/api/login/2fa", Some(&json!({ "ticket": ticket, "code": code.trim(), "recovery": recovery })))?;
        let Some(t) = r["token"].as_str() else { return oops("Resposta inesperada do servidor.") };
        self.signed_in(t)?;
        Ok(json!({ "ok": true }))
    }
    pub fn cancel_connect(&self) {
        self.login.fetch_add(1, SeqCst);
        lock(&self.st).ticket = None;
    }
    pub fn signed_in(&self, token: &str) -> Res<()> {
        let old: Vec<Root> = {
            let mut st = lock(&self.st);
            (st.ticket, st.token, st.offline) = (None, Some(token.into()), false);
            st.roots.iter().map(|x| x.r.clone()).collect()
        };
        self.refresh()?;
        // As pastas de antes voltam com a chave nova (se a conta for a mesma).
        for r in old {
            if let Some(x) = self.root(&r.key()) {
                self.unmount(&x);
                self.mount(r);
            }
        }
        Ok(())
    }
    pub fn sign_out(&self) -> Res<()> {
        let _turn = lock(&self.turn);
        let api = self.api(None);
        self.drop_all();
        {
            let mut st = lock(&self.st);
            (st.token, st.user, st.photo, st.photo_src) = (None, None, None, None);
            (st.orgs, st.hist) = (vec![], History::default());
        }
        self.hist.store(true, SeqCst);
        self.save()?;
        self.changed();
        let _ = api.json("POST", "/api/logout", Some(&json!({})));
        Ok(())
    }
    fn expired(&self) {
        if lock(&self.st).token.take().is_none() {
            return;
        }
        if let Err(e) = self.save() {
            self.host.log(&format!("config: {e}"));
        }
        self.notify("Este computador foi desconectado", "Entre de novo para voltar a sincronizar.");
    }

    /* ── Escolha das pastas ── */
    pub fn choices(&self) -> Res<Value> {
        let orgs = lock(&self.st).orgs.clone();
        let mut out = vec![];
        for mut o in orgs {
            let org = o["id"].as_str().unwrap_or("").to_string();
            let mut roots = self.api(Some(&org)).json("GET", "/api/files/sync/roots", None)?["roots"].take();
            for r in roots.as_array_mut().into_iter().flatten() {
                let on = self.root(&format!("{org} {}", r["area"].as_str().unwrap_or(""))).is_some();
                r["on"] = on.into();
            }
            o["roots"] = roots;
            out.push(o);
        }
        Ok(Value::Array(out))
    }
    pub fn folders(&self, org: &str, area: &str) -> Res<Value> {
        let v = self.api(Some(org)).json("GET", &format!("/api/files/folders?area={}", encode(area)), None)?;
        let list = v["folders"].as_array().into_iter().flatten().filter(|f| f["parentId"].as_str().is_none_or(str::is_empty)).map(|f| {
            let area = format!("s:{}", f["id"].as_str().unwrap_or(""));
            json!({ "on": self.root(&format!("{org} {area}")).is_some(), "area": area, "name": f["name"] })
        });
        Ok(Value::Array(list.collect()))
    }
    /// O que sair da lista para de sincronizar; `trash` manda a cópia local para a Lixeira.
    pub fn choose(&self, picks: Vec<Pick>, trash: bool) -> Res<Vec<String>> {
        let _turn = lock(&self.turn);
        let key = |p: &Pick| format!("{} {}", p.org, p.area);
        let want: HashSet<String> = picks.iter().map(key).collect();
        let mut kept = vec![];
        let roots = lock(&self.st).roots.clone(); // solta a trava antes do laço
        for x in roots {
            if want.contains(&x.r.key()) {
                continue;
            }
            let safe = trash && self.safe_to_trash(&x);
            self.unmount(&x);
            // O que está só online não teria mais quem abrisse: sai daqui e continua no reWork.
            self.release(&x);
            if trash && (!safe || (x.r.dir.exists() && self.trash(&x.r.dir, &x.r.dir).is_err())) {
                kept.push(x.r.name.clone());
            }
        }
        fs::create_dir_all(self.home())?;
        self.link();
        for p in picks {
            if self.root(&key(&p)).is_some() {
                continue;
            }
            let dir = self.place(&p);
            fs::create_dir_all(&dir)?;
            let name = p.parent.as_ref().map_or_else(|| p.name.clone(), |c| format!("{} / {}", c.name, p.name));
            self.mount_new(Root { org: p.org, area: p.area, name, parent: p.parent.map(|c| c.area), dir }, true);
        }
        self.save()?;
        self.changed();
        Ok(kept)
    }
    /// Pasta que já foi deste mesmo cliente é reaproveitada; a de outro, não.
    fn place(&self, p: &Pick) -> PathBuf {
        let (roots, home) = {
            let st = lock(&self.st);
            (st.roots.iter().map(|x| x.r.clone()).collect::<Vec<_>>(), st.home.clone())
        };
        let same = |a: &Path, b: &Path| key_of(&a.to_string_lossy()) == key_of(&b.to_string_lossy());
        let owner = |d: &Path| -> Option<String> { serde_json::from_slice::<Value>(&fs::read(d.join(META).join("pasta.json")).ok()?).ok()?["area"].as_str().map(Into::into) };
        let free = |d: PathBuf, taken: &dyn Fn(&Path) -> bool| {
            let name = d.file_name().unwrap_or_default().to_string_lossy().into_owned();
            (1..).map(|i| if i == 1 { d.clone() } else { d.with_file_name(with_suffix(&name, &format!(" ({i})"))) }).find(|x| !taken(x)).unwrap()
        };
        // Pasta de cliente que guarda só algumas pastas dele.
        let holds = |d: &Path, area: &str| roots.iter().any(|x| x.parent.as_deref().is_some_and(|q| q != area) && x.dir.parent().is_some_and(|u| same(u, d)));
        let base = match &p.parent {
            None => home,
            // Dentro da pasta do cliente, como no reWork.
            Some(c) => match roots.iter().find(|x| x.org == p.org && x.parent.as_deref() == Some(&c.area)) {
                Some(b) => b.dir.parent().unwrap_or(&home).to_path_buf(),
                None => free(home.join(local_name(&c.name)), &|d| roots.iter().any(|x| same(&x.dir, d)) || holds(d, &c.area)),
            },
        };
        free(base.join(local_name(&p.name)), &|d| roots.iter().any(|x| same(&x.dir, d)) || owner(d).is_some_and(|o| o != p.area) || (p.parent.is_none() && holds(d, &p.area)))
    }
    fn safe_to_trash(&self, x: &Arc<Mounted>) -> bool {
        if !x.r.dir.exists() || lock(&self.st).token.is_none() {
            return false;
        }
        x.sync.touch();
        x.sync.sync(&x.stop) == Status::Ok && x.sync.snapshot().issues.is_empty() && x.sync.wait_ms().is_none()
    }
    fn trash(&self, root: &Path, full: &Path) -> io::Result<()> {
        let Err(e) = self.host.trash(full) else { return Ok(()) };
        // Disco sem Lixeira (pendrive, rede): guarda na pasta de controle em vez de apagar.
        if why(&e) == Why::Locked || !full.exists() || root == full {
            return Err(e);
        }
        let bin = root.join(META).join("removidos");
        fs::create_dir_all(&bin)?;
        fs::rename(full, bin.join(format!("{} {}", now_ms(), full.file_name().unwrap_or_default().to_string_lossy())))
    }
    pub fn set_home(&self, dir: &Path) -> Res<()> {
        let mut st = lock(&self.st);
        if !st.roots.is_empty() {
            return oops("Para trocar de lugar, primeiro desmarque as pastas.");
        }
        // Nunca dentro de uma pasta que já sincroniza, desta ou de outra versão do app.
        if dir.ancestors().any(|d| d.join(META).exists()) {
            return oops("Esta pasta já é sincronizada pelo reWork. Escolha outro lugar.");
        }
        let name = self.o.home.file_name().unwrap_or_default().to_owned();
        st.home = if dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case(&name)) { dir.into() } else { dir.join(name) };
        drop(st);
        self.save()?;
        self.changed();
        Ok(())
    }
    /// "Tornar disponível offline" e "Somente online", num arquivo, numa pasta ou em
    /// tudo. Só deixa o pedido marcado; a rodada baixa ou libera. Falso: não é daqui.
    pub fn set_offline(&self, full: &Path, on: bool) -> bool {
        let k = key_of(&full.to_string_lossy());
        let roots = lock(&self.st).roots.clone();
        let mut any = false;
        for x in roots {
            let dir = key_of(&x.r.dir.to_string_lossy());
            let from = if under(&k, &dir) { full } else if under(&dir, &k) { &x.r.dir } else { continue };
            any = true;
            let bad = mark_pins(from, if on { cloud::Pin::Offline } else { cloud::Pin::Online });
            if bad > 0 {
                self.host.log(&format!("offline {on}: {bad} itens sem marcar em {}", from.display()));
            }
            if !on && from == x.r.dir {
                let _ = cloud::pin(from, cloud::Pin::Auto);
            }
            self.soon(&x, Duration::ZERO);
        }
        any
    }
    pub fn repair(&self, key: &str) -> Res<()> {
        let Some(x) = self.root(key) else { return Ok(()) };
        fs::create_dir_all(&x.r.dir)?;
        x.sync.reset()?;
        *lock(&x.watcher) = None;
        self.soon(&x, Duration::ZERO);
        Ok(())
    }
    pub fn forget(&self, key: &str) -> Res<()> {
        let _turn = lock(&self.turn);
        if let Some(x) = self.root(key) {
            self.unmount(&x);
            self.release(&x);
        }
        self.save()?;
        self.changed();
        Ok(())
    }
    pub fn answer_hold(&self, key: &str, delete: bool) {
        if let Some(x) = self.root(key) {
            self.host.log(&format!("exclusão em massa, {}: a pessoa escolheu {}", x.r.name, if delete { "excluir no reWork" } else { "trazer de volta" }));
            x.sync.answer_hold(delete);
            lock(&x.t).held = false;
            self.soon(&x, Duration::ZERO);
        }
    }
    pub fn pause(&self, on: bool) -> Res<()> {
        let roots = {
            let mut st = lock(&self.st);
            st.paused = on;
            st.roots.clone()
        };
        for x in roots {
            if on {
                x.stop.stop();
            } else {
                x.stop.clear();
                self.soon(&x, Duration::ZERO);
            }
        }
        self.save()?;
        self.changed();
        Ok(())
    }

    /* ── Agenda ── */
    fn root(&self, key: &str) -> Option<Arc<Mounted>> {
        lock(&self.st).root(key)
    }
    /// Liga a pasta aos arquivos sob demanda (uma vez por endereço).
    fn link(&self) {
        let home = self.home();
        let mut c = lock(&self.conn);
        if c.as_ref().is_some_and(|(h, _)| *h == home) {
            return;
        }
        *c = None;
        let live = self.link_now(&home).unwrap_or_else(|e| {
            self.host.log(&format!("sob demanda: {e}"));
            None
        });
        *c = Some((home, live));
    }
    /// Antes de registrar de novo: ver `forget_missing`.
    #[cfg(windows)]
    fn check_link(&self, roots: &[Root]) {
        if cloud::registered(&self.home()) {
            return;
        }
        for r in roots.iter().filter(|r| r.dir.join(META).join("state.json").exists()) {
            let s = SyncRoot::new(self.api(None), Opts::new(&r.area, &r.dir, ""), Arc::new(RootHooks { m: self.me.clone(), r: r.clone() }));
            if let Err(e) = s.forget_missing() {
                self.host.log(&format!("registro {}: {e}", r.dir.display()));
            }
        }
    }
    #[cfg(not(windows))]
    fn check_link(&self, _: &[Root]) {}
    #[cfg(windows)]
    fn link_now(&self, home: &Path) -> io::Result<Option<LiveConn>> {
        fs::create_dir_all(home)?;
        if !self.host.on_demand(home)? {
            return Ok(None);
        }
        cloud::connect(home, Arc::new(Router(self.me.clone()))).map(Some)
    }
    #[cfg(not(windows))]
    fn link_now(&self, _: &Path) -> io::Result<Option<LiveConn>> {
        Ok(None)
    }
    fn is_cloud(&self) -> bool {
        lock(&self.conn).as_ref().is_some_and(|c| c.1.is_some())
    }
    fn mount(&self, r: Root) -> Arc<Mounted> {
        self.mount_new(r, false)
    }
    fn mount_new(&self, r: Root, fresh: bool) -> Arc<Mounted> {
        let who = lock(&self.st).user.as_ref().and_then(|u| u["name"].as_str().map(String::from)).unwrap_or_default();
        let mut o = Opts::new(&r.area, &r.dir, &who);
        o.settle_ms = self.o.settle_ms;
        o.cloud = self.is_cloud();
        let sync = SyncRoot::new(self.api(Some(&r.org)), o, Arc::new(RootHooks { m: self.me.clone(), r: r.clone() }));
        if fresh {
            if let Err(e) = sync.prepare() {
                self.host.log(&format!("{}: {e}", r.dir.display()));
            }
        }
        let x = Arc::new(Mounted { r, sync, stop: Stop::default(), gone: false.into(), t: Mutex::default(), watcher: Mutex::new(None) });
        let mut st = lock(&self.st);
        if st.paused {
            x.stop.stop();
        }
        st.roots.push(x.clone());
        drop(st);
        self.soon(&x, Duration::ZERO);
        x
    }
    fn unmount(&self, x: &Arc<Mounted>) {
        x.gone.store(true, SeqCst);
        x.stop.stop();
        *lock(&x.watcher) = None;
        lock(&self.st).roots.retain(|y| !Arc::ptr_eq(x, y));
    }
    fn release(&self, x: &Mounted) {
        if let Err(e) = x.sync.release() {
            self.host.log(&format!("soltar {}: {e}", x.r.dir.display()));
        }
    }
    fn drop_all(&self) {
        let roots = lock(&self.st).roots.clone(); // solta a trava antes do laço
        for x in roots {
            self.unmount(&x);
            self.release(&x);
        }
    }
    fn watch(&self, x: &Arc<Mounted>) {
        let (m, me, dir) = (self.me.clone(), Arc::downgrade(x), x.r.dir.clone());
        let w = notify::recommended_watcher(move |ev: notify::Result<notify::Event>| {
            let (Some(m), Some(x)) = (m.upgrade(), me.upgrade()) else { return };
            let Ok(ev) = ev else {
                *lock(&x.watcher) = None; // a próxima rodada liga de novo
                return m.soon(&x, DEBOUNCE);
            };
            let ours = |p: &PathBuf| p.strip_prefix(&dir).is_ok_and(|r| r.components().next().is_some_and(|c| c.as_os_str() == META) || r.file_name().is_some_and(|n| ignored(&n.to_string_lossy())));
            if ev.paths.is_empty() || !ev.paths.iter().all(ours) {
                m.soon(&x, DEBOUNCE);
            }
        })
        .and_then(|mut w| w.watch(&x.r.dir, RecursiveMode::Recursive).map(|_| w));
        if let Ok(w) = w {
            *lock(&x.watcher) = Some(w); // a pasta sumiu: a próxima rodada mostra
        }
    }
    fn soon(&self, x: &Mounted, wait: Duration) {
        if x.gone.load(SeqCst) {
            return;
        }
        let mut t = lock(&x.t);
        // Pasta enorme: a espera cresce com o tempo que a última leitura levou.
        let wait = if wait.is_zero() { wait } else { wait.max((t.took * 3).min(Duration::from_secs(60))) };
        let at = Instant::now() + wait;
        if t.due.is_none_or(|d| d > at) {
            t.due = Some(at);
        }
        drop(t);
        self.ring(&self.clock);
    }
    fn ring(&self, bell: &(Mutex<bool>, Condvar)) {
        *lock(&bell.0) = true;
        bell.1.notify_all();
    }
    fn wait_bell(bell: &(Mutex<bool>, Condvar), max: Duration) {
        let g = lock(&bell.0);
        let mut g = if *g { g } else { bell.1.wait_timeout(g, max).unwrap_or_else(|e| e.into_inner()).0 };
        *g = false;
    }
    /// Uma volta do relógio: começa o que está na hora, avisa a tela, grava o histórico.
    fn tick(&self) -> bool {
        if self.closed.load(SeqCst) {
            return false;
        }
        let (roots, able) = {
            let st = lock(&self.st);
            (st.roots.clone(), !st.paused && st.token.is_some())
        };
        let now = Instant::now();
        let mut free = SLOTS.saturating_sub(roots.iter().filter(|x| lock(&x.t).running).count());
        let mut next = Duration::from_secs(5);
        for x in roots.iter().filter(|_| able) {
            let mut t = lock(&x.t);
            let Some(due) = t.due else { continue };
            if due > now {
                next = next.min(due - now);
            } else if t.running {
                t.more = true;
                t.due = None;
            } else if free > 0 {
                free -= 1;
                t.due = None;
                t.running = true;
                let (me, x) = (self.me.clone(), x.clone());
                thread::spawn(move || {
                    if let Some(m) = me.upgrade() {
                        m.run(&x);
                    }
                });
            } // sem vaga: quem terminar toca o sino
        }
        if self.changed.swap(false, SeqCst) {
            self.host.state(self.state());
            next = Duration::from_millis(200);
        }
        self.save_history();
        if next == Duration::from_millis(200) {
            thread::sleep(next); // no máximo 5 desenhos por segundo
        } else {
            Self::wait_bell(&self.clock, next);
        }
        true
    }
    fn run(&self, x: &Arc<Mounted>) {
        let t0 = Instant::now();
        if lock(&x.watcher).is_none() {
            self.watch(x);
        }
        let s = x.sync.sync(&x.stop);
        let more = {
            let mut t = lock(&x.t);
            t.running = false;
            t.full = Some(Instant::now());
            if s == Status::Ok {
                t.took = t0.elapsed();
            }
            std::mem::take(&mut t.more)
        };
        self.ring(&self.clock);
        if x.gone.load(SeqCst) || lock(&self.st).paused {
            return;
        }
        if s == Status::SignedOut {
            self.expired();
        }
        lock(&self.st).offline = s == Status::Offline;
        let held = std::mem::replace(&mut lock(&x.t).held, s == Status::Hold);
        if s == Status::Hold && !held {
            let n = x.sync.snapshot().hold.map_or(0, |h| h.count);
            self.notify("Muitos arquivos foram excluídos", &format!("{n} arquivos saíram de \"{}\". Abra o reWork para confirmar.", x.r.name));
        }
        if s == Status::Ok {
            lock(&self.st).hist.ok_at = now_ms();
            self.hist.store(true, SeqCst);
        }
        let wait = match s {
            Status::Offline | Status::Error => Some(Duration::from_secs(30)),
            _ if more => Some(DEBOUNCE),
            _ => x.sync.wait_ms().map(Duration::from_millis),
        };
        if let Some(w) = wait {
            self.soon(x, w);
        }
        self.changed();
    }
    /// O computador voltou da suspensão, por exemplo.
    pub fn wake(&self) {
        self.ring(&self.poller);
    }
    fn poll_turn(&self) -> bool {
        if self.closed.load(SeqCst) {
            return false;
        }
        if let Err(e) = self.poll() {
            self.host.log(&format!("consulta: {e}"));
        }
        Self::wait_bell(&self.poller, self.o.poll);
        true
    }
    fn poll(&self) -> Res<()> {
        let (roots, able, no_orgs) = {
            let st = lock(&self.st);
            (st.roots.clone(), !st.paused && st.token.is_some(), st.orgs.is_empty())
        };
        if !able {
            return Ok(());
        }
        if no_orgs {
            let _ = self.refresh(); // abriu sem conexão: a conta vem quando der
        }
        let mut orgs: HashMap<String, Vec<Arc<Mounted>>> = HashMap::new();
        for x in roots {
            orgs.entry(x.r.org.clone()).or_default().push(x);
        }
        for (org, list) in orgs {
            let areas: Vec<&str> = list.iter().map(|x| x.r.area.as_str()).collect();
            let revs = match self.api(Some(&org)).json("GET", &format!("/api/files/sync/revs?areas={}", encode(&areas.join(","))), None) {
                Ok(v) => v["revs"].clone(),
                Err(e) if e.status() == 401 => {
                    self.expired();
                    return Ok(());
                }
                Err(e) if e.code() == "offline" => {
                    lock(&self.st).offline = true;
                    self.changed();
                    return Ok(());
                }
                Err(_) => {
                    // O módulo foi desligado, por exemplo: a rodada mostra o motivo.
                    for x in list {
                        x.sync.touch();
                        self.soon(&x, Duration::ZERO);
                    }
                    continue;
                }
            };
            let back = std::mem::take(&mut lock(&self.st).offline);
            for x in list {
                let (now, s) = (&revs[&x.r.area], x.sync.snapshot());
                let news = now.is_null() || now["rev"].as_i64() != s.rev || now["role"].as_str() != s.role.as_deref();
                if news {
                    x.sync.touch();
                }
                let old = lock(&x.t).full.is_none_or(|f| f.elapsed() > FULL);
                if (news || back || old) && (!now.is_null() || s.status != Status::Gone) {
                    self.soon(&x, Duration::ZERO);
                }
            }
        }
        self.find_loose();
        self.changed();
        Ok(())
    }
    /// O que a pessoa põe fora das pastas dos clientes não sobe. Ela precisa saber.
    fn find_loose(&self) {
        let (home, ours) = {
            let st = lock(&self.st);
            (st.home.clone(), st.roots.iter().map(|x| key_of(&x.r.dir.to_string_lossy())).collect::<Vec<_>>())
        };
        let (mut out, mut todo) = (vec![], if ours.is_empty() { vec![] } else { vec![home.clone()] });
        while let Some(dir) = todo.pop() {
            for e in fs::read_dir(&dir).into_iter().flatten().flatten() {
                let (full, name) = (e.path(), e.file_name().to_string_lossy().into_owned());
                let k = key_of(&full.to_string_lossy());
                if ignored(&name) || ours.contains(&k) {
                    continue;
                }
                let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
                if is_dir && ours.iter().any(|o| under(o, &k)) {
                    todo.push(full);
                } else if !(is_dir && full.join(META).exists()) && !disk::stat(&full).is_ok_and(|s| s.hidden) {
                    out.push(full.strip_prefix(&home).unwrap_or(&full).to_string_lossy().into_owned());
                }
            }
        }
        out.truncate(20);
        lock(&self.st).loose = out;
    }
    pub fn close(&self) {
        if self.closed.swap(true, SeqCst) {
            return;
        }
        for x in &lock(&self.st).roots {
            x.gone.store(true, SeqCst);
            x.stop.stop();
        }
        self.save_history();
        *lock(&self.conn) = None;
        self.ring(&self.clock);
        self.ring(&self.poller);
    }

    /* ── O que a tela mostra ── */
    pub fn changed(&self) {
        if !self.changed.swap(true, SeqCst) {
            self.ring(&self.clock);
        }
    }
    pub fn state(&self) -> Value {
        let cloud = self.is_cloud();
        let st = lock(&self.st);
        let snaps: Vec<_> = st.roots.iter().map(|x| (x, x.sync.snapshot())).collect();
        let any = |s: &[Status]| snaps.iter().any(|x| s.contains(&x.1.status));
        let issues: usize = snaps.iter().map(|x| x.1.issues.len()).sum();
        let moving = snaps.iter().any(|(_, s)| !s.active.is_empty() || s.left.is_some_and(|l| l.files > 0));
        let phase = if st.token.is_none() {
            "signedout"
        } else if st.paused {
            "paused"
        } else if st.offline {
            "offline"
        } else if snaps.is_empty() {
            "empty"
        } else if any(&[Status::Missing, Status::Hold, Status::Gone]) {
            "attention"
        } else if moving || (any(&[Status::Syncing]) && snaps.iter().any(|x| x.1.files == 0)) {
            "syncing"
        } else if any(&[Status::Error]) || issues > 0 || !st.loose.is_empty() {
            "attention"
        } else {
            "ok"
        };
        let files: usize = snaps.iter().map(|(_, s)| s.left.map_or(0, |l| l.files + s.active.len())).sum();
        let bytes: u64 = snaps.iter().filter_map(|(_, s)| s.left).map(|l| l.bytes).sum();
        let roots: Vec<Value> = snaps.iter().map(|(x, s)| {
            let mut v = json!(s);
            (v["key"], v["org"], v["name"], v["dir"]) = (x.r.key().into(), x.r.org.clone().into(), x.r.name.clone().into(), json!(x.r.dir));
            v
        }).collect();
        let activity: Vec<Value> = st.hist.activity.iter().enumerate().map(|(i, a)| json!({ "kind": a.kind, "file": a.file, "key": a.key, "root": a.root, "at": a.at, "size": a.size, "i": i })).collect();
        json!({
            "phase": phase, "server": st.server, "home": st.home, "user": st.user, "photo": st.photo, "orgs": st.orgs, "roots": roots, "issues": issues, "loose": st.loose, "onDemand": cloud,
            "activity": activity, "notices": st.hist.notices, "unread": st.hist.notices.iter().filter(|n| !n.read).count(), "okAt": st.hist.ok_at, "left": { "files": files, "bytes": bytes }
        })
    }
}
