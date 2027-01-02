use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use talaris_core::plain;
use talaris_core::plain::{FileName, Plain};

use serde::Serialize;
use talaris_core::audio::{samples_to_ms, wav_len};
use talaris_core::checking::{QueueItem, QueueKind, is_covered};
use talaris_core::export::ExportFormat;
use talaris_core::fsutil::{read_json, synced_folder_reason};
use talaris_core::manifest::{MANIFEST_FILE, Manifest};
use talaris_core::marks::{
    DEFAULT_UNCLEAR_THRESHOLD, ResumeTarget, key_moments, load_marks, resume_point,
};
use talaris_core::recording::{RecordingState, RecordingStatus, STATE_FILE, audio_path};
use talaris_core::second_listen::load_second_listen;
use talaris_core::speech::{self, LocalFile};
pub use talaris_core::speech::{bundled_engine_path, resolve_engine_path};
use talaris_core::transcript::{RAW_FILE, Review};

static NEUTRAL_COUNTER: AtomicU64 = AtomicU64::new(1);

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct RecoveryItemDto {
    pub job_id: String,
    pub interview_id: String,
    pub duration_ms: Option<u64>,
    pub error: Option<Plain>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RowRecordingStatus {
    None,
    Recording,
    Finished,
    Recovered,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct JobSummaryDto {
    pub unreadable: Option<Plain>,
    pub job_id: String,
    pub interview_id: String,
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub folder_id: Option<String>,
    pub size_bytes: u64,
    pub recording_status: RowRecordingStatus,
    pub duration_ms: u64,
    pub has_audio: bool,
    pub has_raw_transcript: bool,
    pub mark_count: usize,
    pub highlight_count: usize,
    pub checked_highlight_count: usize,
    pub has_locked_labelled_quote: bool,
    pub total_key_moments: usize,
    pub remaining_key_moments: usize,
    /// Open quotes and marks: what finishing still needs.
    pub to_check: usize,
    pub to_check_sound_ms: u64,
    pub resume_word: Option<usize>,
    pub last_export_format: Option<ExportFormat>,
    pub queued: bool,
    pub transcribing: bool,
    pub paused: bool,
    pub chunks_done: usize,
    pub chunks_total: usize,
    /// An Ask AI question out, or an answer not looked at.
    pub ask: Option<crate::ask_share::Mark>,
}

pub fn default_app_root() -> PathBuf {
    crate::packaged::data_root()
}

pub fn jobs_root(app_root: &Path) -> PathBuf {
    app_root.join("jobs")
}

pub fn models_root(app_root: &Path) -> PathBuf {
    app_root.join("models")
}

pub fn bundled_speech_dir() -> Option<PathBuf> {
    let custom = std::env::var_os("TALARIS_BUNDLED_SPEECH_DIR")
        .filter(|p| !p.to_string_lossy().trim().is_empty())
        .map(PathBuf::from);
    let installed = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_owned));
    speech::bundled_directory(
        custom.into_iter().chain(
            installed
                .into_iter()
                .flat_map(|dir| [dir.join("speech"), dir.join("resources").join("speech")]),
        ),
    )
}

/// Minimum free physical RAM required before running the accurate model.
pub const ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize)]
pub struct BundledModelCheck {
    #[serde(skip)]
    checked: Vec<LocalFile>,
    pub small_ok: bool,
    pub accurate_ok: bool,
    pub damaged_files: Vec<String>,
    pub notice: Option<Plain>,
    /// False until every speech file present at startup has been read.
    pub complete: bool,
}

/// Verifies bundled Small and Large v3 Turbo q5_0 model files by SHA-256.
/// A damaged file is named and does not block the other model.
pub fn verify_bundled_models(models_dir: &Path, bundled_dir: Option<&Path>) -> BundledModelCheck {
    let mut check = BundledModelCheck::default();
    for (spec, ok_slot) in [
        (&talaris_core::models::SMALL, &mut check.small_ok),
        (
            &talaris_core::models::LARGE_V3_TURBO_Q5_0,
            &mut check.accurate_ok,
        ),
    ] {
        if let Some(path) = resolve_model_path(models_dir, bundled_dir, spec) {
            if let Ok(file) = talaris_core::models::verified_file(&path, spec) {
                check.checked.push(file);
                *ok_slot = true;
            } else {
                check.damaged_files.push(spec.file.to_string());
            }
        }
    }
    check.notice = damaged_notice(&check);
    check.complete = true;
    check
}

/// Stores the startup check. A file imported while it ran was matched after
/// these bytes were read, so the import's verdict stands.
pub fn settle_check(slot: &mut Option<BundledModelCheck>, mut check: BundledModelCheck) {
    if let Some(imported) = slot {
        if imported.small_ok {
            check.passed(talaris_core::models::SMALL.file);
        }
        if imported.accurate_ok {
            check.passed(talaris_core::models::LARGE_V3_TURBO_Q5_0.file);
        }
        for file in &imported.checked {
            check.remember(file.clone());
        }
        for file in &imported.damaged_files {
            check.rejected(file);
        }
    }
    *slot = Some(check);
}

/// The file to use for `spec`. The two speech files count only once their
/// bytes have matched; the others are matched when the recognizer reads them.
pub fn usable_model_path(
    models_dir: &Path,
    bundled_dir: Option<&Path>,
    spec: &talaris_core::models::ModelSpec,
    check: Option<&BundledModelCheck>,
) -> Option<PathBuf> {
    let verified = match spec.file {
        f if f == talaris_core::models::SMALL.file => check.is_some_and(|c| c.small_ok),
        f if f == talaris_core::models::LARGE_V3_TURBO_Q5_0.file => {
            check.is_some_and(|c| c.accurate_ok)
        }
        _ => true,
    };
    let rejected = check.is_some_and(|c| c.damaged_files.iter().any(|f| f == spec.file));
    if !verified || rejected {
        return None;
    }
    let path = resolve_model_path(models_dir, bundled_dir, spec)?;
    if let Some(checked) =
        check.and_then(|c| c.checked.iter().find(|f| f.path().ends_with(spec.file)))
        && (checked.path() != path || !checked.current())
    {
        return None;
    }
    Some(path)
}

fn damaged_notice(check: &BundledModelCheck) -> Option<Plain> {
    if check.damaged_files.is_empty() {
        return None;
    }
    let joined = FileName::all(check.damaged_files.iter().map(Path::new));
    let speech_files_only = check.damaged_files.iter().all(|f| {
        f == talaris_core::models::SMALL.file || f == talaris_core::models::LARGE_V3_TURBO_Q5_0.file
    });
    Some(if check.small_ok {
        plain!(
            "A speech file did not pass verification ({}). Fast is still ready to use.",
            joined
        )
    } else if speech_files_only {
        plain!(
            "A speech file did not pass verification ({}). Add the file again under Speech files in Settings.",
            joined
        )
    } else {
        plain!(
            "A speech file did not pass verification ({}). Add the file again under Speech model in Settings.",
            joined
        )
    })
}

impl BundledModelCheck {
    pub fn imported(&mut self, name: &str, file: LocalFile) {
        self.passed(name);
        self.remember(file);
    }

    fn remember(&mut self, file: LocalFile) {
        self.checked
            .retain(|f| f.path().file_name() != file.path().file_name());
        self.checked.push(file);
    }

    /// The recognizer read `file` and found other bytes, so it stays unused
    /// until an import passes.
    pub fn rejected(&mut self, file: &str) {
        self.checked.retain(|f| !f.path().ends_with(file));
        if !self.damaged_files.iter().any(|f| f == file) {
            self.damaged_files.push(file.to_string());
        }
        self.small_ok &= file != talaris_core::models::SMALL.file;
        self.accurate_ok &= file != talaris_core::models::LARGE_V3_TURBO_Q5_0.file;
        self.notice = damaged_notice(self);
    }

    /// An import replaced `file` with a copy whose checksum was just matched.
    fn passed(&mut self, file: &str) {
        self.damaged_files.retain(|f| f != file);
        self.small_ok |= file == talaris_core::models::SMALL.file;
        self.accurate_ok |= file == talaris_core::models::LARGE_V3_TURBO_Q5_0.file;
        self.notice = damaged_notice(self);
    }
}

/// Reads available physical memory on Windows via `GlobalMemoryStatusEx`.
#[cfg(windows)]
pub fn available_memory_bytes() -> Option<u64> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut status).ok()? };
    Some(status.ullAvailPhys)
}

#[cfg(not(windows))]
pub fn available_memory_bytes() -> Option<u64> {
    None
}

/// True when there is enough free memory (or free memory cannot be read) to run
/// the accurate model safely.
pub fn has_memory_for_accurate(free_bytes: Option<u64>, min_bytes: u64) -> bool {
    free_bytes.is_none_or(|free| free >= min_bytes)
}

/// True when the PC is running on battery and charge is at or below 20%.
#[cfg(windows)]
pub fn is_low_battery() -> bool {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

    let mut status = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut status).is_err() } {
        return false;
    }
    // WHY: ACLineStatus == 0 means offline (on battery); 255 means unknown.
    if status.ACLineStatus != 0 {
        return false;
    }
    let pct = status.BatteryLifePercent;
    pct != 255 && pct <= 20
}

#[cfg(not(windows))]
pub fn is_low_battery() -> bool {
    false
}

/// Finds a model file in the user's models directory, or in the bundled speech directory.
pub fn resolve_model_path(
    models_dir: &Path,
    bundled_dir: Option<&Path>,
    spec: &talaris_core::models::ModelSpec,
) -> Option<PathBuf> {
    talaris_core::models::installed_path(models_dir, spec)
        .or_else(|| talaris_core::models::installed_path(bundled_dir?, spec))
}

/// Rejects UNC or remote-drive paths before any filesystem call (`exists`,
/// `create_dir_all`, `canonicalize`) that could touch a network share.
pub fn preflight_no_network(path: &Path) -> Result<(), Plain> {
    if talaris_core::fsutil::is_network(path) {
        return Err(plain!("Talaris does not open files on a network drive."));
    }
    Ok(())
}

/// Validates that `jobs_root` is a local, unsynced directory before touching it.
pub fn ensure_safe_jobs_root(app_root: &Path) -> Result<PathBuf, Plain> {
    preflight_no_network(app_root)?;
    let root = jobs_root(app_root);
    preflight_no_network(&root)?;
    if !root.exists() {
        if let Some(parent) = root.ancestors().find(|p| p.exists())
            && synced_folder_reason(parent).is_some()
        {
            return Err(synced_storage());
        }
        fs::create_dir_all(&root)?;
    }
    if synced_folder_reason(&root).is_some() {
        return Err(synced_storage());
    }
    if is_link_or_reparse(&root) {
        return Err(plain!(
            "Talaris does not keep interviews in a linked folder."
        ));
    }
    Ok(root)
}

fn synced_storage() -> Plain {
    plain!("Talaris does not keep interviews in a synced or network folder.")
}

pub fn check_jobs_root_sync(app_root: &Path) -> Option<Plain> {
    ensure_safe_jobs_root(app_root).err()
}

pub fn is_link_or_reparse(path: &Path) -> bool {
    talaris_core::fsutil::is_link_or_reparse(path).unwrap_or(false)
}

/// Validates a job id to prevent path traversal, drive-prefixed paths, or linked targets.
pub fn resolve_job_dir(jobs_root: &Path, job_id: &str) -> Result<PathBuf, Plain> {
    if job_id.is_empty()
        || job_id == "."
        || job_id.contains('/')
        || job_id.contains('\\')
        || job_id.contains(':')
        || job_id.contains("..")
    {
        return Err(Plain::general());
    }
    let p = Path::new(job_id);
    let mut comps = p.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return Err(Plain::general()),
    }
    let candidate = jobs_root.join(job_id);
    #[cfg(test)]
    JOB_READS.with(|reads| reads.borrow_mut().push(job_id.to_owned()));
    if is_link_or_reparse(&candidate) {
        return Err(plain!("Talaris does not open a linked interview folder."));
    }
    Ok(candidate)
}

/// Generates a neutral interview code derived directly from the unique job ID
/// so coded quotes never repeat or leak filenames.
pub fn neutral_interview_id_for(job_id: &str) -> String {
    let suffix = job_id.strip_prefix("job-").unwrap_or(job_id);
    let sanitized: String = suffix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(36)
        .collect();
    format!("INT-{sanitized}")
}

pub fn next_job_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let seq = NEUTRAL_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("job-{millis}-{seq}")
}

pub fn next_numbered_name(jobs_root: &Path, kind: &str) -> String {
    let prefix = format!("{kind} ");
    let mut highest = 0u32;
    if let Ok(entries) = fs::read_dir(jobs_root) {
        for entry in entries.filter_map(Result::ok) {
            let dir = entry.path();
            if is_link_or_reparse(&dir) || !dir.is_dir() || !dir.join(MANIFEST_FILE).is_file() {
                continue;
            }
            let Ok(manifest) = Manifest::load(&dir) else {
                continue;
            };
            let candidate = manifest.name();
            let base = candidate
                .rsplit_once(", part ")
                .map_or(candidate, |(prefix, _)| prefix);
            if let Some(num) = base
                .strip_prefix(&prefix)
                .and_then(|rest| rest.trim().parse::<u32>().ok())
                && num > highest
            {
                highest = num;
            }
        }
    }
    format!("{prefix}{:02}", highest.saturating_add(1))
}

/// Real folder size on disk in bytes, skipping symlinks and reparse points.
pub fn dir_size_bytes(path: &Path) -> u64 {
    if is_link_or_reparse(path) {
        return 0;
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.filter_map(Result::ok) {
        total = total.saturating_add(dir_size_bytes(&entry.path()));
    }
    total
}

pub fn create_job_dir(
    jobs_root: &Path,
    interview_id: Option<&str>,
) -> Result<(String, PathBuf, Manifest), Plain> {
    preflight_no_network(jobs_root)?;
    if !jobs_root.exists()
        && let Some(parent) = jobs_root.ancestors().find(|p| p.exists())
        && synced_folder_reason(parent).is_some()
    {
        return Err(synced_storage());
    }
    fs::create_dir_all(jobs_root).map_err(Plain::from)?;
    if synced_folder_reason(jobs_root).is_some() {
        return Err(synced_storage());
    }
    talaris_core::vault::check_writable(jobs_root).map_err(Plain::from)?;
    let job_id = next_job_id();
    let neutral = neutral_interview_id_for(&job_id);
    let display_name = match interview_id {
        Some(raw) if !raw.trim().is_empty() => raw.trim().chars().take(80).collect::<String>(),
        _ => next_numbered_name(jobs_root, "Interview"),
    };
    let dir = jobs_root.join(&job_id);
    fs::create_dir(&dir).map_err(Plain::from)?;
    Manifest::create(&dir, &neutral).map_err(Plain::from)?;
    let manifest = Manifest::update(&dir, |m| {
        m.display_name = Some(display_name);
    })
    .map_err(Plain::from)?;
    Ok((job_id, dir, manifest))
}

pub fn unreadable_reason(error: &talaris_core::Error) -> Plain {
    match error {
        talaris_core::Error::Locked => Plain::from(error),
        _ => plain!("Not readable."),
    }
}

pub fn interview_dirs(root: &Path) -> impl Iterator<Item = (String, PathBuf)> {
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let id = entry.file_name().into_string().ok()?;
            let dir = resolve_job_dir(root, &id).ok()?;
            (!id.starts_with('.')
                && dir.is_dir()
                && (dir.join(MANIFEST_FILE).exists() || dir.join(RAW_FILE).exists()))
            .then_some((id, dir))
        })
}

#[cfg(test)]
pub fn list_jobs(
    root: &Path,
    queued_ids: &[String],
    active_id: Option<&str>,
    paused_id: Option<&str>,
) -> Vec<JobSummaryDto> {
    let mut rows: Vec<_> = interview_dirs(root)
        .map(|(id, dir)| {
            let (key, mut row) = read_row(id, dir, None, |_, _| {});
            row.queued = queued_ids.contains(&row.job_id);
            row.transcribing = active_id == Some(&row.job_id);
            row.paused = paused_id == Some(&row.job_id);
            (key, row)
        })
        .collect();
    rows.sort_by_key(|a| std::cmp::Reverse(a.0));
    rows.into_iter().map(|(_, dto)| dto).collect()
}

pub fn read_row(
    job_id: String,
    dir: PathBuf,
    saved: Option<&Review>,
    project: impl FnOnce(&Manifest, &Review),
) -> (u64, JobSummaryDto) {
    #[cfg(test)]
    ROW_READS.with(|reads| reads.borrow_mut().push(job_id.clone()));
    let manifest = Manifest::load(&dir);
    let mut unreadable = manifest.as_ref().err().map(unreadable_reason);
    let manifest = manifest.ok();
    let state: Option<RecordingState> = dir
        .join(STATE_FILE)
        .is_file()
        .then(|| read_json(&dir.join(STATE_FILE)).ok())
        .flatten();
    let recording_status = match state.as_ref().map(|s| s.status) {
        Some(RecordingStatus::Recording) => RowRecordingStatus::Recording,
        Some(RecordingStatus::Finished) => RowRecordingStatus::Finished,
        Some(RecordingStatus::Recovered) => RowRecordingStatus::Recovered,
        None => RowRecordingStatus::None,
    };
    let audio_path = audio_path(&dir);
    let has_audio = audio_path.is_file();
    let duration_ms = state
        .as_ref()
        .map(|s| s.duration_ms)
        .filter(|&ms| ms > 0)
        .or_else(|| {
            has_audio
                .then(|| wav_len(&audio_path).ok().map(samples_to_ms))
                .flatten()
        })
        .unwrap_or(0);
    let has_raw_transcript = dir.join(RAW_FILE).is_file();
    let marks = load_marks(&dir).unwrap_or_default();
    let mark_count = marks.len();
    let (
        highlight_count,
        checked_highlight_count,
        has_locked_labelled_quote,
        total_key_moments,
        remaining_key_moments,
        resume_word,
        queue,
    ) = if has_raw_transcript && manifest.is_some() {
        let loaded;
        let source = if let Some(saved) = saved {
            Ok(saved)
        } else {
            loaded = Review::load(&dir);
            loaded.as_ref()
        };
        source.map_or_else(
            |error| {
                unreadable = Some(unreadable_reason(error));
                (0, 0, false, 0, 0, None, Vec::new())
            },
            |r| {
                if let Some(m) = &manifest {
                    project(m, r);
                }
                let moments = key_moments(r, &marks, DEFAULT_UNCLEAR_THRESHOLD);
                let total = moments.len();
                let settled = r.settled_ranges();
                let remaining = moments
                    .iter()
                    .filter(|m| !is_covered(&settled, m.first_word, m.last_word))
                    .count();
                let resume = resume_point(r, &moments, r.last_word).map(|t| match t {
                    ResumeTarget::KeyMoment(m) => m.first_word,
                    ResumeTarget::LastRead(idx) => idx,
                });
                let has_table_quote = r
                    .highlights
                    .iter()
                    .any(|h| h.checked && !h.labels.is_empty());
                (
                    r.highlights.len(),
                    r.highlights.iter().filter(|h| h.checked).count(),
                    has_table_quote,
                    total,
                    remaining,
                    resume,
                    {
                        let mut queue = r.check_queue(&moments);
                        if let Ok(Some(listen)) = load_second_listen(&dir) {
                            listen.reopen_quotes(r, &mut queue);
                        }
                        queue
                    },
                )
            },
        )
    } else {
        (0, 0, false, 0, 0, None, Vec::new())
    };
    let needed: Vec<&QueueItem> = queue.iter().filter(|q| q.kind != QueueKind::Spot).collect();
    let (chunks_done, chunks_total) = manifest
        .as_ref()
        .and_then(|m| m.transcription.as_ref())
        .map_or((0, 0), |t| {
            (t.chunks.iter().filter(|c| c.done).count(), t.chunks.len())
        });
    let sort_key = row_order(&dir, state);
    let size_bytes = dir_size_bytes(&dir);
    (
        sort_key,
        JobSummaryDto {
            queued: false,
            transcribing: false,
            paused: false,
            unreadable,
            interview_id: manifest.as_ref().map_or_else(
                || neutral_interview_id_for(&job_id),
                |m| m.interview_id.clone(),
            ),
            display_name: manifest.as_ref().and_then(|m| m.display_name.clone()),
            folder_id: manifest.as_ref().and_then(|m| m.folder_id.clone()),
            job_id,
            size_bytes,
            recording_status,
            duration_ms,
            has_audio,
            has_raw_transcript,
            mark_count,
            highlight_count,
            checked_highlight_count,
            has_locked_labelled_quote,
            total_key_moments,
            remaining_key_moments,
            to_check: needed.len(),
            to_check_sound_ms: needed.iter().map(|q| q.end_ms - q.start_ms).sum(),
            resume_word,
            last_export_format: manifest.and_then(|m| m.last_export_format),
            chunks_done,
            chunks_total,
            ask: None,
        },
    )
}

fn row_order(dir: &Path, state: Option<RecordingState>) -> u64 {
    state
        .as_ref()
        .map(|s| s.started_unix_ms)
        .or_else(|| {
            fs::metadata(dir)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
        })
        .unwrap_or(0)
}

#[cfg(test)]
thread_local! {
    pub static JOB_READS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    pub static ROW_READS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Copies a full job folder into `dest_parent/<job_id>`, skipping locks and
/// refusing symlinks/reparse points so unrelated files cannot leak.
pub fn export_portable_job(
    jobs_root: &Path,
    job_id: &str,
    dest_parent: &Path,
) -> Result<PathBuf, Plain> {
    let src = resolve_job_dir(jobs_root, job_id)?;
    if !src.is_dir() || !src.join(MANIFEST_FILE).is_file() {
        return Err(plain!("That interview's folder could not be found."));
    }
    if !dest_parent.is_dir() {
        return Err(plain!("The folder you chose does not exist."));
    }
    let real_src = fs::canonicalize(&src).map_err(Plain::from)?;
    let real_dest_parent = fs::canonicalize(dest_parent).map_err(Plain::from)?;
    if real_dest_parent.starts_with(&real_src) {
        return Err(plain!(
            "Choose a folder outside the interview's own folder."
        ));
    }
    let target = dest_parent.join(job_id);
    if target.exists() {
        return Err(plain!("{} already exists.", FileName::of(&target)));
    }
    talaris_core::fsutil::copy_dir_no_links_except(
        &src,
        &target,
        Some(talaris_core::study_cues::STUDY_DIR),
    )
    .map_err(Plain::from)?;
    Ok(target)
}

/// Explicitly deletes a job folder only if it resolves strictly inside `jobs_root`
/// and is not a symlink/reparse point.
pub fn delete_job(jobs_root: &Path, job_id: &str) -> Result<(), Plain> {
    let dir = resolve_job_dir(jobs_root, job_id)?;
    if !dir.exists() {
        return Err(plain!("That interview could not be found."));
    }
    if is_link_or_reparse(&dir) {
        return Err(plain!("Talaris does not delete a linked interview folder."));
    }
    talaris_core::vault::check_writable(&dir).map_err(Plain::from)?;
    let real_root = fs::canonicalize(jobs_root).map_err(Plain::from)?;
    let real_dir = fs::canonicalize(&dir).map_err(Plain::from)?;
    if real_dir == real_root || !real_dir.starts_with(&real_root) {
        return Err(Plain::general());
    }
    fs::remove_dir_all(&real_dir).map_err(Plain::from)
}

#[cfg(test)]
mod speech_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use talaris_core::marks::append_mark;

    /// Intent: portable export, explicit deletion guard, neutral IDs, and
    /// rejection of path traversal, drive prefixes, and synced roots.
    #[test]
    fn portable_export_and_safe_delete_work_only_inside_jobs_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = jobs_root(tmp.path());
        let (job_id, dir, manifest) = create_job_dir(&root, None).unwrap();
        assert!(manifest.interview_id.starts_with("INT-"));
        append_mark(&dir, 1_500).unwrap();
        let study = dir.join(talaris_core::study_cues::STUDY_DIR);
        fs::create_dir_all(&study).unwrap();
        fs::write(study.join("cues.json"), b"{}").unwrap();
        fs::write(study.join(".cues.json123.partial"), b"{}").unwrap();
        fs::write(dir.join("Ask_AI.json"), "{}").unwrap();
        fs::write(dir.join(".ASK_AI.json1234.partial"), "{}").unwrap();

        let export_parent = tmp.path().join("portable");
        fs::create_dir_all(&export_parent).unwrap();
        let exported = export_portable_job(&root, &job_id, &export_parent).unwrap();
        assert!(exported.join(MANIFEST_FILE).is_file());
        assert!(exported.join("marks.json").is_file());
        assert!(!exported.join(talaris_core::study_cues::STUDY_DIR).exists());
        assert!(!exported.join("ask_ai.json").exists());
        assert!(!exported.join(".ASK_AI.json1234.partial").exists());

        assert!(resolve_job_dir(&root, "..").is_err());
        assert!(resolve_job_dir(&root, "C:evil").is_err());
        assert!(resolve_job_dir(&root, "C:\\Windows").is_err());
        assert!(resolve_job_dir(&root, "a/b").is_err());
        assert!(delete_job(&root, "../portable").is_err());
        assert!(preflight_no_network(Path::new(r"\\server\share\talaris")).is_err());

        let synced = tmp.path().join("OneDrive");
        fs::create_dir_all(&synced).unwrap();
        assert!(ensure_safe_jobs_root(&synced).is_err());

        delete_job(&root, &job_id).unwrap();
        assert!(!dir.exists());
        assert!(exported.exists());
    }

    #[test]
    fn recording_numbers_leave_earlier_interview_names_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let root = jobs_root(tmp.path());
        let (_, old, _) = create_job_dir(&root, Some("Interview 07")).unwrap();
        assert_eq!(next_numbered_name(&root, "Recording"), "Recording 01");
        create_job_dir(&root, Some("Recording 03, part 2")).unwrap();
        assert_eq!(next_numbered_name(&root, "Recording"), "Recording 04");
        assert_eq!(Manifest::load(&old).unwrap().name(), "Interview 07");
    }

    /// Intent: new interviews are named Interview 01, Interview 02, ... and storage measures real bytes.
    #[test]
    fn new_interviews_are_numbered_and_dir_size_is_real() {
        let tmp = tempfile::tempdir().unwrap();
        let root = jobs_root(tmp.path());
        let (_id1, dir1, m1) = create_job_dir(&root, None).unwrap();
        assert_eq!(m1.display_name.as_deref(), Some("Interview 01"));
        assert!(m1.interview_id.starts_with("INT-"));

        let (_id2, _dir2, m2) = create_job_dir(&root, None).unwrap();
        assert_eq!(m2.display_name.as_deref(), Some("Interview 02"));

        let before = dir_size_bytes(&dir1);
        let payload = vec![0u8; 4096];
        fs::write(dir1.join("extra.bin"), &payload).unwrap();
        let after = dir_size_bytes(&dir1);
        assert_eq!(after, before + 4096);
    }

    /// Intent: bundled offline speech engine and model are detected cleanly without user setup.
    #[test]
    fn resolves_bundled_engine_and_falls_back_to_configured() {
        let tmp = tempfile::tempdir().unwrap();
        let bundled = tmp.path().join("speech");
        fs::create_dir_all(&bundled).unwrap();
        let bundled_exe = bundled.join("whisper-cli.exe");
        fs::write(&bundled_exe, b"stub").unwrap();

        assert_eq!(
            resolve_engine_path("", Some(&bundled)),
            Some(bundled_exe.clone())
        );

        let custom_exe = tmp.path().join("custom-whisper-cli.exe");
        fs::write(&custom_exe, b"custom").unwrap();
        assert_eq!(
            resolve_engine_path(&custom_exe.display().to_string(), Some(&bundled)),
            Some(custom_exe)
        );
        assert_eq!(resolve_engine_path("", None), None);
    }

    /// Intent: TALA-28 part 2 checks free memory before using More accurate.
    #[test]
    fn memory_guard_blocks_accurate_only_below_threshold() {
        let min = ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES;
        assert!(has_memory_for_accurate(Some(min), min));
        assert!(has_memory_for_accurate(Some(min + 1), min));
        assert!(!has_memory_for_accurate(Some(min - 1), min));
        assert!(has_memory_for_accurate(None, min));
    }

    /// Intent: adding a good copy of a damaged speech file clears the warning
    /// without a restart, and leaves another damaged file named.
    #[test]
    fn a_replaced_speech_file_is_no_longer_reported_damaged() {
        let fast = talaris_core::models::SMALL.file;
        let accurate = talaris_core::models::LARGE_V3_TURBO_Q5_0.file;
        let mut check = BundledModelCheck {
            damaged_files: vec![fast.to_string(), accurate.to_string()],
            ..BundledModelCheck::default()
        };
        check.passed(fast);
        assert_eq!(check.damaged_files, vec![accurate.to_string()]);
        assert!(check.small_ok && !check.accurate_ok);
        let notice = check.notice.clone().expect("one file is still damaged");
        assert!(notice.contains(accurate) && !notice.contains(fast));
        check.passed(accurate);
        assert!(check.damaged_files.is_empty() && check.notice.is_none());
    }

    /// Intent, from the approved plan: a speech file is used only once its
    /// size and SHA-256 have matched, and a late startup check does not undo
    /// the repair an import made while it ran.
    #[test]
    fn a_speech_file_is_usable_only_once_its_bytes_have_matched() {
        let fast = &talaris_core::models::SMALL;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(fast.file);
        std::fs::File::create(&path)
            .unwrap()
            .set_len(fast.size)
            .unwrap();
        let usable = |check: Option<&BundledModelCheck>| {
            usable_model_path(tmp.path(), None, fast, check).is_some()
        };
        assert!(!usable(None), "not read yet");

        let damaged = BundledModelCheck {
            damaged_files: vec![fast.file.to_string()],
            complete: true,
            ..BundledModelCheck::default()
        };
        assert!(!usable(Some(&damaged)));

        let mut slot = Some(BundledModelCheck::default());
        slot.as_mut().unwrap().passed(fast.file);
        assert!(usable(slot.as_ref()));
        settle_check(&mut slot, damaged);
        assert!(usable(slot.as_ref()));
        let settled = slot.clone().unwrap();
        assert!(settled.complete && settled.damaged_files.is_empty());

        slot.as_mut().unwrap().rejected(fast.file);
        assert!(!usable(slot.as_ref()));
        settle_check(
            &mut slot,
            BundledModelCheck {
                small_ok: true,
                complete: true,
                ..BundledModelCheck::default()
            },
        );
        assert!(!usable(slot.as_ref()));
    }

    /// Intent: a damaged file's warning names a page that can replace it.
    #[test]
    fn a_damaged_custom_model_is_sent_to_speech_model() {
        let mut check = BundledModelCheck::default();
        check.rejected(talaris_core::models::SMALL.file);
        assert!(
            check
                .notice
                .as_deref()
                .unwrap()
                .contains("under Speech files")
        );
        check.rejected("ggml-base.bin");
        assert!(
            check
                .notice
                .as_deref()
                .unwrap()
                .contains("under Speech model")
        );
    }

    /// Intent: TALA-28 part 2 names a damaged model file without blocking Fast.
    #[test]
    fn verify_bundled_models_names_damaged_file_without_blocking() {
        let tmp = tempfile::tempdir().unwrap();
        let bundled = tmp.path().join("speech");
        fs::create_dir_all(&bundled).unwrap();
        let bad_path = bundled.join(talaris_core::models::LARGE_V3_TURBO_Q5_0.file);
        let f = fs::File::create(&bad_path).unwrap();
        f.set_len(talaris_core::models::LARGE_V3_TURBO_Q5_0.size)
            .unwrap();
        drop(f);

        let check = verify_bundled_models(&models_root(tmp.path()), Some(&bundled));
        assert!(!check.accurate_ok);
        assert_eq!(
            check.damaged_files,
            vec![talaris_core::models::LARGE_V3_TURBO_Q5_0.file.to_string()]
        );
        let notice = check.notice.expect("expected damaged file notice");
        assert!(notice.contains(talaris_core::models::LARGE_V3_TURBO_Q5_0.file));
    }
}
