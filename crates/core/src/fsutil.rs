use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};

use crate::error::{Error, IoContext, Result};

/// Replaces `path` so that a reader sees either the old or the new content.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = sibling(path, ".tmp");
    let mut file = File::create(&tmp).at(&tmp)?;
    file.write_all(bytes).at(&tmp)?;
    // Without this a power cut can leave the renamed file empty.
    file.sync_all().at(&tmp)?;
    drop(file);
    let mut attempts = 0;
    loop {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            // Windows refuses to replace a file while a scanner or a reader
            // holds it open, which clears within milliseconds.
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && attempts < 100 => {
                attempts += 1;
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => return Err(e).at(path),
        }
    }
}

pub(crate) fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|source| Error::Json {
        path: path.to_path_buf(),
        source,
    })?;
    write_atomic(path, &bytes)
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let bytes = fs::read(path).at(path)?;
    serde_json::from_slice(&bytes).map_err(|source| Error::Json {
        path: path.to_path_buf(),
        source,
    })
}

pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = File::open(path).at(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer).at(path)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex(&hasher.finalize()))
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
pub(crate) struct FileLock(#[allow(dead_code)] File);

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
            Ok(()) => Ok(Some(Self(file))),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(e)) => Err(e).at(path),
        }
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
    // Resolving links first stops a junction from hiding the real location.
    let real = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let text = real.to_string_lossy().to_lowercase();
    if text.starts_with(r"\\?\unc\") || (text.starts_with(r"\\") && !text.starts_with(r"\\?\")) {
        return Some("it is on a network share".into());
    }
    for part in real.components() {
        let name = part.as_os_str().to_string_lossy().to_lowercase();
        if let Some(client) = SYNC_CLIENT_FOLDERS.iter().find(|c| name.starts_with(**c)) {
            return Some(format!("it is inside a {client} sync folder"));
        }
    }
    None
}
