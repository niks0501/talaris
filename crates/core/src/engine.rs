//! Speech recognition behind a trait, implemented by a `whisper-cli` sidecar.

use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Below-normal priority and half the processors, so typing stays smooth.
    Quiet,
    Fast,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// Keep finished chunks for later.
    Pause,
    /// Discard the transcription.
    Cancel,
}

/// Shared between the interface and the worker.
#[derive(Default)]
pub struct Control {
    stop: AtomicU8,
    fast: AtomicU8,
}

impl Control {
    pub fn new(mode: Mode) -> Self {
        let control = Self::default();
        control.set_mode(mode);
        control
    }

    /// Takes effect from the next chunk.
    pub fn set_mode(&self, mode: Mode) {
        self.fast
            .store(u8::from(mode == Mode::Fast), Ordering::SeqCst);
    }

    pub fn mode(&self) -> Mode {
        if self.fast.load(Ordering::SeqCst) == 1 {
            Mode::Fast
        } else {
            Mode::Quiet
        }
    }

    /// Ends the running process at once.
    pub fn request(&self, stop: Stop) {
        let value = match stop {
            Stop::Pause => 1,
            Stop::Cancel => 2,
        };
        // A cancel is not downgraded by a later pause.
        self.stop.fetch_max(value, Ordering::SeqCst);
    }

    pub fn stop_requested(&self) -> Option<Stop> {
        match self.stop.load(Ordering::SeqCst) {
            0 => None,
            1 => Some(Stop::Pause),
            _ => Some(Stop::Cancel),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimedWord {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// A phrase as the recognizer returned it, timed from the start of its chunk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Segment {
    pub words: Vec<TimedWord>,
}

pub trait TranscriptionEngine {
    fn model(&self) -> String;
    fn language(&self) -> String;
    /// `None` when `control` asked to stop before the chunk was done.
    fn transcribe(&self, chunk_wav: &Path, control: &Control) -> Result<Option<Vec<Segment>>>;
}

#[derive(Deserialize)]
struct Output {
    transcription: Vec<OutputSegment>,
}

#[derive(Deserialize)]
struct OutputSegment {
    offsets: Offsets,
    text: String,
    #[serde(default)]
    tokens: Vec<Token>,
}

#[derive(Deserialize)]
struct Token {
    offsets: Offsets,
    text: String,
}

#[derive(Deserialize, Clone, Copy)]
struct Offsets {
    from: u64,
    to: u64,
}

/// Reads the file `whisper-cli --output-json-full` writes.
pub fn parse_whisper_json(bytes: &[u8]) -> Result<Vec<Segment>> {
    // A token can end inside a multi-byte letter, which makes its own text
    // invalid UTF-8. The segment text is whole, so words are taken from it.
    let text = String::from_utf8_lossy(bytes);
    let output: Output = serde_json::from_str(&text)
        .map_err(|e| Error::Engine(format!("unreadable recognizer output: {e}")))?;
    Ok(output
        .transcription
        .iter()
        .filter(|s| s.text.trim() != "[BLANK_AUDIO]")
        .map(segment_words)
        .filter(|s| !s.words.is_empty())
        .collect())
}

fn segment_words(segment: &OutputSegment) -> Segment {
    let words: Vec<&str> = segment.text.split_whitespace().collect();
    // A token that starts with a space starts a word.
    let mut spans: Vec<Offsets> = Vec::new();
    for token in segment.tokens.iter().filter(|t| !t.text.starts_with("[_")) {
        match spans.last_mut() {
            Some(span) if !token.text.starts_with(' ') => span.to = token.offsets.to,
            _ => spans.push(token.offsets),
        }
    }
    if spans.len() != words.len() {
        spans = spread(&words, segment.offsets);
    }
    Segment {
        words: words
            .iter()
            .zip(spans)
            .map(|(word, span)| TimedWord {
                text: (*word).to_string(),
                start_ms: span.from,
                end_ms: span.to.max(span.from),
            })
            .collect(),
    }
}

/// Shares a segment's time among its words by length, when tokens do not line up.
fn spread(words: &[&str], span: Offsets) -> Vec<Offsets> {
    let total: u64 = words.iter().map(|w| w.chars().count() as u64).sum();
    let length = span.to.saturating_sub(span.from);
    let mut before = 0;
    words
        .iter()
        .map(|word| {
            let from = span.from + length * before / total.max(1);
            before += word.chars().count() as u64;
            Offsets {
                from,
                to: span.from + length * before / total.max(1),
            }
        })
        .collect()
}

#[cfg(windows)]
pub use sidecar::WhisperCli;

#[cfg(windows)]
mod sidecar {
    use std::fs::{self, File};
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::thread;
    use std::time::Duration;

    use windows_sys::Win32::System::Threading::{
        BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW, CREATE_SUSPENDED, NORMAL_PRIORITY_CLASS,
    };

    use super::{Control, Mode, Segment, TranscriptionEngine, parse_whisper_json};
    use crate::error::{Error, IoContext, Result};
    use crate::winjob::{self, Job};

    /// Runs one `whisper-cli.exe` per chunk, which frees the model's memory
    /// between jobs and keeps a recognizer crash out of the app.
    pub struct WhisperCli {
        exe: PathBuf,
        model: PathBuf,
        language: String,
        processors: usize,
    }

    impl WhisperCli {
        /// `language` is a Whisper code, or `auto` for mixed speech.
        pub fn new(exe: &Path, model: &Path, language: &str) -> Result<Self> {
            // The process starts in the chunk's folder, so relative paths would break.
            let exe = std::path::absolute(exe).at(exe)?;
            let model = std::path::absolute(model).at(model)?;
            for path in [&exe, &model] {
                if !path.is_file() {
                    return Err(Error::Engine(format!("{} was not found", path.display())));
                }
            }
            Ok(Self {
                exe,
                model,
                language: language.to_string(),
                processors: thread::available_parallelism().map_or(2, |n| n.get()),
            })
        }
    }

    fn threads(mode: Mode, processors: usize) -> usize {
        match mode {
            Mode::Quiet => (processors / 2).max(1),
            Mode::Fast => processors.max(1),
        }
    }

    impl TranscriptionEngine for WhisperCli {
        fn model(&self) -> String {
            self.model
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        }

        fn language(&self) -> String {
            self.language.clone()
        }

        fn transcribe(&self, chunk_wav: &Path, control: &Control) -> Result<Option<Vec<Segment>>> {
            let (Some(dir), Some(name)) = (chunk_wav.parent(), chunk_wav.file_name()) else {
                return Err(Error::Engine("the chunk has no folder".into()));
            };
            let json = dir.join("whisper.json");
            let log = dir.join("whisper.log");
            if json.exists() {
                fs::remove_file(&json).at(&json)?;
            }
            let mode = control.mode();
            let priority = match mode {
                Mode::Quiet => BELOW_NORMAL_PRIORITY_CLASS,
                Mode::Fast => NORMAL_PRIORITY_CLASS,
            };
            let started = |e| Error::Engine(format!("cannot start {}: {e}", self.exe.display()));
            let job = Job::new(priority).map_err(started)?;
            let mut child = Command::new(&self.exe)
                .current_dir(dir)
                .arg("-m")
                .arg(&self.model)
                .arg("-f")
                .arg(name)
                .args(["-l", &self.language])
                .args(["-t", &threads(mode, self.processors).to_string()])
                .args([
                    "--output-json-full",
                    "--output-file",
                    "whisper",
                    "--no-prints",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::from(File::create(&log).at(&log)?))
                .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW | priority)
                .spawn()
                .map_err(started)?;
            if let Err(e) = job.assign(&child).and_then(|()| winjob::resume(&child)) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(started(e));
            }
            let status = loop {
                if control.stop_requested().is_some() {
                    job.terminate();
                    child.wait().at(&self.exe)?;
                    return Ok(None);
                }
                if let Some(status) = child.try_wait().at(&self.exe)? {
                    break status;
                }
                thread::sleep(Duration::from_millis(50));
            };
            // whisper-cli can exit successfully without having read the audio,
            // so a missing output counts as failure too.
            if !status.success() || !json.is_file() {
                let log = fs::read(&log).unwrap_or_default();
                let tail = String::from_utf8_lossy(&log[log.len().saturating_sub(600)..]);
                return Err(Error::Engine(format!(
                    "recognition failed ({status}): {}",
                    tail.trim()
                )));
            }
            parse_whisper_json(&fs::read(&json).at(&json)?).map(Some)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Intent: Work quietly caps threads at half; Finish faster uses them all.
        #[test]
        fn quiet_mode_uses_half_the_processors() {
            assert_eq!(threads(Mode::Quiet, 12), 6);
            assert_eq!(threads(Mode::Quiet, 1), 1);
            assert_eq!(threads(Mode::Fast, 12), 12);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: unchanged wording with times. The fixture is what whisper.cpp's
    /// `whisper-cli` wrote for its public-domain `jfk.wav` sample with the
    /// multilingual Base model.
    #[test]
    fn real_recognizer_output_becomes_timed_words() {
        let segments =
            parse_whisper_json(include_bytes!("../tests/fixtures/jfk.whisper-cli.json")).unwrap();
        let text: Vec<String> = segments
            .iter()
            .map(|s| {
                let words: Vec<&str> = s.words.iter().map(|w| w.text.as_str()).collect();
                words.join(" ")
            })
            .collect();
        assert_eq!(
            text,
            [
                "And so, my fellow Americans, ask not what your country can do for you,",
                "ask what you can do for your country."
            ]
        );
        // The first spoken token of the file, after the start marker.
        assert_eq!(segments[0].words[0].start_ms, 320);
        assert!(
            segments[0]
                .words
                .windows(2)
                .all(|w| w[0].start_ms <= w[1].start_ms)
        );
    }
}
