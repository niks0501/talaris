//! Speech inputs are untrusted, including saved settings and installer overrides.
//! Reject remote names for the entire operation before looking up any files.

use std::fs::{self, Metadata};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use crate::error::{Error, Result};

fn refused() -> Error {
    Error::Refused(crate::plain!(
        "Choose a speech file on a local drive, outside linked folders."
    ))
}

#[cfg(windows)]
fn disk_path(path: &Path) -> bool {
    use std::path::Prefix;
    path.components().all(|component| match component {
        Component::Prefix(p) => {
            path.is_absolute() && matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        }
        Component::RootDir => path.is_absolute(),
        // WHY: Verbatim paths do not treat a forward slash as a separator.
        Component::Normal(part) => !part
            .as_encoded_bytes()
            .iter()
            .any(|b| matches!(b, b':' | b'/' | 0)),
        Component::CurDir => true,
        Component::ParentDir => false,
    })
}

#[cfg(windows)]
fn local_drive(path: &Path) -> bool {
    use std::path::Prefix;
    use windows_sys::Win32::Storage::FileSystem::QueryDosDeviceW;

    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return false;
    };
    // WHY: Ask the local DOS device table, not the volume: even a mapped drive that is currently
    // disconnected must not trigger a redirector lookup.
    let drive = [u16::from(letter), u16::from(b':'), 0];
    let mut target = [0u16; 512];
    // SAFETY: drive is terminated and the buffer covers the supplied length.
    let n = unsafe { QueryDosDeviceW(drive.as_ptr(), target.as_mut_ptr(), target.len() as u32) };
    if n == 0 {
        return false;
    }
    let end = target.iter().position(|c| *c == 0).unwrap_or(target.len());
    let device = String::from_utf16_lossy(&target[..end]);
    // WHY: Windows mounts USB disks as HarddiskVolume devices too. Do not follow aliases (including
    // SUBST), which can themselves point through a link.
    [
        r"\Device\HarddiskVolume",
        r"\Device\CdRom",
        r"\Device\Floppy",
        r"\Device\Ramdisk",
    ]
    .into_iter()
    .any(|kind| {
        device
            .strip_prefix(kind)
            .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()))
    })
}

pub(crate) struct Candidate(PathBuf);

impl Candidate {
    pub(crate) fn new(path: &Path) -> Result<Self> {
        if path.as_os_str().is_empty() {
            return Err(refused());
        }
        #[cfg(windows)]
        if !disk_path(path) {
            return Err(refused());
        }
        #[cfg(not(windows))]
        if path.components().any(|c| c == Component::ParentDir)
            || path.as_os_str().as_encoded_bytes().starts_with(b"//")
            || path.as_os_str().as_encoded_bytes().starts_with(br"\\")
        {
            return Err(refused());
        }
        let path = std::path::absolute(path).map_err(|_| refused())?;
        #[cfg(windows)]
        if !local_drive(&path) {
            return Err(refused());
        }
        Ok(Self(path))
    }

    fn inspect(&self) -> Result<Option<Metadata>> {
        // WHY: Checking the leaf alone follows junctions in its parents. Walk outwards from the
        // drive root and never probe past a missing entry.
        let mut last = None;
        for part in self.0.ancestors().collect::<Vec<_>>().into_iter().rev() {
            #[cfg(test)]
            tests::observe(part)?;
            let meta = match fs::symlink_metadata(part) {
                Ok(meta) => meta,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
                Err(_) => return Err(refused()),
            };
            if crate::fsutil::linked(&meta) || (part != self.0 && !meta.is_dir()) {
                return Err(refused());
            }
            last = Some(meta);
        }
        Ok(last)
    }

    pub(crate) fn file(self) -> Result<LocalFile> {
        let meta = self
            .inspect()?
            .filter(Metadata::is_file)
            .ok_or_else(refused)?;
        Ok(LocalFile {
            path: self.0,
            bytes: meta.len(),
            created: meta.created().ok(),
            modified: meta.modified().map_err(|_| refused())?,
        })
    }

    pub(crate) fn destination(self) -> Result<PathBuf> {
        self.inspect()?;
        Ok(self.0)
    }
}

/// The identity used to invalidate a cached verdict, never a substitute for
/// hashing the file before recognition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalFile {
    path: PathBuf,
    pub(crate) bytes: u64,
    created: Option<SystemTime>,
    modified: SystemTime,
}

impl LocalFile {
    pub fn new(path: &Path) -> Result<Self> {
        Candidate::new(path)?.file()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn current(&self) -> bool {
        Self::new(self.path()).is_ok_and(|now| now == *self)
    }
}

pub fn local_directory(path: &Path) -> Result<PathBuf> {
    let candidate = Candidate::new(path)?;
    if !candidate.inspect()?.is_some_and(|m| m.is_dir()) {
        return Err(refused());
    }
    Ok(candidate.0)
}

pub fn bundled_directory(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates
        .into_iter()
        .find_map(|p| local_directory(&p).ok())
}

pub fn bundled_engine_path(dir: Option<&Path>) -> Option<PathBuf> {
    Some(LocalFile::new(&dir?.join("whisper-cli.exe")).ok()?.path)
}

pub fn resolve_engine_path(configured: &str, bundled: Option<&Path>) -> Option<PathBuf> {
    LocalFile::new(Path::new(configured.trim()))
        .ok()
        .map(|f| f.path)
        .or_else(|| bundled_engine_path(bundled))
}

pub fn recording(dir: &Path) -> Result<PathBuf> {
    let sealed = Candidate::new(&dir.join(crate::recording::SEALED_AUDIO_FILE))?;
    if sealed.inspect()?.is_some() {
        return Ok(sealed.file()?.path);
    }
    Ok(LocalFile::new(&dir.join(crate::recording::AUDIO_FILE))?.path)
}

#[cfg(test)]
mod tests;
