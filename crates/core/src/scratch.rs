//! Short-lived plain files for programs that only take a path. Each use gets its
//! own folder, scrubbed when it is dropped; what a crash leaves is swept at the
//! next start.

use std::fs::{self, File};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use crate::error::{IoContext, Result};
use crate::fsutil::{hex, is_link_or_reparse};

static ROOT: RwLock<Option<PathBuf>> = RwLock::new(None);

/// Where scratch folders are made from now on: `tmp` in the app folder.
pub fn set_root(root: PathBuf) {
    *ROOT.write().unwrap_or_else(|e| e.into_inner()) = Some(root);
}

fn root() -> PathBuf {
    ROOT.read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("talaris-tmp"))
}

/// Calls `make` with attributes that let the owner and Windows alone in.
#[cfg(windows)]
pub(crate) fn with_owner_only<T>(
    make: impl FnOnce(&windows_sys::Win32::Security::SECURITY_ATTRIBUTES) -> T,
) -> std::io::Result<T> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    let sddl: Vec<u16> = "D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)\0"
        .encode_utf16()
        .collect();
    let mut descriptor = std::ptr::null_mut();
    // SAFETY: the string is terminated and `descriptor` receives an allocation.
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let made = make(&attributes);
    // SAFETY: allocated by the conversion above.
    unsafe { LocalFree(descriptor) };
    Ok(made)
}

/// Creates the folder that holds the scratch folders, readable by its owner and
/// Windows alone, which the files inside inherit.
#[cfg(windows)]
fn create_private(path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::ERROR_ALREADY_EXISTS;
    use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    with_owner_only(|attributes| {
        // SAFETY: the path is terminated and `attributes` outlives the call.
        let made = unsafe { CreateDirectoryW(name.as_ptr(), attributes) };
        let error = std::io::Error::last_os_error();
        if made == 0 && error.raw_os_error() != Some(ERROR_ALREADY_EXISTS as i32) {
            return Err(error);
        }
        Ok(())
    })?
}

#[cfg(not(windows))]
fn create_private(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

/// Overwrites a file with zeroes and removes it. On an SSD the old blocks may
/// still exist, so this narrows what is left rather than guaranteeing erasure.
/// A link is removed, never written through.
pub(crate) fn scrub_file(path: &Path) {
    let Ok(linked) = is_link_or_reparse(path) else {
        return;
    };
    if linked {
        let _ = fs::remove_dir(path).or_else(|_| fs::remove_file(path));
        return;
    }
    if let Ok(mut file) = File::options().write(true).open(path)
        && let Ok(len) = file.metadata().map(|m| m.len())
        && file.seek(SeekFrom::Start(0)).is_ok()
    {
        let zeroes = [0u8; 64 * 1024];
        let mut left = len;
        while left > 0 {
            let step = left.min(zeroes.len() as u64) as usize;
            if file.write_all(&zeroes[..step]).is_err() {
                break;
            }
            left -= step as u64;
        }
        let _ = file.sync_data();
    }
    let _ = fs::remove_file(path);
}

/// Scrubs every file below `path` and removes it. A link is removed, never
/// followed.
pub(crate) fn scrub_tree(path: &Path) {
    if !is_link_or_reparse(path).unwrap_or(true) && path.is_dir() {
        for entry in fs::read_dir(path).into_iter().flatten().flatten() {
            scrub_tree(&entry.path());
        }
        let _ = fs::remove_dir(path);
    } else {
        scrub_file(path);
    }
}

/// One private folder, gone with everything in it when dropped.
pub struct Scratch {
    dir: PathBuf,
}

impl Scratch {
    pub fn new() -> Result<Self> {
        let root = root();
        create_private(&root).at(&root)?;
        let name = format!(
            "{}-{}",
            std::process::id(),
            hex(&crate::vault::random::<8>()?)
        );
        let dir = root.join(name);
        fs::create_dir(&dir).at(&dir)?;
        Ok(Self { dir })
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// Writes a file Windows is told not to flush to disk if it can avoid it.
    pub fn write(&self, name: &str, bytes: &[u8]) -> Result<PathBuf> {
        let path = self.dir.join(name);
        let mut options = File::options();
        options.write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_ATTRIBUTE_TEMPORARY: u32 = 0x100;
            options.attributes(FILE_ATTRIBUTE_TEMPORARY);
        }
        options
            .open(&path)
            .and_then(|mut file| file.write_all(bytes))
            .at(&path)?;
        Ok(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        scrub_tree(&self.dir);
    }
}
