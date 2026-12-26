//! Speech recognition behind a trait, implemented by a `whisper-cli` sidecar.

use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Below-normal priority and half the processors, so typing stays smooth.
    Quiet,
    Fast,
}

/// How long one clip took, and how much of that was reading the model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipRun {
    pub total: Duration,
    pub load: Duration,
}

/// Reads `whisper_print_timings:     load time =  1716.14 ms`.
fn parse_load_time(log: &str) -> Option<Duration> {
    let milliseconds: f64 = log
        .lines()
        .find_map(|line| line.split_once("load time ="))?
        .1
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    Duration::try_from_secs_f64(milliseconds / 1000.0).ok()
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TimedWord {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    /// Token probability reported by the recognizer (`--output-json-full`).
    #[serde(default)]
    pub p: Option<f32>,
}

/// A phrase as the recognizer returned it, timed from the start of its chunk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Segment {
    pub words: Vec<TimedWord>,
}

/// Maps a saved UI language setting to a code `whisper-cli` accepts.
/// Taglish stays saved as `"taglish"` so older settings open unchanged,
/// but passes `"tl"` so the recognizer never refuses it or translates quotes to English.
pub fn whisper_language(setting: &str) -> &str {
    let trimmed = setting.trim();
    if trimmed.is_empty() {
        "auto"
    } else if trimmed.eq_ignore_ascii_case("taglish") {
        "tl"
    } else {
        trimmed
    }
}

pub trait TranscriptionEngine {
    fn model(&self) -> String;
    fn language(&self) -> String;
    /// Optional initial prompt for `whisper-cli --prompt --carry-initial-prompt`.
    fn prompt(&self) -> Option<&str> {
        None
    }
    /// Recognizes `chunk_wav`, a WAV file held in memory. `None` when `control`
    /// asked to stop before the chunk was done.
    fn transcribe(&self, chunk_wav: &[u8], control: &Control) -> Result<Option<Vec<Segment>>>;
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
    #[serde(default)]
    p: Option<f32>,
}

#[derive(Deserialize, Clone, Copy)]
pub(crate) struct Offsets {
    pub(crate) from: u64,
    pub(crate) to: u64,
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
    // A token that starts with a space starts a word. Keep the lowest token
    // probability across a word's pieces so unclear spots stay conservative.
    let mut spans: Vec<Offsets> = Vec::new();
    let mut probs: Vec<Option<f32>> = Vec::new();
    for token in segment.tokens.iter().filter(|t| !t.text.starts_with("[_")) {
        match (spans.last_mut(), probs.last_mut()) {
            (Some(span), Some(prob)) if !token.text.starts_with(' ') => {
                span.to = token.offsets.to;
                *prob = match (*prob, token.p) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (Some(a), None) => Some(a),
                    (None, b) => b,
                };
            }
            _ => {
                spans.push(token.offsets);
                probs.push(token.p);
            }
        }
    }
    if spans.len() != words.len() {
        spans = spread(&words, segment.offsets);
        probs = vec![None; words.len()];
    }
    Segment {
        words: words
            .iter()
            .zip(spans.into_iter().zip(probs))
            .map(|(word, (span, p))| TimedWord {
                text: (*word).to_string(),
                start_ms: span.from,
                end_ms: span.to.max(span.from),
                p,
            })
            .collect(),
    }
}

/// Shares a segment's time among its words by length, when tokens do not line up.
pub(crate) fn spread(words: &[&str], span: Offsets) -> Vec<Offsets> {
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
    use std::ffi::OsStr;
    use std::fs;
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::System::Threading::{
        BELOW_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
    };
    use zeroize::Zeroizing;

    use super::{
        ClipRun, Control, Mode, Segment, TranscriptionEngine, parse_load_time, parse_whisper_json,
    };
    use crate::error::{Error, IoContext, Result};
    use crate::fsutil::{path_from, sha256_file};
    use crate::scratch::Scratch;
    use crate::winjob::Process;

    /// Runs one `whisper-cli.exe` per chunk, which frees the model's memory
    /// between jobs and keeps a recognizer crash out of the app.
    pub struct WhisperCli {
        exe: PathBuf,
        model: PathBuf,
        /// SHA-256 of the model file, so checkpoints made with another file of
        /// the same name are not reused.
        model_digest: String,
        language: String,
        prompt: Option<String>,
        processors: usize,
        /// Set once this recognizer is found to need a file.
        files_only: AtomicBool,
    }

    impl WhisperCli {
        /// `language` is a Whisper code, or `auto` for mixed speech.
        pub fn new(exe: &Path, model: &Path, language: &str) -> Result<Self> {
            // The process starts in a scratch folder, so relative paths would break.
            let exe = std::path::absolute(exe).at(exe)?;
            let model = std::path::absolute(model).at(model)?;
            for path in [&exe, &model] {
                if !path.is_file() {
                    return Err(Error::Engine(format!("{} was not found", path.display())));
                }
            }
            Ok(Self {
                model_digest: sha256_file(&model)?,
                exe,
                model,
                language: crate::engine::whisper_language(language).to_string(),
                prompt: None,
                processors: thread::available_parallelism().map_or(2, |n| n.get()),
                files_only: AtomicBool::new(false),
            })
        }

        /// Sets the initial prompt passed with `--prompt` and `--carry-initial-prompt`.
        pub fn with_prompt(mut self, prompt: Option<String>) -> Self {
            self.prompt = prompt.filter(|p| !p.trim().is_empty());
            self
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
            self.model_digest.clone()
        }

        fn language(&self) -> String {
            self.language.clone()
        }

        fn prompt(&self) -> Option<&str> {
            self.prompt.as_deref()
        }

        fn transcribe(&self, chunk_wav: &[u8], control: &Control) -> Result<Option<Vec<Segment>>> {
            let ran = self.recognize(chunk_wav, control, false, None)?;
            Ok(ran.map(|ran| ran.segments))
        }
    }

    /// Where the recognizer gets the sound from.
    #[derive(Clone, Copy)]
    enum Input<'a> {
        Pipe(&'a [u8]),
        /// `chunk.wav` in the scratch folder.
        File,
    }

    /// One finished `whisper-cli` process.
    struct Ran {
        segments: Vec<Segment>,
        /// The end of its error output, which is where it prints its timings.
        errors: String,
        took: Duration,
    }

    /// How much of the recognizer's error output a failure repeats.
    const ERROR_TAIL: usize = 600;
    /// Room for the whole block of timings.
    const TIMINGS_TAIL: usize = 8192;

    impl WhisperCli {
        /// Runs one clip as a transcription would and reports how long the
        /// process took. `None` means it was stopped.
        pub fn time_clip(
            &self,
            clip_wav: &Path,
            control: &Control,
            limit: Duration,
        ) -> Result<Option<ClipRun>> {
            let clip = fs::read(clip_wav).at(clip_wav)?;
            let Some(ran) = self.recognize(&clip, control, true, Some(limit))? else {
                return Ok(None);
            };
            let load = parse_load_time(&ran.errors)
                .ok_or_else(|| Error::Engine("recognition reported no timings".into()))?;
            Ok(Some(ClipRun {
                total: ran.took,
                load,
            }))
        }

        /// Hands the recognizer the sound through a pipe, or through a file
        /// when it cannot read a pipe.
        fn recognize(
            &self,
            chunk_wav: &[u8],
            control: &Control,
            timings: bool,
            limit: Option<Duration>,
        ) -> Result<Option<Ran>> {
            let scratch = Scratch::new()?;
            if !self.files_only.load(Ordering::Relaxed) {
                let started = Instant::now();
                match self.run(&scratch, Input::Pipe(chunk_wav), control, timings, limit) {
                    Ok(done) => return Ok(done),
                    // An older recognizer cannot read the sound from a pipe.
                    // One that ran out of time would only do so again.
                    Err(Error::Engine(_))
                        if limit.is_none_or(|limit| started.elapsed() <= limit) => {}
                    Err(other) => return Err(other),
                }
            }
            scratch.write("chunk.wav", chunk_wav)?;
            let done = self.run(&scratch, Input::File, control, timings, limit)?;
            if done.is_some() {
                self.files_only.store(true, Ordering::Relaxed);
            }
            Ok(done)
        }

        /// One recognizer process in the private folder `scratch`, which also
        /// receives its transcript and is scrubbed by the caller.
        fn run(
            &self,
            scratch: &Scratch,
            input: Input<'_>,
            control: &Control,
            timings: bool,
            limit: Option<Duration>,
        ) -> Result<Option<Ran>> {
            let dir = scratch.path();
            let json = dir.join("whisper.json");
            if json.exists() {
                fs::remove_file(&json).at(&json)?;
            }
            let mode = control.mode();
            let priority = match mode {
                Mode::Quiet => BELOW_NORMAL_PRIORITY_CLASS,
                Mode::Fast => NORMAL_PRIORITY_CLASS,
            };
            let model = path_from(&std::path::absolute(dir).at(dir)?, &self.model);
            let thread_count = threads(mode, self.processors).to_string();
            let source: &OsStr = match input {
                Input::Pipe(_) => "-".as_ref(),
                Input::File => "chunk.wav".as_ref(),
            };
            let mut arguments: Vec<&OsStr> = vec![
                "-m".as_ref(),
                model.as_os_str(),
                "-f".as_ref(),
                source,
                "-l".as_ref(),
                self.language.as_ref(),
                "-t".as_ref(),
                thread_count.as_ref(),
                "--output-json-full".as_ref(),
                "--output-file".as_ref(),
                "whisper".as_ref(),
            ];
            // The timings are printed with everything else.
            if !timings {
                arguments.push("--no-prints".as_ref());
            }
            if let Some(prompt) = self.prompt.as_deref() {
                arguments.push("--prompt".as_ref());
                arguments.push(prompt.as_ref());
                arguments.push("--carry-initial-prompt".as_ref());
            }
            let (mut errors, errors_end) = std::io::pipe().at(&self.exe)?;
            let (input_end, feed) = match input {
                Input::Pipe(sound) => {
                    let (reader, writer) = std::io::pipe().at(&self.exe)?;
                    (Some(reader), Some((writer, Zeroizing::new(sound.to_vec()))))
                }
                Input::File => (None, None),
            };
            let started = Instant::now();
            let process = Process::spawn(
                &self.exe,
                &arguments,
                dir,
                input_end.as_ref(),
                None,
                &errors_end,
                priority,
            )
            .map_err(|e| Error::Engine(format!("cannot start {}: {e}", self.exe.display())))?;
            // Ours are closed, so each pipe ends when the recognizer does.
            drop((input_end, errors_end));
            // Neither thread is joined: a process started elsewhere at the same
            // moment can inherit a pipe end and hold it open.
            if let Some((mut writer, sound)) = feed {
                thread::spawn(move || {
                    let _ = writer.write_all(&sound);
                });
            }
            let tail = Arc::new(Mutex::new(Vec::new()));
            let keep = if timings { TIMINGS_TAIL } else { ERROR_TAIL };
            let (closed, wait_closed) = mpsc::channel::<()>();
            thread::spawn({
                let tail = tail.clone();
                move || {
                    let _closed = closed;
                    let mut block = [0u8; 4096];
                    while let Ok(read @ 1..) = errors.read(&mut block) {
                        let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
                        tail.extend_from_slice(&block[..read]);
                        let extra = tail.len().saturating_sub(keep);
                        tail.drain(..extra);
                    }
                }
            });
            let status = loop {
                if control.stop_requested().is_some() {
                    process.terminate().at(&self.exe)?;
                    return Ok(None);
                }
                if let Some(status) = process.wait(Duration::from_millis(50)).at(&self.exe)? {
                    break status;
                }
                if limit.is_some_and(|limit| started.elapsed() > limit) {
                    process.terminate().at(&self.exe)?;
                    return Err(Error::Engine("recognition took too long".into()));
                }
            };
            let took = started.elapsed();
            // whisper-cli can exit successfully without having read the audio,
            // so a missing output counts as failure too.
            let failed = status != 0 || !json.is_file();
            if failed || timings {
                let _ = wait_closed.recv_timeout(Duration::from_secs(1));
            }
            let errors = tail.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if failed {
                let last = &errors[errors.len().saturating_sub(ERROR_TAIL)..];
                return Err(Error::Engine(format!(
                    "recognition failed (exit code {status}): {}",
                    String::from_utf8_lossy(last).trim()
                )));
            }
            let output = Zeroizing::new(fs::read(&json).at(&json)?);
            Ok(Some(Ran {
                segments: parse_whisper_json(&output)?,
                errors: String::from_utf8_lossy(&errors).into_owned(),
                took,
            }))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Intent: a resumed job never mixes two models. The digest of `abc` is
        /// the FIPS 180-2 example.
        #[test]
        fn a_model_is_known_by_its_content_not_its_name() {
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join("whisper-cli.exe");
            fs::write(&exe, b"").unwrap();
            let engine = |folder: &str, content: &[u8]| {
                let model = dir.path().join(folder).join("model.bin");
                fs::create_dir(model.parent().unwrap()).unwrap();
                fs::write(&model, content).unwrap();
                WhisperCli::new(&exe, &model, "auto").unwrap().model()
            };
            let first = engine("a", b"abc");
            assert_eq!(
                first,
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            );
            assert_ne!(engine("b", b"abd"), first);
        }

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

    /// Intent: the time shown for one hour leaves the model load out of the
    /// work of each window. The lines are what `whisper-cli` printed.
    #[test]
    fn the_load_time_is_read_from_whisper_cli_timings() {
        let log = "whisper_print_timings:     load time =  1716.14 ms\n\
                   whisper_print_timings:   encode time =  5648.93 ms /     1 runs\n";
        assert_eq!(parse_load_time(log), Some(Duration::from_micros(1_716_140)));
        assert_eq!(parse_load_time("error: failed to read the model"), None);
    }

    /// Intent: unchanged wording with times. The fixture is what whisper.cpp's
    /// `whisper-cli` wrote for its public-domain `jfk.wav` sample with the
    /// multilingual Base model.
    #[test]
    fn taglish_maps_to_tl_so_quotes_are_not_refused_or_translated() {
        assert_eq!(whisper_language("taglish"), "tl");
        assert_eq!(whisper_language("Taglish"), "tl");
        assert_eq!(whisper_language("  TAGLISH  "), "tl");
        assert_eq!(whisper_language("tl"), "tl");
        assert_eq!(whisper_language("en"), "en");
        assert_eq!(whisper_language("auto"), "auto");
        assert_eq!(whisper_language(""), "auto");
    }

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
        assert!(segments[0].words[0].p.is_some());
        assert!(
            segments[0]
                .words
                .iter()
                .all(|w| w.p.is_some_and(|p| (0.0..=1.0).contains(&p)))
        );
        // "so," combines " so" (0.991144) and "," (0.242793); keep the minimum.
        let so_p = segments[0].words[1].p.unwrap();
        assert!((so_p - 0.242_793).abs() < 1e-4);
        assert!(
            segments[0]
                .words
                .windows(2)
                .all(|w| w[0].start_ms <= w[1].start_ms)
        );
    }
}
