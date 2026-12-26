//! Offline speaker guessing (diarization) as a soft guess.
//!
//! Runs in a separate local worker after transcription finishes, never connects
//! to the internet, never locks a quote, and never overwrites a speaker the
//! student chose. When guessing fails or is unavailable, Talaris falls back
//! silently to asking per quote.

use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf, Prefix};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::transcript::{Review, SpeakerSource, Turn, Word};
#[cfg(windows)]
use crate::winjob::Process;

pub const INTERVIEWER_LABEL: &str = "Interviewer";
pub const SAMPLE_MAX_MS: u64 = 3_000;
/// Optimal thread count measured in TALA-26 (14.90 min/hr on Intel i5-12450H).
pub const DEFAULT_DIARIZER_THREADS: usize = 4;
/// Unsure thresholds matching the TALA-26 speaker test.
pub const MIN_COVERAGE_RATIO: f64 = 0.15;
pub const MIN_DOMINANT_SHARE: f64 = 0.70;

pub fn participant_label(index: usize) -> String {
    format!("Participant {index}")
}

/// One diarized speech span returned by the offline speaker worker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpeakerSegment {
    pub speaker: String,
    pub start_ms: u64,
    pub end_ms: u64,
    #[serde(default)]
    pub unsure: bool,
}

/// Short representative sample of one voice for the "Who is speaking" screen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceSample {
    pub speaker: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

/// Offline speaker diarizer executed in a separate worker process.
pub trait Diarizer: Send + Sync {
    /// `stop` is asked while the worker runs; once true the worker is ended
    /// and an error returned.
    fn diarize(&self, audio_wav: &Path, stop: &dyn Fn() -> bool) -> Result<Vec<SpeakerSegment>>;
}

/// Local sherpa-onnx diarization worker backed by pyannote segmentation 3.0
/// and 3D-Speaker CAM++. Configured exclusively with local file paths.
pub struct SherpaOnnxDiarizer {
    pub worker_exe: PathBuf,
    pub segmentation_model: PathBuf,
    pub embedding_model: PathBuf,
    pub threads: usize,
}

impl SherpaOnnxDiarizer {
    pub fn new(
        worker_exe: impl Into<PathBuf>,
        segmentation_model: impl Into<PathBuf>,
        embedding_model: impl Into<PathBuf>,
    ) -> Self {
        Self {
            worker_exe: worker_exe.into(),
            segmentation_model: segmentation_model.into(),
            embedding_model: embedding_model.into(),
            threads: DEFAULT_DIARIZER_THREADS,
        }
    }

    /// Returns true when the local worker binary and both model files exist.
    pub fn is_ready(&self) -> bool {
        self.worker_exe.is_file()
            && self.segmentation_model.is_file()
            && self.embedding_model.is_file()
    }
}

/// The worker is sherpa-onnx's diarization program. It reads its arguments in
/// the computer's ANSI code page, so a path holding other letters, such as a
/// user folder, fails. It runs in the interview's folder and is given paths
/// from there, which leaves the shared part of both paths out.
fn path_from(dir: &Path, path: &Path) -> PathBuf {
    let base: Vec<Component> = dir.components().collect();
    let target: Vec<Component> = path.components().collect();
    // The resource folder Tauri names starts `\\?\C:`, which is drive C too.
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
    // Another drive has no relative path.
    if shared == 0 {
        return path.to_path_buf();
    }
    std::iter::repeat_n(Component::ParentDir, base.len() - shared)
        .chain(target[shared..].iter().copied())
        .collect()
}

/// Reads the `0.318 -- 2.225 speaker_00` lines among the worker's other output.
fn parse_segments(output: &str) -> Vec<SpeakerSegment> {
    let ms = |seconds: &str| {
        let value: f64 = seconds.parse().ok()?;
        (value >= 0.0).then(|| (value * 1000.0).round() as u64)
    };
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let start_ms = ms(parts.next()?)?;
            parts.next().filter(|p| *p == "--")?;
            let end_ms = ms(parts.next()?)?;
            let speaker = parts.next().filter(|p| p.starts_with("speaker_"))?;
            Some(SpeakerSegment {
                speaker: speaker.to_string(),
                start_ms,
                end_ms,
                unsure: false,
            })
        })
        .collect()
}

#[cfg(windows)]
impl Diarizer for SherpaOnnxDiarizer {
    fn diarize(&self, audio_wav: &Path, stop: &dyn Fn() -> bool) -> Result<Vec<SpeakerSegment>> {
        use std::io::{Read, Seek};
        use std::time::Duration;

        use windows_sys::Win32::System::Threading::BELOW_NORMAL_PRIORITY_CLASS;

        if !self.is_ready() {
            return Err(Error::Invalid(
                "speaker worker files are not installed".into(),
            ));
        }
        if !audio_wav.is_file() {
            return Err(Error::Invalid("audio file is missing".into()));
        }
        let failed = |e: std::io::Error| Error::Invalid(format!("speaker worker failed: {e}"));
        let wav = std::path::absolute(audio_wav).map_err(failed)?;
        let (Some(dir), Some(name)) = (wav.parent(), wav.file_name()) else {
            return Err(Error::Invalid("audio file has no folder".into()));
        };
        let exe = std::path::absolute(&self.worker_exe).map_err(failed)?;
        let threads = self.threads.max(1);
        let model = |option: &str, path: &Path| -> std::io::Result<OsString> {
            let mut argument = OsString::from(option);
            argument.push(path_from(dir, &std::path::absolute(path)?));
            Ok(argument)
        };
        let arguments = [
            // An interview is usually two people.
            OsString::from("--clustering.num-clusters=2"),
            model("--segmentation.pyannote-model=", &self.segmentation_model).map_err(failed)?,
            model("--embedding.model=", &self.embedding_model).map_err(failed)?,
            OsString::from(format!("--segmentation.num-threads={threads}")),
            OsString::from(format!("--embedding.num-threads={threads}")),
            name.to_os_string(),
        ];
        let arguments: Vec<&std::ffi::OsStr> = arguments.iter().map(OsString::as_os_str).collect();

        let ran = (|| -> std::io::Result<Option<String>> {
            // Unnamed files, so nothing of the worker's is ever among the
            // interview's files.
            let mut output = tempfile::tempfile()?;
            let log = tempfile::tempfile()?;
            let process = Process::spawn(
                &exe,
                &arguments,
                dir,
                None,
                Some(&output),
                &log,
                BELOW_NORMAL_PRIORITY_CLASS,
            )?;
            loop {
                if stop() {
                    process.terminate()?;
                    return Ok(None);
                }
                if let Some(status) = process.wait(Duration::from_millis(200))? {
                    if status != 0 {
                        return Err(std::io::Error::other(format!("exit code {status}")));
                    }
                    let mut text = String::new();
                    output.rewind()?;
                    output.read_to_string(&mut text)?;
                    return Ok(Some(text));
                }
            }
        })();
        match ran.map_err(failed)? {
            Some(output) => Ok(parse_segments(&output)),
            None => Err(Error::Invalid("speaker worker was stopped".into())),
        }
    }
}

fn overlap_ms(a_start: u64, a_end: u64, b_start: u64, b_end: u64) -> u64 {
    let start = a_start.max(b_start);
    let end = a_end.min(b_end);
    end.saturating_sub(start)
}

/// Maps raw diarizer speaker labels to `Interviewer`, `Participant 1`, ...
/// in order of first appearance so the order matches the start of the talk.
fn build_label_map(segments: &[SpeakerSegment]) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let mut seen = 0usize;
    let mut ordered = segments.to_vec();
    ordered.sort_by_key(|s| (s.start_ms, s.end_ms));
    for seg in ordered {
        let key = seg.speaker.trim();
        if key.is_empty() || map.contains_key(key) {
            continue;
        }
        let mapped = if seen == 0 {
            INTERVIEWER_LABEL.to_string()
        } else {
            participant_label(seen)
        };
        seen += 1;
        map.insert(key.to_string(), mapped);
    }
    map
}

/// The voice holding most of `heard`; `prefer` wins a tie, else the first label.
fn dominant<'a>(heard: &BTreeMap<&'a str, u64>, prefer: &str) -> Option<(&'a str, u64)> {
    heard
        .iter()
        .map(|(voice, ms)| (*voice, *ms))
        .max_by_key(|&(voice, ms)| (ms, voice == prefer, Reverse(voice)))
}

/// Milliseconds each voice is heard from `start` to `end`.
fn voices_heard<'a>(
    spans: &[(&'a str, &SpeakerSegment)],
    start: u64,
    end: u64,
) -> BTreeMap<&'a str, u64> {
    let mut heard = BTreeMap::new();
    for (voice, seg) in spans {
        let ms = overlap_ms(start, end, seg.start_ms, seg.end_ms);
        if ms > 0 {
            *heard.entry(*voice).or_insert(0) += ms;
        }
    }
    heard
}

/// The voice heard during `word`, or the nearest one when none was.
fn word_voice<'a>(
    spans: &[(&'a str, &SpeakerSegment)],
    word: &Word,
    phrase_voice: &'a str,
) -> &'a str {
    // The recognizer times some words with no length, which overlaps nothing.
    let end = word.end_ms.max(word.start_ms + 1);
    if let Some((voice, _)) = dominant(&voices_heard(spans, word.start_ms, end), phrase_voice) {
        return voice;
    }
    spans
        .iter()
        .min_by_key(|(_, seg)| {
            let early = seg.start_ms.saturating_sub(end);
            early.max(word.start_ms.saturating_sub(seg.end_ms))
        })
        .map_or(phrase_voice, |(voice, _)| *voice)
}

/// Applies offline speaker guesses to `review` as soft guesses.
///
/// Guarantees:
/// - Never replaces a speaker the student chose (`SpeakerSource::Chosen` or any
///   pre-existing manual speaker label without `SpeakerSource::Guessed`).
/// - Never locks a quote (`review.highlights` is untouched).
/// - Gives each word the voice heard at its time, so a recognizer phrase holding
///   two voices is split between them.
/// - Marks a whole phrase `speaker_unsure = true` when it is split (the word
///   times it is split by are estimates), when predicted coverage is below 15%,
///   or when the dominant speaker holds under 70% of covered speech time.
/// - Returns the number of words updated.
pub fn apply_speaker_guess(review: &mut Review, segments: &[SpeakerSegment]) -> usize {
    let label_map = build_label_map(segments);
    let labelled: Vec<(&str, &SpeakerSegment)> = segments
        .iter()
        .filter_map(|seg| Some((label_map.get(seg.speaker.trim())?.as_str(), seg)))
        .collect();

    let mut updated = 0usize;
    for phrase in review.words.chunk_by_mut(|a, b| a.segment == b.segment) {
        let start = phrase.first().map_or(0, |w| w.start_ms);
        let end = phrase.last().map_or(0, |w| w.end_ms);
        let spans: Vec<(&str, &SpeakerSegment)> = labelled
            .iter()
            .filter(|(_, seg)| overlap_ms(start, end, seg.start_ms, seg.end_ms) > 0)
            .copied()
            .collect();
        let heard = voices_heard(&spans, start, end);
        let Some((phrase_voice, phrase_ms)) = dominant(&heard, "") else {
            continue;
        };
        let voices: Vec<&str> = phrase
            .iter()
            .map(|word| word_voice(&spans, word, phrase_voice))
            .collect();
        let total: u64 = heard.values().sum();
        let split = voices.windows(2).any(|pair| pair[0] != pair[1]);
        let low_coverage = (total as f64) / (end.saturating_sub(start) as f64) < MIN_COVERAGE_RATIO;
        let low_dominance = (phrase_ms as f64) / (total as f64) < MIN_DOMINANT_SHARE;
        let unsure = split || low_coverage || low_dominance || spans.iter().any(|(_, s)| s.unsure);

        for (word, voice) in phrase.iter_mut().zip(voices) {
            let is_chosen = word.speaker_source == Some(SpeakerSource::Chosen)
                || (word.speaker.is_some() && word.speaker_source != Some(SpeakerSource::Guessed));
            if is_chosen {
                continue;
            }
            word.speaker = Some(voice.to_string());
            word.speaker_source = Some(SpeakerSource::Guessed);
            word.speaker_unsure = unsure;
            updated += 1;
        }
    }

    updated
}

/// Swaps the two primary guessed voices without overwriting any speaker the
/// student chose or locking any quote. Returns `true` if any words changed.
pub fn swap_voices(review: &mut Review) -> bool {
    let mut guessed_labels: Vec<String> = Vec::new();
    for word in &review.words {
        if word.speaker_source != Some(SpeakerSource::Guessed) {
            continue;
        }
        if let Some(sp) = word.speaker.as_deref()
            && !guessed_labels.iter().any(|existing| existing == sp)
        {
            guessed_labels.push(sp.to_string());
            if guessed_labels.len() == 2 {
                break;
            }
        }
    }
    if guessed_labels.len() < 2 {
        return false;
    }

    let first = &guessed_labels[0];
    let second = &guessed_labels[1];
    let mut changed = false;
    for word in &mut review.words {
        if word.speaker_source != Some(SpeakerSource::Guessed) {
            continue;
        }
        if word.speaker.as_deref() == Some(first.as_str()) {
            word.speaker = Some(second.clone());
            changed = true;
        } else if word.speaker.as_deref() == Some(second.as_str()) {
            word.speaker = Some(first.clone());
            changed = true;
        }
    }
    changed
}

/// Returns true if any word in the transcript currently carries a soft guess.
pub fn has_guessed_speakers(review: &Review) -> bool {
    review
        .words
        .iter()
        .any(|w| w.speaker_source == Some(SpeakerSource::Guessed))
}

/// Returns true if any word in `turn` is marked uncertain.
pub fn turn_is_unsure(turn: &Turn<'_>) -> bool {
    turn.words.iter().any(|w| w.speaker_unsure)
}

/// Returns true if every word in `turn` comes from an offline speaker guess.
pub fn turn_is_guessed(turn: &Turn<'_>) -> bool {
    !turn.words.is_empty()
        && turn
            .words
            .iter()
            .all(|w| w.speaker_source == Some(SpeakerSource::Guessed))
}

fn trim_sample_text(text: &str) -> String {
    const MAX_CHARS: usize = 64;
    let trimmed = text.trim();
    if trimmed.chars().count() <= MAX_CHARS {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX_CHARS - 1).collect();
    if let Some(last_space) = out.rfind(' ')
        && last_space > MAX_CHARS / 2
    {
        out.truncate(last_space);
    }
    out.push('…');
    out
}

/// Picks a short (up to 3 seconds) representative sample per speaker for the
/// "Who is speaking" screen, preferring confident turns over uncertain ones.
pub fn speaker_samples(review: &Review) -> BTreeMap<String, VoiceSample> {
    let mut best: BTreeMap<String, (bool, u64, VoiceSample)> = BTreeMap::new();
    for turn in review.turns() {
        let Some(speaker) = turn.speaker else {
            continue;
        };
        if speaker.trim().is_empty() {
            continue;
        }
        let confident = !turn_is_unsure(&turn);
        let dur = turn.end_ms().saturating_sub(turn.start_ms());
        let sample = VoiceSample {
            speaker: speaker.to_string(),
            start_ms: turn.start_ms(),
            end_ms: turn
                .end_ms()
                .min(turn.start_ms().saturating_add(SAMPLE_MAX_MS)),
            text: trim_sample_text(&turn.text()),
        };
        let replace = match best.get(speaker) {
            None => true,
            Some((prev_conf, prev_dur, _)) => {
                (confident && !*prev_conf) || (confident == *prev_conf && dur > *prev_dur)
            }
        };
        if replace {
            best.insert(speaker.to_string(), (confident, dur, sample));
        }
    }
    best.into_iter().map(|(k, (_, _, v))| (k, v)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(text: &str, start_ms: u64, end_ms: u64, segment: u32) -> Word {
        Word {
            text: text.into(),
            start_ms,
            end_ms,
            segment,
            speaker: None,
            p: Some(0.95),
            speaker_source: None,
            speaker_unsure: false,
        }
    }

    #[test]
    fn old_word_json_loads_with_default_speaker_fields() {
        let json =
            r#"{"text":"hello","start_ms":0,"end_ms":300,"segment":0,"speaker":null,"p":0.9}"#;
        let word: Word = serde_json::from_str(json).unwrap();
        assert_eq!(word.speaker_source, None);
        assert!(!word.speaker_unsure);
    }

    #[test]
    fn applies_soft_guesses_marks_unsure_and_never_locks_quotes() {
        let mut review = Review {
            words: vec![
                w("What", 0, 500, 0),
                w("happened?", 500, 1_000, 0),
                w("Signal", 2_000, 3_000, 1),
                w("dropped.", 3_000, 4_000, 1),
                w("Maybe", 5_000, 6_000, 2),
                w("later.", 6_000, 7_000, 2),
            ],
            ..Review::default()
        };
        let hl = review.add_highlight(2, 3).unwrap();
        assert!(!review.highlights[hl].checked);

        let segments = vec![
            SpeakerSegment {
                speaker: "S0".into(),
                start_ms: 0,
                end_ms: 1_000,
                unsure: false,
            },
            SpeakerSegment {
                speaker: "S1".into(),
                start_ms: 2_000,
                end_ms: 4_000,
                unsure: false,
            },
            // Overlapping turn: 60% S1 / 40% S0 => below 70% dominant share => unsure.
            SpeakerSegment {
                speaker: "S1".into(),
                start_ms: 5_000,
                end_ms: 6_200,
                unsure: false,
            },
            SpeakerSegment {
                speaker: "S0".into(),
                start_ms: 6_200,
                end_ms: 7_000,
                unsure: false,
            },
        ];

        let changed = apply_speaker_guess(&mut review, &segments);
        assert_eq!(changed, 6);
        assert_eq!(review.words[0].speaker.as_deref(), Some("Interviewer"));
        assert_eq!(review.words[0].speaker_source, Some(SpeakerSource::Guessed));
        assert!(!review.words[0].speaker_unsure);

        assert_eq!(review.words[2].speaker.as_deref(), Some("Participant 1"));
        assert!(!review.words[2].speaker_unsure);

        assert_eq!(review.words[4].speaker.as_deref(), Some("Participant 1"));
        assert!(review.words[4].speaker_unsure);
        assert!(review.words[5].speaker_unsure);

        // Guessing never locks a quote.
        assert!(!review.highlights[hl].checked);
    }

    fn span(speaker: &str, start_ms: u64, end_ms: u64) -> SpeakerSegment {
        SpeakerSegment {
            speaker: speaker.into(),
            start_ms,
            end_ms,
            unsure: false,
        }
    }

    fn guessed(review: &Review) -> Vec<(&str, &str, bool)> {
        review
            .words
            .iter()
            .map(|w| {
                let speaker = w.speaker.as_deref().unwrap_or("-");
                (w.text.as_str(), speaker, w.speaker_unsure)
            })
            .collect()
    }

    /// Intent: a phrase the recognizer wrote across a change of voice is split
    /// there, so neither person's words are quoted as the other's, and both
    /// parts say the split is a guess.
    #[test]
    fn a_phrase_holding_two_voices_is_split_at_the_words() {
        let mut review = Review {
            words: vec![
                w("Why", 0, 500, 0),
                w("leave?", 500, 1_000, 0),
                w("The", 1_100, 1_600, 0),
                w("signal", 1_600, 2_400, 0),
                w("dropped.", 2_400, 3_000, 0),
                w("I", 4_000, 5_000, 1),
            ],
            ..Review::default()
        };
        let spans = [span("S0", 0, 1_050), span("S1", 1_050, 5_000)];
        assert_eq!(apply_speaker_guess(&mut review, &spans), 6);
        assert_eq!(
            guessed(&review),
            vec![
                ("Why", "Interviewer", true),
                ("leave?", "Interviewer", true),
                ("The", "Participant 1", true),
                ("signal", "Participant 1", true),
                ("dropped.", "Participant 1", true),
                ("I", "Participant 1", false),
            ]
        );
        let turns: Vec<String> = review.turns().iter().map(Turn::text).collect();
        assert_eq!(turns, ["Why leave?", "The signal dropped. I"]);
    }

    /// Intent: a word timed with no length, or where nobody was heard, still
    /// goes to the voice heard there or nearest to it.
    #[test]
    fn a_word_without_overlap_takes_the_voice_at_or_nearest_its_time() {
        let mut review = Review {
            words: vec![
                w("One", 0, 1_000, 0),
                w("um", 1_100, 1_300, 0),
                w("two", 1_700, 1_900, 0),
                w("three", 2_000, 3_000, 0),
                w("The", 4_000, 4_000, 1),
                w("end.", 4_500, 5_000, 1),
            ],
            ..Review::default()
        };
        let spans = [span("S0", 0, 1_000), span("S1", 2_000, 5_000)];
        apply_speaker_guess(&mut review, &spans);
        assert_eq!(
            guessed(&review),
            vec![
                ("One", "Interviewer", true),
                ("um", "Interviewer", true),
                ("two", "Participant 1", true),
                ("three", "Participant 1", true),
                ("The", "Participant 1", false),
                ("end.", "Participant 1", false),
            ]
        );
    }

    /// Intent: the edge of the next voice reaching into a phrase does not split
    /// it or make it doubtful.
    #[test]
    fn a_sliver_of_another_voice_leaves_the_phrase_whole() {
        let mut review = Review {
            words: vec![w("Yes", 0, 1_000, 0), w("sir.", 1_000, 2_000, 0)],
            ..Review::default()
        };
        let spans = [span("S0", 0, 1_900), span("S1", 1_900, 4_000)];
        apply_speaker_guess(&mut review, &spans);
        assert_eq!(
            guessed(&review),
            vec![
                ("Yes", "Interviewer", false),
                ("sir.", "Interviewer", false)
            ]
        );
    }

    #[test]
    fn low_coverage_turn_is_marked_unsure() {
        let mut review = Review {
            words: vec![w("Long", 0, 5_000, 0), w("sentence", 5_000, 10_000, 0)],
            ..Review::default()
        };
        let segments = vec![SpeakerSegment {
            speaker: "S0".into(),
            start_ms: 0,
            end_ms: 1_000, // 10% coverage < 15%
            unsure: false,
        }];
        apply_speaker_guess(&mut review, &segments);
        assert_eq!(review.words[0].speaker.as_deref(), Some("Interviewer"));
        assert!(review.words[0].speaker_unsure);
    }

    #[test]
    fn never_overwrites_student_chosen_speaker_and_swap_preserves_it() {
        let mut review = Review {
            words: vec![
                w("One", 0, 1_000, 0),
                w("Two", 2_000, 3_000, 1),
                w("Three", 4_000, 5_000, 2),
            ],
            ..Review::default()
        };
        // Student explicitly chooses word 2 as Participant 1 before guessing.
        review.assign_speaker(2, 2, Some("Participant 1")).unwrap();
        assert_eq!(review.words[2].speaker_source, Some(SpeakerSource::Chosen));

        let segments = vec![
            SpeakerSegment {
                speaker: "S0".into(),
                start_ms: 0,
                end_ms: 1_000,
                unsure: false,
            },
            SpeakerSegment {
                speaker: "S1".into(),
                start_ms: 2_000,
                end_ms: 3_000,
                unsure: false,
            },
            SpeakerSegment {
                speaker: "S0".into(),
                start_ms: 4_000,
                end_ms: 5_000,
                unsure: false,
            },
        ];
        apply_speaker_guess(&mut review, &segments);
        assert_eq!(review.words[0].speaker.as_deref(), Some("Interviewer"));
        assert_eq!(review.words[1].speaker.as_deref(), Some("Participant 1"));
        // Student choice stays untouched.
        assert_eq!(review.words[2].speaker.as_deref(), Some("Participant 1"));
        assert_eq!(review.words[2].speaker_source, Some(SpeakerSource::Chosen));

        // Swapping flips guessed words only.
        assert!(swap_voices(&mut review));
        assert_eq!(review.words[0].speaker.as_deref(), Some("Participant 1"));
        assert_eq!(review.words[1].speaker.as_deref(), Some("Interviewer"));
        assert_eq!(review.words[2].speaker.as_deref(), Some("Participant 1"));
        assert_eq!(review.words[2].speaker_source, Some(SpeakerSource::Chosen));
    }

    #[test]
    fn samples_prefer_confident_turns_and_cap_at_three_seconds() {
        let mut review = Review {
            words: vec![
                w("Short", 0, 500, 0),
                w("Long", 1_000, 6_000, 1),
                w("talk", 6_000, 10_000, 1),
            ],
            ..Review::default()
        };
        apply_speaker_guess(
            &mut review,
            &[
                SpeakerSegment {
                    speaker: "S0".into(),
                    start_ms: 0,
                    end_ms: 500,
                    unsure: false,
                },
                SpeakerSegment {
                    speaker: "S1".into(),
                    start_ms: 1_000,
                    end_ms: 10_000,
                    unsure: false,
                },
            ],
        );
        let samples = speaker_samples(&review);
        assert_eq!(samples["Interviewer"].end_ms, 500);
        assert_eq!(samples["Participant 1"].start_ms, 1_000);
        assert_eq!(samples["Participant 1"].end_ms, 4_000);
        assert_eq!(samples["Participant 1"].text, "Long talk");
    }

    #[cfg(windows)]
    #[test]
    fn missing_worker_files_return_error_without_panicking() {
        let diarizer = SherpaOnnxDiarizer::new("nope.exe", "nope.onnx", "nope2.onnx");
        assert!(!diarizer.is_ready());
        assert!(
            diarizer
                .diarize(Path::new("missing.wav"), &|| false)
                .is_err()
        );
    }

    /// Intent: speakers are guessed by the bundled program. The fixture is what
    /// sherpa-onnx 2.0.4 printed for whisper.cpp's public-domain `jfk.wav`.
    #[test]
    fn reads_the_spans_among_the_workers_other_output() {
        let output = "OfflineSpeakerDiarizationConfig(min_duration_on=0.3, min_duration_off=0.5)\n\
                      Started\n\
                      0.318 -- 2.225 speaker_00\n\
                      9.970 -- 10.477 speaker_01\n";
        let span = |speaker: &str, start_ms, end_ms| SpeakerSegment {
            speaker: speaker.into(),
            start_ms,
            end_ms,
            unsure: false,
        };
        assert_eq!(
            parse_segments(output),
            vec![
                span("speaker_00", 318, 2_225),
                span("speaker_01", 9_970, 10_477),
            ]
        );
    }

    /// Intent: speakers are guessed for a student whose user folder has
    /// letters outside English, which the worker cannot be handed.
    #[cfg(windows)]
    #[test]
    fn the_worker_is_given_paths_without_the_shared_user_folder() {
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
