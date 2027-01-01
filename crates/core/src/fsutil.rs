use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
#[cfg(windows)]
use std::path::{Component, PathBuf, Prefix};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::error::{Error, IoContext, Result};

/// A new file of our own beside `path`, removed again unless it is persisted.
/// Its name is unused, so no other file or writer is ever truncated.
pub(crate) fn temp_sibling(path: &Path) -> Result<NamedTempFile> {
    let folder = parent_of(path);
    let mut prefix = OsString::from(".");
    prefix.push(path.file_name().unwrap_or_default());
    tempfile::Builder::new()
        .prefix(&prefix)
        .suffix(".partial")
        .tempfile_in(folder)
        .at(folder)
}

pub(crate) fn parent_of(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

/// Gives `temp` the name `path`, replacing what is there.
pub(crate) fn publish(temp: NamedTempFile, path: &Path) -> Result<()> {
    // WHY: Without this a power cut can leave the renamed file empty.
    temp.as_file().sync_all().at(path)?;
    let mut temp = temp.into_temp_path();
    let mut attempts = 0;
    loop {
        match temp.persist(path) {
            Ok(()) => return Ok(()),
            // WHY: Windows refuses to replace a file while a scanner or a reader holds it open,
            // which clears within milliseconds.
            Err(e) if e.error.kind() == ErrorKind::PermissionDenied && attempts < 100 => {
                temp = e.path;
                attempts += 1;
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => return Err(e.error).at(path),
        }
    }
}

/// Replaces `path` so that a reader sees either the old or the new content.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut temp = temp_sibling(path)?;
    temp.write_all(bytes).at(path)?;
    publish(temp, path)
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|source| Error::Json {
        path: path.to_path_buf(),
        source,
    })?;
    match crate::vault::seal(path, &bytes)? {
        Some(sealed) => write_atomic(path, &sealed),
        None => write_atomic(path, &bytes),
    }
}

/// The content of a file, decrypted when it is sealed.
pub fn read_plain(path: &Path) -> Result<Vec<u8>> {
    crate::vault::unseal(path, fs::read(path).at(path)?)
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let bytes = read_plain(path)?;
    serde_json::from_slice(&bytes).map_err(|source| Error::Json {
        path: path.to_path_buf(),
        source,
    })
}

pub fn sha256_file(path: &Path) -> Result<String> {
    Ok(sha256_file_unless(path, &|| false)?.unwrap_or_default())
}

/// `None` when `stop` turned true part way through a long file.
pub(crate) fn sha256_file_unless(path: &Path, stop: &dyn Fn() -> bool) -> Result<Option<String>> {
    let mut file = File::open(path).at(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        if stop() {
            return Ok(None);
        }
        let read = file.read(&mut buffer).at(path)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(Some(hex(&hasher.finalize())))
}

/// The hash of a file's content, the same before and after it is sealed.
pub(crate) fn sha256_plain(path: &Path) -> Result<String> {
    Ok(hex(&Sha256::digest(read_plain(path)?)))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// An exclusive lock that the operating system drops if the process dies.
pub(crate) struct FileLock {
    _file: File,
}

impl FileLock {
    /// `None` when another handle, in this process or another, holds the lock.
    pub(crate) fn try_acquire(path: &Path) -> Result<Option<Self>> {
        let file = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path)
            .at(path)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(e)) => Err(e).at(path),
        }
    }
}

/// A [`FileLock`] for one small file update, and this process's turn to make one.
///
/// Updates in this process queue without a time limit, so a slow disk never
/// fails them. Only a lock that another process keeps is given up on. Taking a
/// second one on the same thread would wait forever.
pub(crate) struct UpdateLock {
    // WHY: Fields drop in this order, so the next turn finds the file unlocked.
    _file: FileLock,
    _turn: MutexGuard<'static, ()>,
}

static UPDATE_TURN: Mutex<()> = Mutex::new(());

impl UpdateLock {
    pub(crate) fn acquire(path: &Path) -> Result<Self> {
        Self::acquire_within(path, 1000)
    }

    fn acquire_within(path: &Path, tries: u32) -> Result<Self> {
        let turn = UPDATE_TURN.lock().unwrap_or_else(|e| e.into_inner());
        for _ in 0..tries {
            if let Some(file) = FileLock::try_acquire(path)? {
                return Ok(Self {
                    _file: file,
                    _turn: turn,
                });
            }
            thread::sleep(Duration::from_millis(2));
        }
        Err(Error::Invalid(format!("{} stays locked", path.display())))
    }
}

const SYNC_CLIENT_FOLDERS: [&str; 6] = [
    "onedrive",
    "dropbox",
    "google drive",
    "googledrive",
    "icloud",
    "box sync",
];

/// Says why `dir` is not a local, unsynced folder, or `None` when it is one.
///
/// It recognizes network shares and the folder names common sync clients use; a
/// client set to mirror some other folder cannot be detected.
pub fn synced_folder_reason(dir: &Path) -> Option<String> {
    let network = || Some("it is on a network share".to_string());
    let unresolved = || Some("its location could not be resolved".to_string());
    // WHY: On Unix, absolute() would hide a Windows share prefix behind the working directory.
    #[cfg(not(windows))]
    if dir.as_os_str().as_encoded_bytes().starts_with(br"\\") {
        return network();
    }
    let Ok(absolute) = std::path::absolute(dir) else {
        return unresolved();
    };
    // WHY: Checked before anything touches the folder, which would contact the server.
    if is_network(&absolute) {
        return network();
    }
    // WHY: Resolving links stops a junction from hiding the real location.
    let Ok(real) = fs::canonicalize(&absolute) else {
        return unresolved();
    };
    if is_network(&real) {
        return network();
    }
    for part in real.components() {
        let name = part.as_os_str().to_string_lossy().to_lowercase();
        if let Some(client) = SYNC_CLIENT_FOLDERS.iter().find(|c| name.starts_with(**c)) {
            return Some(format!("it is inside a {client} sync folder"));
        }
    }
    None
}

#[cfg(windows)]
pub fn is_network(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows_sys::Win32::System::WindowsProgramming::DRIVE_REMOTE;

    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
            let root = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
            // SAFETY: `root` is a terminated wide string.
            unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE }
        }
        _ => true,
    }
}

#[cfg(not(windows))]
pub fn is_network(_: &Path) -> bool {
    false
}

/// True when `path` is a symlink or (on Windows) a reparse point / junction.
pub fn is_link_or_reparse(path: &Path) -> Result<bool> {
    Ok(linked(&fs::symlink_metadata(path).at(path)?))
}

pub(crate) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

/// Copies a directory recursively while skipping `.lock` files and refusing
/// symlinks or reparse points so unrelated files cannot leak.
pub fn copy_dir_no_links(src: &Path, dst: &Path) -> Result<()> {
    copy_dir_no_links_except(src, dst, None)
}

/// [`copy_dir_no_links`] that never reads the folder named `leave_out` directly
/// inside `src`, so its files do not exist in the copy even for a moment.
pub fn copy_dir_no_links_except(src: &Path, dst: &Path, leave_out: Option<&str>) -> Result<()> {
    if is_link_or_reparse(src)? {
        return Err(Error::Invalid(format!(
            "refused to copy linked entry: {}",
            src.display()
        )));
    }
    fs::create_dir_all(dst).at(dst)?;
    for entry in fs::read_dir(src).at(src)? {
        let entry = entry.at(src)?;
        let name = entry.file_name();
        // WHY: Windows opens a name in any case, so it is matched in any case.
        let text = name.to_string_lossy().to_ascii_lowercase();
        if text.ends_with(".lock")
            || text == crate::vault::JOB_KEY_FILE
            || text.ends_with(".partial")
            || text.ends_with(".scrub")
            || (text == crate::recording::AUDIO_FILE
                && src.join(crate::recording::SEALED_AUDIO_FILE).exists())
            || text == crate::ask::ASK_FILE
            || text.starts_with(&format!(".{}", crate::ask::ASK_FILE))
            || leave_out.is_some_and(|skip| name.eq_ignore_ascii_case(skip))
        {
            continue;
        }
        let from = entry.path();
        if is_link_or_reparse(&from)? {
            return Err(Error::Invalid(format!(
                "refused to copy linked entry: {}",
                from.display()
            )));
        }
        let to = dst.join(name);
        if from.is_dir() {
            copy_dir_no_links(&from, &to)?;
        } else if from.is_file() {
            if text == crate::recording::SEALED_AUDIO_FILE {
                crate::audio::export_wav(&from, &dst.join(crate::recording::AUDIO_FILE))?;
            } else if crate::vault::starts_sealed(&from) {
                fs::write(&to, read_plain(&from)?).at(&to)?;
            } else {
                fs::copy(&from, &to).at(&to)?;
            }
        }
    }
    Ok(())
}

/// `path` as named from `dir`, for a program run in `dir`. The speech and
/// speaker programs read their arguments in the computer's ANSI code page, so a
/// path holding other letters, such as a user folder, fails; going up from
/// `dir` leaves the shared part of both paths out.
#[cfg(windows)]
pub(crate) fn path_from(dir: &Path, path: &Path) -> PathBuf {
    let base: Vec<Component> = dir.components().collect();
    let target: Vec<Component> = path.components().collect();
    // WHY: The resource folder Tauri names starts `\\?\C:`, which is drive C too.
    let drive = |part: &Component| match part {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                Some(letter.to_ascii_uppercase())
            }
            _ => None,
        },
        _ => None,
    };
    let shared = base
        .iter()
        .zip(&target)
        .take_while(|(a, b)| {
            a.as_os_str().eq_ignore_ascii_case(b.as_os_str())
                || drive(a).is_some_and(|letter| drive(b) == Some(letter))
        })
        .count();
    // WHY: Another drive has no relative path.
    if shared == 0 {
        return path.to_path_buf();
    }
    std::iter::repeat_n(Component::ParentDir, base.len() - shared)
        .chain(target[shared..].iter().copied())
        .collect()
}

#[cfg(all(test, windows))]
mod tests {
    use std::sync::mpsc::{RecvTimeoutError, channel};

    use super::*;

    /// Intent: a change is not refused because earlier ones in Talaris are slow
    /// to reach the disk, however many tries the wait would have taken.
    #[test]
    fn an_update_waits_for_a_slow_one_in_the_same_process() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("manifest.lock");
        let slow = UpdateLock::acquire(&path).unwrap();
        let (send, outcome) = channel();
        let waiting = thread::spawn(move || {
            send.send(UpdateLock::acquire_within(&path, 10).map(drop))
                .unwrap();
        });
        assert!(matches!(
            outcome.recv_timeout(Duration::from_millis(500)),
            Err(RecvTimeoutError::Timeout)
        ));
        drop(slow);
        outcome.recv().unwrap().unwrap();
        waiting.join().unwrap();
    }

    /// Intent: text and speakers come out for a student whose user folder has
    /// letters outside English, which neither program can be handed.
    #[cfg(windows)]
    #[test]
    fn a_program_is_given_paths_without_the_shared_user_folder() {
        let dir = Path::new(r"C:\Users\Peña\AppData\Local\Talaris\jobs\a1");
        let model =
            Path::new(r"C:\Users\Peña\AppData\Local\Programs\Talaris\speaker\embedding.onnx");
        assert_eq!(
            path_from(dir, model),
            Path::new(r"..\..\..\Programs\Talaris\speaker\embedding.onnx")
        );
        let as_tauri_names_it =
            Path::new(r"\\?\C:\Users\Peña\AppData\Local\Programs\Talaris\speaker\embedding.onnx");
        assert_eq!(
            path_from(dir, as_tauri_names_it),
            Path::new(r"..\..\..\Programs\Talaris\speaker\embedding.onnx")
        );
        let other_drive = Path::new(r"D:\speaker\embedding.onnx");
        assert_eq!(path_from(dir, other_drive), other_drive);
    }
}
