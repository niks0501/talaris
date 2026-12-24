//! Study cues: links from a student's list to checked passages, and the mark
//! times they can copy before the text exists.
//!
//! A cue stores no words. It names a highlight, the transcription it came from
//! and the passage as it was checked, so a cue whose passage changed is held
//! back and a cue from another transcription is dropped. Everything lives in one
//! folder that portable copies leave out.

use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::audio::{VOICE_NOTES_FILE, load_voice_notes, samples_to_ms, wav_len};
use crate::error::{Error, IoContext, Result};
use crate::export::{clock, redact};
use crate::fsutil::{is_link_or_reparse, read_json, sha256_file, write_json};
use crate::manifest::Manifest;
use crate::marks::load_marks;
use crate::recording::AUDIO_FILE;
use crate::second_listen::{
    SecondListenDecision, SecondListenOutcome, SecondListenWindow, load_second_listen,
};
use crate::transcript::{RAW_FILE, Review, join};

pub const STUDY_DIR: &str = "study";
const CUES_FILE: &str = "cues.json";
const VERSION: u32 = 1;
const LEAD_MS: u64 = 10_000;
const TAIL_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueKind {
    Revisit,
    ExamHint,
}

impl CueKind {
    fn label(self) -> &'static str {
        match self {
            Self::Revisit => "Revisit",
            Self::ExamHint => "Exam hint",
        }
    }
}

/// Which list a cue belongs to. A file naming a list this version does not know
/// is refused whole rather than rewritten without it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueList {
    Study,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cue {
    pub list: CueList,
    pub highlight: String,
    pub kind: CueKind,
    /// Hash of the engine transcript the highlight ID belongs to.
    pub source: String,
    /// Hash of the passage, its speaker, its hidden words and the sound file's
    /// size and modification time.
    pub revision: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct CuesFile {
    version: u32,
    cues: Vec<Cue>,
    /// Each passage's revision when it was last added or replayed to the end.
    /// Kept when a cue is removed, so removing and re-adding proves nothing.
    #[serde(default)]
    verified: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CueView {
    pub highlight: String,
    pub kind: CueKind,
    /// False once the passage was unlocked or changed; it is then never copied.
    pub current: bool,
    pub first: usize,
    pub start_ms: u64,
}

/// What to replay for one mark: from ten seconds before the tap.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct MarkContext {
    /// The tap as it was made, even where the sound stops before it.
    pub mark_ms: u64,
    pub start_ms: u64,
    pub end_ms: u64,
    pub past_sound: bool,
}

/// One reading of the list.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Listing {
    pub cues: Vec<CueView>,
    /// The lines a student copies: current cues only, hidden words masked, and
    /// the listed terms, email addresses and long numbers removed.
    pub text: String,
    /// Which cues, at which revision, those lines came from. Two passages can
    /// read the same, so the lines alone do not identify a preview.
    pub stamp: String,
}

/// Whether a file or folder of the list is there. A link could read or write
/// outside the interview, so it is refused.
fn present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).at(path),
        Ok(_) if is_link_or_reparse(path)? => {
            Err(Error::Invalid("the study cue list cannot be read".into()))
        }
        Ok(_) => Ok(true),
    }
}

fn load(job_dir: &Path) -> Result<CuesFile> {
    let dir = job_dir.join(STUDY_DIR);
    let path = dir.join(CUES_FILE);
    if !present(&dir)? || !present(&path)? {
        return Ok(CuesFile {
            version: VERSION,
            cues: Vec::new(),
            verified: BTreeMap::new(),
        });
    }
    let file: CuesFile = read_json(&path)?;
    let mut seen = HashSet::new();
    if file.version != VERSION || !file.cues.iter().all(|c| seen.insert(&c.highlight)) {
        return Err(Error::Invalid("the study cue list cannot be read".into()));
    }
    Ok(file)
}

fn save(job_dir: &Path, file: &CuesFile) -> Result<()> {
    let dir = job_dir.join(STUDY_DIR);
    let path = dir.join(CUES_FILE);
    if present(&dir)? {
        present(&path)?;
    }
    fs::create_dir_all(&dir).at(&dir)?;
    write_json(&path, file)
}

fn audio_stamp(job_dir: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(job_dir.join(AUDIO_FILE)).ok()?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some((meta.len(), modified.as_nanos()))
}

struct Passage {
    first: usize,
    last: usize,
    start_ms: u64,
    checked: bool,
    /// Who spoke, or which of two listens is right, is still open.
    disputed: bool,
    /// Hidden words already read as the mask.
    text: String,
    revision: String,
}

/// The files one reading of the list is checked against.
struct Source {
    review: Review,
    manifest: Manifest,
    raw_hash: String,
    /// Second-listen windows that differ and have no choice yet.
    undecided: Vec<SecondListenWindow>,
}

impl Source {
    fn load(job_dir: &Path) -> Result<Self> {
        Ok(Self {
            raw_hash: sha256_file(&job_dir.join(RAW_FILE))?,
            review: Review::load(job_dir)?,
            manifest: Manifest::load(job_dir)?,
            undecided: load_second_listen(job_dir)?
                .map(|state| state.windows)
                .unwrap_or_default()
                .into_iter()
                .filter(|w| {
                    w.decision == SecondListenDecision::None
                        && w.outcome.is_some_and(|o| o != SecondListenOutcome::Agree)
                })
                .collect(),
        })
    }

    fn passage(&self, job_dir: &Path, id: &str) -> Option<Passage> {
        let (_, highlight) = self.review.highlight_by_id(id)?;
        let words = self
            .review
            .masked_slice(highlight.first, highlight.last)
            .ok()?;
        let mut hash = Sha256::new();
        let mut add = |part: &str| {
            hash.update(part.as_bytes());
            hash.update([0]);
        };
        add(&format!("{}-{}", highlight.first, highlight.last));
        for word in &words {
            let speaker = word.speaker.as_deref().unwrap_or("");
            add(&word.text);
            add(&format!("{}-{}", word.start_ms, word.end_ms));
            add(speaker);
            let code = self.manifest.participant_codes.get(speaker);
            add(code.map_or("", String::as_str));
        }
        add(&format!("{:?}", audio_stamp(job_dir)));
        let mut revision = String::new();
        for byte in hash.finalize() {
            let _ = write!(revision, "{byte:02x}");
        }
        Some(Passage {
            first: highlight.first,
            last: highlight.last,
            start_ms: words.first()?.start_ms,
            checked: highlight.checked,
            disputed: words.iter().any(|w| w.speaker.is_none())
                || self
                    .undecided
                    .iter()
                    .any(|w| w.first_word <= highlight.last && w.last_word >= highlight.first),
            text: join(&words),
            revision,
        })
    }
}

/// Cues whose passage still exists in this transcription, in audio order.
fn resolve(job_dir: &Path) -> Result<Vec<(Cue, Passage)>> {
    let cues = load(job_dir)?.cues;
    if cues.is_empty() {
        return Ok(Vec::new());
    }
    let source = Source::load(job_dir)?;
    let mut out: Vec<(Cue, Passage)> = cues
        .into_iter()
        .filter(|cue| cue.source == source.raw_hash)
        .filter_map(|cue| {
            let passage = source.passage(job_dir, &cue.highlight)?;
            Some((cue, passage))
        })
        .collect();
    out.sort_by_key(|(_, p)| (p.start_ms, p.first));
    Ok(out)
}

fn is_current(cue: &Cue, passage: &Passage) -> bool {
    passage.checked && !passage.disputed && cue.revision == passage.revision
}

/// Rows, lines and stamp from one resolution, so they cannot disagree.
pub fn read(job_dir: &Path, redactions: &[String]) -> Result<Listing> {
    let mut out = Listing::default();
    let mut lines = Vec::new();
    for (cue, p) in resolve(job_dir)? {
        let current = is_current(&cue, &p);
        if current {
            lines.push(format!(
                "\u{2022} {} \u{b7} {} \u{2014} {}",
                clock(p.start_ms),
                cue.kind.label(),
                redact(&p.text, redactions)
            ));
            let _ = write!(
                out.stamp,
                "{}:{}:{:?};",
                cue.highlight, cue.revision, cue.kind
            );
        }
        out.cues.push(CueView {
            current,
            highlight: cue.highlight,
            kind: cue.kind,
            first: p.first,
            start_ms: p.start_ms,
        });
    }
    out.text = lines.join("\n");
    Ok(out)
}

fn others(job_dir: &Path, highlight: &str) -> Result<Vec<Cue>> {
    // Links that no longer resolve are forgotten at the next write, not on read,
    // so taking a quote back and undoing it keeps its cue.
    Ok(resolve(job_dir)?
        .into_iter()
        .map(|(cue, _)| cue)
        .filter(|cue| cue.highlight != highlight)
        .collect())
}

/// Adds a locked passage to the list, or changes its kind. A lock is taken as
/// it stands the first time; once the words, speaker or sound have moved on from
/// what was last added, only a finished replay makes it current again.
pub fn include(job_dir: &Path, highlight: &str, kind: CueKind) -> Result<()> {
    let total = samples_to_ms(
        wav_len(&job_dir.join(AUDIO_FILE))
            .map_err(|_| Error::Invalid("the sound file is missing".into()))?,
    );
    let source = Source::load(job_dir)?;
    let passage = source
        .passage(job_dir, highlight)
        .filter(|p| p.checked)
        .ok_or_else(|| Error::Invalid("lock this passage first".into()))?;
    source
        .review
        .passage_window(passage.first, passage.last, total)?;
    if passage.disputed {
        return Err(Error::Invalid(
            "settle who spoke and which listen is right first".into(),
        ));
    }
    let mut file = load(job_dir)?;
    let seen = file.verified.get(highlight);
    if seen.is_some_and(|revision| *revision != passage.revision) {
        return Err(Error::Invalid("listen to this passage again first".into()));
    }
    file.verified
        .insert(highlight.to_string(), passage.revision.clone());
    file.cues = others(job_dir, highlight)?;
    file.cues.push(Cue {
        list: CueList::Study,
        highlight: highlight.to_string(),
        kind,
        source: source.raw_hash,
        revision: passage.revision,
    });
    save(job_dir, &file)
}

/// A replay of `first..=last` ran to its end, so every passage inside it that
/// was once added is verified as it reads and sounds now. Its cue stays held
/// until the student adds it again.
pub fn note_replay(job_dir: &Path, first: usize, last: usize) -> Result<()> {
    let mut file = load(job_dir)?;
    if file.verified.is_empty() {
        return Ok(());
    }
    let source = Source::load(job_dir)?;
    for (highlight, revision) in &mut file.verified {
        if let Some(passage) = source.passage(job_dir, highlight)
            && first <= passage.first
            && last >= passage.last
        {
            *revision = passage.revision;
        }
    }
    save(job_dir, &file)
}

/// Removes one cue and returns it, so Undo can put back exactly what was there.
pub fn remove(job_dir: &Path, highlight: &str) -> Result<Option<Cue>> {
    let mut file = load(job_dir)?;
    let removed = file
        .cues
        .iter()
        .find(|cue| cue.highlight == highlight)
        .cloned();
    if removed.is_some() {
        file.cues = others(job_dir, highlight)?;
        save(job_dir, &file)?;
    }
    Ok(removed)
}

/// Undo of [`remove`]. The stored hashes come back unchanged, so a passage that
/// changed meanwhile stays held back.
pub fn restore(job_dir: &Path, cue: Cue) -> Result<()> {
    let mut file = load(job_dir)?;
    file.cues = others(job_dir, &cue.highlight)?;
    file.cues.push(cue);
    save(job_dir, &file)
}

/// One replay window per mark, kept inside the sound and inside the voice note
/// that was playing at the tap. Without a sound file there is nothing to replay.
pub fn mark_contexts(job_dir: &Path) -> Result<Vec<MarkContext>> {
    let audio = job_dir.join(AUDIO_FILE);
    if !audio.is_file() {
        return Ok(Vec::new());
    }
    let total = samples_to_ms(wav_len(&audio)?);
    let notes = if job_dir.join(VOICE_NOTES_FILE).is_file() {
        load_voice_notes(job_dir)?.notes
    } else {
        Vec::new()
    };
    let mut taps: Vec<u64> = load_marks(job_dir)?
        .iter()
        .map(|mark| mark.offset_ms)
        .collect();
    taps.sort_unstable();
    taps.dedup();
    Ok(taps
        .into_iter()
        .map(|tap| {
            let (from, to) = notes
                .iter()
                .rev()
                .find(|note| note.start_ms <= tap)
                .map_or((0, total), |note| {
                    (note.start_ms, note.start_ms + note.duration_ms)
                });
            let end_ms = (tap + TAIL_MS).min(to).min(total);
            MarkContext {
                mark_ms: tap,
                start_ms: tap.saturating_sub(LEAD_MS).max(from).min(end_ms),
                end_ms,
                past_sound: tap > total,
            }
        })
        .collect())
}

/// The exact taps and windows a times preview was made from; its lines only
/// show whole seconds.
pub fn times_stamp(contexts: &[MarkContext]) -> String {
    contexts
        .iter()
        .map(|c| format!("{}-{}-{};", c.mark_ms, c.start_ms, c.end_ms))
        .collect()
}

/// Times only: no title, no words.
pub fn times_text(contexts: &[MarkContext]) -> String {
    let lines: Vec<String> = contexts
        .iter()
        .map(|c| {
            format!(
                "\u{2022} {} \u{2014} Marked at {}",
                clock(c.start_ms),
                clock(c.mark_ms)
            )
        })
        .collect();
    lines.join("\n")
}

#[cfg(test)]
mod tests;
