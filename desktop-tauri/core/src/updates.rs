//! Atualizações: as versões saem no GitHub (workflow desktop.yml). O app lê o
//! latest.yml de lá, baixa o instalador e só o usa se o sha512 conferir.
use crate::api::{Error, Res};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha512};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const FEED: &str = "https://github.com/andrigooliveira/Kastor/releases/latest/download";
const MAX: u64 = 300_000_000;

#[derive(Clone, Debug, PartialEq)]
pub struct Latest {
    pub version: String,
    pub file: String,
    pub sha512: String,
}
#[derive(Clone, Debug)]
pub struct Ready {
    pub version: String,
    pub installer: PathBuf,
}

fn parts(v: &str) -> Option<[u64; 3]> {
    let p: Vec<u64> = v.split('.').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    p.try_into().ok()
}
pub fn newer(a: &str, b: &str) -> bool {
    matches!((parts(a), parts(b)), (Some(a), Some(b)) if a > b)
}
/// O formato do electron-updater, que o app antigo também lê.
pub fn parse(yml: &str) -> Option<Latest> {
    let get = |k: &str| yml.lines().find_map(|l| l.strip_prefix(k)).map(|v| v.trim().trim_matches(['\'', '"']).to_string());
    let l = Latest { version: get("version:")?, file: get("path:")?, sha512: get("sha512:")? };
    parts(&l.version)?;
    let plain = l.file.ends_with(".exe") && l.file.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    plain.then_some(l)
}
fn agent() -> ureq::Agent {
    let mut a = ureq::AgentBuilder::new().redirects(6).timeout_connect(Duration::from_secs(20)).timeout_read(Duration::from_secs(60)).user_agent("reWork-Desktop");
    if let Ok(t) = native_tls::TlsConnector::new() {
        a = a.tls_connector(Arc::new(t));
    }
    a.build()
}
fn bad(e: impl std::fmt::Display) -> Error {
    Error::api(&e.to_string(), 0, "app")
}
fn sum(p: &Path) -> std::io::Result<String> {
    let (mut f, mut h, mut b) = (fs::File::open(p)?, Sha512::new(), vec![0; 1 << 16]);
    loop {
        match f.read(&mut b)? {
            0 => return Ok(STANDARD.encode(h.finalize())),
            n => h.update(&b[..n]),
        }
    }
}
/// Há versão mais nova que `now`? Deixa o instalador conferido em `dir`.
pub fn check(feed: &str, now: &str, dir: &Path) -> Res<Option<Ready>> {
    let a = agent();
    let yml = a.get(&format!("{feed}/latest.yml")).call().map_err(bad)?.into_string()?;
    let l = parse(&yml).ok_or_else(|| bad("latest.yml inesperado"))?;
    if !newer(&l.version, now) {
        let _ = fs::remove_dir_all(dir); // já entrou: o instalador guardado não serve mais
        return Ok(None);
    }
    fs::create_dir_all(dir)?;
    let to = dir.join(&l.file);
    let ready = Ready { version: l.version, installer: to.clone() };
    if sum(&to).is_ok_and(|s| s == l.sha512) {
        return Ok(Some(ready));
    }
    let tmp = dir.join("baixando.tmp");
    let mut from = a.get(&format!("{feed}/{}", l.file)).call().map_err(bad)?.into_reader().take(MAX);
    let mut out = fs::File::create(&tmp)?;
    std::io::copy(&mut from, &mut out)?;
    out.flush()?;
    drop(out);
    if sum(&tmp)? != l.sha512 {
        let _ = fs::remove_file(&tmp);
        return Err(bad("o instalador baixado não confere"));
    }
    fs::rename(&tmp, &to)?;
    Ok(Some(ready))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn versoes() {
        assert!(newer("1.0.0", "0.3.4") && newer("0.3.10", "0.3.9") && !newer("1.0.0", "1.0.0") && !newer("0.9.9", "1.0.0") && !newer("x", "1.0.0"));
    }
    #[test]
    fn manifesto() {
        let y = "version: 1.0.0\nfiles:\n  - url: a.exe\n    sha512: outro\n    size: 1\npath: reWork-Instalador-1.0.0.exe\nsha512: abc==\nreleaseDate: '2026'\n";
        assert_eq!(parse(y), Some(Latest { version: "1.0.0".into(), file: "reWork-Instalador-1.0.0.exe".into(), sha512: "abc==".into() }));
        assert_eq!(parse(&y.replace("path: ", "path: ../")), None);
        assert_eq!(parse("<html>"), None);
    }
}
