//! Só para testes: o motor atrás de uma linha de JSON por comando. Assim os
//! testes do app em Electron (tests/files-sync.test.js) valem para os dois.
use rework_core::api::{Api, Stop};
use rework_core::engine::{Hooks, Opts, SyncRoot};
use rework_core::manager::{Host, Manager, Setup};
use rework_core::{cloud, disk, names};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

static N: AtomicU64 = AtomicU64::new(0);
struct Bin(PathBuf);
impl Hooks for Bin {
    fn trash(&self, full: &Path) -> io::Result<()> {
        let name = full.file_name().unwrap_or_default().to_string_lossy();
        std::fs::rename(full, self.0.join(format!("r{}-{name}", N.fetch_add(1, Ordering::SeqCst))))
    }
    fn log(&self, text: &str) {
        eprintln!("{text}");
    }
}
struct TestHost {
    key: String,
    cloud: bool,
}
impl TestHost {
    fn event(&self, name: &str, data: Value) {
        let mut o = io::stdout().lock();
        let _ = writeln!(o, "{}", json!({ "event": name, "key": self.key, "data": data }));
        let _ = o.flush();
    }
}
impl Host for TestHost {
    fn trash(&self, full: &Path) -> io::Result<()> {
        if full.is_dir() { std::fs::remove_dir_all(full) } else { std::fs::remove_file(full) }
    }
    fn seal(&self, s: &str) -> io::Result<String> {
        Ok(format!("x{s}"))
    }
    fn open(&self, s: &str) -> io::Result<String> {
        Ok(s[1..].into())
    }
    fn notify(&self, title: &str, _: &str) {
        self.event("notify", json!(title));
    }
    fn state(&self, s: Value) {
        self.event("state", s);
    }
    fn log(&self, text: &str) {
        eprintln!("{text}");
    }
    fn on_demand(&self, home: &Path) -> io::Result<bool> {
        self.cloud.then(|| cloud::register(home)).transpose().map(|r| r.is_some())
    }
}
fn say(id: &Value, ok: Value) {
    let mut o = io::stdout().lock();
    let _ = writeln!(o, "{}", json!({ "id": id, "ok": ok }));
    let _ = o.flush();
}

/// O que há na pasta, sem baixar nada: { caminho: { dir, away, hash, ... } }.
fn peek(top: &Path, pre: &str, out: &mut serde_json::Map<String, Value>) {
    for e in std::fs::read_dir(top).into_iter().flatten().flatten() {
        let (name, p) = (e.file_name().to_string_lossy().into_owned(), e.path());
        let Ok(s) = disk::stat(&p) else { continue };
        if names::ignored(&name) {
            continue;
        }
        let rel = format!("{pre}{name}");
        out.insert(rel.clone(), json!({ "dir": s.dir, "away": s.away, "cloud": s.cloud, "insync": s.insync, "pinned": s.pinned, "unpinned": s.unpinned, "size": s.s, "hash": if s.away { cloud::ident(&p).map(|i| i.hash) } else { None } }));
        if s.dir {
            peek(&p, &(rel + "/"), out);
        }
    }
}

fn main() {
    cloud::see_placeholders();
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|a| a == "--peek") {
        let mut out = serde_json::Map::new();
        peek(Path::new(&args[2]), "", &mut out);
        return println!("{}", Value::Object(out));
    }
    let mut conns: HashMap<String, cloud::Conn> = HashMap::new();
    let mut managers: HashMap<String, Arc<Manager>> = HashMap::new();
    let mut roots: HashMap<String, Arc<SyncRoot>> = HashMap::new();
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { return };
        let c: Value = serde_json::from_str(&line).expect("comando");
        let s = |k: &str| c[k].as_str().unwrap_or("").to_string();
        let (id, key) = (c["id"].clone(), s("root"));
        if c["do"] == "new" {
            let mut o = Opts::new(&s("area"), Path::new(&s("dir")), &s("who"));
            o.settle_ms = 0;
            o.hold_min = c["holdMin"].as_u64().unwrap_or(50) as usize;
            o.no_hold = c["noHold"] == true;
            o.cloud = c["cloud"] == true;
            let (dir, on) = (s("dir"), o.cloud);
            let root = Arc::new(SyncRoot::new(Api::new(&s("base"), None, None, "teste"), o, Arc::new(Bin(s("bin").into()))));
            let mut err = None;
            if on {
                drop(conns.remove(&dir)); // o app de antes fechou
                match cloud::register(Path::new(&dir)).and_then(|_| cloud::connect(Path::new(&dir), root.source())) {
                    Ok(x) => drop(conns.insert(dir, x)),
                    Err(e) => err = Some(e.to_string()),
                }
            }
            roots.insert(key, root);
            say(&id, json!(err));
            continue;
        }
        if c["do"] == "off" {
            // Fecha o app: ninguém mais responde ao Windows. "end" também desfaz o registro.
            let dir = s("dir");
            drop(conns.remove(&dir));
            say(&id, json!(c["end"] == true && cloud::unregister(Path::new(&dir)).is_ok()));
            continue;
        }
        if c["do"] == "erase" {
            let r = rework_core::manager::erase(Path::new(&s("config")), c["dry"] == true, &|_| {});
            say(&id, r.map_or_else(|e| json!({ "falhou": e.to_string() }), |e| json!(e)));
            continue;
        }
        if c["do"] == "name" {
            let n = s("name");
            say(&id, json!([names::server_name(&n), names::ok_on_server(&n), names::ok_on_windows(&n), names::ignored(&n), names::with_suffix(&n, " (2)")]));
            continue;
        }
        if c["do"] == "manager" {
            // O servidor de mentira entra pela configuração, como se a pessoa já tivesse digitado.
            let host = TestHost { key: key.clone(), cloud: c["cloud"] == true };
            let m = Manager::new(Setup { config: s("config").into(), home: s("home").into(), agent: "teste".into(), poll: std::time::Duration::from_millis(200), settle_ms: 0 }, Arc::new(host));
            m.start();
            say(&id, m.state());
            managers.insert(key, m);
            continue;
        }
        if let Some(m) = managers.get(&key).cloned() {
            std::thread::spawn(move || {
                let r = match c["do"].as_str().unwrap_or("") {
                    "signin" => m.signed_in(c["token"].as_str().unwrap()).map(|_| Value::Null),
                    "folders" => m.folders(c["org"].as_str().unwrap(), c["area"].as_str().unwrap()),
                    "choose" => m.choose(serde_json::from_value(c["picks"].clone()).unwrap(), c["trash"] == true).map(|k| json!({ "kept": k })),
                    "pause" => m.pause(c["on"] == true).map(|_| Value::Null),
                    "search" => Ok(m.search(c["q"].as_str().unwrap(), 60)),
                    "url" => Ok(json!(m.item_at(Path::new(c["full"].as_str().unwrap())).and_then(|(k, f)| m.web_url(&k, &f)))),
                    "close" => {
                        m.close();
                        Ok(Value::Null)
                    }
                    x => panic!("comando {x}"),
                };
                say(&id, r.unwrap_or_else(|e| json!({ "falhou": e.to_string() })));
            });
            continue;
        }
        let r = roots[&key].clone();
        match c["do"].as_str().unwrap_or("") {
            "prepare" => say(&id, json!(r.prepare().is_ok())),
            "reset" => say(&id, json!(r.reset().is_ok())),
            "touch" => { r.touch(); say(&id, Value::Null) }
            "failRead" => { r.fail_read(c["on"] == true); say(&id, Value::Null) }
            "answer" => { r.answer_hold(c["delete"] == true); say(&id, Value::Null) }
            "sync" => {
                std::thread::spawn(move || {
                    r.sync(&Stop::default());
                    say(&id, json!(r.snapshot()));
                });
            }
            x => panic!("comando {x}"),
        }
    }
}
