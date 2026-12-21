//! O que é só do Windows: cofre de senhas, registro da pasta no Explorer,
//! início automático e o ícone de cada tipo de arquivo.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io;
use std::path::Path;
use windows::core::{Error, Interface, HSTRING, PCWSTR, PWSTR};
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Storage::Provider::*;
use windows::Storage::{IStorageFolder, StorageFolder};
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
use windows::Win32::Graphics::Gdi::{DeleteObject, GetDC, GetDIBits, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_USEFILEATTRIBUTES};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::RegKey;

fn other(e: Error) -> io::Error {
    io::Error::other(format!("{e}"))
}

/* ── Cofre (DPAPI): só este usuário, neste Windows, abre ── */
fn vault(data: &[u8], close: bool) -> io::Result<Vec<u8>> {
    let i = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut o = CRYPT_INTEGER_BLOB::default();
    // SAFETY: a entrada vive até o fim; a saída é do Windows, copiada e devolvida.
    unsafe {
        if close { CryptProtectData(&i, None, None, None, None, 0, &mut o) } else { CryptUnprotectData(&i, None, None, None, None, 0, &mut o) }.map_err(other)?;
        let out = std::slice::from_raw_parts(o.pbData, o.cbData as usize).to_vec();
        LocalFree(Some(HLOCAL(o.pbData as _)));
        Ok(out)
    }
}
pub fn seal(s: &str) -> io::Result<String> {
    Ok(STANDARD.encode(vault(s.as_bytes(), true)?))
}
pub fn unseal(s: &str) -> io::Result<String> {
    String::from_utf8(vault(&STANDARD.decode(s).map_err(io::Error::other)?, false)?).map_err(io::Error::other)
}

/// Primeira abertura no lugar do app em Electron: herda a conta, a pasta e as
/// escolhas dele. O cofre de lá é o do Chromium: a chave fica em "Local State",
/// fechada pelo mesmo DPAPI. Sem conseguir abrir, a pessoa só entra de novo.
pub fn adopt(old: &Path, new: &Path) -> io::Result<bool> {
    let (from, to) = (old.join("config.json"), new.join("config.json"));
    if to.exists() || !from.exists() {
        return Ok(false);
    }
    let mut c: serde_json::Value = serde_json::from_slice(&std::fs::read(&from)?)?;
    let token = c["token"].as_str().and_then(|t| chromium(old, t).ok()).and_then(|t| seal(&t).ok());
    c["token"] = token.into();
    let _ = std::fs::copy(old.join("historico.json"), new.join("historico.json"));
    rework_core::disk::write_swap(&to, &serde_json::to_vec_pretty(&c)?)?;
    // Fica um registro, sem o acesso, para não herdar de novo o que já é velho.
    c["token"] = serde_json::Value::Null;
    std::fs::write(old.join("config.antigo.json"), serde_json::to_vec_pretty(&c)?)?;
    std::fs::remove_file(from)?;
    Ok(true)
}
fn chromium(dir: &Path, sealed: &str) -> io::Result<String> {
    use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
    let no = || io::Error::other("cofre antigo em formato inesperado");
    let st: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.join("Local State"))?)?;
    let key = STANDARD.decode(st["os_crypt"]["encrypted_key"].as_str().ok_or_else(no)?).map_err(io::Error::other)?;
    let key = vault(key.strip_prefix(b"DPAPI").ok_or_else(no)?, false)?;
    let b = STANDARD.decode(sealed).map_err(io::Error::other)?;
    let b = b.strip_prefix(b"v10").filter(|b| b.len() > 12).ok_or_else(no)?;
    let out = Aes256Gcm::new_from_slice(&key).map_err(|_| no())?.decrypt(Nonce::from_slice(&b[..12]), &b[12..]).map_err(|_| no())?;
    String::from_utf8(out).map_err(io::Error::other)
}

/* ── A pasta no Explorer ── */
fn sid() -> io::Result<String> {
    // SAFETY: buffer alinhado e com folga para o maior SID; tudo é devolvido.
    unsafe {
        let mut t = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut t).map_err(other)?;
        let (mut buf, mut n) = ([0u64; 32], 0);
        let r = GetTokenInformation(t, TokenUser, Some(buf.as_mut_ptr() as _), size_of_val(&buf) as u32, &mut n);
        let _ = CloseHandle(t);
        r.map_err(other)?;
        let mut p = PWSTR::null();
        ConvertSidToStringSidW((*(buf.as_ptr() as *const TOKEN_USER)).User.Sid, &mut p).map_err(other)?;
        let s = p.to_string().map_err(io::Error::other);
        LocalFree(Some(HLOCAL(p.0 as _)));
        s
    }
}
fn root_id(name: &str) -> io::Result<HSTRING> {
    Ok(HSTRING::from(format!("{}!{}!1", name.replace([' ', '(', ')'], ""), sid()?)))
}
/// Registra a pasta como nuvem: ela aparece na lateral do Explorer, os arquivos
/// ganham o ícone de situação.
pub fn register(home: &Path, icon: &str, version: &str, name: &str) -> io::Result<()> {
    let go = || -> windows::core::Result<()> {
        let folder: IStorageFolder = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(home.as_os_str()))?.join()?.cast()?;
        let i = StorageProviderSyncRootInfo::new()?;
        i.SetId(&root_id(name).map_err(|e| Error::new(windows::Win32::Foundation::E_FAIL, e.to_string()))?)?;
        i.SetPath(&folder)?;
        i.SetDisplayNameResource(&HSTRING::from(name))?;
        i.SetIconResource(&HSTRING::from(icon))?;
        i.SetVersion(&HSTRING::from(version))?;
        i.SetHydrationPolicy(StorageProviderHydrationPolicy::Full)?;
        // O Windows pode liberar espaço sozinho (Sensor de Armazenamento) do que está igual ao servidor.
        i.SetHydrationPolicyModifier(StorageProviderHydrationPolicyModifier::AutoDehydrationAllowed)?;
        i.SetPopulationPolicy(StorageProviderPopulationPolicy::AlwaysFull)?;
        i.SetInSyncPolicy(StorageProviderInSyncPolicy::FileLastWriteTime)?;
        i.SetHardlinkPolicy(StorageProviderHardlinkPolicy::None)?;
        i.SetShowSiblingsAsGroup(false)?;
        // As opções do Windows ("Sempre manter", "Liberar espaço") dão lugar às nossas: ver `menu`.
        i.SetAllowPinning(false)?;
        i.SetContext(&CryptographicBuffer::ConvertStringToBinary(&HSTRING::from("reWork"), windows::Security::Cryptography::BinaryStringEncoding::Utf8)?)?;
        StorageProviderSyncRootManager::Register(&i)
    };
    go().map_err(other)
}
pub fn unregister(name: &str) -> io::Result<()> {
    StorageProviderSyncRootManager::Unregister(&root_id(name)?).map_err(other)
}

/* ── Botão direito no Explorer (menu clássico) ── */
const SHELL: &str = r"Software\Classes\AllFilesystemObjects\shell";
/// (ordem e nome da chave, texto, argumento, vale para vários de uma vez, ícone)
const MENU: [(&str, &str, &str, bool, &[u8]); 4] = [
    ("1offline", "Tornar disponível offline", "--offline", true, include_bytes!("../icones/offline.ico")),
    ("2online", "Somente online", "--online", true, include_bytes!("../icones/online.ico")),
    ("3link", "Copiar link do reWork", "--link", false, include_bytes!("../icones/link.ico")),
    ("4web", "Abrir no reWork", "--web", false, include_bytes!("../icones/web.ico")),
];
fn menu_key(name: &str, id: &str) -> String {
    format!("{SHELL}\\{}.{id}", name.replace([' ', '(', ')'], ""))
}
/// As opções só aparecem na pasta do reWork e no que está dentro dela.
pub fn menu(home: &Path, icons: &Path, name: &str) -> io::Result<()> {
    std::fs::create_dir_all(icons)?;
    let (exe, home) = (std::env::current_exe()?, home.display());
    // ParsingPath: o ItemPathDisplay vem traduzido ("C:\Usuários"). A barra no fim
    // separa "reWork" de "reWork Beta".
    let only = format!("System.ParsingPath:=\"{home}\" OR System.ParsingPath:~<\"{home}\\\"");
    for (id, text, flag, many, ico) in MENU {
        let file = icons.join(format!("{}.ico", &id[1..]));
        if std::fs::read(&file).ok().as_deref() != Some(ico) {
            std::fs::write(&file, ico)?;
        }
        let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(menu_key(name, id))?;
        k.set_value("MUIVerb", &text)?;
        k.set_value("Icon", &file.display().to_string())?;
        k.set_value("AppliesTo", &only)?;
        k.set_value("MultiSelectModel", &if many { "Player" } else { "Single" })?;
        k.create_subkey("command")?.0.set_value("", &format!("\"{}\" {flag} \"%1\"", exe.display()))?;
    }
    refresh();
    Ok(())
}
pub fn menu_off(name: &str) {
    for (id, ..) in MENU {
        let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(menu_key(name, id));
    }
    refresh();
}
fn refresh() {
    // SAFETY: só avisa o Explorer de que os menus mudaram.
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) }
}

/* ── Abrir ao ligar o computador ── */
const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
use crate::ID as RUN_ID;
pub fn auto() -> bool {
    RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN, KEY_READ).and_then(|k| k.get_value::<String, _>(RUN_ID)).is_ok()
}
pub fn set_auto(on: bool) -> io::Result<()> {
    let k = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN, KEY_READ | KEY_WRITE)?;
    if on {
        k.set_value(RUN_ID, &format!("\"{}\" --oculto", std::env::current_exe()?.display()))
    } else if auto() {
        k.delete_value(RUN_ID)
    } else {
        Ok(())
    }
}

/* ── Ícone do tipo de arquivo (Illustrator, Photoshop...) ── */
/// Pela extensão: não abre o arquivo, que pode estar só online.
pub fn icon(ext: &str) -> Option<String> {
    let name: Vec<u16> = format!("x{ext}").encode_utf16().chain([0]).collect();
    let mut i = SHFILEINFOW::default();
    // SAFETY: `name` termina em zero; o ícone é destruído logo depois de copiado.
    unsafe {
        SHGetFileInfoW(PCWSTR(name.as_ptr()), FILE_ATTRIBUTE_NORMAL, Some(&mut i), size_of::<SHFILEINFOW>() as u32, SHGFI_ICON | SHGFI_LARGEICON | SHGFI_USEFILEATTRIBUTES);
        if i.hIcon.is_invalid() {
            return None;
        }
        let r = pixels(i.hIcon);
        let _ = DestroyIcon(i.hIcon);
        let (w, h, rgba) = r?;
        let mut out = vec![];
        let mut e = png::Encoder::new(&mut out, w, h);
        e.set_color(png::ColorType::Rgba);
        e.set_depth(png::BitDepth::Eight);
        e.write_header().ok()?.write_image_data(&rgba).ok()?;
        Some(format!("data:image/png;base64,{}", STANDARD.encode(out)))
    }
}
unsafe fn pixels(icon: HICON) -> Option<(u32, u32, Vec<u8>)> {
    let mut i = ICONINFO::default();
    GetIconInfo(icon, &mut i).ok()?;
    let dc = GetDC(None);
    let mut b = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, ..Default::default() }, ..Default::default() };
    GetDIBits(dc, i.hbmColor, 0, 0, None, &mut b, DIB_RGB_COLORS);
    let (w, h) = (b.bmiHeader.biWidth, b.bmiHeader.biHeight.abs());
    let mut px = vec![0u8; (w * h * 4) as usize];
    let mut ok = false;
    if (1..=256).contains(&w) && (1..=256).contains(&h) {
        b.bmiHeader = BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, ..Default::default() };
        ok = GetDIBits(dc, i.hbmColor, 0, h as u32, Some(px.as_mut_ptr() as _), &mut b, DIB_RGB_COLORS) != 0;
    }
    ReleaseDC(None, dc);
    let _ = DeleteObject(i.hbmColor.into());
    let _ = DeleteObject(i.hbmMask.into());
    if !ok {
        return None;
    }
    for p in px.chunks_exact_mut(4) {
        p.swap(0, 2);
    }
    if px.chunks_exact(4).all(|p| p[3] == 0) {
        px.chunks_exact_mut(4).for_each(|p| p[3] = 255); // ícone antigo, sem transparência
    }
    Some((w as u32, h as u32, px))
}
