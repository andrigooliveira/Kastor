//! Conversa com o servidor. Todo erro de lá sai como `Error::Api`, com o `code`
//! do servidor ou "offline" quando nem houve resposta.
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug)]
pub enum Error {
    Api { msg: String, status: u16, code: String },
    Io(io::Error),
    /// A pessoa pausou, saiu ou fechou o app.
    Stopped,
}
pub type Res<T> = Result<T, Error>;
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Error::Io(e)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Error::Api { msg, status, code } => write!(f, "{msg} ({status} {code})"),
            Error::Io(e) => write!(f, "{e}"),
            Error::Stopped => write!(f, "interrompido"),
        }
    }
}
impl std::error::Error for Error {}
impl Error {
    pub fn api(msg: &str, status: u16, code: &str) -> Self {
        Error::Api { msg: msg.into(), status, code: code.into() }
    }
    pub fn offline() -> Self {
        Self::api("Sem conexão com o reWork.", 0, "offline")
    }
    pub fn code(&self) -> &str {
        if let Error::Api { code, .. } = self { code } else { "" }
    }
    pub fn status(&self) -> u16 {
        if let Error::Api { status, .. } = self { *status } else { 0 }
    }
}

/// Avisa quem está trabalhando para parar.
#[derive(Clone, Default)]
pub struct Stop(Arc<AtomicBool>);
impl Stop {
    pub fn stop(&self) {
        self.0.store(true, Ordering::SeqCst)
    }
    pub fn clear(&self) {
        self.0.store(false, Ordering::SeqCst)
    }
    pub fn is(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
    pub fn check(&self) -> Res<()> {
        if self.is() { Err(Error::Stopped) } else { Ok(()) }
    }
    pub fn sleep(&self, d: Duration) -> Res<()> {
        let end = Instant::now() + d;
        loop {
            self.check()?;
            match end.checked_duration_since(Instant::now()) {
                Some(left) if !left.is_zero() => std::thread::sleep(left.min(Duration::from_millis(100))),
                _ => return Ok(()),
            }
        }
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
pub fn sha256(b: &[u8]) -> String {
    hex(&Sha256::digest(b))
}
pub fn hash_file(p: &Path, stop: &Stop) -> Res<String> {
    let (mut f, mut h, mut buf) = (File::open(p)?, Sha256::new(), vec![0u8; 1 << 20]);
    loop {
        stop.check()?;
        match f.read(&mut buf)? {
            0 => return Ok(hex(&h.finalize())),
            n => h.update(&buf[..n]),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub id: String,
    pub status: String,
    #[serde(default)]
    pub received: Vec<u64>,
    #[serde(default)]
    pub parts: u64,
    #[serde(default)]
    pub part_size: u64,
    pub node_id: Option<String>,
}
pub struct Send<'a> {
    pub area: &'a str,
    pub parent: Option<&'a str>,
    pub name: &'a str,
    pub size: u64,
    pub hash: &'a str,
    /// Item que este arquivo substitui e o conteúdo que ele tinha.
    pub base: Option<(&'a str, &'a str)>,
    pub conflict: &'a str,
    pub resume: Option<&'a str>,
}

#[derive(Clone)]
pub struct Api {
    base: String,
    token: Option<String>,
    org: Option<String>,
    ua: String,
    agent: ureq::Agent,
}
const JSON_TIMEOUT: Duration = Duration::from_secs(60);

impl Api {
    pub fn new(base: &str, token: Option<&str>, org: Option<&str>, ua: &str) -> Self {
        // Parado por 60 s conta como queda: tenta de novo em vez de esperar para sempre.
        let mut agent = ureq::AgentBuilder::new().redirects(0).timeout_connect(Duration::from_secs(20)).timeout_read(JSON_TIMEOUT).timeout_write(JSON_TIMEOUT);
        // Sem o HTTPS do sistema, só falha quem usa https (e aparece como sem conexão).
        if let Ok(t) = native_tls::TlsConnector::new() {
            agent = agent.tls_connector(Arc::new(t));
        }
        let agent = agent.build();
        Api { base: base.trim_end_matches('/').into(), token: token.map(Into::into), org: org.map(Into::into), ua: ua.into(), agent }
    }
    /// A mesma conexão, falando por outra organização.
    pub fn for_org(&self, org: &str) -> Self {
        Api { org: Some(org.into()), ..self.clone() }
    }
    pub fn raw(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&[u8]>, timeout: Option<Duration>) -> Res<ureq::Response> {
        let mut r = self.agent.request(method, &format!("{}{path}", self.base)).set("User-Agent", &self.ua);
        if let Some(t) = &self.token {
            r = r.set("Authorization", &format!("Bearer {t}"));
        }
        if let Some(o) = &self.org {
            r = r.set("X-Org-Id", o);
        }
        for (k, v) in headers {
            r = r.set(k, v);
        }
        if let Some(t) = timeout {
            r = r.timeout(t);
        }
        let out = match body {
            Some(b) => r.send_bytes(b),
            None => r.call(),
        };
        let res = match out {
            Ok(r) if (200..300).contains(&r.status()) => return Ok(r),
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(ureq::Error::Transport(_)) => return Err(Error::offline()),
        };
        let status = res.status();
        let b: Value = res.into_json().unwrap_or(Value::Null);
        let code = b["code"].as_str().unwrap_or("");
        // 502 a 504: o servidor está reiniciando (deploy). É o mesmo que estar sem conexão.
        let code = if code.is_empty() && (502..=504).contains(&status) { "offline" } else { code };
        let msg = b["error"].as_str().map_or_else(|| format!("O servidor respondeu {status}."), Into::into);
        Err(Error::Api { msg, status, code: code.into() })
    }
    pub fn json(&self, method: &str, path: &str, body: Option<&Value>) -> Res<Value> {
        let b = body.map(|b| b.to_string());
        let h: &[(&str, &str)] = if b.is_some() { &[("Content-Type", "application/json")] } else { &[] };
        let r = self.raw(method, path, h, b.as_ref().map(|b| b.as_bytes()), Some(JSON_TIMEOUT))?;
        // Sem o teto de 10 MB do into_json: uma área grande passa disso.
        serde_json::from_reader(io::BufReader::new(r.into_reader())).map_err(|_| Error::offline())
    }

    /// Baixa para `tmp` e só devolve se o conteúdo for exatamente `hash`.
    /// Continua de onde parou se `tmp` já tiver um pedaço.
    pub fn download(&self, id: &str, hash: &str, size: u64, tmp: &Path, stop: &Stop, on_bytes: &dyn Fn(u64)) -> Res<()> {
        let mut have = fs::metadata(tmp).map_or(0, |m| m.len());
        if have > size {
            fs::remove_file(tmp)?;
            have = 0;
        }
        if have < size || size == 0 {
            let (range, tag) = (format!("bytes={have}-"), format!("\"{hash}\""));
            let mut h = vec![("Accept-Encoding", "identity")];
            if have > 0 {
                h.extend([("Range", range.as_str()), ("If-Range", tag.as_str())]);
            }
            let r = self.raw("GET", &format!("/api/files/nodes/{id}/content"), &h, None, None)?;
            if r.header("etag").map(|e| e.trim_start_matches("W/")) != Some(&tag) {
                return Err(Error::api("O arquivo mudou no servidor.", 409, "changed"));
            }
            if r.status() != 206 {
                have = 0;
            }
            on_bytes(have);
            let mut out = if have > 0 { fs::OpenOptions::new().append(true).open(tmp)? } else { File::create(tmp)? };
            let (mut src, mut buf) = (r.into_reader(), vec![0u8; 256 * 1024]);
            loop {
                stop.check()?;
                let n = src.read(&mut buf).map_err(|_| Error::offline())?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n])?;
                on_bytes(n as u64);
            }
        } else {
            on_bytes(have);
        }
        if hash_file(tmp, stop)? != hash {
            fs::remove_file(tmp)?;
            return Err(Error::api("O download chegou com defeito.", 0, "corrupt"));
        }
        Ok(())
    }

    /// Envia em partes. O servidor confere o hash do conjunto: se o arquivo mudar
    /// no meio, ele recusa. Devolve o id do item no servidor.
    pub fn upload(&self, file: &Path, s: &Send, stop: &Stop, on_start: &dyn Fn(&str), on_bytes: &dyn Fn(u64)) -> Res<String> {
        let parse = |v: Value| serde_json::from_value::<Upload>(v).map_err(|_| Error::api("Resposta inesperada do servidor.", 0, "resposta"));
        let mut u = None;
        if let Some(id) = s.resume {
            match self.json("GET", &format!("/api/files/uploads/{id}"), None) {
                Ok(v) => u = Some(parse(v)?),
                Err(e) if e.status() == 404 => {}
                Err(e) => return Err(e),
            }
        }
        let u = match u {
            Some(u) => u,
            None => {
                let mut sync = json!({ "hash": s.hash, "conflictName": s.conflict });
                if let Some((id, hash)) = s.base {
                    sync["baseId"] = id.into();
                    sync["baseHash"] = hash.into();
                }
                parse(self.json("POST", "/api/files/uploads", Some(&json!({ "area": s.area, "parentId": s.parent, "name": s.name, "size": s.size, "sync": sync })))?)?
            }
        };
        on_start(&u.id);
        let done = |u: Upload| u.node_id.ok_or_else(|| Error::api("Resposta inesperada do servidor.", 0, "resposta"));
        if u.status == "done" {
            return done(u);
        }
        let mut f = File::open(file)?;
        for n in 0..u.parts {
            stop.check()?;
            let at = n * u.part_size;
            let len = u.part_size.min(s.size.saturating_sub(at));
            if !u.received.contains(&n) {
                let mut buf = vec![0u8; len as usize];
                f.seek(SeekFrom::Start(at))?;
                f.read_exact(&mut buf).map_err(|e| if e.kind() == io::ErrorKind::UnexpectedEof { Error::api("O arquivo mudou durante o envio.", 409, "mismatch") } else { e.into() })?;
                self.raw("PUT", &format!("/api/files/uploads/{}/parts/{n}", u.id), &[("Content-Type", "application/octet-stream"), ("X-Part-Sha256", &sha256(&buf))], Some(&buf), Some(Duration::from_secs(30 * 60)))?;
            }
            on_bytes(len);
        }
        drop(f);
        loop {
            stop.check()?;
            let r = parse(self.json("POST", &format!("/api/files/uploads/{}/finish", u.id), Some(&json!({})))?)?;
            if r.status == "done" {
                return done(r);
            }
            stop.sleep(Duration::from_secs(2))?;
        }
    }
}
