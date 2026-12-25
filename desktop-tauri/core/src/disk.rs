//! O pouco que depende do sistema: identidade do arquivo, erros e pasta oculta.
use std::fs;
use std::io;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Tamanho, data (ms) e identidade no disco. Os mesmos valores que o app em
/// Electron guarda em state.json, para um continuar de onde o outro parou.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stat {
    pub s: u64,
    pub m: i64,
    pub i: String,
    pub dir: bool,
    /// Sob demanda (cloud.rs): sem o conteúdo aqui; acompanhado pelo Windows;
    /// igual ao servidor; a pessoa pediu "sempre neste computador" ou "só online".
    pub away: bool,
    pub cloud: bool,
    pub insync: bool,
    pub pinned: bool,
    pub unpinned: bool,
    /// Oculto no Explorer: não sincroniza.
    pub hidden: bool,
}
impl Stat {
    pub fn same(&self, o: &Stat) -> bool {
        self.s == o.s && self.m == o.m && self.i == o.i
    }
}

#[cfg(windows)]
pub fn stat(p: &Path) -> io::Result<Stat> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES};
    stat_file(&fs::OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).share_mode(7).custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).open(p)?)
}
#[cfg(windows)]
pub fn stat_file(f: &fs::File) -> io::Result<Stat> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::CloudFilters::{CfGetPlaceholderStateFromAttributeTag, CF_PLACEHOLDER_STATE_INVALID, CF_PLACEHOLDER_STATE_IN_SYNC, CF_PLACEHOLDER_STATE_PLACEHOLDER};
    use windows_sys::Win32::Storage::FileSystem::*;
    // SAFETY: a estrutura é só de números, e o identificador vale enquanto `f` existir.
    let mut d: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut d) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let on = |bit: u32| d.dwFileAttributes & bit != 0;
    let mut state = 0;
    if on(FILE_ATTRIBUTE_REPARSE_POINT) {
        // SAFETY: idem.
        unsafe {
            let mut t: FILE_ATTRIBUTE_TAG_INFO = std::mem::zeroed();
            if GetFileInformationByHandleEx(f.as_raw_handle() as _, FileAttributeTagInfo, &mut t as *mut _ as _, size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32) != 0 {
                state = Some(CfGetPlaceholderStateFromAttributeTag(t.FileAttributes, t.ReparseTag)).filter(|&s| s != CF_PLACEHOLDER_STATE_INVALID).unwrap_or(0);
            }
        }
    }
    let pair = |hi: u32, lo: u32| ((hi as u64) << 32) | lo as u64;
    let dir = d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    // FILETIME: passos de 100 ns desde 1601.
    let m = (pair(d.ftLastWriteTime.dwHighDateTime, d.ftLastWriteTime.dwLowDateTime) as i64 - 116_444_736_000_000_000).div_euclid(10_000);
    Ok(Stat { s: if dir { 0 } else { pair(d.nFileSizeHigh, d.nFileSizeLow) }, m, i: pair(d.nFileIndexHigh, d.nFileIndexLow).to_string(), dir,
        away: !dir && on(FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS), cloud: state & CF_PLACEHOLDER_STATE_PLACEHOLDER != 0, insync: state & CF_PLACEHOLDER_STATE_IN_SYNC != 0,
        pinned: on(FILE_ATTRIBUTE_PINNED), unpinned: on(FILE_ATTRIBUTE_UNPINNED), hidden: on(FILE_ATTRIBUTE_HIDDEN) })
}
#[cfg(unix)]
pub fn stat(p: &Path) -> io::Result<Stat> {
    use std::os::unix::fs::MetadataExt;
    let d = fs::symlink_metadata(p)?;
    Ok(Stat { s: if d.is_dir() { 0 } else { d.len() }, m: d.mtime() * 1000 + d.mtime_nsec() / 1_000_000, i: d.ino().to_string(), dir: d.is_dir(), ..Default::default() })
}

#[cfg(windows)]
pub fn hide(p: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, INVALID_FILE_ATTRIBUTES};
    let w: Vec<u16> = p.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: `w` termina em zero e vive até o fim das chamadas.
    unsafe {
        let a = GetFileAttributesW(w.as_ptr());
        if a != INVALID_FILE_ATTRIBUTES {
            SetFileAttributesW(w.as_ptr(), a | FILE_ATTRIBUTE_HIDDEN);
        }
    }
}
#[cfg(unix)]
pub fn hide(_: &Path) {}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Why {
    /// Aberto em outro programa (ou antivírus, indexador).
    Locked,
    Missing,
    Exists,
    TooLong,
    Full,
    /// Só online, e não deu para trazer o conteúdo.
    Cloud,
    Other,
}
pub fn why(e: &io::Error) -> Why {
    #[cfg(windows)]
    match e.raw_os_error() {
        Some(5 | 32 | 33 | 170 | 303 | 1224) => return Why::Locked,
        Some(2 | 3) => return Why::Missing,
        Some(80 | 183 | 145) => return Why::Exists,
        Some(206) => return Why::TooLong,
        Some(358..=405 | 426) => return Why::Cloud,
        Some(39 | 112) => return Why::Full,
        _ => {}
    }
    #[cfg(unix)]
    match e.raw_os_error() {
        Some(1 | 13 | 16 | 26) => return Why::Locked,
        Some(28) => return Why::Full,
        Some(36 | 63) => return Why::TooLong,
        _ => {}
    }
    match e.kind() {
        io::ErrorKind::NotFound => Why::Missing,
        io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty => Why::Exists,
        io::ErrorKind::PermissionDenied => Why::Locked,
        _ => Why::Other,
    }
}

/// Antivírus e indexador seguram um arquivo por instantes.
pub fn retry<T>(times: u32, mut f: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for i in 0.. {
        match f() {
            Err(e) if why(&e) == Why::Locked && i < times => std::thread::sleep(Duration::from_millis(60 << i)),
            r => return r,
        }
    }
    unreachable!()
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}
pub fn set_mtime(p: &Path, ms: i64) -> io::Result<()> {
    fs::OpenOptions::new().write(true).open(p)?.set_modified(UNIX_EPOCH + Duration::from_millis(ms.max(0) as u64))
}
/// Grava por troca: queda no meio não deixa o arquivo pela metade.
pub fn write_swap(p: &Path, data: &[u8]) -> io::Result<()> {
    let mut tmp = p.as_os_str().to_owned();
    tmp.push(".new");
    let mut f = fs::File::create(&tmp)?;
    io::Write::write_all(&mut f, data)?;
    f.sync_all()?;
    drop(f);
    retry(6, || fs::rename(&tmp, p))
}

/// Quanto a pessoa ainda pode gravar neste disco.
#[cfg(windows)]
pub fn free_space(p: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    let w: Vec<u16> = p.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0u64;
    // SAFETY: `w` termina em zero e `free` vive até o fim da chamada.
    let ok = unsafe { windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(w.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(free) }
}
#[cfg(unix)]
pub fn free_space(p: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(p.as_os_str().as_bytes())?;
    // SAFETY: a estrutura é só de números, e `c` vive até o fim da chamada.
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(s.f_bavail as u64 * s.f_frsize as u64)
}
