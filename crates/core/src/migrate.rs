//! Seals what earlier versions, or a copied-back folder, left plain. Every step
//! is safe to interrupt: a plain file goes only after its sealed copy has been
//! read back.

use std::fs::{self, File};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::audio::{AudioWriter, copy_samples, wav_len};
use crate::error::{Error, IoContext, Result};
use crate::fsutil::{FileLock, is_link_or_reparse, temp_sibling, write_atomic};
use crate::recording::{
    AUDIO_FILE, RECORDING_LOCK, RecordingState, RecordingStatus, SEALED_AUDIO_FILE, STATE_FILE,
};
use crate::scratch::{scrub_file, scrub_tree};
use crate::vault::{self, JOB_KEY_FILE};

const SETTINGS_FILE: &str = "settings.json";
/// Every JSON file of a job folder that holds something personal.
const JOB_FILES: [&str; 9] = [
    "run_manifest.json",
    "recording.state.json",
    "marks.json",
    "voice_notes.json",
    "raw_transcript.json",
    "transcript.json",
    "second_listen.json",
    "ask_ai.json",
    "study/cues.json",
];
const CHUNK_DIR: &str = "chunks";
/// A plain audio file on its way out, so a half-zeroed one is never compared
/// with its sealed copy.
const SCRUBBING: &str = ".audio.wav.scrub";

/// Held while one Talaris owns an app folder, so a second start never sweeps
/// the files the first is using.
pub struct InstanceLock {
    _lock: FileLock,
}

pub fn lock_instance(root: &Path) -> Option<InstanceLock> {
    fs::create_dir_all(root).ok()?;
    FileLock::try_acquire(&root.join("instance.lock"))
        .ok()
        .flatten()
        .map(|_lock| InstanceLock { _lock })
}

/// Nothing is listed through a link, which could lead outside Talaris's folders.
fn entries(dir: &Path) -> Vec<PathBuf> {
    if is_link_or_reparse(dir).unwrap_or(true) {
        return Vec::new();
    }
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .collect()
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn job_folders(root: &Path) -> Vec<PathBuf> {
    entries(&root.join("jobs"))
        .into_iter()
        .filter(|dir| {
            !name_of(dir).starts_with('.')
                && dir.is_dir()
                && !is_link_or_reparse(dir).unwrap_or(true)
        })
        .collect()
}

/// Half-written files of a crash, which may hold plain words.
fn sweep_partials(dir: &Path) {
    for path in entries(dir) {
        let name = name_of(&path);
        if name.starts_with('.') && (name.ends_with(".partial") || name.ends_with(".scrub")) {
            scrub_file(&path);
        }
    }
}

/// Removes what a crash, or an earlier version, left behind: scratch files,
/// half-made imports and the plain copies recognition used to make.
pub fn sweep(root: &Path) {
    scrub_tree(&root.join("tmp"));
    sweep_partials(root);
    for path in entries(&root.join("jobs")) {
        let name = name_of(&path);
        if name.starts_with(".importing-") || name.starts_with(".import-") {
            scrub_tree(&path);
        }
    }
    for dir in job_folders(root) {
        scrub_tree(&dir.join("second_listen_tmp"));
        let chunks = dir.join(CHUNK_DIR);
        if !is_link_or_reparse(&chunks).unwrap_or(true) {
            for name in ["chunk.wav", "whisper.json", "whisper.log"] {
                scrub_file(&chunks.join(name));
            }
            sweep_partials(&chunks);
        }
        sweep_partials(&dir);
        sweep_partials(&dir.join("study"));
    }
}

/// What could not be sealed, by job folder name; `settings.json` for settings.
#[derive(Debug, Default)]
pub struct Report {
    pub sealed: usize,
    pub errors: Vec<(String, String)>,
}

fn is_plain(path: &Path) -> bool {
    path.is_file() && !vault::starts_sealed(path)
}

fn seal_file(path: &Path) -> Result<()> {
    let plain = fs::read(path).at(path)?;
    if let Some(sealed) = vault::seal(path, &plain)? {
        write_atomic(path, &sealed)?;
    }
    Ok(())
}

/// A hash of the samples alone, the same for a plain file and its sealed copy.
fn sound_hash(path: &Path) -> Result<(u64, Vec<u8>)> {
    let mut hash = Sha256::new();
    let mut count = 0;
    copy_samples(path, &mut |samples| {
        count += samples.len() as u64;
        for sample in samples {
            hash.update(sample.to_le_bytes());
        }
        Ok(())
    })?;
    Ok((count, hash.finalize().to_vec()))
}

fn seal_audio(dir: &Path) -> Result<()> {
    let plain = dir.join(AUDIO_FILE);
    let sealed = dir.join(SEALED_AUDIO_FILE);
    wav_len(&plain)?;
    let expected = sound_hash(&plain)?;
    let different = || {
        Error::Invalid(format!(
            "{}: two different recordings; neither was removed",
            dir.display()
        ))
    };
    if sealed.exists() {
        if sound_hash(&sealed)? != expected {
            return Err(different());
        }
    } else {
        let temp = temp_sibling(&sealed)?.into_temp_path();
        let file = File::options().write(true).open(&temp).at(&temp)?;
        let mut writer = AudioWriter::create(file, &sealed, false)?;
        copy_samples(&plain, &mut |samples| writer.push(samples))?;
        writer.finish()?;
        let modified = fs::metadata(&plain).and_then(|m| m.modified()).at(&plain)?;
        File::options()
            .write(true)
            .open(&temp)
            .and_then(|f| f.set_modified(modified))
            .at(&temp)?;
        persist_sealed_copy(temp, &sealed, &expected, different)?;
    }
    let doomed = dir.join(SCRUBBING);
    fs::rename(&plain, &doomed).at(&plain)?;
    scrub_file(&doomed);
    Ok(())
}

fn persist_sealed_copy(
    temp: tempfile::TempPath,
    sealed: &Path,
    expected: &(u64, Vec<u8>),
    different: impl FnOnce() -> Error,
) -> Result<()> {
    temp.persist_noclobber(sealed)
        .map_err(|e| e.error)
        .at(sealed)?;
    if &sound_hash(sealed)? != expected {
        return Err(different());
    }
    Ok(())
}

/// Sorting falls back to a folder's modified time, which migration would bump.
fn keep_modified<T>(dir: &Path, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let before = fs::metadata(dir).and_then(|m| m.modified()).ok();
    let done = work();
    #[cfg(windows)]
    if let Some(before) = before {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        let _ = File::options()
            .write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(dir)
            .and_then(|f| f.set_modified(before));
    }
    #[cfg(not(windows))]
    let _ = before;
    done
}

fn plain_json(dir: &Path) -> Vec<PathBuf> {
    let chunks = entries(&dir.join(CHUNK_DIR)).into_iter().filter(|path| {
        let name = name_of(path);
        name.starts_with("chunk-") && name.ends_with(".json")
    });
    JOB_FILES
        .iter()
        .map(|name| {
            name.split('/')
                .fold(dir.to_path_buf(), |p, part| p.join(part))
        })
        .chain(chunks)
        .filter(|path| {
            is_plain(path)
                && !is_link_or_reparse(path).unwrap_or(true)
                && !path
                    .parent()
                    .is_none_or(|p| is_link_or_reparse(p).unwrap_or(true))
        })
        .collect()
}

/// `false` when the folder holds nothing plain.
pub(crate) fn migrate_job(dir: &Path) -> Result<bool> {
    let ours = dir.join("run_manifest.json").is_file() || dir.join(STATE_FILE).is_file();
    let audio = dir.join(AUDIO_FILE);
    let has_audio = audio.is_file() && !is_link_or_reparse(&audio)?;
    let json = plain_json(dir);
    if !ours || (!has_audio && json.is_empty()) {
        return Ok(false);
    }
    keep_modified(dir, || seal_job(dir, has_audio, &json))?;
    Ok(true)
}

fn seal_job(dir: &Path, has_audio: bool, json: &[PathBuf]) -> Result<()> {
    let held = || Error::Invalid("the interview is in use".into());
    let _recording = FileLock::try_acquire(&dir.join(RECORDING_LOCK))?.ok_or_else(held)?;
    let _job = FileLock::try_acquire(&dir.join("job.lock"))?.ok_or_else(held)?;
    let state = dir.join(STATE_FILE);
    if state.is_file()
        && crate::fsutil::read_json::<RecordingState>(&state)?.status == RecordingStatus::Recording
    {
        return Err(Error::Invalid(
            "the recording is not finished; it is left as it is".into(),
        ));
    }
    let sealed_before = vault::starts_sealed(&dir.join(SEALED_AUDIO_FILE))
        || JOB_FILES
            .iter()
            .any(|name| vault::starts_sealed(&dir.join(name)));
    if sealed_before && !dir.join(JOB_KEY_FILE).exists() {
        return Err(Error::Locked);
    }
    vault::protect_job(dir)?;
    if has_audio {
        seal_audio(dir)?;
    }
    json.iter().try_for_each(|path| seal_file(path))
}

/// How far sealing the interviews an earlier version left plain has come.
/// `percent` follows the size of the recordings, which is what takes the time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub done: usize,
    pub total: usize,
    pub percent: u8,
}

/// The size of what a job folder has left to seal, or `None` when nothing.
fn waiting(dir: &Path) -> Option<u64> {
    let audio = fs::metadata(dir.join(AUDIO_FILE)).map(|m| m.len()).ok();
    (audio.is_some() || !plain_json(dir).is_empty()).then(|| audio.unwrap_or(0).max(1))
}

/// Seals settings and every plain job folder of an opened vault, telling
/// `progress` before the first interview and after each. One damaged interview
/// is reported and does not hold back the others.
pub fn migrate_with(root: &Path, progress: &mut dyn FnMut(Progress)) -> Report {
    let mut report = Report::default();
    if vault::check_writable(root).is_err() {
        return report;
    }
    let settings = root.join(SETTINGS_FILE);
    if is_plain(&settings) {
        match seal_file(&settings) {
            Ok(()) => report.sealed += 1,
            Err(e) => report.errors.push((SETTINGS_FILE.into(), e.to_string())),
        }
    }
    let jobs: Vec<_> = job_folders(root)
        .into_iter()
        .filter_map(|dir| waiting(&dir).map(|bytes| (dir, bytes)))
        .collect();
    let all: u64 = jobs.iter().map(|(_, bytes)| bytes).sum();
    let mut sealed = 0;
    let mut tell = |done: usize, sealed: u64| {
        if !jobs.is_empty() {
            progress(Progress {
                done,
                total: jobs.len(),
                percent: (sealed * 100 / all.max(1)) as u8,
            });
        }
    };
    tell(0, 0);
    for (n, (dir, bytes)) in jobs.iter().enumerate() {
        match migrate_job(dir) {
            Ok(true) => report.sealed += 1,
            Ok(false) => {}
            Err(e) => report.errors.push((name_of(dir), e.to_string())),
        }
        sealed += bytes;
        tell(n + 1, sealed);
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::write_wav;

    /// Intent: the only plain recording stays available unless the persisted sealed copy matches.
    #[test]
    fn a_different_persisted_audio_copy_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let plain = dir.path().join("plain.wav");
        let staged = dir.path().join("staged.wav");
        let sealed = dir.path().join("sealed.wav");
        write_wav(&plain, &vec![1; 1_600]).unwrap();
        write_wav(&staged, &vec![2; 1_600]).unwrap();
        let expected = sound_hash(&plain).unwrap();
        let temp = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        let temp_path = temp.into_temp_path();
        std::fs::copy(&staged, &temp_path).unwrap();

        let result = persist_sealed_copy(temp_path, &sealed, &expected, || {
            Error::Invalid("copy did not match".into())
        });
        assert!(result.is_err());
        assert!(plain.exists());
        assert!(sealed.exists());
    }
}
