//! Offline speaker guessing (diarization) as a soft guess.
//!
//! Runs in a separate local worker after transcription finishes, never connects
//! to the internet, never locks a quote, and never overwrites a speaker the
//! student chose. When guessing fails or is unavailable, Talaris falls back
//! silently to asking per quote.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::transcript::{Review, SpeakerSource, Turn};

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
    fn diarize(&self, audio_wav: &Path) -> Result<Vec<SpeakerSegment>>;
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

#[derive(Deserialize)]
struct WorkerOutput {
    segments: Vec<SpeakerSegment>,
}

impl Diarizer for SherpaOnnxDiarizer {
    fn diarize(&self, audio_wav: &Path) -> Result<Vec<SpeakerSegment>> {
        if !self.is_ready() {
            return Err(Error::Invalid(
                "speaker worker files are not installed".into(),
            ));
        }
        if !audio_wav.is_file() {
            return Err(Error::Invalid("audio file is missing".into()));
        }
        let mut cmd = Command::new(&self.worker_exe);
        cmd.arg("--segmentation")
            .arg(&self.segmentation_model)
            .arg("--embedding")
            .arg(&self.embedding_model)
            .arg("--num-threads")
            .arg(self.threads.max(1).to_string())
            .arg("--wav")
            .arg(audio_wav);

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }

        let output = cmd
            .output()
            .map_err(|e| Error::Invalid(format!("speaker worker failed to start: {e}")))?;
        if !output.status.success() {
            return Err(Error::Invalid("speaker worker did not complete".into()));
        }
        let parsed: WorkerOutput = serde_json::from_slice(&output.stdout)
            .map_err(|e| Error::Invalid(format!("invalid speaker worker output: {e}")))?;
        Ok(parsed.segments)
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

/// Applies offline speaker guesses to `review` as soft guesses.
///
/// Guarantees:
/// - Never replaces a speaker the student chose (`SpeakerSource::Chosen` or any
///   pre-existing manual speaker label without `SpeakerSource::Guessed`).
/// - Never locks a quote (`review.highlights` is untouched).
/// - Marks a turn `speaker_unsure = true` when predicted coverage is below 15%
///   or when the dominant speaker holds under 70% of covered speech time.
/// - Returns the number of words updated.
pub fn apply_speaker_guess(review: &mut Review, segments: &[SpeakerSegment]) -> usize {
    if segments.is_empty() || review.words.is_empty() {
        return 0;
    }
    let label_map = build_label_map(segments);
    if label_map.is_empty() {
        return 0;
    }

    // Collect turn ranges first so we can mutate `review.words` cleanly.
    let turn_ranges: Vec<(usize, usize, u64, u64)> = review
        .turns()
        .into_iter()
        .map(|t| {
            (
                t.first,
                t.first + t.words.len() - 1,
                t.start_ms(),
                t.end_ms(),
            )
        })
        .collect();

    let mut updated = 0usize;
    for (first, last, turn_start, turn_end) in turn_ranges {
        let turn_dur = turn_end.saturating_sub(turn_start);
        let mut by_speaker: BTreeMap<String, u64> = BTreeMap::new();
        let mut any_seg_unsure = false;

        for seg in segments {
            let Some(mapped) = label_map.get(seg.speaker.trim()) else {
                continue;
            };
            let ov = overlap_ms(turn_start, turn_end, seg.start_ms, seg.end_ms);
            if ov > 0 {
                *by_speaker.entry(mapped.clone()).or_insert(0) += ov;
                if seg.unsure {
                    any_seg_unsure = true;
                }
            }
        }

        let total_covered: u64 = by_speaker.values().sum();
        if total_covered == 0 {
            continue;
        }
        let Some((best_speaker, best_ms)) = by_speaker
            .into_iter()
            .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
        else {
            continue;
        };

        let low_coverage =
            turn_dur > 0 && (total_covered as f64) / (turn_dur as f64) < MIN_COVERAGE_RATIO;
        let low_dominance = (best_ms as f64) / (total_covered as f64) < MIN_DOMINANT_SHARE;
        let unsure = any_seg_unsure || low_coverage || low_dominance;

        for word in &mut review.words[first..=last] {
            let is_chosen = word.speaker_source == Some(SpeakerSource::Chosen)
                || (word.speaker.is_some() && word.speaker_source != Some(SpeakerSource::Guessed));
            if is_chosen {
                continue;
            }
            word.speaker = Some(best_speaker.clone());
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
    use crate::transcript::Word;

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

    #[test]
    fn missing_worker_files_return_error_without_panicking() {
        let diarizer = SherpaOnnxDiarizer::new("nope.exe", "nope.onnx", "nope2.onnx");
        assert!(!diarizer.is_ready());
        assert!(diarizer.diarize(Path::new("missing.wav")).is_err());
    }
}
