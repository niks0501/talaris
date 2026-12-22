//! The job pipeline with a stand-in recognizer: no model, process or network.

use std::cell::RefCell;
use std::fs;
use std::path::Path;

use talaris_core::audio::{Resampler16k, import_audio, wav_len, write_wav};
use talaris_core::engine::{
    Control, Mode, Segment, Stop, TimedWord, TranscriptionEngine, parse_whisper_json,
};
use talaris_core::export::{self, ExportFormat};
use talaris_core::job::{Outcome, transcribe_job};
use talaris_core::manifest::Manifest;
use talaris_core::marks::{append_mark, load_marks};
use talaris_core::recording::{
    AUDIO_FILE, RecordingSession, RecordingStatus, STATE_FILE, recover_unfinished,
};
use talaris_core::transcript::{RAW_FILE, Review, join};

fn fixture(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

/// Answers each chunk with one word naming the call, a second into the chunk.
/// It can ask to stop during a given call, as a person pressing Pause would.
struct FakeEngine {
    calls: RefCell<usize>,
    stop_during: Option<(usize, Stop)>,
}

impl FakeEngine {
    fn new() -> Self {
        Self {
            calls: RefCell::new(0),
            stop_during: None,
        }
    }
}

impl TranscriptionEngine for FakeEngine {
    fn model(&self) -> String {
        "fake".into()
    }

    fn language(&self) -> String {
        "auto".into()
    }

    fn transcribe(
        &self,
        _: &Path,
        control: &Control,
    ) -> talaris_core::Result<Option<Vec<Segment>>> {
        *self.calls.borrow_mut() += 1;
        let call = *self.calls.borrow();
        if let Some((at, stop)) = self.stop_during
            && at == call
        {
            control.request(stop);
            return Ok(None);
        }
        Ok(Some(vec![Segment {
            words: vec![TimedWord {
                text: format!("call{call}"),
                start_ms: 5_000,
                end_ms: 5_500,
            }],
        }]))
    }
}

/// A job with 400 seconds of audio, which is two chunks.
fn job() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write_wav(&dir.path().join(AUDIO_FILE), &vec![0; 400 * 16_000]).unwrap();
    Manifest::create(dir.path(), "Interview 04").unwrap();
    dir
}

fn run(dir: &Path, engine: &FakeEngine) -> Outcome {
    transcribe_job(dir, engine, &Control::new(Mode::Quiet), |_, _| {}).unwrap()
}

/// Intent: pause, then resume from the atomic manifest checkpoint.
#[test]
fn a_paused_job_resumes_without_redoing_finished_chunks() {
    let dir = job();
    let mut engine = FakeEngine::new();
    engine.stop_during = Some((2, Stop::Pause));
    assert!(matches!(run(dir.path(), &engine), Outcome::Paused));
    let chunks = Manifest::load(dir.path())
        .unwrap()
        .transcription
        .unwrap()
        .chunks;
    assert_eq!(
        chunks.iter().map(|c| c.done).collect::<Vec<_>>(),
        [true, false]
    );

    let resumed = FakeEngine::new();
    let Outcome::Completed(transcript) = run(dir.path(), &resumed) else {
        panic!("not completed");
    };
    assert_eq!(*resumed.calls.borrow(), 1);
    // The first chunk's word from before the pause, then the second chunk's.
    assert_eq!(join(&transcript.words), "call1 call1");
    assert_eq!(transcript.words[1].start_ms, 303_000);
}

/// Intent: instant cancel discards the partial transcription.
#[test]
fn a_cancelled_job_starts_again_from_the_first_chunk() {
    let dir = job();
    let mut engine = FakeEngine::new();
    engine.stop_during = Some((2, Stop::Cancel));
    assert!(matches!(run(dir.path(), &engine), Outcome::Cancelled));
    assert_eq!(Manifest::load(dir.path()).unwrap().transcription, None);
    let again = FakeEngine::new();
    run(dir.path(), &again);
    assert_eq!(*again.calls.borrow(), 2);
}

/// Intent: SHA-256 fingerprint mismatch detection.
#[test]
fn changed_audio_is_refused() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    write_wav(&dir.path().join(AUDIO_FILE), &vec![1; 16_000]).unwrap();
    let engine = FakeEngine::new();
    let result = transcribe_job(dir.path(), &engine, &Control::default(), |_, _| {});
    assert!(result.unwrap_err().to_string().contains("audio changed"));
}

/// Intent: review and export never touch raw_transcript.json.
#[test]
fn review_and_every_export_leave_the_raw_transcript_as_it_was() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    let raw = fs::read(dir.path().join(RAW_FILE)).unwrap();

    let mut manifest = Manifest::load(dir.path()).unwrap();
    manifest
        .participant_codes
        .insert("Maria".into(), "P03".into());
    manifest.participant_codes.insert("Jo".into(), "R01".into());
    manifest.save(dir.path()).unwrap();
    let mut review = Review::load(dir.path()).unwrap();
    review.assign_speaker(0, 0, Some("Maria")).unwrap();
    review.assign_speaker(1, 1, Some("Jo")).unwrap();
    let index = review.add_highlight(0, 0).unwrap();
    assert!(export::coded_quote(&review, &manifest, index).is_err());
    review.set_checked(index, true).unwrap();
    review.save(dir.path()).unwrap();

    assert_eq!(
        export::coded_quote(&review, &manifest, index).unwrap(),
        "“call1” — P03 · 0:05–0:05 · Interview 04"
    );
    let pack = export::prompt_pack(&review, &manifest, &[index], &[]).unwrap();
    assert!(pack.ends_with("\n[P03 · 0:05–0:05] call1\n"), "{pack}");

    let out = tempfile::tempdir().unwrap();
    for format in ExportFormat::ALL {
        let dest = out.path().join(format!("export.{}", format.extension()));
        export::save(dir.path(), format, &dest).unwrap();
        assert_eq!(
            Manifest::load(dir.path()).unwrap().last_export_format,
            Some(format)
        );
        let bytes = fs::read(&dest).unwrap();
        if format != ExportFormat::Docx {
            let text = String::from_utf8(bytes).unwrap();
            assert!(text.contains("call1") && text.contains("P03"), "{text}");
            // A speaker label may be a real name; exports carry codes.
            assert!(!text.contains("Maria"), "{text}");
        }
    }
    let vtt = fs::read_to_string(out.path().join("export.vtt")).unwrap();
    assert!(
        vtt.starts_with("WEBVTT\n\n00:00:05.000 --> 00:00:05.500\nP03: call1\n"),
        "{vtt}"
    );
    export::save_highlights(dir.path(), &out.path().join("highlights.md")).unwrap();
    assert_eq!(fs::read(dir.path().join(RAW_FILE)).unwrap(), raw);
}

/// Intent: notes go only to an unsynced local folder.
#[test]
fn markdown_is_not_written_into_a_sync_folder() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    let out = tempfile::tempdir().unwrap();
    let synced = out.path().join("OneDrive - Uni").join("notes");
    fs::create_dir_all(&synced).unwrap();
    let dest = synced.join("notes.md");
    assert!(export::save(dir.path(), ExportFormat::Markdown, &dest).is_err());
    assert!(export::save_highlights(dir.path(), &dest).is_err());
    assert!(!dest.exists());
}

/// Intent: an unfinished recording is repaired on restart.
#[test]
fn an_unfinished_recording_is_recovered_up_to_the_last_bytes_on_disk() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("job");
    let mut session = RecordingSession::create(&dir, 16_000).unwrap();
    session.feed(&vec![0.25; 32_000]).unwrap();
    // A recording in progress is left alone.
    assert!(recover_unfinished(root.path()).unwrap().is_empty());
    // What a killed process leaves: the bytes that reached the file, under a
    // header that does not count them yet. Dropping the session would tidy the
    // header, so the file is put back afterwards.
    let mut bytes = fs::read(dir.join(AUDIO_FILE)).unwrap();
    drop(session);
    // Half a sample, as a write cut off by power loss would leave.
    bytes.push(7);
    let on_disk = (bytes.len() - 44) / 2;
    assert!(on_disk > 16_000, "{on_disk}");
    fs::write(dir.join(AUDIO_FILE), bytes).unwrap();

    let engine = FakeEngine::new();
    Manifest::create(&dir, "I1").unwrap();
    assert!(transcribe_job(&dir, &engine, &Control::default(), |_, _| {}).is_err());

    let recovered = recover_unfinished(root.path()).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(wav_len(&dir.join(AUDIO_FILE)).unwrap(), on_disk as u64);
    assert_eq!(recovered[0].duration_ms, on_disk as u64 / 16);
    assert!(recover_unfinished(root.path()).unwrap().is_empty());
}

/// Intent: stopping writes a finished 16 kHz recording from the device's rate.
#[test]
fn a_finished_recording_is_resampled_to_16_khz() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("job");
    let mut session = RecordingSession::create(&dir, 48_000).unwrap();
    for _ in 0..100 {
        session.feed(&[0.1; 480]).unwrap();
    }
    let state = session.finish().unwrap();
    assert_eq!(state.status, RecordingStatus::Finished);
    assert_eq!(state.duration_ms, 1_000);
    assert_eq!(wav_len(&dir.join(AUDIO_FILE)).unwrap(), 16_000);
    assert!(
        fs::read_to_string(dir.join(STATE_FILE))
            .unwrap()
            .contains("finished")
    );
    // A second recording never overwrites the first.
    assert!(RecordingSession::create(&dir, 48_000).is_err());
}

/// Intent: the resampler keeps the signal's level and timing.
#[test]
fn resampling_keeps_a_tone_in_place() {
    let tone = |rate: u32| -> Vec<f32> {
        (0..rate)
            .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / rate as f32).sin() * 0.5)
            .collect()
    };
    let mut resampler = Resampler16k::new(44_100).unwrap();
    let mut out = Vec::new();
    for block in tone(44_100).chunks(441) {
        resampler.push(block, &mut out).unwrap();
    }
    resampler.finish(&mut out).unwrap();
    assert_eq!(out.len(), 16_000);
    let error = out[1_000..15_000]
        .iter()
        .zip(&tone(16_000)[1_000..15_000])
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f32::max);
    assert!(error < 0.02, "{error}");
}

/// Intent: import WAV, M4A, MP3, FLAC and OGG. The files are ffmpeg encodings
/// of whisper.cpp's public-domain 11-second `jfk.wav`.
#[test]
fn every_supported_format_imports_as_the_same_length() {
    let out = tempfile::tempdir().unwrap();
    for name in ["jfk.wav", "jfk.m4a", "jfk.mp3", "jfk.flac", "jfk.ogg"] {
        let dest = out.path().join(format!("{name}.wav"));
        let samples = import_audio(&fixture(name), &dest).unwrap();
        assert_eq!(wav_len(&dest).unwrap(), samples);
        // Lossy encoders pad by a few tens of milliseconds.
        assert!(samples.abs_diff(176_000) < 2_000, "{name}: {samples}");
    }
}

/// Intent: a file that cannot be decoded gives an error and leaves nothing.
#[test]
fn an_unsupported_file_leaves_no_output() {
    let out = tempfile::tempdir().unwrap();
    for name in ["jfk-opus.ogg", "jfk.whisper-cli.json"] {
        assert!(import_audio(&fixture(name), &out.path().join("x.wav")).is_err());
    }
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 0);
}

/// Intent: append-only marks.json.
#[test]
fn marks_accumulate_and_a_damaged_file_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let dir = dir.path().to_path_buf();
            std::thread::spawn(move || append_mark(&dir, i * 1_000).unwrap())
        })
        .collect();
    threads.into_iter().for_each(|t| {
        t.join().unwrap();
    });
    let mut offsets: Vec<u64> = load_marks(dir.path())
        .unwrap()
        .iter()
        .map(|m| m.offset_ms)
        .collect();
    offsets.sort_unstable();
    assert_eq!(offsets, [0, 1000, 2000, 3000, 4000, 5000, 6000, 7000]);

    let file = dir.path().join("marks.json");
    fs::write(&file, "{\"marks\": [").unwrap();
    assert!(append_mark(dir.path(), 9).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "{\"marks\": [");
}

/// Intent: the DOCX groups turns under headings and keeps the wording.
#[test]
fn the_word_document_has_headings_and_unchanged_wording() {
    let segments = parse_whisper_json(&fs::read(fixture("jfk.whisper-cli.json")).unwrap()).unwrap();
    let chunk = talaris_core::manifest::plan_chunks(11_000)[0];
    let mut review = Review {
        words: talaris_core::transcript::merge_chunks(&[(chunk, segments)]).words,
        highlights: Vec::new(),
    };
    let dir = tempfile::tempdir().unwrap();
    let mut manifest = Manifest::create(dir.path(), "Interview 04").unwrap();

    let paragraphs = |review: &Review, manifest: &Manifest| {
        let bytes = export::render(ExportFormat::Docx, review, manifest).unwrap();
        docx_paragraphs(&bytes)
    };
    assert_eq!(
        paragraphs(&review, &manifest),
        [
            ("Heading1".into(), "Interview 04".into()),
            (
                String::new(),
                "[0:00] And so, my fellow Americans, ask not what your country can do for you,"
                    .into()
            ),
            (
                String::new(),
                "[0:08] ask what you can do for your country.".into()
            ),
        ]
    );

    manifest.participant_codes.insert("1".into(), "P03".into());
    let last = review.words.len() - 1;
    review.assign_speaker(0, last, Some("1")).unwrap();
    let labelled = paragraphs(&review, &manifest);
    assert_eq!(labelled[1], ("Heading2".into(), "[0:00] P03".into()));
    assert_eq!(labelled[2].1, join(&review.words));
}

/// Style and text of each paragraph, read from the packed document.
fn docx_paragraphs(bytes: &[u8]) -> Vec<(String, String)> {
    let docx = docx_rs::read_docx(bytes).unwrap();
    docx.document
        .children
        .iter()
        .filter_map(|child| match child {
            docx_rs::DocumentChild::Paragraph(p) => Some((
                p.property
                    .style
                    .as_ref()
                    .map(|s| s.val.clone())
                    .unwrap_or_default(),
                p.raw_text(),
            )),
            _ => None,
        })
        .collect()
}
