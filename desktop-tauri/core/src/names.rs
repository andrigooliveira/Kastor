//! Nomes: o que o servidor aceita, o que o Windows aceita e o que não é arquivo
//! da pessoa. Igual a desktop/lib/names.js e ao cleanName de files-tree.js: se
//! mudar lá, mude aqui.
use unicode_normalization::UnicodeNormalization;

/// Contado como o servidor conta (unidades UTF-16).
pub const NAME_MAX: usize = 180;

pub fn nfc(s: &str) -> String {
    s.nfc().collect()
}
/// O Windows e o servidor não diferenciam maiúsculas.
pub fn key_of(s: &str) -> String {
    nfc(s).to_lowercase()
}
pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}
fn cut16(s: &str, max: usize) -> &str {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        n += c.len_utf16();
        if n > max {
            return &s[..i];
        }
    }
    s
}
// O \s do JavaScript.
fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}
fn bad(c: char) -> bool {
    (c as u32) < 0x20 || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
}
/// `.psd` de `peça.psd`: ponto e de 1 a 10 letras ou números no fim.
fn ext_of(s: &str) -> &str {
    match s.rfind('.') {
        Some(i) if (1..=10).contains(&(s.len() - i - 1)) && s[i + 1..].bytes().all(|b| b.is_ascii_alphanumeric()) => &s[i..],
        _ => "",
    }
}

pub fn server_name(raw: &str) -> String {
    let s: String = nfc(raw).chars().filter(|&c| !bad(c) && c != '\u{7f}').collect();
    let s = s.trim_start_matches(space).trim_end_matches(|c| space(c) || c == '.');
    if len16(s) <= NAME_MAX {
        return s.to_string();
    }
    let ext = ext_of(s);
    cut16(s, NAME_MAX - ext.len()).trim_end_matches(space).to_string() + ext
}
pub fn ok_on_server(name: &str) -> bool {
    server_name(name) == nfc(name)
}
pub fn ok_on_windows(name: &str) -> bool {
    if name.chars().any(bad) || name.ends_with([' ', '.']) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("").to_lowercase();
    let numbered = ["com", "lpt"].iter().any(|p| stem.strip_prefix(p).is_some_and(|r| matches!(r, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")));
    !(numbered || matches!(stem.as_str(), "con" | "prn" | "aux" | "nul"))
}

/// Temporários e travas de programas (Office, Adobe, navegadores) e do sistema.
pub fn ignored(name: &str) -> bool {
    let n = name.to_lowercase();
    matches!(n.as_str(), ".rework" | "desktop.ini" | "thumbs.db" | ".ds_store" | "$recycle.bin" | "system volume information")
        || n.starts_with("~$")
        || n.starts_with("._")
        || (n.starts_with(".~lock.") && n.ends_with('#'))
        || [".tmp", ".idlk", ".laccdb", ".prlock", ".crdownload", ".partial", ".download"].iter().any(|e| n.ends_with(e))
}

/// Põe algo antes da extensão, sem passar do limite do nome.
pub fn with_suffix(name: &str, tail: &str) -> String {
    let ext = ext_of(name);
    let stem = &name[..name.len() - ext.len()];
    let room = NAME_MAX.saturating_sub(len16(tail) + ext.len()).max(1);
    format!("{}{tail}{ext}", cut16(stem, room))
}
pub fn conflict_name(name: &str, who: &str) -> String {
    let who = server_name(who);
    let who = if who.is_empty() { "outra pessoa" } else { &who };
    with_suffix(name, &format!(" (conflito de {who} {})", chrono::Local::now().format("%Y-%m-%d")))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn servidor() {
        for (a, b) in [("a.txt", "a.txt"), (" a.txt", "a.txt"), ("a. ", "a"), ("a<b>.txt", "ab.txt"), ("c\u{327}a\u{303}o.psd", "ção.psd"), ("...", ""), ("a\tb", "ab"), (".env", ".env")] {
            assert_eq!(server_name(a), b);
        }
        let long = server_name(&("x".repeat(200) + ".psd"));
        assert_eq!((long.len(), long.ends_with("x.psd")), (180, true));
        assert!(ok_on_server("c\u{327}a\u{303}o.psd"), "acento decomposto não é nome inválido");
    }
    #[test]
    fn windows() {
        for s in ["con", "NUL.txt", "a.", "a:b", "COM1", "lpt².x", "b "] {
            assert!(!ok_on_windows(s), "{s}");
        }
        for s in ["contrato.txt", "com10", "comum.psd", ".env"] {
            assert!(ok_on_windows(s), "{s}");
        }
    }
    #[test]
    fn ignorados() {
        for s in ["~$relatorio.docx", "x.tmp", "Thumbs.db", "~ai-123.tmp", ".rework", ".~lock.a.odt#", "x.idlk"] {
            assert!(ignored(s), "{s}");
        }
        for s in ["tmp", "relatorio~1.docx", "a.tmp.psd", "~rascunho.txt"] {
            assert!(!ignored(s), "{s}");
        }
    }
    #[test]
    fn conflito() {
        let n = conflict_name("peça.psd", "bia");
        assert!(n.starts_with("peça (conflito de bia 20") && n.ends_with(").psd"), "{n}");
        assert_eq!(len16(&with_suffix(&("é".repeat(178) + ".a"), " (2)")), 180);
        assert_eq!(with_suffix(".env", " (2)"), "(2).env".replace("(2)", " (2)"));
    }
}
