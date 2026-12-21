//! Arquivos sob demanda (Cloud Files, o mesmo recurso do OneDrive): o arquivo
//! aparece na pasta com nome, tamanho e data, e o conteúdo só desce ao abrir.
//!
//! Cada arquivo guarda no disco uma identidade: o item e o conteúdo (hash) que
//! ele representa no reWork. Regra de ouro: só fica sem o conteúdo aqui o que
//! está igual, byte a byte, no servidor. Por isso toda troca confere antes, com
//! o arquivo preso, se ele ainda é o que o motor viu.
use crate::api::{Res, Stop};
use crate::disk::Stat;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub struct Ident {
    pub id: String,
    pub hash: String,
}
impl Ident {
    pub fn new(id: &str, hash: &str) -> Self {
        Ident { id: id.into(), hash: hash.into() }
    }
    #[cfg(windows)]
    fn bytes(&self) -> Vec<u8> {
        format!("1|{}|{}", self.id, self.hash).into_bytes()
    }
    #[cfg(windows)]
    fn parse(b: &[u8]) -> Option<Self> {
        let mut p = std::str::from_utf8(b).ok()?.split('|');
        (p.next() == Some("1")).then_some(())?;
        Some(Ident { id: p.next()?.into(), hash: p.next()?.into() })
    }
}

/// Quem responde quando o Windows pede o conteúdo de um arquivo.
pub trait Source: Send + Sync {
    /// Baixa, confere e devolve onde o conteúdo inteiro ficou. `beat` diz quanto já veio.
    fn open(&self, full: &Path, ident: &Ident, size: u64, stop: &Stop, beat: &dyn Fn(u64)) -> Res<PathBuf>;
    /// Pode mover daqui para lá?
    fn may_move(&self, _from: &Path, _to: &Path) -> bool {
        true
    }
}

#[cfg(windows)]
pub use win::*;
#[cfg(windows)]
mod win {
    use super::*;
    use crate::disk::{self, stat_file};
    use std::collections::HashMap;
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use std::ptr::{null, null_mut};
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::time::{Duration, Instant};
    use windows_sys::core::HRESULT;
    use windows_sys::Win32::Foundation::{HANDLE, STATUS_CLOUD_FILE_ACCESS_DENIED, STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE, STATUS_CLOUD_FILE_UNSUCCESSFUL, STATUS_SUCCESS};
    use windows_sys::Win32::Storage::CloudFilters::*;
    use windows_sys::Win32::Storage::FileSystem::*;

    #[link(name = "ntdll")]
    extern "system" {
        fn RtlSetProcessPlaceholderCompatibilityMode(mode: i8) -> i8;
    }
    /// Faz este processo enxergar o que é sob demanda e o que não é.
    pub fn see_placeholders() {
        // SAFETY: só liga uma opção do próprio processo (2 = mostrar).
        unsafe { RtlSetProcessPlaceholderCompatibilityMode(2) };
    }

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn wide(p: &Path) -> Vec<u16> {
        let long = p.as_os_str().len() > 240 && !p.as_os_str().to_string_lossy().starts_with(r"\\");
        let pre = if long { r"\\?\" } else { "" };
        pre.encode_utf16().chain(p.as_os_str().encode_wide()).chain([0]).collect()
    }
    fn hr(r: HRESULT) -> io::Result<()> {
        match r as u32 {
            0..=0x7fff_ffff => Ok(()),
            x if x >> 16 == 0x8007 => Err(io::Error::from_raw_os_error((x & 0xffff) as i32)),
            x => Err(io::Error::other(format!("erro {x:08x} do Windows"))),
        }
    }
    fn open(p: &Path, access: u32, share: u32) -> io::Result<File> {
        OpenOptions::new().access_mode(access | FILE_READ_ATTRIBUTES).share_mode(share).custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).open(p)
    }
    fn h(f: &File) -> HANDLE {
        f.as_raw_handle() as _
    }
    /// Abre sem deixar ninguém gravar junto, e confere que nada mudou.
    fn hold(p: &Path, was: &Stat, share: u32) -> io::Result<(File, Stat)> {
        let f = match open(p, FILE_WRITE_DATA, share) {
            // Só leitura: ninguém grava mesmo, e o Windows aceita por esta porta.
            Err(e) if e.raw_os_error() == Some(5) && std::fs::metadata(p).is_ok_and(|m| m.permissions().readonly()) => open(p, WRITE_DAC, 7)?,
            r => r?,
        };
        let now = stat_file(&f)?;
        if !now.same(was) {
            return Err(io::ErrorKind::NotFound.into()); // mudou agora: a próxima rodada vê
        }
        Ok((f, now))
    }
    fn meta(size: u64, ms: i64) -> CF_FS_METADATA {
        let t = ms * 10_000 + 116_444_736_000_000_000;
        CF_FS_METADATA { BasicInfo: FILE_BASIC_INFO { CreationTime: t, LastAccessTime: t, LastWriteTime: t, ChangeTime: t, FileAttributes: FILE_ATTRIBUTE_NORMAL }, FileSize: size as i64 }
    }

    /* ── Um arquivo ── */
    /// Põe o arquivo na pasta sem o conteúdo.
    pub fn create(dir: &Path, name: &str, ident: &Ident, size: u64, ms: i64) -> io::Result<()> {
        let (d, n, id) = (wide(dir), wide(Path::new(name)), ident.bytes());
        let mut one = CF_PLACEHOLDER_CREATE_INFO { RelativeFileName: n.as_ptr(), FsMetadata: meta(size, ms), FileIdentity: id.as_ptr() as _, FileIdentityLength: id.len() as u32, Flags: CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC, Result: 0, CreateUsn: 0 };
        // SAFETY: tudo o que `one` aponta vive até o fim da chamada.
        hr(unsafe { CfCreatePlaceholders(d.as_ptr(), &mut one, 1, 0, null_mut()) })?;
        hr(one.Result)
    }
    /// O conteúdo daqui é o do item `ident`: liga os dois. Não mexe no conteúdo.
    pub fn tag(p: &Path, ident: &Ident, was: &Stat, keep: bool) -> io::Result<()> {
        let id = ident.bytes();
        let (f, now) = if was.dir {
            let f = open(p, WRITE_DAC, 7)?;
            let now = stat_file(&f)?;
            (f, now)
        } else {
            hold(p, was, FILE_SHARE_READ | FILE_SHARE_DELETE)?
        };
        // SAFETY: o identificador e a identidade vivem até o fim das chamadas.
        unsafe {
            if now.cloud {
                hr(CfUpdatePlaceholder(h(&f), null(), id.as_ptr() as _, id.len() as u32, null(), 0, CF_UPDATE_FLAG_MARK_IN_SYNC, null_mut(), null_mut()))?;
            } else {
                hr(CfConvertToPlaceholder(h(&f), id.as_ptr() as _, id.len() as u32, CF_CONVERT_FLAG_MARK_IN_SYNC, null_mut(), null_mut()))?;
            }
            if keep {
                hr(CfSetPinState(h(&f), CF_PIN_STATE_PINNED, CF_SET_PIN_FLAG_NONE, null_mut()))?;
            }
        }
        Ok(())
    }
    /// O item mudou no servidor: passa a representar o novo, sem o conteúdo.
    pub fn retarget(p: &Path, was: &Stat, ident: &Ident, size: u64, ms: i64) -> io::Result<()> {
        let id = ident.bytes();
        let (f, now) = hold(p, was, 0)?;
        let m = meta(size, ms);
        // SAFETY: idem.
        unsafe {
            if !now.cloud {
                hr(CfConvertToPlaceholder(h(&f), id.as_ptr() as _, id.len() as u32, CF_CONVERT_FLAG_MARK_IN_SYNC, null_mut(), null_mut()))?;
            }
            let flags = CF_UPDATE_FLAG_MARK_IN_SYNC | if now.away { 0 } else { CF_UPDATE_FLAG_DEHYDRATE };
            hr(CfUpdatePlaceholder(h(&f), &m, id.as_ptr() as _, id.len() as u32, null(), 0, flags, null_mut(), null_mut()))
        }
    }
    pub fn ident(p: &Path) -> Option<Ident> {
        let f = open(p, 0, 7).ok()?;
        let mut buf = [0u64; 640];
        let mut n = 0;
        // SAFETY: o buffer é alinhado e tem espaço para a maior identidade (4 KB).
        unsafe {
            hr(CfGetPlaceholderInfo(h(&f), CF_PLACEHOLDER_INFO_BASIC, buf.as_mut_ptr() as _, size_of_val(&buf) as u32, &mut n)).ok()?;
            let b = &*(buf.as_ptr() as *const CF_PLACEHOLDER_BASIC_INFO);
            let at = std::mem::offset_of!(CF_PLACEHOLDER_BASIC_INFO, FileIdentity);
            Ident::parse(std::slice::from_raw_parts((buf.as_ptr() as *const u8).add(at), b.FileIdentityLength as usize))
        }
    }
    /// Baixa agora (disponível offline). Espera terminar.
    pub fn hydrate(p: &Path) -> io::Result<()> {
        let f = open(p, FILE_READ_DATA, 7)?;
        // SAFETY: `f` vive até o fim da chamada.
        hr(unsafe { CfHydratePlaceholder(h(&f), 0, -1, CF_HYDRATE_FLAG_NONE, null_mut()) })
    }
    /// Tira o conteúdo daqui (somente online). Só se for exatamente o do item.
    pub fn dehydrate(p: &Path, was: &Stat, want: &Ident) -> io::Result<()> {
        if ident(p).as_ref() != Some(want) {
            return Err(io::ErrorKind::NotFound.into());
        }
        let (f, _) = hold(p, was, 0)?;
        // SAFETY: idem.
        hr(unsafe { CfDehydratePlaceholder(h(&f), 0, -1, CF_DEHYDRATE_FLAG_NONE, null_mut()) })
    }
    #[derive(Clone, Copy, PartialEq)]
    pub enum Pin {
        Auto,
        Offline,
        Online,
    }
    pub fn pin(p: &Path, to: Pin) -> io::Result<()> {
        let f = open(p, WRITE_DAC, 7)?;
        let v = match to {
            Pin::Auto => CF_PIN_STATE_UNSPECIFIED,
            Pin::Offline => CF_PIN_STATE_PINNED,
            Pin::Online => CF_PIN_STATE_UNPINNED,
        };
        // SAFETY: idem.
        hr(unsafe { CfSetPinState(h(&f), v, CF_SET_PIN_FLAG_NONE, null_mut()) })
    }
    /// Volta a ser um arquivo comum, que não depende do reWork.
    pub fn plain(p: &Path) -> io::Result<()> {
        let f = open(p, WRITE_DAC, 7)?;
        // SAFETY: idem.
        hr(unsafe { CfRevertPlaceholder(h(&f), CF_REVERT_FLAG_NONE, null_mut()) })
    }
    /// Há algo só online aqui dentro (ou é o próprio)?
    pub fn any_away(p: &Path) -> bool {
        match disk::stat(p) {
            Ok(s) if s.dir => std::fs::read_dir(p).is_ok_and(|mut d| d.any(|e| e.is_ok_and(|e| any_away(&e.path())))),
            Ok(s) => s.away,
            Err(_) => false,
        }
    }

    /* ── A pasta ── */
    /// Registro simples, sem aparecer no Explorer (testes).
    pub fn register(dir: &Path) -> io::Result<()> {
        let (d, name, ver) = (wide(dir), wide(Path::new("reWork")), wide(Path::new("1")));
        // SAFETY: estruturas só de números e ponteiros; o que importa é preenchido.
        unsafe {
            let mut r: CF_SYNC_REGISTRATION = std::mem::zeroed();
            r.StructSize = size_of::<CF_SYNC_REGISTRATION>() as u32;
            (r.ProviderName, r.ProviderVersion) = (name.as_ptr(), ver.as_ptr());
            let mut p: CF_SYNC_POLICIES = std::mem::zeroed();
            p.StructSize = size_of::<CF_SYNC_POLICIES>() as u32;
            p.Hydration.Primary = CF_HYDRATION_POLICY_FULL;
            p.Population.Primary = CF_POPULATION_POLICY_ALWAYS_FULL;
            p.InSync = CF_INSYNC_POLICY_TRACK_FILE_LAST_WRITE_TIME;
            hr(CfRegisterSyncRoot(d.as_ptr(), &r, &p, CF_REGISTER_FLAG_UPDATE | CF_REGISTER_FLAG_DISABLE_ON_DEMAND_POPULATION_ON_ROOT | CF_REGISTER_FLAG_MARK_IN_SYNC_ON_ROOT))
        }
    }
    /// A pasta (ou uma acima dela) está registrada como nuvem neste Windows.
    pub fn registered(dir: &Path) -> bool {
        let (d, mut n) = (wide(dir), 0);
        let mut i: CF_SYNC_ROOT_BASIC_INFO = unsafe { std::mem::zeroed() };
        // SAFETY: `i` tem o tamanho informado; o texto vive até o fim da chamada.
        unsafe { CfGetSyncRootInfoByPath(d.as_ptr(), CF_SYNC_ROOT_INFO_BASIC, &mut i as *mut _ as _, size_of::<CF_SYNC_ROOT_BASIC_INFO>() as u32, &mut n) >= 0 }
    }
    pub fn unregister(dir: &Path) -> io::Result<()> {
        let d = wide(dir);
        // SAFETY: o texto vive até o fim da chamada.
        hr(unsafe { CfUnregisterSyncRoot(d.as_ptr()) })
    }

    struct Ctx {
        source: Arc<dyn Source>,
        asked: Mutex<HashMap<i64, Stop>>,
    }
    /// Enquanto existir, o Windows pede os conteúdos a este processo.
    pub struct Conn {
        key: CF_CONNECTION_KEY,
        ctx: *const Ctx,
    }
    // SAFETY: `ctx` é um Arc; só é solto depois de o Windows parar de chamar.
    unsafe impl Send for Conn {}
    unsafe impl Sync for Conn {}
    impl Drop for Conn {
        fn drop(&mut self) {
            // SAFETY: CfDisconnectSyncRoot espera as chamadas em curso; depois disso ninguém usa `ctx`.
            unsafe {
                CfDisconnectSyncRoot(self.key);
                drop(Arc::from_raw(self.ctx));
            }
        }
    }
    pub fn connect(dir: &Path, source: Arc<dyn Source>) -> io::Result<Conn> {
        see_placeholders();
        let ctx = Arc::into_raw(Arc::new(Ctx { source, asked: Mutex::default() }));
        let table = [
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_FETCH_DATA, Callback: Some(on_fetch) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, Callback: Some(on_cancel) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_RENAME, Callback: Some(on_rename) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NONE, Callback: None },
        ];
        let (mut key, d) = (0, wide(dir));
        // SAFETY: a tabela é copiada pelo Windows; `ctx` vive até a desconexão.
        match hr(unsafe { CfConnectSyncRoot(d.as_ptr(), table.as_ptr(), ctx as _, CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH, &mut key) }) {
            Ok(()) => Ok(Conn { key, ctx }),
            Err(e) => {
                // SAFETY: não conectou, então só nós temos o ponteiro.
                drop(unsafe { Arc::from_raw(ctx) });
                Err(e)
            }
        }
    }

    unsafe fn text(p: *const u16) -> String {
        if p.is_null() {
            return String::new();
        }
        let n = (0..).take_while(|&i| *p.add(i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    }
    unsafe fn ctx_of(i: &CF_CALLBACK_INFO) -> Arc<Ctx> {
        let p = i.CallbackContext as *const Ctx;
        Arc::increment_strong_count(p);
        Arc::from_raw(p)
    }
    #[derive(Clone, Copy)]
    struct Ask {
        conn: CF_CONNECTION_KEY,
        transfer: i64,
        request: i64,
    }
    impl Ask {
        fn new(i: &CF_CALLBACK_INFO) -> Self {
            Ask { conn: i.ConnectionKey, transfer: i.TransferKey, request: i.RequestKey }
        }
        fn op(&self, kind: CF_OPERATION_TYPE, what: CF_OPERATION_PARAMETERS_0, len: usize) -> io::Result<()> {
            let i = CF_OPERATION_INFO { StructSize: size_of::<CF_OPERATION_INFO>() as u32, Type: kind, ConnectionKey: self.conn, TransferKey: self.transfer, CorrelationVector: null(), SyncStatus: null(), RequestKey: self.request };
            let mut p = CF_OPERATION_PARAMETERS { ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous) + len) as u32, Anonymous: what };
            // SAFETY: `i`, `p` e o buffer vivem até o fim da chamada.
            hr(unsafe { CfExecute(&i, &mut p) })
        }
        fn data(&self, status: i32, b: &[u8], at: i64, len: i64) -> io::Result<()> {
            let t = CF_OPERATION_PARAMETERS_0_0 { Flags: 0, CompletionStatus: status, Buffer: if b.is_empty() { null() } else { b.as_ptr() as _ }, Offset: at, Length: len };
            self.op(CF_OPERATION_TYPE_TRANSFER_DATA, CF_OPERATION_PARAMETERS_0 { TransferData: t }, size_of::<CF_OPERATION_PARAMETERS_0_0>())
        }
        fn beat(&self, total: u64, done: u64) {
            // SAFETY: só números; pedido que já acabou devolve erro, sem efeito.
            unsafe { CfReportProviderProgress(self.conn, self.transfer, total as i64, done.min(total) as i64) };
        }
    }
    unsafe extern "system" fn on_fetch(i: *const CF_CALLBACK_INFO, p: *const CF_CALLBACK_PARAMETERS) {
        let i = &*i;
        let want = (*p).Anonymous.FetchData;
        let (ctx, ask, size) = (ctx_of(i), Ask::new(i), i.FileSize as u64);
        let full = PathBuf::from(text(i.VolumeDosName) + &text(i.NormalizedPath));
        let id = Ident::parse(std::slice::from_raw_parts(i.FileIdentity as *const u8, i.FileIdentityLength as usize));
        let stop = Stop::default();
        lock(&ctx.asked).insert(ask.transfer, stop.clone());
        // Quem chama é o Windows, com poucas linhas de espera: o download vai para outra.
        std::thread::spawn(move || {
            let last = Mutex::new(None::<Instant>);
            // Sem notícia por 60 s o Windows desiste.
            let beat = |done: u64| {
                let mut l = lock(&last);
                if l.is_none_or(|t| t.elapsed() > Duration::from_millis(250)) {
                    *l = Some(Instant::now());
                    ask.beat(size, done);
                }
            };
            let got = match &id {
                Some(id) => ctx.source.open(&full, id, size, &stop, &beat),
                None => Err(io::Error::other("identidade desconhecida").into()),
            };
            let r = got.and_then(|tmp| {
                let r = feed(&ask, &tmp, size);
                let _ = std::fs::remove_file(&tmp);
                Ok(r?)
            });
            if let Err(e) = r {
                let s = if e.code() == "offline" { STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE } else { STATUS_CLOUD_FILE_UNSUCCESSFUL };
                let _ = ask.data(s, &[], want.RequiredFileOffset, want.RequiredLength);
            }
            lock(&ctx.asked).remove(&ask.transfer);
        });
    }
    fn feed(ask: &Ask, tmp: &Path, size: u64) -> io::Result<()> {
        let (mut f, mut buf, mut at) = (File::open(tmp)?, vec![0u8; 4 << 20], 0u64);
        while at < size {
            // Sempre em múltiplos de 4 KB, menos o fim.
            let n = (size - at).min(buf.len() as u64) as usize;
            f.read_exact(&mut buf[..n])?;
            ask.data(STATUS_SUCCESS, &buf[..n], at as i64, n as i64)?;
            at += n as u64;
        }
        Ok(())
    }
    unsafe extern "system" fn on_cancel(i: *const CF_CALLBACK_INFO, _: *const CF_CALLBACK_PARAMETERS) {
        let ctx = ctx_of(&*i);
        if let Some(s) = lock(&ctx.asked).get(&(*i).TransferKey) {
            s.stop();
        };
    }
    unsafe extern "system" fn on_rename(i: *const CF_CALLBACK_INFO, p: *const CF_CALLBACK_PARAMETERS) {
        let i = &*i;
        let (ctx, vol) = (ctx_of(i), text(i.VolumeDosName));
        let (from, to) = (vol.clone() + &text(i.NormalizedPath), vol + &text((*p).Anonymous.Rename.TargetPath));
        let ok = ctx.source.may_move(Path::new(&from), Path::new(&to));
        let a = CF_OPERATION_PARAMETERS_0_6 { Flags: 0, CompletionStatus: if ok { STATUS_SUCCESS } else { STATUS_CLOUD_FILE_ACCESS_DENIED } };
        let _ = Ask::new(i).op(CF_OPERATION_TYPE_ACK_RENAME, CF_OPERATION_PARAMETERS_0 { AckRename: a }, size_of::<CF_OPERATION_PARAMETERS_0_6>());
    }
}

#[cfg(not(windows))]
pub use none::*;
#[cfg(not(windows))]
mod none {
    //! O Mac pede uma extensão assinada pela Apple: lá, tudo desce como antes.
    use super::*;
    fn no<T>() -> io::Result<T> {
        Err(io::ErrorKind::Unsupported.into())
    }
    #[derive(Clone, Copy, PartialEq)]
    pub enum Pin {
        Auto,
        Offline,
        Online,
    }
    pub fn create(_: &Path, _: &str, _: &Ident, _: u64, _: i64) -> io::Result<()> {
        no()
    }
    pub fn tag(_: &Path, _: &Ident, _: &Stat, _: bool) -> io::Result<()> {
        no()
    }
    pub fn retarget(_: &Path, _: &Stat, _: &Ident, _: u64, _: i64) -> io::Result<()> {
        no()
    }
    pub fn ident(_: &Path) -> Option<Ident> {
        None
    }
    pub fn hydrate(_: &Path) -> io::Result<()> {
        no()
    }
    pub fn dehydrate(_: &Path, _: &Stat, _: &Ident) -> io::Result<()> {
        no()
    }
    pub fn pin(_: &Path, _: Pin) -> io::Result<()> {
        no()
    }
    pub fn plain(_: &Path) -> io::Result<()> {
        no()
    }
}
