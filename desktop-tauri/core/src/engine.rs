//! Motor de sincronização de UMA pasta (um cliente, equipe ou pasta
//! compartilhada). Não conhece a janela: recebe a API, a pasta e os ganchos.
//! Mesmas decisões de desktop/lib/engine.js, e passa nos mesmos testes.
//!
//! Cada rodada compara três retratos:
//!   base    como estava na última vez em que os dois lados eram iguais
//!   local   o que há no computador agora
//!   remoto  o que há no reWork agora
//! O que difere da base mudou; quem mudou sozinho vence; se os dois mudaram o
//! conteúdo, ficam os dois. Uma rodada pode cair em qualquer ponto: a próxima
//! compara de novo e continua, sem precisar de um diário do que faltava.
//!
//! Regras que protegem os arquivos:
//! - Pasta que sumiu inteira, disco desconectado ou erro de leitura nunca são
//!   lidos como "a pessoa excluiu".
//! - Nada do computador é apagado de vez: vai para a Lixeira.
//! - Excluir no servidor só vale se lá ainda estiver o que a pessoa tinha.
//! - Muitas exclusões de uma vez esperam a pessoa confirmar.
//! - Um download só entra no lugar depois de conferido byte a byte.
use crate::api::{hash_file, sha256, Api, Error, Res, Send as Outgoing, Stop};
use crate::cloud::{self, Ident, Pin, Source};
use crate::disk::{self, now_ms, retry, stat, why, Stat, Why};
use crate::names::{conflict_name, ignored, key_of, len16, nfc, ok_on_server, ok_on_windows, with_suffix, NAME_MAX};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard};

pub const META: &str = ".rework";
const FREE_MIN: u64 = 1 << 30; // deixa 1 GB livre no disco
const BUSY: &str = "Aberto em outro programa. Sincroniza quando ele for fechado.";
const NO_ROOM: &str = "Falta espaço neste computador para baixar.";
const TOP: usize = 0;

/// Um pânico com a trava na mão não pode travar o app inteiro.
fn lock<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub trait Hooks: Send + Sync {
    fn trash(&self, full: &Path) -> io::Result<()>;
    fn changed(&self) {}
    fn sent(&self, _rel: &str) {}
    fn arrived(&self, _rel: &str) {}
    fn conflict(&self, _rel: &str) {}
    fn log(&self, _text: &str) {}
}
pub struct Opts {
    pub area: String,
    pub dir: PathBuf,
    pub who: String,
    pub transfers: usize,
    /// Arquivo mexido há menos que isso ainda pode estar sendo gravado.
    pub settle_ms: i64,
    pub hold_min: usize,
    /// Só para os testes: desliga o freio de exclusões.
    pub no_hold: bool,
    /// Sob demanda: o arquivo aparece na pasta, e o conteúdo só desce ao abrir.
    /// Só com a pasta registrada e ligada (cloud.rs).
    pub cloud: bool,
}
impl Opts {
    pub fn new(area: &str, dir: &Path, who: &str) -> Self {
        Opts { area: area.into(), dir: dir.into(), who: who.into(), transfers: 3, settle_ms: 2000, hold_min: 50, no_hold: false, cloud: false }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Base {
    p: Option<String>,
    n: String,
    k: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    h: Option<String>,
    #[serde(default)]
    s: u64,
    #[serde(default)]
    m: i64,
    #[serde(default)]
    i: String,
}
impl Base {
    fn dir(&self) -> bool {
        self.k == "d"
    }
    fn is(&self, st: &Stat) -> bool {
        self.s == st.s && self.m == st.m && self.i == st.i
    }
    fn put(&mut self, st: &Stat) {
        (self.s, self.m, self.i) = (st.s, st.m, st.i.clone());
    }
}
#[derive(Serialize, Deserialize)]
struct Saved {
    v: u32,
    area: String,
    base: HashMap<String, Base>,
    #[serde(default)]
    uploads: HashMap<String, String>,
}
#[derive(Clone, Debug)]
struct Remote {
    id: String,
    p: Option<String>,
    n: String,
    dir: bool,
    h: Option<String>,
    s: u64,
    at: Option<i64>,
}
impl Remote {
    fn hash(&self) -> &str {
        self.h.as_deref().unwrap_or("")
    }
}
#[derive(Default)]
struct Node {
    id: Option<String>,
    parent: Option<usize>,
    name: String,
    dir: bool,
    kids: BTreeMap<String, usize>,
    /// Nomes ocupados aqui dentro por itens ocultos, que não sincronizam.
    hid: HashSet<String>,
    st: Stat,
    h: Option<String>,
    /// Sob demanda: a identidade guardada no disco pode estar velha.
    heal: bool,
}
#[derive(Clone)]
struct Down {
    r: Remote,
    /// Já existe aqui (conteúdo novo) ou entra dentro de `parent`.
    node: Option<usize>,
    parent: usize,
}
enum Job {
    Up(usize),
    Down(Down),
    /// Disponível offline: traz o conteúdo do que está só online.
    Keep(usize),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    #[default]
    Idle,
    Syncing,
    Ok,
    Hold,
    Missing,
    Gone,
    Error,
    Offline,
    SignedOut,
}
#[derive(Clone, Debug, Serialize)]
pub struct Issue {
    pub file: String,
    pub text: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct Active {
    pub file: String,
    pub dir: &'static str,
    pub done: u64,
    pub size: u64,
}
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Left {
    pub files: usize,
    pub bytes: u64,
}
#[derive(Clone, Copy, Debug, Serialize)]
pub struct HoldCount {
    pub count: usize,
}
/// O que a tela mostra. Dá para ler no meio de uma rodada.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Snapshot {
    pub area: String,
    pub status: Status,
    pub role: Option<String>,
    pub rev: Option<i64>,
    pub files: usize,
    pub hold: Option<HoldCount>,
    pub left: Option<Left>,
    pub issues: Vec<Issue>,
    pub active: Vec<Active>,
    pub error: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Entry {
    pub id: String,
    pub file: String,
    pub dir: bool,
    pub size: u64,
    pub at: i64,
}

struct Hold {
    ids: Vec<String>,
}

pub struct SyncRoot {
    feed: Arc<Feed>,
    eng: Mutex<Eng>,
    ctl: Arc<Ctl>,
}
/// O que se mexe de fora enquanto uma rodada anda.
struct Ctl {
    live: Mutex<Snapshot>,
    again: AtomicBool,
    stale: AtomicBool,
    wait: AtomicU64,
    answer: Mutex<Option<bool>>,
    fail_read: AtomicBool,
    /// Um conteúdo pedido não era mais o do servidor: confere todas as identidades.
    suspect: AtomicBool,
    list: Mutex<Arc<Vec<Entry>>>,
    hooks: Arc<dyn Hooks>,
}
impl Ctl {
    fn live(&self, f: impl FnOnce(&mut Snapshot)) {
        f(&mut lock(&self.live));
        self.hooks.changed();
    }
}

impl SyncRoot {
    pub fn new(api: Api, o: Opts, hooks: Arc<dyn Hooks>) -> Self {
        let ctl = Arc::new(Ctl {
            live: Mutex::new(Snapshot { area: o.area.clone(), ..Default::default() }),
            again: false.into(),
            stale: false.into(),
            wait: 0.into(),
            answer: Mutex::new(None),
            fail_read: false.into(),
            suspect: false.into(),
            list: Mutex::default(),
            hooks,
        });
        let meta = o.dir.join(META);
        let feed = Arc::new(Feed { api: api.clone(), dir: o.dir.clone(), meta: meta.clone(), ctl: ctl.clone(), busy: Mutex::default(), errs: Mutex::default() });
        let eng = Eng {
            feed: feed.clone(), keeps: vec![], api, meta, ctl: ctl.clone(), o, base: HashMap::new(), uploads: HashMap::new(), hashes: HashMap::new(), hold: None, allowed: false, role: String::new(), remote: None, loaded: false, dirty: false, saved_at: 0, did: 0,
            stop: Stop::default(), nodes: vec![], l: HashMap::new(), r: HashMap::new(), order: vec![], downs: vec![], ups: vec![], coming: HashSet::new(),
        };
        SyncRoot { eng: Mutex::new(eng), ctl, feed }
    }
    /// Quem entrega os conteúdos desta pasta quando o Windows pede.
    pub fn source(&self) -> Arc<dyn Source> {
        self.feed.clone()
    }
    /// Avisado pelo número de revisão que algo mudou lá.
    pub fn touch(&self) {
        self.ctl.stale.store(true, SeqCst);
    }
    /// Mais uma volta na rodada que está andando.
    pub fn again(&self) {
        self.ctl.again.store(true, SeqCst);
    }
    pub fn snapshot(&self) -> Snapshot {
        lock(&self.ctl.live).clone()
    }
    /// Quando vale tentar de novo, se ficou algo esperando.
    pub fn wait_ms(&self) -> Option<u64> {
        Some(self.ctl.wait.load(SeqCst)).filter(|&w| w > 0)
    }
    /// Resposta da pessoa às exclusões em massa. Vale a partir da próxima rodada.
    pub fn answer_hold(&self, delete: bool) {
        if lock(&self.ctl.live).hold.is_none() {
            return;
        }
        *lock(&self.ctl.answer) = Some(delete);
        self.ctl.live(|l| l.hold = None);
    }
    /// Primeira vez nesta pasta: cria e marca. Depois, a marca prova que é ela mesma.
    pub fn prepare(&self) -> io::Result<()> {
        lock(&self.eng).prepare()
    }
    /// A pasta sumiu e a pessoa pediu para baixar de novo.
    pub fn reset(&self) -> io::Result<()> {
        let mut e = lock(&self.eng);
        e.base.clear();
        e.uploads.clear();
        e.hold = None;
        e.remote = None;
        e.loaded = true;
        e.prepare()?;
        e.save(true)
    }
    /// O que já está igual nos dois lados: busca e link para a web.
    /// Não espera a rodada: é o retrato da última gravação.
    pub fn entries(&self) -> Arc<Vec<Entry>> {
        lock(&self.ctl.list).clone()
    }
    /// O registro da pasta sumiu com o app fechado, e o Windows apaga junto o que está
    /// só online. O que falta aqui não é exclusão da pessoa: volta do reWork.
    pub fn forget_missing(&self) -> Res<()> {
        let mut e = lock(&self.eng);
        if !e.loaded {
            e.load()?;
        }
        for x in e.entries() {
            if stat(&e.o.dir.join(&x.file)).is_err_and(|e| why(&e) == Why::Missing) {
                e.base.remove(&x.id);
            }
        }
        Ok(e.save(true)?)
    }
    /// A pasta parou de sincronizar: o que tem conteúdo vira arquivo comum, e o que
    /// está só online sai (não teria quem abrisse; continua no reWork).
    pub fn release(&self) -> Res<()> {
        let mut e = lock(&self.eng);
        if !e.o.cloud || !e.o.dir.exists() {
            return Ok(());
        }
        let mut gone = vec![];
        let dir = e.o.dir.clone();
        shortcuts(&dir, &mut gone);
        if !gone.is_empty() {
            // Primeiro o controle esquece esses itens. Senão, ao escolher a pasta de
            // novo, a falta deles pareceria exclusão feita pela pessoa.
            if !e.loaded {
                e.load()?;
            }
            for (_, id) in &gone {
                match id {
                    Some(id) => drop(e.base.remove(id)),
                    None => e.base.clear(),
                }
            }
            e.save(true)?;
            for (p, _) in &gone {
                let _ = fs::remove_file(p);
            }
        }
        loosen(&dir);
        Ok(())
    }
    /// "Apagar os arquivos deste computador", ao desinstalar. NADA muda no reWork:
    /// - não fala com o servidor;
    /// - a primeira coisa a sair é a marca da pasta (pasta.json) e a base. Sem elas,
    ///   nenhuma versão do app consegue ler a falta de um arquivo como exclusão,
    ///   nem que isto pare no meio ou o app seja aberto de novo;
    /// - só sai o que está igual ao que já foi enviado, ou que está só online.
    ///   O que ainda não subiu fica, e é devolvido em `kept`.
    /// Com `dry`, só conta.
    pub fn erase(&self, dry: bool, step: &dyn Fn(u64)) -> Res<Erased> {
        let mut e = lock(&self.eng);
        let mut out = Erased::default();
        if !e.present() {
            return Ok(out); // sumiu, ou não é a pasta que conhecemos: não mexe
        }
        e.load()?;
        let safe: HashMap<String, Base> = e.entries().into_iter().filter(|x| !x.dir).filter_map(|x| Some((key_of(&x.file), e.base.get(&x.id)?.clone()))).collect();
        let (dir, meta) = (e.o.dir.clone(), e.meta.clone());
        if !dry {
            fs::remove_file(meta.join("pasta.json"))?;
            e.base.clear();
            e.uploads.clear();
            if let Err(x) = fs::remove_file(meta.join("state.json")) {
                if why(&x) != Why::Missing {
                    return Err(x.into());
                }
            }
        }
        wipe(&dir, &dir, &safe, dry, step, &mut out);
        if !dry {
            loosen(&dir);
            let _ = fs::remove_dir_all(&meta);
            let _ = fs::remove_dir(&dir); // só se ficou vazia
        }
        Ok(out)
    }
    #[doc(hidden)]
    pub fn fail_read(&self, on: bool) {
        self.ctl.fail_read.store(on, SeqCst);
    }

    /// Repete até os dois lados ficarem iguais. Uma chamada por vez.
    pub fn sync(&self, stop: &Stop) -> Status {
        let mut e = lock(&self.eng);
        e.stop = stop.clone();
        let (st, err) = match e.run() {
            Ok(s) => (s, None),
            Err(x) => {
                if e.loaded {
                    let _ = e.save(true);
                }
                e.remote = None;
                let s = match &x {
                    _ if stop.is() => Status::Idle,
                    Error::Api { status: 404, .. } => Status::Gone, // perdeu o acesso: nada é apagado aqui
                    Error::Api { code, .. } if code == "offline" => Status::Offline,
                    Error::Api { status: 401, .. } => Status::SignedOut,
                    _ => Status::Error,
                };
                if s == Status::Error {
                    self.ctl.hooks.log(&format!("[{}] {x}", e.o.dir.display()));
                }
                (s, Some(x.to_string()))
            }
        };
        drop(e);
        self.ctl.live(|l| {
            l.status = st;
            l.error = err;
            l.left = None;
            l.active.clear();
        });
        st
    }
}

struct Eng {
    api: Api,
    feed: Arc<Feed>,
    o: Opts,
    meta: PathBuf,
    ctl: Arc<Ctl>,
    stop: Stop,
    base: HashMap<String, Base>,
    /// Envio pela metade: `caminho|hash` → id.
    uploads: HashMap<String, String>,
    /// `caminho|tamanho|data|identidade` → hash.
    hashes: HashMap<String, String>,
    hold: Option<Hold>,
    allowed: bool,
    role: String,
    remote: Option<Vec<Remote>>,
    loaded: bool,
    dirty: bool,
    saved_at: i64,
    did: u32,
    // Da rodada: os itens daqui (o 0 é a própria pasta), quem é quem, e o que vai andar.
    nodes: Vec<Node>,
    l: HashMap<String, usize>,
    r: HashMap<String, Remote>,
    order: Vec<String>,
    downs: Vec<Down>,
    ups: Vec<usize>,
    keeps: Vec<usize>,
    /// Conteúdos descendo agora.
    coming: HashSet<String>,
}

impl Eng {
    /* ── Estado em disco ── */
    fn load(&mut self) -> Res<()> {
        match fs::read(self.meta.join("state.json")) {
            Ok(b) => {
                if let Ok(s) = serde_json::from_slice::<Saved>(&b) {
                    if s.area == self.o.area {
                        self.base = s.base;
                        self.uploads = s.uploads;
                    }
                }
            }
            Err(e) if why(&e) == Why::Missing => {}
            Err(e) => return Err(e.into()),
        }
        self.loaded = true;
        *lock(&self.ctl.list) = Arc::new(self.entries());
        Ok(())
    }
    fn save(&mut self, force: bool) -> io::Result<()> {
        if !force && now_ms() - self.saved_at < 2000 {
            self.dirty = true;
            return Ok(());
        }
        #[derive(Serialize)]
        struct Out<'a> {
            v: u32,
            area: &'a str,
            base: &'a HashMap<String, Base>,
            uploads: &'a HashMap<String, String>,
        }
        let b = serde_json::to_vec(&Out { v: 1, area: &self.o.area, base: &self.base, uploads: &self.uploads })?;
        self.saved_at = now_ms();
        disk::write_swap(&self.meta.join("state.json"), &b)?;
        self.dirty = false;
        *lock(&self.ctl.list) = Arc::new(self.entries());
        Ok(())
    }
    fn prepare(&self) -> io::Result<()> {
        fs::create_dir_all(self.meta.join("tmp"))?;
        fs::write(self.meta.join("pasta.json"), json!({ "area": self.o.area, "aviso": "Pasta de controle do reWork. Não apague nem edite." }).to_string())?;
        disk::hide(&self.meta);
        Ok(())
    }
    fn present(&self) -> bool {
        let m: Option<Value> = fs::read(self.meta.join("pasta.json")).ok().and_then(|b| serde_json::from_slice(&b).ok());
        m.is_some_and(|m| m["area"] == self.o.area.as_str())
    }

    /* ── Rodada ── */
    fn run(&mut self) -> Res<Status> {
        if !self.loaded {
            self.load()?;
        }
        for _ in 0..12 {
            self.ctl.again.store(false, SeqCst);
            self.ctl.wait.store(0, SeqCst);
            self.did = 0;
            self.ctl.live(|l| l.status = Status::Syncing);
            if !self.present() {
                return Ok(Status::Missing);
            }
            self.answer();
            self.round()?;
            if self.did > 0 || self.dirty {
                self.save(true)?;
            }
            if self.did == 0 && !self.ctl.again.load(SeqCst) {
                break;
            }
        }
        Ok(if self.hold.is_some() { Status::Hold } else { Status::Ok })
    }
    fn answer(&mut self) {
        let Some(delete) = lock(&self.ctl.answer).take() else { return };
        let Some(h) = self.hold.take() else { return };
        if delete {
            self.allowed = true;
        } else {
            // Sem a base, a rodada baixa de novo.
            for id in h.ids {
                self.base.remove(&id);
            }
            self.dirty = true;
        }
    }
    fn round(&mut self) -> Res<()> {
        self.read_remote()?;
        self.scan()?;
        self.ctl.live(|l| l.issues.clear());
        self.downs.clear();
        self.ups.clear();
        self.keeps.clear();
        self.coming.clear();
        let (l, r) = (&self.l, &self.r);
        self.base.retain(|id, _| l.contains_key(id) || r.contains_key(id));
        self.remote_gone()?;
        let can_edit = self.role != "view";
        if can_edit {
            self.hold_check();
        }
        self.pull(can_edit)?;
        if can_edit {
            self.push()?;
            self.local_gone()?;
        } else {
            self.view_only();
        }
        if self.o.cloud {
            self.care()?;
        }
        self.transfer()
    }
    fn issue(&self, file: &str, text: &str) {
        self.ctl.live(|l| {
            l.issues.retain(|i| i.file != file);
            l.issues.push(Issue { file: file.into(), text: text.into() });
        });
    }
    fn later(&self, ms: u64) {
        let _ = self.ctl.wait.try_update(SeqCst, SeqCst, |w| Some(if w == 0 { ms } else { w.min(ms) }));
    }
    fn again(&self) {
        self.ctl.again.store(true, SeqCst);
    }
    fn touch(&self) {
        self.ctl.stale.store(true, SeqCst);
    }

    fn tree(&self) -> Res<(Vec<Remote>, i64, String)> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Item {
            id: String,
            parent_id: Option<String>,
            name: String,
            kind: String,
            hash: Option<String>,
            size: Option<f64>,
            at: Option<f64>,
        }
        #[derive(Deserialize)]
        struct Tree {
            items: Vec<Item>,
            rev: i64,
            role: String,
        }
        let v = self.api.json("GET", &format!("/api/files/sync/tree?area={}", encode(&self.o.area)), None)?;
        let t: Tree = serde_json::from_value(v).map_err(|e| Error::api(&format!("Resposta inesperada do servidor: {e}"), 0, "resposta"))?;
        let items = t.items.into_iter().map(|i| Remote { p: i.parent_id, n: nfc(&i.name), dir: i.kind == "folder", h: i.hash, s: i.size.unwrap_or(0.0) as u64, at: i.at.map(|a| a as i64), id: i.id }).collect();
        Ok((items, t.rev, t.role))
    }
    fn read_remote(&mut self) -> Res<()> {
        // Baixa a marca antes de pedir: o que mudar no meio do pedido volta a marcar.
        if self.ctl.stale.swap(false, SeqCst) || self.remote.is_none() {
            self.remote = None;
            let (items, rev, role) = self.tree()?;
            self.ctl.live(|l| (l.rev, l.role) = (Some(rev), Some(role.clone())));
            self.remote = Some(items);
            self.role = role;
        }
        let items = self.remote.as_ref().unwrap();
        self.order = items.iter().map(|i| i.id.clone()).collect();
        self.r = items.iter().map(|i| (i.id.clone(), i.clone())).collect();
        Ok(())
    }

    /* ── Retrato do computador ── */
    fn rel(&self, mut i: usize) -> String {
        let mut out = vec![];
        while i != TOP {
            out.push(self.nodes[i].name.as_str());
            i = self.nodes[i].parent.unwrap_or(TOP);
        }
        out.reverse();
        out.join(&MAIN_SEPARATOR.to_string())
    }
    fn rel_in(&self, parent: usize, name: &str) -> String {
        if parent == TOP { name.into() } else { format!("{}{MAIN_SEPARATOR}{name}", self.rel(parent)) }
    }
    fn full(&self, i: usize) -> PathBuf {
        if i == TOP { self.o.dir.clone() } else { self.o.dir.join(self.rel(i)) }
    }
    fn list(&self, i: usize) -> Res<Vec<(String, Stat)>> {
        if i == TOP && self.ctl.fail_read.load(SeqCst) {
            return Err(io::Error::other("leitura").into());
        }
        let dir = self.full(i);
        let mut out = vec![];
        for e in fs::read_dir(&dir)? {
            let e = e?;
            let t = e.file_type()?;
            // Nome que nem é texto válido não tem como ir para o servidor.
            let Ok(name) = e.file_name().into_string() else { continue };
            if ignored(&name) || !(t.is_dir() || t.is_file()) {
                continue;
            }
            match stat(&dir.join(&name)) {
                Ok(st) => out.push((name, st)),
                Err(x) if why(&x) == Why::Missing => {}
                Err(x) => return Err(x.into()),
            }
        }
        Ok(out)
    }
    fn attach(&mut self, i: usize, parent: usize) {
        self.nodes[i].parent = Some(parent);
        let k = key_of(&self.nodes[i].name);
        self.nodes[parent].kids.insert(k, i);
    }
    fn detach(&mut self, i: usize) {
        let k = key_of(&self.nodes[i].name);
        if let Some(p) = self.nodes[i].parent {
            if self.nodes[p].kids.get(&k) == Some(&i) {
                self.nodes[p].kids.remove(&k);
            }
        }
    }
    fn kids(&self, i: usize) -> Vec<usize> {
        self.nodes[i].kids.values().copied().collect()
    }
    /// Tudo abaixo de `i`, cada pasta antes do que há nela.
    fn each(&self, i: usize) -> Vec<usize> {
        let (mut out, mut todo) = (vec![], self.kids(i));
        todo.reverse();
        while let Some(n) = todo.pop() {
            out.push(n);
            let mut k = self.kids(n);
            k.reverse();
            todo.extend(k);
        }
        out
    }
    fn claim(&mut self, i: usize, id: &str) {
        self.nodes[i].id = Some(id.into());
        self.l.insert(id.into(), i);
    }
    fn scan(&mut self) -> Res<()> {
        // Só interessa se a pasta toda foi marcada para ficar offline.
        let pinned = stat(&self.o.dir).is_ok_and(|s| s.pinned);
        self.nodes = vec![Node { dir: true, st: Stat { pinned, ..Default::default() }, ..Default::default() }];
        self.l.clear();
        let mut kids_of: HashMap<String, HashMap<String, String>> = HashMap::new();
        let mut by_ino: HashMap<(bool, String), String> = HashMap::new();
        for (id, b) in &self.base {
            kids_of.entry(b.p.clone().unwrap_or_default()).or_default().insert(key_of(&b.n), id.clone());
            if !b.i.is_empty() {
                by_ino.insert((b.dir(), b.i.clone()), id.clone());
            }
        }
        /* Primeiro pelo caminho (programa que grava por cima troca a identidade do
           arquivo, e continua sendo ele); o que sobrar, pela identidade no disco,
           que é como se reconhece um item movido ou renomeado. */
        let (mut loose, mut queue) = (VecDeque::new(), VecDeque::from([(TOP, Some(String::new()))]));
        let mut hid_ino: HashSet<(bool, String)> = HashSet::new();
        loop {
            while let Some((node, base_id)) = queue.pop_front() {
                let known = base_id.and_then(|b| kids_of.get(&b));
                for (name, st) in self.list(node)? {
                    self.stop.check()?;
                    let key = key_of(&name);
                    if st.hidden {
                        self.nodes[node].hid.insert(key);
                        hid_ino.insert((st.dir, st.i));
                        continue;
                    }
                    let c = self.nodes.len();
                    let dir = st.dir;
                    self.nodes.push(Node { name, dir, st, ..Default::default() });
                    self.attach(c, node);
                    match known.and_then(|k| k.get(&key)).filter(|id| !self.l.contains_key(*id) && self.base[*id].dir() == dir) {
                        Some(id) => {
                            self.claim(c, id);
                            if dir {
                                queue.push_back((c, Some(id.clone())));
                            }
                        }
                        None => loose.push_back(c),
                    }
                }
            }
            let Some(c) = loose.pop_front() else { break };
            let id = by_ino.get(&(self.nodes[c].dir, self.nodes[c].st.i.clone())).filter(|id| !self.l.contains_key(*id)).cloned();
            if let Some(id) = &id {
                self.claim(c, id);
            }
            if self.nodes[c].dir {
                queue.push_back((c, id));
            }
        }
        /* Já sincronizava e foi ocultado: para de acompanhar, com o que há dentro. Sem
           a base, não conta como excluído aqui, e o que está no reWork fica como está. */
        let mut out: Vec<String> = self.base.iter().filter(|(id, b)| {
            let parent = b.p.as_ref().map_or(Some(TOP), |p| self.l.get(p).copied());
            !self.l.contains_key(*id) && (parent.is_some_and(|p| self.nodes[p].hid.contains(&key_of(&b.n))) || (!b.i.is_empty() && hid_ino.contains(&(b.dir(), b.i.clone()))))
        }).map(|(id, _)| id.clone()).collect();
        while let Some(id) = out.pop() {
            if self.base.remove(&id).is_some() {
                self.dirty = true;
                out.extend(kids_of.get(&id).into_iter().flat_map(|k| k.values()).filter(|k| !self.l.contains_key(*k)).cloned());
            }
        }
        let files = self.nodes.iter().filter(|n| !n.dir).count();
        self.ctl.live(|l| l.files = files);
        Ok(())
    }

    /// Mudou o conteúdo desde a base? Data ou identidade diferentes só levam a
    /// conferir. `None`: aberto por outro programa, ou ainda gravando.
    fn edited(&mut self, i: usize) -> Res<Option<bool>> {
        let id = self.nodes[i].id.clone().unwrap_or_default();
        let Some(b) = self.base.get(&id) else { return Ok(Some(true)) };
        if b.is(&self.nodes[i].st) {
            return Ok(Some(false));
        }
        let was = b.h.clone();
        if self.nodes[i].st.away {
            // Sem o conteúdo aqui, ninguém editou. Queda no meio de uma troca pode ter
            // deixado a base ou a identidade para trás: vale o que está no servidor.
            let h = self.hash(i)?;
            if h == was || self.r.get(&id).is_some_and(|r| r.h == h) {
                let st = self.nodes[i].st.clone();
                let b = self.base.get_mut(&id).unwrap();
                b.h = h;
                b.put(&st);
                self.dirty = true;
            } else {
                self.nodes[i].heal = true;
            }
            return Ok(Some(false));
        }
        let Some(h) = self.hash(i)? else { return Ok(None) };
        if Some(h) != was {
            return Ok(Some(true));
        }
        let st = self.nodes[i].st.clone();
        self.base.get_mut(&id).unwrap().put(&st);
        self.dirty = true;
        Ok(Some(false))
    }
    fn hash(&mut self, i: usize) -> Res<Option<String>> {
        if let Some(h) = &self.nodes[i].h {
            return Ok(Some(h.clone()));
        }
        let (full, st) = (self.full(i), self.nodes[i].st.clone());
        if st.away {
            // Nunca lê o que está só online: a identidade já diz qual é o conteúdo.
            let h = cloud::ident(&full).map(|x| x.hash);
            if h.is_none() {
                self.later(5000);
            }
            self.nodes[i].h = h.clone();
            return Ok(h);
        }
        let key = format!("{}|{}|{}|{}", full.display(), st.s, st.m, st.i);
        if let Some(h) = self.hashes.get(&key) {
            self.nodes[i].h = Some(h.clone());
            return Ok(self.nodes[i].h.clone());
        }
        let age = now_ms() - st.m;
        if (0..self.o.settle_ms).contains(&age) {
            self.later((self.o.settle_ms - age + 200) as u64);
            return Ok(None);
        }
        let done = hash_file(&full, &self.stop).and_then(|h| Ok((h, stat(&full)?)));
        match done {
            Ok((h, now)) => {
                if !now.same(&st) {
                    self.later(self.o.settle_ms.max(1) as u64);
                    return Ok(None);
                }
                if self.hashes.len() > 5000 {
                    self.hashes.clear();
                }
                self.hashes.insert(key, h.clone());
                self.nodes[i].h = Some(h.clone());
                Ok(Some(h))
            }
            Err(Error::Io(e)) if why(&e) == Why::Missing => {
                self.later(500);
                Ok(None)
            }
            Err(Error::Io(e)) if why(&e) == Why::Locked => {
                self.issue(&self.rel(i), BUSY);
                self.later(15000);
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    /* ── Mexer no computador ── */
    fn free_name(&self, parent: usize, name: &str) -> String {
        (2..).map(|i| with_suffix(name, &format!(" ({i})"))).map(|n| (key_of(&n), n)).find(|(k, _)| !self.nodes[parent].kids.contains_key(k) && !self.nodes[parent].hid.contains(k)).unwrap().1
    }
    fn move_local(&mut self, i: usize, parent: usize, name: &str) -> io::Result<()> {
        let (from, to) = (self.full(i), self.full(parent).join(name));
        // Só muda maiúscula e minúscula: é o mesmo arquivo, então não há o que proteger.
        let same_place = self.nodes[i].parent == Some(parent) && key_of(&self.nodes[i].name) == key_of(name);
        if !same_place && fs::symlink_metadata(&to).is_ok() {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        retry(3, || fs::rename(&from, &to))?;
        self.detach(i);
        self.nodes[i].name = name.into();
        self.attach(i, parent);
        self.did += 1;
        Ok(())
    }
    /// Tira do caminho sem perder nada. O que já é conhecido volta para o lugar certo depois.
    fn evict(&mut self, i: usize, name: Option<String>, parent: Option<usize>) -> io::Result<()> {
        let here = self.nodes[i].parent.unwrap_or(TOP);
        let parent = parent.unwrap_or(here);
        let want = name.or_else(|| (parent != here).then(|| self.nodes[i].name.clone()));
        let to = match want {
            Some(w) if !self.nodes[parent].kids.contains_key(&key_of(&w)) && !self.nodes[parent].hid.contains(&key_of(&w)) => w,
            w => self.free_name(parent, &w.unwrap_or_else(|| self.nodes[i].name.clone())),
        };
        self.move_local(i, parent, &to)?;
        let p = self.nodes[parent].id.clone();
        if let Some(b) = self.nodes[i].id.as_ref().and_then(|id| self.base.get_mut(id)) {
            (b.n, b.p) = (nfc(&to), p);
            self.dirty = true;
        }
        self.again();
        Ok(())
    }
    /// Erro comum de disco vira aviso ou nova tentativa; o resto interrompe a rodada.
    fn guard(&self, file: &str, r: io::Result<()>) -> Res<bool> {
        let Err(e) = r else { return Ok(true) };
        match why(&e) {
            Why::Locked => {
                self.issue(file, BUSY);
                self.later(15000);
            }
            Why::Exists | Why::Missing => self.later(1000),
            Why::TooLong => self.issue(file, "O caminho ficou longo demais para o Windows."),
            Why::Cloud => self.later(30000),
            _ => return Err(e.into()),
        }
        Ok(false)
    }

    /* ── Excluído no servidor ── */
    fn remote_gone(&mut self) -> Res<()> {
        let mut gone: Vec<usize> = self.l.iter().filter(|(id, _)| !self.r.contains_key(*id)).map(|(_, &i)| i).collect();
        gone.sort_unstable();
        let set: HashSet<usize> = gone.iter().copied().collect();
        for i in gone {
            if !self.nodes[i].parent.is_some_and(|p| set.contains(&p)) {
                self.remove_here(i, &set)?;
            }
        }
        Ok(())
    }
    /// Tudo aqui dentro também saiu de lá e ninguém mexeu.
    fn clean(&mut self, i: usize, set: &HashSet<usize>) -> Res<bool> {
        if self.nodes[i].id.is_none() || !set.contains(&i) {
            return Ok(false);
        }
        if !self.nodes[i].dir {
            return Ok(self.edited(i)? == Some(false));
        }
        for c in self.kids(i) {
            if !self.clean(c, set)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
    fn remove_here(&mut self, i: usize, set: &HashSet<usize>) -> Res<()> {
        if self.clean(i, set)? {
            let (full, rel) = (self.full(i), self.rel(i));
            let r = if self.unchanged(i) { self.bin(i, &full) } else { Err(io::ErrorKind::NotFound.into()) };
            if self.guard(&rel, r)? {
                self.did += 1;
                let mut known = self.each(i);
                known.push(i);
                self.detach(i);
                for x in known {
                    if let Some(id) = &self.nodes[x].id {
                        self.base.remove(id);
                        self.l.remove(id);
                    }
                }
            }
            return Ok(());
        }
        if !self.nodes[i].dir && self.edited(i)?.is_none() {
            return Ok(()); // espera parar de ser gravado
        }
        for c in self.kids(i) {
            if set.contains(&c) {
                self.remove_here(c, set)?;
            }
        }
        // Sobrou trabalho da pessoa: vira item novo e volta para o reWork.
        if let Some(id) = self.nodes[i].id.clone().filter(|id| self.l.get(id) == Some(&i)) {
            self.forget(&id, i);
            self.did += 1;
        }
        Ok(())
    }
    /// O que está só online não tem nada a guardar aqui, e a Lixeira tentaria
    /// baixar: sai direto (no reWork, continua na lixeira de lá).
    fn bin(&self, i: usize, full: &Path) -> io::Result<()> {
        for n in self.each(i).into_iter().chain([i]).filter(|&n| self.nodes[n].st.away) {
            retry(3, || fs::remove_file(self.full(n)))?;
        }
        if self.nodes[i].st.away { Ok(()) } else { retry(3, || self.ctl.hooks.trash(full)) }
    }
    fn forget(&mut self, id: &str, i: usize) {
        self.base.remove(id);
        self.l.remove(id);
        self.nodes[i].id = None;
    }
    fn unchanged(&self, i: usize) -> bool {
        let Ok(st) = stat(&self.full(i)) else { return false };
        if !self.nodes[i].dir {
            return st.same(&self.nodes[i].st);
        }
        let Ok(mut now) = self.list(i) else { return false };
        now.retain(|(_, st)| !st.hidden);
        now.len() == self.nodes[i].kids.len() && now.iter().all(|(n, st)| self.nodes[i].kids.get(&key_of(n)).is_some_and(|&c| self.nodes[c].dir == st.dir && self.unchanged(c)))
    }

    /* ── Freio ── */
    fn hold_check(&mut self) {
        if self.o.no_hold {
            return;
        }
        let ids: Vec<String> = self.base.keys().filter(|id| !self.l.contains_key(*id) && self.r.contains_key(*id)).cloned().collect();
        let files = ids.iter().filter(|id| !self.base[*id].dir()).count();
        let total = self.base.values().filter(|b| !b.dir()).count();
        let many = files >= self.o.hold_min || (files >= 10 && files * 2 >= total);
        if ids.is_empty() {
            self.allowed = false;
        }
        self.hold = (many && !self.allowed).then_some(Hold { ids });
        let count = self.hold.is_some().then_some(HoldCount { count: files });
        self.ctl.live(|l| l.hold = count);
    }

    /* ── Trazer do servidor ── */
    fn pull(&mut self, can_edit: bool) -> Res<()> {
        let depth = |id: &String| {
            let (mut d, mut x) = (0, self.r.get(id));
            while let Some(p) = x.and_then(|r| r.p.as_ref()) {
                d += 1;
                if d > 10_000 {
                    break;
                }
                x = self.r.get(p);
            }
            d
        };
        let mut order = self.order.clone();
        order.sort_by_cached_key(depth);
        // Pastas que não descem: o que há nelas também não.
        let mut skip: HashSet<String> = HashSet::new();
        for id in order {
            self.stop.check()?;
            let r = self.r[&id].clone();
            let b = self.base.get(&id).cloned();
            let node = self.l.get(&id).copied();
            let parent = r.p.as_ref().map_or(Some(TOP), |p| self.l.get(p).copied());
            if let (Some(b), None) = (&b, node) {
                // Excluído aqui. Se lá o conteúdo mudou depois, o trabalho da outra pessoa vence.
                if self.hold.is_some() || (can_edit && (r.dir || r.h == b.h)) {
                    continue;
                }
                self.base.remove(&id);
                self.dirty = true;
            }
            if let (Some(i), Some(b)) = (node, &b) {
                if let Some(p) = parent.filter(|_| r.p != b.p || r.n != b.n) {
                    self.follow(i, &r, p)?;
                }
                if !r.dir && r.h != b.h && !self.swap(i, &r)? {
                    self.downs.push(Down { r, node: Some(i), parent: TOP });
                }
                continue;
            }
            if r.p.as_ref().is_some_and(|p| skip.contains(p)) {
                skip.insert(id);
                continue;
            }
            let Some(parent) = parent else {
                // A pasta de cima não entrou; volta com ela.
                if !r.p.as_ref().is_some_and(|p| self.base.contains_key(p)) {
                    self.later(1000);
                }
                continue;
            };
            if ignored(&r.n) || self.nodes[parent].hid.contains(&key_of(&r.n)) {
                skip.insert(id);
            } else if !ok_on_windows(&r.n) {
                self.issue(&self.rel_in(parent, &r.n), "O Windows não aceita este nome. Renomeie pelo reWork.");
            } else {
                self.arrive(r, parent)?;
            }
        }
        Ok(())
    }
    fn follow(&mut self, i: usize, r: &Remote, parent: usize) -> Res<()> {
        let rel = self.rel(i);
        if !ok_on_windows(&r.n) {
            self.issue(&rel, "O Windows não aceita o novo nome. Renomeie pelo reWork.");
            return Ok(());
        }
        if self.nodes[parent].hid.contains(&key_of(&r.n)) {
            self.issue(&rel, "O novo nome já é de um item oculto neste computador.");
            return Ok(());
        }
        let done = self.follow_disk(i, r, parent);
        self.guard(&rel, done)?;
        Ok(())
    }
    fn follow_disk(&mut self, i: usize, r: &Remote, parent: usize) -> io::Result<()> {
        let mut x = Some(parent);
        while let Some(at) = x {
            if at == i {
                // Cada lado pôs uma pasta dentro da outra: tira daqui a que foi movida aqui, e vale o de lá.
                let mut out = parent;
                while out != i && self.nodes[out].id.as_ref().and_then(|id| self.r.get(id)).is_some_and(|r| r.p == self.pid(out)) {
                    out = self.nodes[out].parent.unwrap_or(TOP);
                }
                return if out == i { Ok(()) } else { self.evict(out, None, Some(TOP)) };
            }
            x = self.nodes[at].parent;
        }
        if self.nodes[i].parent != Some(parent) || nfc(&self.nodes[i].name) != r.n {
            if let Some(there) = self.nodes[parent].kids.get(&key_of(&r.n)).copied().filter(|&t| t != i) {
                self.evict(there, self.stranger(there), None)?;
            }
            self.move_local(i, parent, &r.n)?;
        }
        if let Some(b) = self.base.get_mut(&r.id) {
            (b.p, b.n) = (r.p.clone(), r.n.clone());
        }
        self.dirty = true;
        Ok(())
    }
    /// Nome para o que está no lugar de outro: só o que é novo aqui vira conflito.
    fn stranger(&self, i: usize) -> Option<String> {
        self.nodes[i].id.is_none().then(|| conflict_name(&self.nodes[i].name, &self.o.who))
    }
    fn arrive(&mut self, r: Remote, parent: usize) -> Res<()> {
        if let Some(there) = self.nodes[parent].kids.get(&key_of(&r.n)).copied() {
            if self.nodes[there].id.is_none() && self.nodes[there].dir == r.dir {
                if r.dir {
                    self.adopt(there, &r);
                    return Ok(());
                }
                let Some(h) = self.hash(there)? else { return Ok(()) };
                // Só online e deste mesmo item (perdeu o controle local): é ele, em outra versão.
                let mine = self.nodes[there].st.away && cloud::ident(&self.full(there)).is_some_and(|x| x.id == r.id);
                if mine || Some(&h) == r.h.as_ref() {
                    self.adopt(there, &r);
                    return Ok(());
                }
            }
            let (rel, name) = (self.rel(there), self.stranger(there));
            let done = self.evict(there, name, None);
            if !self.guard(&rel, done)? {
                return Ok(());
            }
        }
        if !r.dir && !self.o.cloud {
            self.downs.push(Down { r, node: None, parent });
            return Ok(());
        }
        let rel = self.rel_in(parent, &r.n);
        let full = self.o.dir.join(&rel);
        let mut st = Stat::default();
        let make = || if r.dir { fs::create_dir(&full) } else { cloud::create(&self.full(parent), &r.n, &Ident::new(&r.id, r.hash()), r.s, r.at.unwrap_or_else(now_ms)) };
        let made = make().and_then(|_| stat(&full)).map(|s| st = s);
        // Pasta disponível offline: o que chega nela também fica.
        if made.is_ok() && self.o.cloud && self.nodes[parent].st.pinned && cloud::pin(&full, Pin::Offline).is_ok() {
            st.pinned = true;
        }
        if self.guard(&rel, made)? {
            self.nodes.push(Node { name: r.n.clone(), dir: r.dir, st, ..Default::default() });
            let i = self.nodes.len() - 1;
            self.attach(i, parent);
            self.adopt(i, &r);
            self.did += 1;
        }
        Ok(())
    }
    /// Os dois lados já têm o mesmo item: passa a acompanhar.
    fn adopt(&mut self, i: usize, r: &Remote) {
        self.claim(i, &r.id);
        self.nodes[i].heal = self.nodes[i].st.away;
        let st = &self.nodes[i].st;
        self.base.insert(r.id.clone(), Base { p: r.p.clone(), n: r.n.clone(), k: if r.dir { "d" } else { "f" }.into(), h: r.h.clone(), s: st.s, m: st.m, i: st.i.clone() });
        self.dirty = true;
        if nfc(&self.nodes[i].name) != r.n {
            self.again(); // só a caixa das letras difere: acerta na próxima
        }
    }

    /* ── Sob demanda ── */
    /// Conteúdo novo lá, e ninguém mexeu aqui: o arquivo passa a ser o novo, só
    /// online. Falso: precisa baixar (disponível offline) ou conferir.
    fn swap(&mut self, i: usize, r: &Remote) -> Res<bool> {
        let st = self.nodes[i].st.clone();
        if !self.o.cloud || (st.pinned && !st.away) || self.edited(i)? != Some(false) {
            return Ok(false);
        }
        let (full, rel) = (self.full(i), self.rel(i));
        let mut now = Stat::default();
        let done = cloud::retarget(&full, &st, &Ident::new(&r.id, r.hash()), r.s, r.at.unwrap_or_else(now_ms)).and_then(|_| stat(&full)).map(|s| now = s);
        if self.guard(&rel, done)? {
            if let Some(b) = self.base.get_mut(&r.id) {
                b.h = r.h.clone();
                b.put(&now);
            }
            let n = &mut self.nodes[i];
            (n.st, n.h, n.heal) = (now, r.h.clone(), false);
            self.did += 1;
            self.dirty = true;
        }
        Ok(true)
    }
    /// Diz ao Windows que o arquivo daqui é o do servidor (o certinho verde).
    fn mark(&mut self, i: usize) {
        let Some(id) = self.nodes[i].id.clone() else { return };
        let hash = self.base.get(&id).and_then(|b| b.h.clone()).unwrap_or_default();
        let n = &self.nodes[i];
        match cloud::tag(&self.full(i), &Ident::new(&id, &hash), &n.st, n.st.pinned) {
            Ok(()) => (self.nodes[i].st.cloud, self.nodes[i].st.insync) = (true, true),
            Err(_) => self.later(60000), // aberto em outro programa: não atrapalha a sincronização
        }
    }
    /// Põe em dia as marcas do Windows e atende "sempre neste computador" e "só online".
    fn care(&mut self) -> Res<()> {
        let all = self.ctl.suspect.swap(false, SeqCst);
        let busy: HashSet<usize> = self.ups.iter().copied().chain(self.downs.iter().filter_map(|d| d.node)).collect();
        for i in self.each(TOP) {
            self.stop.check()?;
            let Some(id) = self.nodes[i].id.clone() else { continue };
            let (Some(b), Some(r)) = (self.base.get(&id).cloned(), self.r.get(&id).cloned()) else { continue };
            let st = self.nodes[i].st.clone();
            if busy.contains(&i) || (!r.dir && b.h != r.h) {
                continue;
            }
            let (full, ident) = (self.full(i), Ident::new(&id, r.hash()));
            if st.away {
                if (all || self.nodes[i].heal) && cloud::ident(&full).as_ref() != Some(&ident) {
                    self.swap(i, &r)?;
                    continue;
                }
                if st.pinned {
                    self.keeps.push(i);
                }
            } else if r.dir || b.is(&st) {
                if !(st.cloud && st.insync) {
                    self.mark(i);
                }
                if !r.dir && st.unpinned && st.s > 0 {
                    match cloud::dehydrate(&full, &st, &ident) {
                        Ok(()) => self.nodes[i].st.away = true,
                        Err(_) => {
                            self.later(15000); // aberto: libera quando fechar
                            continue;
                        }
                    }
                }
            } else {
                continue;
            }
            // "Só online" é um pedido para agora. Se a pessoa abrir de novo, o arquivo fica.
            if st.unpinned && cloud::pin(&full, Pin::Auto).is_err() {
                self.later(15000);
            }
        }
        Ok(())
    }

    /* ── Levar para o servidor ── */
    fn pid(&self, i: usize) -> Option<String> {
        self.nodes[i].parent.and_then(|p| self.nodes[p].id.clone())
    }
    /// A pasta de cima já existe no servidor.
    fn rooted(&self, i: usize) -> bool {
        self.nodes[i].parent == Some(TOP) || self.pid(i).is_some()
    }
    fn call(&mut self, method: &str, path: &str, body: Option<&Value>) -> Res<Value> {
        self.stop.check()?;
        let r = self.api.json(method, path, body)?;
        self.touch();
        self.did += 1;
        Ok(r)
    }
    fn allowed_name(&self, i: usize) -> bool {
        let n = &self.nodes[i].name;
        if ok_on_server(n) {
            return true;
        }
        self.issue(&self.rel(i), if len16(n) > NAME_MAX { "Nome longo demais. O limite é de 180 caracteres." } else { "O reWork não aceita este nome. Renomeie para sincronizar." });
        false
    }
    fn push(&mut self) -> Res<()> {
        let refused = |e: &Error| matches!(e.status(), 400 | 403 | 404 | 409);
        // Pastas novas, de cima para baixo.
        for i in self.each(TOP) {
            if self.nodes[i].id.is_some() || !self.nodes[i].dir || !self.rooted(i) || !self.allowed_name(i) {
                continue;
            }
            let p = self.pid(i);
            let body = json!({ "area": self.o.area, "parentId": p, "name": nfc(&self.nodes[i].name) });
            match self.call("POST", "/api/files/folders", Some(&body)) {
                Ok(v) => {
                    let (Some(id), Some(n)) = (v["id"].as_str(), v["name"].as_str()) else { return Err(Error::api("Resposta inesperada do servidor.", 0, "resposta")) };
                    self.adopt(i, &Remote { id: id.into(), p, n: nfc(n), dir: true, h: None, s: 0, at: None });
                }
                Err(Error::Api { msg, status, code }) if matches!(status, 400 | 403 | 404 | 409) => {
                    self.touch();
                    if code == "exists" || status == 404 { self.later(1000) } else { self.issue(&self.rel(i), &msg) }
                }
                Err(e) => return Err(e),
            }
        }
        // Movidos e renomeados. Nome ocupado pode vagar com o próximo: tenta até parar de andar.
        let mut todo: Vec<usize> = vec![];
        for (id, &i) in &self.l {
            let (Some(b), Some(r)) = (self.base.get(id), self.r.get(id)) else { continue };
            if r.p == b.p && r.n == b.n && self.rooted(i) && (self.pid(i) != b.p || nfc(&self.nodes[i].name) != b.n) {
                todo.push(i);
            }
        }
        todo.sort_unstable();
        todo.retain(|&i| self.allowed_name(i));
        while !todo.is_empty() {
            let mut left = vec![];
            for &i in &todo {
                // Primeiro o lugar, depois o nome, para um não barrar o outro.
                match self.tell(i, nfc(&self.nodes[i].name)) {
                    Ok(()) => {}
                    Err(e) if refused(&e) => {
                        self.touch();
                        if e.code() == "exists" { left.push(i) } else { self.later(1000) }
                    }
                    Err(e) => return Err(e),
                }
            }
            if left.len() == todo.len() {
                // Troca de nomes em círculo: passa um deles por um nome livre. Se quem
                // ocupa o nome não é um deles, só espera (exclusões aguardando resposta, item ainda chegando).
                let ids: HashSet<&str> = left.iter().filter_map(|&i| self.nodes[i].id.as_deref()).collect();
                let ring = left.iter().copied().find(|&i| {
                    let (p, k) = (self.pid(i), key_of(&self.nodes[i].name));
                    self.r.values().any(|r| r.p == p && ids.contains(r.id.as_str()) && key_of(&r.n) == k)
                });
                let Some(ring) = ring else {
                    for i in left {
                        self.issue(&self.rel(i), "Já existe outro item com este nome no reWork.");
                    }
                    self.later(5000);
                    break;
                };
                match self.tell(ring, with_suffix(&nfc(&self.nodes[ring].name), &format!(" ({:x})", now_ms()))) {
                    Err(e) if refused(&e) => self.later(3000),
                    r => r?,
                }
                self.again();
                break;
            }
            todo = left;
        }
        // Arquivos novos e alterados.
        for i in self.each(TOP) {
            if self.nodes[i].dir || !self.rooted(i) {
                continue;
            }
            let go = match self.nodes[i].id.clone() {
                None => self.allowed_name(i) && self.hash(i)?.is_some(),
                Some(id) => self.r.contains_key(&id) && self.base.contains_key(&id) && self.edited(i)? == Some(true),
            };
            if go {
                self.ups.push(i);
            }
        }
        Ok(())
    }
    /// Conta ao servidor o lugar e o nome que o item tem aqui.
    fn tell(&mut self, i: usize, name: String) -> Res<()> {
        let id = self.nodes[i].id.clone().unwrap_or_default();
        let p = self.pid(i);
        let mut body = json!({ "name": name });
        if self.base.get(&id).is_some_and(|b| b.p != p) {
            body["parentId"] = json!(p);
            body["area"] = json!(self.o.area);
        }
        self.call("PATCH", &format!("/api/files/nodes/{id}"), Some(&body))?;
        if let Some(b) = self.base.get_mut(&id) {
            (b.p, b.n) = (p.clone(), name.clone());
        }
        if let Some(r) = self.r.get_mut(&id) {
            (r.p, r.n) = (p, name);
        }
        Ok(())
    }
    fn local_gone(&mut self) -> Res<()> {
        if self.hold.is_some() {
            return Ok(());
        }
        let ids: Vec<String> = self.base.iter().filter(|(id, b)| self.gone(id) && !b.p.as_ref().is_some_and(|p| self.gone(p))).map(|(id, _)| id.clone()).collect();
        for id in ids {
            if self.gone(&id) {
                self.drop_there(&id)?;
            }
        }
        Ok(())
    }
    fn gone(&self, id: &str) -> bool {
        self.base.contains_key(id) && !self.l.contains_key(id) && self.r.contains_key(id)
    }
    fn drop_there(&mut self, id: &str) -> Res<()> {
        // `seen` prova ao servidor o que a pessoa tinha quando excluiu.
        let mut kids: HashMap<&str, Vec<&str>> = HashMap::new();
        for (k, b) in &self.base {
            kids.entry(b.p.as_deref().unwrap_or("")).or_default().push(k);
        }
        let (mut rows, mut ids, mut todo) = (vec![], vec![], vec![id]);
        while let Some(x) = todo.pop() {
            if self.r.contains_key(x) {
                rows.push(format!("{x}:{}", self.base[x].h.as_deref().unwrap_or("")));
                ids.push(x.to_string());
            }
            todo.extend(kids.get(x).into_iter().flatten());
        }
        rows.sort();
        let mine: Vec<String> = kids.get(id).into_iter().flatten().map(|s| s.to_string()).collect();
        let seen = sha256(rows.join("\n").as_bytes());
        match self.call("DELETE", &format!("/api/files/sync/nodes/{id}?seen={seen}"), None) {
            Ok(_) => {
                for x in ids {
                    self.base.remove(&x);
                    self.r.remove(&x);
                }
            }
            Err(e) if matches!(e.status(), 403 | 404 | 409) => {
                self.touch();
                self.again();
                // Outra pessoa mexeu ali dentro: tira só o que era igual, e o resto volta para cá.
                if e.status() == 409 {
                    for k in mine {
                        if self.gone(&k) {
                            self.drop_there(&k)?;
                        }
                    }
                }
                self.base.remove(id);
                self.dirty = true;
            }
            Err(e) => return Err(e),
        }
        Ok(())
    }
    /// Só pode ver: avisa o que não vai subir, e o que foi excluído aqui volta (pull).
    fn view_only(&self) {
        for i in self.each(TOP) {
            let n = &self.nodes[i];
            let same = n.id.as_ref().and_then(|id| self.base.get(id)).is_some_and(|b| (n.dir || b.is(&n.st)) && self.pid(i) == b.p && nfc(&n.name) == b.n);
            if !same {
                self.issue(&self.rel(i), "Você só pode ver esta pasta. Esta mudança fica só no seu computador.");
            }
        }
    }

    /* ── Transferências ── */
    fn transfer(&mut self) -> Res<()> {
        let uploading: HashSet<usize> = self.ups.iter().copied().collect();
        let ups = std::mem::take(&mut self.ups);
        let keeps = std::mem::take(&mut self.keeps);
        let downs: Vec<Down> = std::mem::take(&mut self.downs).into_iter().filter(|d| !d.node.is_some_and(|n| uploading.contains(&n))).collect();
        let bytes = ups.iter().map(|&i| self.nodes[i].st.s).sum::<u64>() + downs.iter().map(|d| d.r.s).sum::<u64>() + keeps.iter().map(|&i| self.nodes[i].st.s).sum::<u64>();
        let jobs: VecDeque<Job> = ups.into_iter().map(Job::Up).chain(downs.into_iter().map(Job::Down)).chain(keeps.into_iter().map(Job::Keep)).collect();
        if jobs.is_empty() {
            return Ok(());
        }
        let (workers, stop, ctl) = (self.o.transfers.clamp(1, jobs.len()), self.stop.clone(), self.ctl.clone());
        ctl.live(|l| l.left = Some(Left { files: jobs.len(), bytes }));
        // A trava fica livre enquanto os bytes andam: só as decisões passam por ela.
        let (me, jobs, bad) = (Mutex::new(self), Mutex::new(jobs), Mutex::new(None));
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    let Some(job) = lock(&jobs).pop_front() else { return };
                    let r = stop.check().and_then(|_| match job {
                        Job::Up(i) => send(&me, i),
                        Job::Down(d) => fetch(&me, d),
                        Job::Keep(i) => keep(&me, i),
                    });
                    let r = r.and_then(|_| {
                        let files = lock(&jobs).len();
                        ctl.live(|l| if let Some(x) = &mut l.left { x.files = files });
                        Ok(lock(&me).save(false)?)
                    });
                    if let Err(e) = r {
                        lock(&jobs).clear();
                        lock(&bad).get_or_insert(e);
                        return;
                    }
                });
            }
        });
        ctl.live(|l| l.left = None);
        bad.into_inner().unwrap_or_else(|e| e.into_inner()).map_or(Ok(()), Err)
    }

    fn entries(&self) -> Vec<Entry> {
        let mut out = vec![];
        for (id, b) in &self.base {
            let (mut parts, mut p, mut ok) = (vec![b.n.as_str()], b.p.as_ref(), true);
            // Pai fora da base é o topo (pasta compartilhada). Mais de mil níveis é ciclo.
            while let Some(up) = p.and_then(|p| self.base.get(p)) {
                parts.push(&up.n);
                p = up.p.as_ref();
                if parts.len() > 1000 {
                    ok = false;
                    break;
                }
            }
            if ok {
                parts.reverse();
                out.push(Entry { id: id.clone(), file: parts.join(&MAIN_SEPARATOR.to_string()), dir: b.dir(), size: b.s, at: b.m });
            }
        }
        out
    }
}

/// Mostra o arquivo andando, e tira da lista ao terminar (com erro ou não).
struct Track {
    ctl: Arc<Ctl>,
    file: String,
}
impl Track {
    fn new(ctl: &Arc<Ctl>, file: &str, dir: &'static str, size: u64) -> Self {
        ctl.live(|l| l.active.push(Active { file: file.into(), dir, done: 0, size }));
        Track { ctl: ctl.clone(), file: file.into() }
    }
    fn add(&self, n: u64) {
        self.ctl.live(|l| {
            if let Some(a) = l.active.iter_mut().find(|a| a.file == self.file) {
                a.done += n;
            }
            if let Some(x) = &mut l.left {
                x.bytes = x.bytes.saturating_sub(n);
            }
        });
    }
}
impl Drop for Track {
    fn drop(&mut self) {
        self.ctl.live(|l| l.active.retain(|a| a.file != self.file));
    }
}

fn send(me: &Mutex<&mut Eng>, i: usize) -> Res<()> {
    let mut g = lock(me);
    let e = &mut **g;
    let (full, rel, before) = (e.full(i), e.rel(i), e.nodes[i].st.clone());
    let hash = e.nodes[i].h.clone().unwrap_or_default();
    let (id, pid, name) = (e.nodes[i].id.clone(), e.pid(i), nfc(&e.nodes[i].name));
    let base_hash = id.as_ref().and_then(|id| e.base.get(id)).map(|b| b.h.clone().unwrap_or_default());
    let key = format!("{rel}|{hash}");
    let (resume, conflict, area) = (e.uploads.get(&key).cloned(), conflict_name(&name, &e.o.who), e.o.area.clone());
    let (api, stop, ctl) = (e.api.clone(), e.stop.clone(), e.ctl.clone());
    lock(&e.feed.errs).remove(&hash);
    drop(g);

    let t = Track::new(&ctl, &rel, "up", before.s);
    let out = Outgoing { area: &area, parent: pid.as_deref(), name: &name, size: before.s, hash: &hash, base: id.as_deref().zip(base_hash.as_deref()), conflict: &conflict, resume: resume.as_deref() };
    let start = |u: &str| {
        let mut e = lock(me);
        e.uploads.insert(key.clone(), u.into());
        let _ = e.save(true);
    };
    let sent = api.upload(&full, &out, &stop, &start, &|n| t.add(n));
    // Entrou como item novo ou ao lado do de outra pessoa. O nome certo vem do servidor.
    let place = match &sent {
        Ok(new) if id.as_ref() != Some(new) => Some(lock(me).tree()),
        _ => None,
    };

    let mut g = lock(me);
    let e = &mut **g;
    let err = match sent {
        Ok(new) => {
            e.uploads.remove(&key);
            e.touch();
            e.did += 1;
            e.dirty = true;
            let Some(place) = place else {
                if let Some(b) = e.base.get_mut(&new) {
                    b.h = Some(hash);
                    b.put(&before);
                }
                if e.o.cloud {
                    e.mark(i);
                }
                drop(g);
                ctl.hooks.sent(&rel);
                return Ok(());
            };
            if let Some(old) = &id {
                e.base.remove(old);
                e.l.remove(old);
            }
            e.nodes[i].id = None;
            let Some(r) = place?.0.into_iter().find(|r| r.id == new) else { return Ok(()) };
            e.claim(i, &new);
            // A base diz o que é verdade aqui; o nome ou lugar diferente de lá é acertado na próxima rodada.
            e.base.insert(new.clone(), Base { p: pid, n: name.clone(), k: "f".into(), h: Some(hash), s: before.s, m: before.m, i: before.i });
            let mut beside = None;
            if r.n != name {
                let parent = e.nodes[i].parent.unwrap_or(TOP);
                if !e.nodes[parent].kids.contains_key(&key_of(&r.n)) {
                    let done = e.move_local(i, parent, &r.n);
                    if e.guard(&rel, done)? {
                        if let Some(b) = e.base.get_mut(&new) {
                            b.n = r.n.clone();
                        }
                    }
                }
                beside = Some(e.rel(i));
            }
            if e.o.cloud {
                e.mark(i);
            }
            drop(g);
            ctl.hooks.sent(&rel);
            if let Some(b) = beside {
                ctl.hooks.conflict(&b);
            }
            return Ok(());
        }
        Err(e) => e,
    };
    match err {
        Error::Io(x) => match why(&x) {
            Why::Missing => e.later(1000),
            Why::Locked => {
                e.issue(&rel, BUSY);
                e.later(15000);
            }
            // Só online, e a versão que ele era já não é a atual: aqui não há conteúdo de
            // ninguém, e no reWork ela está no histórico (ou na lixeira). O item em si chega sozinho.
            Why::Cloud if old_version(e, &hash) && stat(&full).is_ok_and(|s| s.away && s.same(&before)) => {
                fs::remove_file(&full)?;
                e.ctl.hooks.log(&format!("{rel}: atalho de uma versão antiga, removido"));
                e.did += 1;
            }
            Why::Cloud => {
                e.issue(&rel, "Está só online e não deu para baixar agora. Vai tentar de novo.");
                e.later(30000);
            }
            _ => return Err(x.into()),
        },
        Error::Api { code, .. } if matches!(code.as_str(), "mismatch" | "lost" | "part_hash" | "incomplete" | "gone" | "closed") => {
            let old = e.uploads.remove(&key);
            e.dirty = true;
            e.touch();
            e.later(1500);
            drop(g);
            if let Some(u) = old {
                let _ = api.json("DELETE", &format!("/api/files/uploads/{u}"), None);
            }
        }
        Error::Api { status: 404, .. } => {
            e.touch(); // a pasta saiu de lá no meio do envio
            e.later(2000);
        }
        Error::Api { msg, status, code } if status != 401 && code != "offline" => {
            e.issue(&rel, &msg); // sem espaço, limite do plano, sem permissão
            e.later(60000);
        }
        x => return Err(x),
    }
    Ok(())
}

/// O servidor disse que este conteúdo não é mais o do item (e não só que caiu a conexão).
fn old_version(e: &Eng, hash: &str) -> bool {
    lock(&e.feed.errs).remove(hash).is_some_and(|x| x.status() == 404 || x.code() == "changed")
}

fn fetch(me: &Mutex<&mut Eng>, d: Down) -> Res<()> {
    let r = d.r;
    let mut g = lock(me);
    let e = &mut **g;
    let rel = d.node.map_or_else(|| e.rel_in(d.parent, &r.n), |i| e.rel(i));
    if !e.coming.insert(r.hash().into()) {
        e.again(); // o mesmo conteúdo já está descendo para outro lugar
        return Ok(());
    }
    if let Some(i) = d.node {
        let edited = e.edited(i);
        if !matches!(edited, Ok(Some(false))) {
            e.coming.remove(r.hash());
            edited?;
            // Os dois mudaram: o envio resolve. Quem só pode ver fica com o de cada um.
            if let Some(h) = e.nodes[i].h.clone().filter(|_| e.role == "view") {
                if Some(&h) == r.h.as_ref() {
                    e.adopt(i, &r);
                } else {
                    e.forget(&r.id, i);
                    let name = e.stranger(i);
                    let done = e.evict(i, name, None);
                    e.guard(&rel, done)?;
                    e.again();
                }
            }
            return Ok(());
        }
    }
    let (full, tmp) = (e.o.dir.join(&rel), e.meta.join("tmp").join(r.hash()));
    let (api, stop, ctl, dir) = (e.api.clone(), e.stop.clone(), e.ctl.clone(), e.o.dir.clone());
    let was = d.node.map(|i| e.nodes[i].st.clone());
    drop(g);

    let t = Track::new(&ctl, &rel, "down", r.s);
    let got = (|| {
        if disk::free_space(&dir)? < r.s.saturating_add(FREE_MIN) {
            return Err(io::Error::from(io::ErrorKind::StorageFull).into());
        }
        api.download(&r.id, r.hash(), r.s, &tmp, &stop, &|n| t.add(n))
    })();

    let mut g = lock(me);
    let e = &mut **g;
    e.coming.remove(r.hash());
    let done = got.and_then(|_| {
        // Só troca se ninguém mexeu enquanto baixava.
        let now = stat(&full).ok();
        let free = match (&was, &now) {
            (Some(a), Some(b)) => a.same(b),
            (None, None) => true,
            _ => false,
        };
        if !free {
            return Ok(false);
        }
        if let Some(at) = r.at {
            let _ = disk::set_mtime(&tmp, at);
        }
        retry(3, || fs::rename(&tmp, &full))?;
        let i = d.node.unwrap_or_else(|| {
            e.nodes.push(Node { name: r.n.clone(), ..Default::default() });
            e.nodes.len() - 1
        });
        if d.node.is_none() {
            e.attach(i, d.parent);
        }
        let mut st = stat(&full)?;
        st.pinned = was.as_ref().is_some_and(|w| w.pinned);
        e.nodes[i].st = st.clone();
        e.nodes[i].h = r.h.clone();
        let (p, n) = e.base.get(&r.id).map_or_else(|| (r.p.clone(), r.n.clone()), |b| (b.p.clone(), b.n.clone()));
        e.claim(i, &r.id);
        e.base.insert(r.id.clone(), Base { p, n, k: "f".into(), h: r.h.clone(), s: st.s, m: st.m, i: st.i });
        if e.o.cloud {
            e.mark(i);
        }
        e.did += 1;
        e.dirty = true;
        Ok(true)
    });
    match done {
        Ok(true) => {
            drop(g);
            ctl.hooks.arrived(&rel);
        }
        Ok(false) => e.later(1000),
        Err(x) => trouble(e, &rel, x)?,
    }
    Ok(())
}
/// Download que não deu: aviso e nova tentativa, ou interrompe a rodada.
fn trouble(e: &mut Eng, rel: &str, err: Error) -> Res<()> {
    match err {
        Error::Io(x) => match why(&x) {
            Why::Locked => {
                e.issue(rel, "Aberto em outro programa. Atualiza quando ele for fechado.");
                e.later(15000);
            }
            _ if why(&x) == Why::Full || x.kind() == io::ErrorKind::StorageFull => {
                e.issue(rel, NO_ROOM);
                e.later(60000);
            }
            Why::Missing => e.later(1000),
            _ => return Err(x.into()),
        },
        Error::Api { msg, status, code } if status != 401 && code != "offline" => {
            e.touch();
            if status == 404 || code == "changed" {
                e.later(1000);
            } else {
                e.issue(rel, if code == "corrupt" { "O download chegou com defeito. Vai tentar de novo." } else { &msg });
                e.later(60000);
            }
        }
        x => return Err(x),
    }
    Ok(())
}
fn keep(me: &Mutex<&mut Eng>, i: usize) -> Res<()> {
    let g = lock(me);
    let hash = g.nodes[i].id.as_ref().and_then(|id| g.r.get(id)).map(|r| r.hash().to_string()).unwrap_or_default();
    let (full, rel, feed) = (g.full(i), g.rel(i), g.feed.clone());
    drop(g);
    // O Windows pede o conteúdo de volta ao Feed, que baixa e mostra o andamento.
    lock(&feed.errs).remove(&hash);
    let r = cloud::hydrate(&full);
    let why = lock(&feed.errs).remove(&hash);
    let mut g = lock(me);
    match (r, why) {
        (Ok(()), _) => {
            if let Ok(st) = stat(&full) {
                g.nodes[i].st = st;
            }
            Ok(())
        }
        (Err(_), Some(e)) => trouble(&mut g, &rel, e),
        (Err(e), None) => g.guard(&rel, Err(e)).map(|_| ()),
    }
}

/// Entrega ao Windows o conteúdo do que está só online. Não passa pela trava do
/// motor: a pessoa pode abrir um arquivo no meio de uma rodada, ou na pausa.
struct Feed {
    api: Api,
    dir: PathBuf,
    meta: PathBuf,
    ctl: Arc<Ctl>,
    busy: Mutex<HashSet<String>>,
    /// Por que o último pedido de cada conteúdo falhou (o Windows só diz que falhou).
    errs: Mutex<HashMap<String, Error>>,
}
impl Feed {
    fn get(&self, rel: &str, id: &Ident, size: u64, stop: &Stop, beat: &dyn Fn(u64)) -> Res<PathBuf> {
        let tmp = self.meta.join("tmp").join(format!("{}.abrir", id.hash));
        fs::create_dir_all(self.meta.join("tmp"))?;
        // O conteúdo passa pelo temporário e pelo arquivo: precisa caber duas vezes.
        if disk::free_space(&self.dir)? < size.saturating_mul(2).saturating_add(FREE_MIN) {
            return Err(io::Error::from(io::ErrorKind::StorageFull).into());
        }
        let (t, done) = (Track::new(&self.ctl, rel, "down", size), AtomicU64::new(0));
        self.api.download(&id.id, &id.hash, size, &tmp, stop, &|n| {
            t.add(n);
            beat(done.fetch_add(n, SeqCst) + n);
        })?;
        Ok(tmp)
    }
}
impl Source for Feed {
    fn open(&self, full: &Path, id: &Ident, size: u64, stop: &Stop, beat: &dyn Fn(u64)) -> Res<PathBuf> {
        let rel = full.strip_prefix(&self.dir).unwrap_or(full).to_string_lossy().into_owned();
        // Duas cópias do mesmo conteúdo abertas juntas: uma de cada vez.
        while !lock(&self.busy).insert(id.hash.clone()) {
            stop.sleep(std::time::Duration::from_millis(100))?;
            beat(0);
        }
        let r = self.get(&rel, id, size, stop, beat);
        lock(&self.busy).remove(&id.hash);
        match &r {
            Ok(_) => self.ctl.hooks.arrived(&rel),
            Err(e) => {
                if e.status() == 404 || e.code() == "changed" {
                    self.ctl.suspect.store(true, SeqCst);
                    self.ctl.stale.store(true, SeqCst);
                }
                let copy = match e {
                    Error::Api { msg, status, code } => Error::api(msg, *status, code),
                    Error::Io(x) => Error::Io(x.raw_os_error().map_or_else(|| x.kind().into(), io::Error::from_raw_os_error)),
                    Error::Stopped => Error::Stopped,
                };
                lock(&self.errs).insert(id.hash.clone(), copy);
                self.ctl.hooks.log(&format!("abrir {rel}: {e}"));
            }
        }
        r
    }
}

fn loosen(dir: &Path) {
    for f in fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = f.path();
        let Ok(s) = stat(&p) else { continue };
        if s.dir {
            loosen(&p);
        }
        if s.cloud && !s.away {
            let _ = cloud::plain(&p);
        }
    }
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Erased {
    pub files: u64,
    /// Espaço que volta (o que está só online não ocupa).
    pub bytes: u64,
    pub kept: Vec<PathBuf>,
}
fn wipe(root: &Path, dir: &Path, safe: &HashMap<String, Base>, dry: bool, step: &dyn Fn(u64), out: &mut Erased) {
    for f in fs::read_dir(dir).into_iter().flatten().flatten() {
        let (p, name) = (f.path(), f.file_name().to_string_lossy().into_owned());
        if name == META && dir == root {
            continue;
        }
        // Atalho para outra pasta: o que está do outro lado não é nosso.
        let st = match stat(&p) {
            Ok(s) if !f.file_type().is_ok_and(|t| t.is_symlink()) => s,
            _ => {
                out.kept.push(p);
                continue;
            }
        };
        if st.dir {
            wipe(root, &p, safe, dry, step, out);
            if !dry {
                let _ = fs::remove_dir(&p); // só se ficou vazia
            }
            continue;
        }
        let rel = key_of(&p.strip_prefix(root).unwrap_or(&p).to_string_lossy());
        let system = matches!(name.to_lowercase().as_str(), "desktop.ini" | "thumbs.db" | ".ds_store");
        let sent = st.away || safe.get(&rel).is_some_and(|b| b.h.is_some() && b.is(&st));
        if !(system || sent) || (!dry && fs::remove_file(&p).is_err()) {
            out.kept.push(p);
        } else if !system {
            out.files += 1;
            out.bytes += if st.away { 0 } else { st.s };
            step(out.files);
        }
    }
}
fn shortcuts(dir: &Path, out: &mut Vec<(PathBuf, Option<String>)>) {
    for f in fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = f.path();
        let Ok(s) = stat(&p) else { continue };
        if s.dir {
            shortcuts(&p, out);
        } else if s.away {
            let id = cloud::ident(&p).map(|i| i.id);
            out.push((p, id));
        }
    }
}

pub fn encode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}
