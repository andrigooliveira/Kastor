//! A janela do instalador e do desinstalador (desktop/ui/instalador.*).
//!
//! Ela só pergunta e mostra. Quem instala é o próprio instalador (NSIS) em modo
//! silencioso, o mesmo da atualização automática: ver instalador/ganchos.nsh, que
//! abre esta janela a partir de uma cópia temporária do programa.
//!   --instalador <instalador.exe>     --desinstalador <pasta do programa>
use crate::{lock, test_dir, ID, NAME};
use rework_core::manager;
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager as _, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

/// O NSIS lê: com ela, avisa em que passo está e não abre o app no fim.
const STEP_FILE: &str = "REWORK_TELA";
const NO_WINDOW: u32 = 0x0800_0000;
/// Sem o componente de janelas da web (WebView2): o NSIS segue com as telas dele.
const NO_WEBVIEW: i32 = 3;

pub struct Tela {
    handle: AppHandle,
    /// O instalador; nada quando a janela é a do desinstalador.
    setup: Option<PathBuf>,
    /// Instalado agora: (pasta, versão).
    now: Mutex<Option<(PathBuf, String)>>,
    busy: AtomicBool,
    kept: Mutex<Option<PathBuf>>,
}
type Out = Result<Value, String>;

fn var(name: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(name).unwrap_or_default())
}
fn data_dir() -> PathBuf {
    test_dir().map_or_else(|| var("APPDATA").join(ID), |d| d.join("dados"))
}
fn config() -> PathBuf {
    data_dir().join("config.json")
}
fn default_home() -> PathBuf {
    test_dir().unwrap_or_else(|| var("USERPROFILE")).join(NAME)
}
fn exe_in(dir: &Path) -> PathBuf {
    dir.join(format!("{NAME}.exe"))
}
fn installed() -> Option<(PathBuf, String)> {
    let k = RegKey::predef(HKEY_CURRENT_USER).open_subkey(format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{NAME}")).ok()?;
    let dir = PathBuf::from(k.get_value::<String, _>("InstallLocation").ok()?.trim_matches('"'));
    exe_in(&dir).is_file().then(|| (dir, k.get_value("DisplayVersion").unwrap_or_default()))
}
/// O app anterior, em Electron: o instalador troca sozinho.
fn older() -> bool {
    var("LOCALAPPDATA").join(r"Programs\rework-desktop\Uninstall reWork.exe").is_file()
}

/// Fecha o app e só segue com ele fechado de verdade.
fn close_app(dir: &Path) -> Result<(), String> {
    let _ = Command::new("taskkill").args(["/F", "/IM", &format!("{NAME}.exe")]).creation_flags(NO_WINDOW).output();
    let exe = exe_in(dir);
    for _ in 0..40 {
        // Um programa aberto não aceita ser gravado.
        match fs::OpenOptions::new().write(true).open(&exe) {
            Ok(_) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(_) => std::thread::sleep(Duration::from_millis(150)),
        }
    }
    Err("O reWork ainda está aberto. Feche pelo ícone perto do relógio e tente de novo.".into())
}

/// A pasta escolhida vira "<pasta>\reWork", e tem que servir para o programa.
fn place(chosen: &str, now: Option<&Path>) -> Result<PathBuf, String> {
    let p: PathBuf = PathBuf::from(chosen.trim().trim_matches('"').replace('/', "\\")).components().collect();
    let rest: String = p.to_string_lossy().chars().skip(2).collect();
    let full = p.is_absolute() && matches!(p.components().next(), Some(Component::Prefix(_))) && !p.components().any(|c| c == Component::ParentDir);
    if !full || rest.contains(|c| "<>:\"|?*".contains(c)) {
        return Err("Escreva o caminho completo, como C:\\Programas.".into());
    }
    let p = if p.file_name().is_some_and(|n| n.eq_ignore_ascii_case(NAME)) { p } else { p.join(NAME) };
    if now == Some(p.as_path()) {
        return Ok(p);
    }
    let low = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    let homes = [Some(default_home()), manager::home_of(&config())];
    if homes.iter().flatten().any(|h| low(&p).starts_with(low(h))) || p.ancestors().any(|d| d.join(".rework").exists()) {
        return Err("Esta é a pasta dos seus arquivos. Escolha outro lugar para o programa.".into());
    }
    if fs::read_dir(&p).is_ok_and(|mut d| d.next().is_some()) && !exe_in(&p).exists() {
        return Err("Já existe uma pasta reWork com outros arquivos aqui. Escolha outro lugar.".into());
    }
    // Dá para gravar? O que criar para descobrir, sai.
    let made: Vec<PathBuf> = p.ancestors().take_while(|d| !d.exists()).map(Into::into).collect();
    let probe = p.join("rework-teste.tmp");
    let ok = fs::create_dir_all(&p).and_then(|_| fs::write(&probe, "")).and_then(|_| fs::remove_file(&probe));
    for d in made {
        let _ = fs::remove_dir(d);
    }
    match ok {
        Ok(()) => Ok(p),
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => Err("O Windows não deixa gravar nesta pasta sem ser administrador. Escolha outra.".into()),
        Err(_) => Err("Não dá para usar esta pasta. Confira se o disco está conectado.".into()),
    }
}
fn free(dir: &Path) -> Option<u64> {
    let d = dir.ancestors().find(|d| d.exists())?;
    let mut n = 0;
    // SAFETY: o caminho vive até o fim da chamada; a saída é um número nosso.
    unsafe { windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(&windows::core::HSTRING::from(d.as_os_str()), Some(&mut n), None, None) }.ok()?;
    Some(n)
}

impl Tela {
    fn window(&self) -> Option<WebviewWindow> {
        self.handle.get_webview_window("main")
    }
    fn step(&self, percent: u64, text: &str) {
        if let Some(w) = self.window() {
            let _ = w.eval(format!("window.__passo?.({percent},{})", json!(text)));
        }
    }
    fn info(&self) -> Value {
        let now = lock(&self.now).clone();
        let dir = now.as_ref().map_or_else(|| var("LOCALAPPDATA").join(NAME), |n| n.0.clone());
        json!({
            "mode": if self.setup.is_some() { "install" } else { "uninstall" },
            "version": env!("CARGO_PKG_VERSION"),
            "installed": now.as_ref().map(|n| json!({ "dir": n.0, "version": n.1 })),
            "older": older(),
            "dir": dir,
            "home": manager::home_of(&config()).filter(|h| h.is_dir()),
        })
    }
    fn install(&self, dir: &Path) -> Out {
        let setup = self.setup.clone().ok_or("Abra o instalador do reWork.")?;
        let me = std::env::current_exe().map_err(|e| e.to_string())?;
        let want = fs::metadata(&me).map(|m| m.len()).unwrap_or(1).max(1);
        if free(dir).is_some_and(|f| f < want * 2) {
            return Err("Não há espaço livre neste disco.".into());
        }
        let was = lock(&self.now).clone();
        self.step(4, "Fechando o reWork");
        close_app(was.as_ref().map_or(dir, |w| &w.0))?;
        let steps = me.with_file_name("passo.txt");
        let _ = fs::remove_file(&steps);
        self.step(8, "Preparando");
        // /D tem que ser o último e vai sem aspas, mesmo com espaços: é assim no NSIS.
        let mut c = Command::new(setup).arg("/S").raw_arg(format!("/D={}", dir.display())).env(STEP_FILE, &steps).spawn().map_err(|e| format!("O instalador não abriu: {e}"))?;
        let code = loop {
            if let Some(s) = c.try_wait().map_err(|e| e.to_string())? {
                break s;
            }
            match fs::read_to_string(&steps).unwrap_or_default().trim() {
                "antigo" => self.step(15, "Trocando a versão anterior"),
                "copiar" => {
                    let got = fs::metadata(exe_in(dir)).map(|m| m.len()).unwrap_or(0).min(want);
                    self.step(20 + 60 * got / want, "Copiando o programa");
                }
                "fim" => self.step(92, "Criando os atalhos"),
                _ => {}
            }
            std::thread::sleep(Duration::from_millis(60));
        };
        // O NSIS em silêncio não conta tudo o que deu errado: confere o resultado.
        let got = fs::metadata(exe_in(dir)).map(|m| m.len()).unwrap_or(0);
        if !code.success() || got != want || !dir.join("uninstall.exe").is_file() {
            return Err("A instalação não terminou. Feche o reWork, se estiver aberto, e tente de novo.".into());
        }
        if let Some((old, _)) = was.filter(|w| w.0 != dir) {
            // Mudou de lugar: do antigo saem só os nossos dois arquivos.
            let _ = fs::remove_file(exe_in(&old));
            let _ = fs::remove_file(old.join("uninstall.exe"));
            let _ = fs::remove_dir(old);
        }
        *lock(&self.now) = Some((dir.into(), env!("CARGO_PKG_VERSION").into()));
        self.step(100, "Pronto");
        Ok(json!({ "dir": dir }))
    }
    fn uninstall(&self, erase: bool) -> Out {
        let (dir, _) = lock(&self.now).clone().ok_or("O reWork não está instalado.")?;
        self.step(4, "Fechando o reWork");
        close_app(&dir)?;
        let home = manager::home_of(&config());
        let mut out = json!({ "erased": erase, "home": home, "kept": 0 });
        if erase {
            let total = manager::erase(&config(), true, &|_| {}).map_err(|e| format!("Nada foi apagado: {e}"))?.files.max(1);
            let r = manager::erase(&config(), false, &|n| {
                if n % 20 == 0 || n == total {
                    self.step(10 + 60 * n.min(total) / total, "Apagando os arquivos deste computador");
                }
            }).map_err(|e| format!("Nem tudo foi apagado neste computador: {e}"))?;
            out["files"] = r.files.into();
            out["kept"] = r.kept.len().into();
            *lock(&self.kept) = r.kept.first().and_then(|_| home.clone());
        }
        self.step(75, "Removendo o programa");
        // "_?=" faz o desinstalador trabalhar no lugar e esperar; o que ele não apaga
        // (ele mesmo e a pasta) sai aqui.
        let un = dir.join("uninstall.exe");
        let s = Command::new(&un).arg("/S").raw_arg(format!("_?={}", dir.display())).status().map_err(|e| format!("O desinstalador não abriu: {e}"))?;
        if !s.success() || exe_in(&dir).exists() {
            return Err("O programa não saiu por completo. Tente de novo.".into());
        }
        self.step(95, "Terminando");
        let _ = fs::remove_file(un);
        let _ = fs::remove_dir(&dir);
        if erase {
            // Conta, histórico e registros deste computador.
            let _ = fs::remove_dir_all(data_dir());
            if test_dir().is_none() {
                let _ = fs::remove_dir_all(var("LOCALAPPDATA").join(ID));
            }
        }
        *lock(&self.now) = None;
        self.step(100, "Pronto");
        Ok(out)
    }
    fn act(&self, name: &str, arg: &Value) -> Out {
        let now = lock(&self.now).clone();
        Ok(match name {
            "info" => self.info(),
            "pick" => {
                let mut d = rfd::FileDialog::new().set_title("Onde instalar o reWork");
                if let Some(w) = self.window() {
                    d = d.set_parent(&w);
                }
                d.pick_folder().map_or(Value::Null, |p| json!(if p.file_name().is_some_and(|n| n.eq_ignore_ascii_case(NAME)) { p } else { p.join(NAME) }))
            }
            "install" | "repair" => {
                let dir = match now.as_ref().filter(|_| name == "repair") {
                    Some(n) => n.0.clone(),
                    None => place(arg.as_str().unwrap_or(""), now.as_ref().map(|n| n.0.as_path()))?,
                };
                return self.alone(|| self.install(&dir));
            }
            "count" => json!(manager::erase(&config(), true, &|_| {}).map_err(|e| e.to_string())?),
            "uninstall" => return self.alone(|| self.uninstall(arg == true)),
            "start" => {
                let (dir, _) = now.ok_or("O reWork não está instalado.")?;
                Command::new(exe_in(&dir)).current_dir(&dir).spawn().map_err(|e| format!("O reWork não abriu: {e}"))?;
                self.handle.exit(0);
                Value::Null
            }
            "kept" => {
                if let Some(d) = lock(&self.kept).clone() {
                    let _ = tauri_plugin_opener::open_path(d, None::<&str>);
                }
                Value::Null
            }
            "close" => {
                if !self.busy.load(SeqCst) {
                    self.handle.exit(0);
                }
                Value::Null
            }
            _ => return Err(format!("pedido desconhecido: {name}")),
        })
    }
    fn alone(&self, f: impl FnOnce() -> Out) -> Out {
        if self.busy.swap(true, SeqCst) {
            return Err("Já está em andamento.".into());
        }
        let r = f();
        self.busy.store(false, SeqCst);
        r
    }
}

#[tauri::command]
async fn tela(app: tauri::State<'_, Arc<Tela>>, name: String, arg: Value) -> Result<Value, ()> {
    let t = app.inner().clone();
    let r = tauri::async_runtime::spawn_blocking(move || t.act(&name, &arg)).await;
    Ok(match r {
        Ok(Ok(v)) => json!({ "ok": v }),
        Ok(Err(e)) => json!({ "error": e }),
        Err(e) => json!({ "error": e.to_string() }),
    })
}

/// Pediram a janela do instalador? Devolve o código de saída.
pub fn run(args: &[String], ctx: impl FnOnce() -> tauri::Context) -> Option<i32> {
    let after = |flag: &str| args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).map(PathBuf::from);
    let (setup, gone) = (after("--instalador"), after("--desinstalador"));
    if setup.is_none() && gone.is_none() {
        return None;
    }
    if tauri::webview_version().is_err() {
        return Some(NO_WEBVIEW);
    }
    let now = gone.filter(|d| exe_in(d).is_file()).map(|d| (d, String::new())).or_else(installed);
    let mut ctx = ctx();
    ctx.config_mut().identifier += ".instalador";
    let title = if setup.is_some() { "Instalar o reWork" } else { "Desinstalar o reWork" };
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![tela, crate::drag, crate::minimize])
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                if w.app_handle().state::<Arc<Tela>>().busy.load(SeqCst) {
                    api.prevent_close(); // no meio do trabalho, não
                }
            }
        })
        .setup(move |t| {
            let h = t.handle().clone();
            h.manage(Arc::new(Tela { handle: h.clone(), setup, now: Mutex::new(now), busy: false.into(), kept: Mutex::default() }));
            let w = WebviewWindowBuilder::new(&h, "main", WebviewUrl::App("instalador.html".into()))
                .title(title).inner_size(600.0, 460.0).center().resizable(false).maximizable(false)
                .decorations(false).shadow(true)
                .data_directory(std::env::current_exe()?.with_file_name("janela"))
                .on_navigation(|u| u.host_str() == Some("tauri.localhost") || u.scheme() == "tauri")
                .build()?;
            let _ = w.set_focus();
            Ok(())
        })
        .build(ctx);
    Some(app.map_or(NO_WEBVIEW, |a| a.run_return(|_, _| {})))
}
