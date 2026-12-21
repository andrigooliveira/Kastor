//! reWork para Windows: bandeja, janela e ligação com o gerenciador (core).
//! A interface é a de desktop/ui; o que ela pede chega em `act`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(windows)]
mod tela;
#[cfg(windows)]
mod win;

use rework_core::manager::{Host, Manager, Setup};
use rework_core::updates::{self, Ready};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, ContextMenu, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager as _, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

/// Os mesmos valores estão em tauri.conf.json.
pub const NAME: &str = "reWork";
pub const ID: &str = "br.rework.desktop";
const FROM_EXPLORER: [&str; 4] = ["--offline", "--online", "--link", "--web"];
fn name(test: bool) -> &'static str {
    if test { "reWork (teste)" } else { NAME }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// REWORK_TESTE: pasta de teste. Nada fora dela é tocado (início automático,
/// navegador), e a pasta aparece no Explorer como "reWork (teste)".
fn test_dir() -> Option<PathBuf> {
    std::env::var_os("REWORK_TESTE").filter(|v| !v.is_empty()).map(PathBuf::from)
}

struct App {
    handle: AppHandle,
    m: OnceLock<Arc<Manager>>,
    data: PathBuf,
    test: bool,
    tray: Mutex<Option<TrayIcon>>,
    painted: Mutex<String>,
    icons: Mutex<HashMap<String, Option<String>>>,
    /// Arquivo do menu dos três pontinhos que está aberto: (chave, arquivo).
    menu_for: Mutex<Option<(String, String)>>,
    /// Versão nova, já baixada e conferida.
    update: Mutex<Option<Ready>>,
}
impl App {
    fn m(&self) -> &Arc<Manager> {
        self.m.get().expect("gerenciador pronto")
    }
    fn log(&self, text: &str) {
        let f = self.data.join("log.txt");
        if fs::metadata(&f).is_ok_and(|m| m.len() > 2_000_000) {
            let _ = fs::rename(&f, self.data.join("log.txt.old"));
        }
        if let Ok(mut o) = fs::OpenOptions::new().create(true).append(true).open(&f) {
            let _ = writeln!(o, "{} {text}", chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        }
    }
    fn window(&self) -> Option<WebviewWindow> {
        self.handle.get_webview_window("main")
    }
    fn send(&self, kind: &str, v: &Value) {
        if let Some(w) = self.window() {
            let _ = w.eval(format!("window.__rw?.('{kind}',{v})"));
        }
    }
    fn show(&self) {
        if let Some(w) = self.window() {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
    fn go(&self, page: &str) {
        self.show();
        self.send("go", &json!(page));
    }
    fn view(&self, mut s: Value) -> Value {
        s["version"] = env!("CARGO_PKG_VERSION").into();
        s["os"] = if cfg!(target_os = "macos") { "mac" } else { "win" }.into();
        s["update"] = lock(&self.update).as_ref().map_or(Value::Null, |u| json!({ "version": u.version, "ready": true }));
        s["auto"] = if self.test { Value::Null } else { auto().into() };
        s
    }
    fn web(&self, url: &str) {
        let local = ["http://localhost:", "http://127.0.0.1:", "http://localhost/", "http://127.0.0.1/"].iter().any(|p| url.starts_with(p));
        if !(url.starts_with("https://") || local) {
            return;
        }
        if self.test {
            return self.log(&format!("abriria {url}"));
        }
        if let Err(e) = tauri_plugin_opener::open_url(url, None::<&str>) {
            self.log(&format!("navegador: {e}"));
        }
    }
    fn open(&self, p: &Path) {
        let p = if p.exists() { p } else { p.parent().unwrap_or(p) };
        if let Err(e) = tauri_plugin_opener::open_path(p, None::<&str>) {
            self.log(&format!("abrir: {e}"));
        }
    }
    fn reveal(&self, p: &Path) {
        if !p.exists() {
            return self.open(p);
        }
        if let Err(e) = tauri_plugin_opener::reveal_item_in_dir(p) {
            self.log(&format!("mostrar: {e}"));
        }
    }
    fn open_home(&self) {
        let h = self.m().home();
        let _ = fs::create_dir_all(&h);
        self.open(&h);
    }
    /// Caminho de um item dentro de uma das pastas sincronizadas; fora delas, nada.
    fn file_of(&self, key: &str, file: &str) -> Option<PathBuf> {
        let dir = self.m().root_dir(key)?;
        Path::new(file).components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)).then(|| dir.join(file))
    }
    fn say(&self, title: &str, body: &str, page: Option<&'static str>) {
        #[cfg(windows)]
        {
            use tauri_winrt_notification::Toast;
            let h = self.handle.clone();
            // Sem o atalho do instalador, o Windows só aceita um nome já conhecido.
            let id = if self.test || cfg!(debug_assertions) { Toast::POWERSHELL_APP_ID } else { ID };
            let r = Toast::new(id).title(title).text1(body).on_activated(move |_| {
                if let Some(p) = page {
                    h.state::<Arc<App>>().go(p);
                }
                Ok(())
            }).show();
            if let Err(e) = r {
                self.log(&format!("notificação: {e}"));
            }
        }
        #[cfg(not(windows))]
        self.log(&format!("{title}: {body} {page:?}"));
    }
    /// Pergunta por cima da janela. Devolve o botão escolhido.
    fn ask(&self, message: &str, detail: &str, buttons: rfd::MessageButtons) -> String {
        let mut d = rfd::MessageDialog::new().set_title(name(self.test)).set_description(format!("{message}\n\n{detail}")).set_buttons(buttons);
        if let Some(w) = self.window() {
            d = d.set_parent(&w);
        }
        match d.show() {
            rfd::MessageDialogResult::Custom(s) => s,
            _ => String::new(),
        }
    }
    /// Instala a versão baixada. O instalador troca o programa e, com `back`, abre de novo.
    fn install(&self, back: Option<&str>) -> bool {
        let Some(u) = lock(&self.update).take() else { return false };
        // Uma tentativa sozinha por versão: se não der certo, só pelo botão.
        let _ = fs::write(self.data.join("atualizou.txt"), &u.version);
        self.log(&format!("atualização: instalando {}", u.version));
        let mut c = std::process::Command::new(&u.installer);
        c.args(["/S", "/UPDATE"]);
        if let Some(args) = back.filter(|_| !self.test) {
            c.arg("/R");
            if !args.is_empty() {
                c.args(["/ARGS", args]);
            }
        }
        c.spawn().map_err(|e| self.log(&format!("atualização: {e}"))).is_ok()
    }
    /// Olha na abertura e a cada 4 horas. Baixa sozinho; entra ao reiniciar.
    fn updates(&self, quiet: bool) {
        let feed = if self.test { std::env::var("REWORK_FEED").unwrap_or_default() } else { updates::FEED.into() };
        if feed.is_empty() || (cfg!(debug_assertions) && !self.test) || !cfg!(windows) {
            return;
        }
        let mut quiet = quiet;
        std::thread::sleep(Duration::from_secs(if self.test { 1 } else { 10 }));
        loop {
            match updates::check(&feed, env!("CARGO_PKG_VERSION"), &self.data.join("atualizacao")) {
                Ok(Some(u)) => {
                    let v = u.version.clone();
                    let known = lock(&self.update).replace(u).is_some_and(|x| x.version == v);
                    let tried = fs::read_to_string(self.data.join("atualizou.txt")).is_ok_and(|t| t.trim() == v);
                    if quiet && !tried {
                        // Acabou de ligar o computador e ninguém abriu a janela: entra já.
                        return self.quit_with(Some("--oculto"));
                    }
                    if !known {
                        self.m().notify("Atualização do reWork pronta", &format!("A versão {v} entra quando você reiniciar o app (ou na próxima vez que ligar o computador)."));
                    }
                }
                Ok(None) => {}
                Err(e) => self.log(&format!("atualização: {e}")),
            }
            quiet = false;
            std::thread::sleep(Duration::from_secs(4 * 3600));
        }
    }
    fn quit_with(&self, back: Option<&str>) {
        self.m().close();
        self.install(back);
        *lock(&self.tray) = None;
        self.handle.exit(0);
    }
    fn quit(&self) {
        self.quit_with(None);
    }
    /// Botão direito no Explorer: ver `win::menu`.
    fn from_explorer(&self, args: &[String]) -> bool {
        let flag = args.iter().find(|a| FROM_EXPLORER.contains(&a.as_str()));
        let target = args.iter().skip(1).rev().map(PathBuf::from).find(|p| p.is_absolute());
        let (Some(flag), Some(full)) = (flag, target) else { return false };
        let m = self.m();
        let name = full.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if flag == "--offline" || flag == "--online" {
            if !m.set_offline(&full, flag == "--offline") {
                self.say("Esta pasta não está sincronizando", &format!("Escolha {name} no reWork para usar esta opção."), Some("settings"));
            }
            return true;
        }
        let url = if full == m.home() { Some(m.server() + "/files") } else { m.item_at(&full).and_then(|(k, f)| m.web_url(&k, &f)) };
        let Some(url) = url else {
            self.say("Ainda não está no reWork", &format!("{name} ainda não foi enviado. Espere sincronizar e tente de novo."), None);
            return true;
        };
        if flag == "--web" {
            self.web(&url);
        } else if self.copy(&url) {
            self.say("Link copiado", &format!("O link de {name} está na área de transferência. Só abre para quem tem acesso no reWork."), None);
        }
        true
    }
    fn copy(&self, text: &str) -> bool {
        if self.test {
            self.log(&format!("copiaria {text}"));
            return true;
        }
        arboard::Clipboard::new().and_then(|mut c| c.set_text(text)).map_err(|e| self.log(&format!("copiar: {e}"))).is_ok()
    }
}
#[cfg(windows)]
fn auto() -> bool {
    win::auto()
}
#[cfg(not(windows))]
fn auto() -> bool {
    false
}

struct Shell(Arc<App>);
impl Host for Shell {
    fn trash(&self, full: &Path) -> io::Result<()> {
        trash::delete(full).map_err(|e| match std::fs::OpenOptions::new().write(true).open(full) {
            Err(x) if full.is_file() => x, // aberto em outro programa: o motor espera
            _ => io::Error::other(e.to_string()),
        })
    }
    #[cfg(windows)]
    fn seal(&self, s: &str) -> io::Result<String> {
        win::seal(s)
    }
    #[cfg(windows)]
    fn open(&self, s: &str) -> io::Result<String> {
        win::unseal(s)
    }
    #[cfg(not(windows))]
    fn seal(&self, _: &str) -> io::Result<String> {
        Err(io::ErrorKind::Unsupported.into())
    }
    #[cfg(not(windows))]
    fn open(&self, _: &str) -> io::Result<String> {
        Err(io::ErrorKind::Unsupported.into())
    }
    fn notify(&self, title: &str, body: &str) {
        self.0.say(title, body, Some("notifications"));
    }
    fn state(&self, s: Value) {
        paint(&self.0, &s);
        let v = self.0.view(s);
        self.0.send("state", &v);
    }
    fn log(&self, text: &str) {
        self.0.log(text);
    }
    #[cfg(windows)]
    fn on_demand(&self, home: &Path) -> io::Result<bool> {
        let icon = format!("{},0", std::env::current_exe()?.display());
        win::register(home, &icon, env!("CARGO_PKG_VERSION"), name(self.0.test))?;
        self.0.log(&format!("sob demanda: {}", home.display()));
        if let Err(e) = win::menu(home, &self.0.data.join("icones"), name(self.0.test)) {
            self.0.log(&format!("menu do Explorer: {e}"));
        }
        Ok(true)
    }
}

/* ── Bandeja ── */
fn text(phase: &str) -> &'static str {
    match phase {
        "signedout" => "Não conectado",
        "paused" => "Pausado",
        "offline" => "Sem conexão",
        "empty" => "Nenhuma pasta escolhida",
        "attention" => "Precisa de você",
        "syncing" => "Sincronizando",
        _ => "Tudo sincronizado",
    }
}
fn paint(a: &Arc<App>, s: &Value) {
    let (phase, n) = (s["phase"].as_str().unwrap_or("").to_string(), s["left"]["files"].as_u64().unwrap_or(0));
    let now = format!("{phase} {n}");
    if std::mem::replace(&mut *lock(&a.painted), now.clone()) == now {
        return;
    }
    let img: &[u8] = match phase.as_str() {
        "ok" => include_bytes!("../../../desktop/assets/tray-ok@2x.png"),
        "syncing" => include_bytes!("../../../desktop/assets/tray-sync@2x.png"),
        "attention" => include_bytes!("../../../desktop/assets/tray-alert@2x.png"),
        _ => include_bytes!("../../../desktop/assets/tray-off@2x.png"),
    };
    let left = match n {
        0 => String::new(),
        1 => ", falta 1 arquivo".into(),
        n => format!(", faltam {n} arquivos"),
    };
    let tip = format!("{}: {}{}", name(a.test), text(&phase), if phase == "syncing" { left } else { String::new() });
    let (h, on, paused) = (a.handle.clone(), phase != "signedout", phase == "paused");
    let a2 = a.clone();
    let _ = a.handle.run_on_main_thread(move || {
        let t = lock(&a2.tray);
        let Some(t) = t.as_ref() else { return };
        let _ = Image::from_bytes(img).map(|i| t.set_icon(Some(i)));
        let _ = t.set_tooltip(Some(tip));
        if let Ok(m) = tray_menu(&h, text(&phase), on, paused, a2.test) {
            let _ = t.set_menu(Some(m));
        }
    });
}
fn tray_menu(h: &AppHandle, head: &str, on: bool, paused: bool, test: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, text: &str, on: bool| MenuItem::with_id(h, id, text, on, None::<&str>);
    let line = || PredefinedMenuItem::separator(h);
    Menu::with_items(h, &[
        &item("estado", head, false)?, &line()?,
        &item("pasta", "Abrir a pasta reWork", on)?, &item("web", "Abrir o reWork no navegador", on)?,
        &item("janela", "Mostrar a janela", true)?, &item("preferencias", "Preferências", on)?, &line()?,
        &item("pausa", if paused { "Continuar a sincronizar" } else { "Pausar" }, on)?,
        &CheckMenuItem::with_id(h, "ligar", "Abrir ao ligar o computador", !test, !test && auto(), None::<&str>)?, &line()?,
        &item("sair", "Sair", true)?,
    ])
}
fn on_menu(a: &Arc<App>, id: &str) {
    match id {
        "pasta" => a.open_home(),
        "web" => a.web(&(a.m().server() + "/files")),
        "janela" => a.show(),
        "preferencias" => a.go("settings"),
        "pausa" => {
            let on = a.m().state()["phase"] != "paused";
            if let Err(e) = a.m().pause(on) {
                a.log(&format!("pausa: {e}"));
            }
        }
        "ligar" => {
            #[cfg(windows)]
            if let Err(e) = win::set_auto(!win::auto()) {
                a.log(&format!("início automático: {e}"));
            }
            lock(&a.painted).clear();
            a.m().changed();
        }
        "sair" => a.quit(),
        x if x.starts_with("f-") => {
            let Some((key, file)) = lock(&a.menu_for).take() else { return };
            let Some(f) = a.file_of(&key, &file) else { return };
            match x {
                "f-abrir" => a.open(&f),
                "f-mostrar" => a.reveal(&f),
                "f-web" => {
                    if let Some(u) = a.m().web_url(&key, &file) {
                        a.web(&u);
                    }
                }
                _ => drop(a.copy(&f.to_string_lossy())),
            }
        }
        _ => {}
    }
}

/* ── O que a interface pede ── */
fn act_now(a: &Arc<App>, name: &str, arg: &Value) -> rework_core::api::Res<Value> {
    let m = a.m();
    let s = |k: &str| arg[k].as_str().unwrap_or("");
    let on = |k: &str| arg[k] == true;
    let nothing = Ok(Value::Null);
    match name {
        "state" => Ok(a.view(m.state())),
        "connect" => m.connect(s("server"), &|u| a.web(u)),
        "cancel" => {
            m.cancel_connect();
            nothing
        }
        "code" => m.code(s("code"), on("recovery")),
        "choices" => m.choices(),
        "folders" => m.folders(s("org"), s("area")),
        "choose" => {
            let removed = arg["removed"].as_u64().unwrap_or(0);
            let mut trash = false;
            if removed > 0 {
                let title = if removed == 1 { "Uma pasta vai parar de sincronizar".into() } else { format!("{removed} pastas vão parar de sincronizar") };
                let detail = if m.state()["onDemand"] == true { "No reWork nada muda. Os arquivos só online saem deste computador. O que fazer com os que já foram baixados?" } else { "No reWork nada muda. O que fazer com a cópia que está neste computador?" };
                match a.ask(&title, detail, rfd::MessageButtons::YesNoCancelCustom("Manter no computador".into(), "Mandar para a Lixeira".into(), "Cancelar".into())).as_str() {
                    "Manter no computador" => {}
                    "Mandar para a Lixeira" => trash = true,
                    _ => return Ok(json!({ "canceled": true })),
                }
            }
            let picks = serde_json::from_value(arg["picks"].clone()).map_err(|e| rework_core::api::Error::api(&e.to_string(), 0, "app"))?;
            let kept = m.choose(picks, trash)?;
            if trash && !kept.is_empty() {
                a.ask("Algumas cópias ficaram no computador", &format!("Havia algo ainda não sincronizado, ou um arquivo aberto, em: {}. Elas pararam de sincronizar, mas não foram para a Lixeira.", kept.join(", ")), rfd::MessageButtons::Ok);
            }
            Ok(json!({ "kept": kept }))
        }
        "home" => {
            let mut d = rfd::FileDialog::new().set_title("Onde guardar a pasta reWork");
            if let Some(p) = m.home().parent() {
                d = d.set_directory(p);
            }
            if let Some(w) = a.window() {
                d = d.set_parent(&w);
            }
            if let Some(p) = d.pick_folder() {
                m.set_home(&p)?;
            }
            Ok(json!(m.home()))
        }
        "openHome" => {
            a.open_home();
            nothing
        }
        "openWeb" => {
            a.web(&(m.server() + "/files"));
            nothing
        }
        "openRoot" => {
            if let Some(d) = m.root_dir(s("key")) {
                a.open(&d);
            }
            nothing
        }
        "reveal" => {
            if let Some(x) = arg["i"].as_u64().and_then(|i| m.activity(i as usize)).filter(|x| x.full.starts_with(m.home())) {
                a.reveal(&x.full);
            }
            nothing
        }
        "openFile" => {
            if let Some(f) = a.file_of(s("key"), s("file")) {
                a.open(&f);
            }
            nothing
        }
        "revealItem" | "revealFile" => {
            if let Some(f) = a.file_of(s("key"), s("file")) {
                a.reveal(&f);
            }
            nothing
        }
        "webItem" => {
            if let Some(u) = m.web_url(s("key"), s("file")) {
                a.web(&u);
            }
            nothing
        }
        "search" => Ok(m.search(&s("q").chars().take(200).collect::<String>(), 60)),
        "icons" => {
            let mut out = serde_json::Map::new();
            for it in arg["list"].as_array().into_iter().flatten().take(100) {
                let (key, file) = (it["key"].as_str().unwrap_or(""), it["file"].as_str().unwrap_or(""));
                out.insert(format!("{key}|{file}"), json!(icon_of(a, file)));
            }
            Ok(Value::Object(out))
        }
        "menu" => {
            if a.file_of(s("key"), s("file")).is_none() {
                return nothing;
            }
            *lock(&a.menu_for) = Some((s("key").into(), s("file").into()));
            let (h, dir) = (a.handle.clone(), on("dir"));
            let a = a.clone();
            let _ = h.clone().run_on_main_thread(move || {
                let item = |id: &str, text: &str| MenuItem::with_id(&h, id, text, true, None::<&str>);
                let made = (|| Menu::with_items(&h, &[&item("f-abrir", if dir { "Abrir a pasta" } else { "Abrir" })?, &item("f-mostrar", "Mostrar na pasta")?, &item("f-web", "Abrir no reWork")?, &PredefinedMenuItem::separator(&h)?, &item("f-copiar", "Copiar o caminho")?]))();
                if let (Ok(menu), Some(w)) = (made, a.window()) {
                    let _ = menu.popup(w.as_ref().window().clone());
                }
            });
            nothing
        }
        "markRead" => {
            m.mark_read();
            nothing
        }
        "clearNotices" => {
            m.clear_notices();
            nothing
        }
        "autostart" => {
            #[cfg(windows)]
            if !a.test {
                win::set_auto(on("on"))?;
            }
            m.changed();
            Ok(json!(auto()))
        }
        "update" => {
            if lock(&a.update).is_some() {
                a.quit_with(Some(""));
            }
            nothing
        }
        "openLog" => {
            a.reveal(&a.data.join("log.txt"));
            nothing
        }
        "pause" => m.pause(on("on")).map(|_| Value::Null),
        "hold" => {
            m.answer_hold(s("key"), on("del"));
            nothing
        }
        "repair" => m.repair(s("key")).map(|_| Value::Null),
        "forget" => m.forget(s("key")).map(|_| Value::Null),
        "signOut" => {
            let detail = if m.state()["onDemand"] == true { "Os arquivos já baixados continuam na pasta, mas param de sincronizar. Os que estão só online saem deste computador e continuam no reWork." } else { "Os arquivos já baixados continuam na pasta, mas param de sincronizar." };
            if a.ask("Desconectar este computador?", detail, rfd::MessageButtons::OkCancelCustom("Desconectar".into(), "Cancelar".into())) == "Desconectar" {
                m.sign_out()?;
            }
            nothing
        }
        _ => Err(rework_core::api::Error::api("Ação desconhecida.", 0, "app")),
    }
}
fn icon_of(a: &App, file: &str) -> Option<String> {
    let ext = Path::new(file).extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_default();
    if let Some(i) = lock(&a.icons).get(&ext) {
        return i.clone();
    }
    #[cfg(windows)]
    let i = win::icon(&ext);
    #[cfg(not(windows))]
    let i = None;
    lock(&a.icons).insert(ext, i.clone());
    i
}
#[tauri::command]
async fn act(app: tauri::State<'_, Arc<App>>, name: String, arg: Value) -> Result<Value, ()> {
    let a = app.inner().clone();
    // Fora da linha da janela: quase tudo aqui espera o disco, a rede ou a pessoa.
    let r = tauri::async_runtime::spawn_blocking(move || {
        act_now(&a, &name, &arg).map_err(|e| {
            a.log(&format!("{name}: {e}"));
            let msg = if let rework_core::api::Error::Api { msg, .. } = &e { msg.clone() } else { e.to_string() };
            json!({ "error": msg, "status": e.status() })
        })
    }).await;
    Ok(match r {
        Ok(Ok(v)) => json!({ "ok": v }),
        Ok(Err(e)) => e,
        Err(e) => json!({ "error": e.to_string() }),
    })
}
#[tauri::command]
fn drag(window: WebviewWindow) {
    let _ = window.start_dragging();
}
#[tauri::command]
fn minimize(window: WebviewWindow) {
    let _ = window.minimize();
}
#[tauri::command]
fn hide(window: WebviewWindow) {
    let _ = window.hide();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let context = || tauri::generate_context!();
    #[cfg(windows)]
    if let Some(code) = tela::run(&args, context) {
        std::process::exit(code);
    }
    #[cfg(windows)]
    if args.iter().any(|a| a == "--desregistrar") {
        // Desinstalação (e testes): a pasta deixa de ser nuvem para o Windows.
        let t = test_dir();
        let data = t.as_ref().map_or_else(|| PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default()).join(ID), |d| d.join("dados"));
        if let Err(e) = rework_core::manager::detach(&data.join("config.json")) {
            eprintln!("atalhos: {e}");
        }
        if let Err(e) = win::unregister(name(t.is_some())) {
            eprintln!("registro: {e}");
        }
        win::menu_off(name(t.is_some()));
        if t.is_none() {
            let _ = win::set_auto(false);
        }
        return;
    }
    let mut ctx = context();
    let test = test_dir();
    if test.is_some() {
        // Outro nome: o de teste e o de verdade podem ficar abertos juntos.
        ctx.config_mut().identifier += ".teste";
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|h, argv, _| {
            let a = h.state::<Arc<App>>().inner().clone();
            std::thread::spawn(move || {
                if !a.from_explorer(&argv) {
                    a.show();
                }
            });
        }))
        .invoke_handler(tauri::generate_handler![act, drag, minimize, hide])
        .on_menu_event(|h, e| {
            let (a, id) = (h.state::<Arc<App>>().inner().clone(), e.id().0.clone());
            std::thread::spawn(move || on_menu(&a, &id));
        })
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close(); // fechar a janela deixa na bandeja
                let _ = w.hide();
            }
        })
        .setup(move |t| {
            let h = t.handle().clone();
            let data = test.as_ref().map_or_else(|| h.path().app_data_dir(), |d| Ok(d.join("dados")))?;
            fs::create_dir_all(&data)?;
            #[cfg(windows)]
            let (first, inherited) = {
                let first = !data.join("config.json").exists();
                let old = if test.is_some() { std::env::var_os("REWORK_ANTIGO").map(PathBuf::from) } else { std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("reWork")) };
                (first, old.map(|o| win::adopt(&o, &data)))
            };
            let home = test.as_ref().map_or_else(|| h.path().home_dir(), |d| Ok(d.clone()))?.join(if test.is_some() { "reWork" } else { NAME });
            let a = Arc::new(App { handle: h.clone(), m: OnceLock::new(), data: data.clone(), test: test.is_some(), tray: Mutex::default(), painted: Mutex::default(), icons: Mutex::default(), menu_for: Mutex::default(), update: Mutex::default() });
            let agent = format!("Mozilla/5.0 (Windows NT 10.0; Win64; x64) reWork-Desktop/{}", env!("CARGO_PKG_VERSION"));
            let m = Manager::new(Setup { config: data.join("config.json"), home, agent, poll: Duration::from_secs(15), settle_ms: 2000 }, Arc::new(Shell(a.clone())));
            let _ = a.m.set(m.clone());
            h.manage(a.clone());
            #[cfg(windows)]
            {
                match inherited {
                    Some(Ok(true)) => a.log("herdou a conta e as pastas do app anterior"),
                    Some(Err(e)) => a.log(&format!("app anterior: {e}")),
                    _ => {}
                }
                // Quem desligou o início automático no app anterior continua sem ele (instalador.nsh).
                if first && !a.test && !cfg!(debug_assertions) && !data.join("sem-inicio").exists() {
                    let _ = win::set_auto(true);
                }
            }

            let quiet = args.iter().any(|a| a == "--oculto" || FROM_EXPLORER.contains(&a.as_str()));
            WebviewWindowBuilder::new(&h, "main", WebviewUrl::App("index.html".into()))
                .title(name(a.test))
                .inner_size(960.0, 680.0).min_inner_size(760.0, 520.0).center()
                .decorations(false).shadow(true).maximizable(false).visible(!quiet)
                .initialization_script(include_str!("bridge.js"))
                .on_navigation(|u| u.host_str() == Some("tauri.localhost") || u.scheme() == "tauri")
                .build()?;
            let tray = TrayIconBuilder::with_id("rework")
                .icon(Image::from_bytes(include_bytes!("../../../desktop/assets/tray-off@2x.png"))?)
                .tooltip(name(a.test)).show_menu_on_left_click(false)
                .on_tray_icon_event(|t, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        t.app_handle().state::<Arc<App>>().show();
                    }
                })
                .build(&h)?;
            *lock(&a.tray) = Some(tray);
            // Ler o estado e ligar a pasta pode demorar: a janela não espera.
            std::thread::spawn(move || {
                m.start();
                a.from_explorer(&args);
                a.updates(args.iter().any(|x| x == "--oculto"));
            });
            Ok(())
        })
        .run(ctx)
        .expect("o reWork não abriu");
}
