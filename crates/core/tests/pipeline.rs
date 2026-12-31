//! The job pipeline with a stand-in recognizer: no model, process or network.

use std::cell::RefCell;
use std::fs;
use std::path::Path;

use talaris_core::ask;
use talaris_core::audio::{
    Resampler16k, VOICE_NOTE_GAP_MS, VoiceNoteSender, import_audio, join_voice_notes,
    load_voice_notes, samples_to_ms, save_voice_notes, wav_len, write_wav,
};
use talaris_core::engine::{
    Control, Mode, Segment, Stop, TimedWord, TranscriptionEngine, parse_whisper_json,
};
use talaris_core::export::{self, ExportFormat};
use talaris_core::fsutil::{synced_folder_reason, write_atomic};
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

/// Answers each chunk with one word naming the call, five seconds into the chunk.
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
        _: &[u8],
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
                p: None,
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
    // Left unchecked, so checked highlights must not carry it.
    review.add_highlight(1, 1).unwrap();
    assert!(export::coded_quote(&review, &manifest, index).is_err());
    review
        .mark_heard(
            review.highlights[index].first,
            review.highlights[index].last,
        )
        .unwrap();
    review.set_checked(index, true).unwrap();
    review.save(dir.path()).unwrap();

    assert_eq!(
        export::coded_quote(&review, &manifest, index).unwrap(),
        "“call1” — P03 · 0:05–0:05 · Interview 04"
    );
    let request = ask::ShareRequest {
        question: ask::Question::Test,
        own_question: String::new(),
        scope: ask::Scope::Locked,
        picked: Vec::new(),
        hidden: vec!["CALL1".to_string()],
    };
    let shared = Review::load_hiding(dir.path(), &[]).unwrap();
    let share = ask::build_share(&shared, &manifest, &request).unwrap();
    assert!(
        share.text.ends_with("\n\nP03 0:05  [redacted]"),
        "{}",
        share.text
    );

    let out = tempfile::tempdir().unwrap();
    for format in ExportFormat::ALL {
        let dest = out.path().join(format!("export.{}", format.extension()));
        export::save(dir.path(), format, &dest, &[]).unwrap();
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
    let highlights = out.path().join("highlights.md");
    export::save_highlights(dir.path(), &highlights, &[]).unwrap();
    assert_eq!(
        fs::read_to_string(&highlights).unwrap(),
        "# Checked highlights: Interview 04\n\n> call1\n>\n> — P03 · 0:05–0:05 · Interview 04\n"
    );
    assert_eq!(fs::read(dir.path().join(RAW_FILE)).unwrap(), raw);
}

#[test]
fn markdown_is_not_written_into_a_sync_folder() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    let out = tempfile::tempdir().unwrap();
    let synced = out.path().join("OneDrive - Uni").join("notes");
    fs::create_dir_all(&synced).unwrap();
    let dest = synced.join("notes.md");
    assert!(export::save(dir.path(), ExportFormat::Markdown, &dest, &[]).is_err());
    assert!(export::save_highlights(dir.path(), &dest, &[]).is_err());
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
    assert_eq!(
        *recovered[0].duration_ms.as_ref().unwrap(),
        on_disk as u64 / 16
    );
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

#[test]
fn an_opus_voice_note_and_aac_mp4_import_at_expected_length() {
    let out = tempfile::tempdir().unwrap();
    let opus_dest = out.path().join("opus.wav");
    let opus_samples = import_audio(&fixture("jfk-opus.ogg"), &opus_dest).unwrap();
    assert_eq!(wav_len(&opus_dest).unwrap(), opus_samples);
    assert!(
        opus_samples.abs_diff(176_000) < 2_000,
        "opus: {opus_samples}"
    );

    let mp4_src = out.path().join("voice.mp4");
    fs::copy(fixture("jfk.m4a"), &mp4_src).unwrap();
    let mp4_dest = out.path().join("mp4.wav");
    let mp4_samples = import_audio(&mp4_src, &mp4_dest).unwrap();
    assert_eq!(wav_len(&mp4_dest).unwrap(), mp4_samples);
    assert!(mp4_samples.abs_diff(176_000) < 2_000, "mp4: {mp4_samples}");
}

#[test]
fn wrong_extension_still_imports_by_content() {
    let out = tempfile::tempdir().unwrap();
    let disguised_opus = out.path().join("PTT-20261220-WA0001.mp3");
    fs::copy(fixture("jfk-opus.ogg"), &disguised_opus).unwrap();
    let dest = out.path().join("out.wav");
    let samples = import_audio(&disguised_opus, &dest).unwrap();
    assert!(samples.abs_diff(176_000) < 2_000, "{samples}");
}

#[test]
fn joining_voice_notes_adds_gap_and_persists_senders_without_touching_sources() {
    let out = tempfile::tempdir().unwrap();
    let a = out.path().join("PTT-20261220-WA0004.opus");
    let b = out.path().join("PTT-20261220-WA0005.m4a");
    fs::copy(fixture("jfk-opus.ogg"), &a).unwrap();
    fs::copy(fixture("jfk.m4a"), &b).unwrap();
    let a_bytes = fs::read(&a).unwrap();
    let b_bytes = fs::read(&b).unwrap();

    let joined_wav = out.path().join("joined.wav");
    let entries = join_voice_notes(
        &[
            (a.clone(), VoiceNoteSender::Participant),
            (b.clone(), VoiceNoteSender::Me),
        ],
        &joined_wav,
    )
    .unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].file_name, "PTT-20261220-WA0004.opus");
    assert_eq!(entries[0].start_ms, 0);
    assert_eq!(entries[0].sender, VoiceNoteSender::Participant);
    assert_eq!(entries[1].file_name, "PTT-20261220-WA0005.m4a");
    assert_eq!(
        entries[1].start_ms,
        entries[0].duration_ms + VOICE_NOTE_GAP_MS
    );
    assert_eq!(entries[1].sender, VoiceNoteSender::Me);

    let total_ms = samples_to_ms(wav_len(&joined_wav).unwrap());
    let expected_ms = entries[0].duration_ms + VOICE_NOTE_GAP_MS + entries[1].duration_ms;
    assert!(
        total_ms.abs_diff(expected_ms) <= 2,
        "{total_ms} vs {expected_ms}"
    );

    save_voice_notes(out.path(), &entries).unwrap();
    let reloaded = load_voice_notes(out.path()).unwrap();
    assert_eq!(reloaded.gap_ms, VOICE_NOTE_GAP_MS);
    assert_eq!(reloaded.notes, entries);

    // Original files are never changed.
    assert_eq!(fs::read(&a).unwrap(), a_bytes);
    assert_eq!(fs::read(&b).unwrap(), b_bytes);
}

#[test]
fn an_unsupported_file_leaves_no_output() {
    let out = tempfile::tempdir().unwrap();
    let empty = out.path().join("empty.opus");
    fs::write(&empty, b"").unwrap();
    let err = import_audio(&empty, &out.path().join("x.wav")).unwrap_err();
    assert!(err.to_string().contains("empty file"), "{err}");
    assert!(import_audio(&fixture("jfk.whisper-cli.json"), &out.path().join("x.wav")).is_err());
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 1);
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
        fixes: Vec::new(),
        next_highlight_id: 1,
        last_word: None,
        ..Review::default()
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

#[test]
fn a_damaged_or_missing_recording_is_reported_and_left_alone() {
    let root = tempfile::tempdir().unwrap();
    let job = |name: &str| {
        let dir = root.path().join(name);
        let mut session = RecordingSession::create(&dir, 16_000).unwrap();
        session.feed(&vec![0.25; 32_000]).unwrap();
        dir
    };
    let (damaged, missing) = (job("damaged"), job("missing"));
    let mut bytes = fs::read(damaged.join(AUDIO_FILE)).unwrap();
    // The `data` marker.
    bytes[36] = b'x';
    fs::write(damaged.join(AUDIO_FILE), &bytes).unwrap();
    fs::remove_file(missing.join(AUDIO_FILE)).unwrap();
    // Shorter than a header: not a recording Talaris can have left with sound.
    let short = job("short");
    fs::write(short.join(AUDIO_FILE), b"RIFF\x00\x00").unwrap();
    // Nothing was written yet, so nothing can be lost.
    let empty = job("empty");
    fs::write(empty.join(AUDIO_FILE), b"").unwrap();

    let recovered = recover_unfinished(root.path()).unwrap();
    let mut failed: Vec<_> = recovered
        .iter()
        .filter(|r| r.duration_ms.is_err())
        .map(|r| r.dir.clone())
        .collect();
    failed.sort();
    assert_eq!(failed, [damaged.clone(), missing.clone(), short.clone()]);
    assert_eq!(fs::read(short.join(AUDIO_FILE)).unwrap(), b"RIFF\x00\x00");
    assert_eq!(wav_len(&empty.join(AUDIO_FILE)).unwrap(), 0);
    assert_eq!(fs::read(damaged.join(AUDIO_FILE)).unwrap(), bytes);
    assert!(!missing.join(AUDIO_FILE).exists());
}

/// Originals are immutable, and a job folder can be spelled in several ways.
#[test]
fn no_export_is_written_into_a_job_folder() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    let audio = fs::read(dir.path().join(AUDIO_FILE)).unwrap();
    let raw = fs::read(dir.path().join(RAW_FILE)).unwrap();
    fs::create_dir(dir.path().join("sub")).unwrap();
    for name in [
        "AUDIO.WAV",
        "raw_transcript.json.",
        "sub/../audio.wav",
        "sub/new.txt",
    ] {
        let dest = dir.path().join(name);
        assert!(export::save(dir.path(), ExportFormat::Txt, &dest, &[]).is_err());
        assert!(export::save_highlights(dir.path(), &dest, &[]).is_err());
    }
    assert_eq!(fs::read(dir.path().join(AUDIO_FILE)).unwrap(), audio);
    assert_eq!(fs::read(dir.path().join(RAW_FILE)).unwrap(), raw);
    assert!(!dir.path().join("sub/new.txt").exists());
}

#[test]
fn a_neighbouring_file_with_a_temporary_name_is_left_alone() {
    let out = tempfile::tempdir().unwrap();
    for name in ["notes.txt.tmp", "audio.wav.partial"] {
        fs::write(out.path().join(name), "mine").unwrap();
    }
    write_atomic(&out.path().join("notes.txt"), b"notes").unwrap();
    import_audio(&fixture("jfk.flac"), &out.path().join("audio.wav")).unwrap();
    for name in ["notes.txt.tmp", "audio.wav.partial"] {
        assert_eq!(fs::read_to_string(out.path().join(name)).unwrap(), "mine");
    }
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 4);
}

#[test]
fn files_already_in_the_chunk_folder_survive() {
    let with_files = |names: &[&str]| {
        let dir = job();
        let chunks = dir.path().join("chunks");
        fs::create_dir(&chunks).unwrap();
        for name in names {
            fs::write(chunks.join(name), "mine").unwrap();
        }
        (dir, chunks)
    };
    let kept = |chunks: &Path, names: &[&str]| {
        for name in names {
            assert_eq!(fs::read_to_string(chunks.join(name)).unwrap(), "mine");
        }
        assert_eq!(fs::read_dir(chunks).unwrap().count(), names.len());
    };
    let theirs = ["chunk-notes.json", "chunk-0007.json"];
    for stop in [None, Some((2, Stop::Cancel))] {
        let (dir, chunks) = with_files(&theirs);
        let mut engine = FakeEngine::new();
        engine.stop_during = stop;
        run(dir.path(), &engine);
        kept(&chunks, &theirs);
    }
    // Stopped while the audio is fingerprinted, before anything was made.
    let theirs = ["chunk.wav", "chunk-0000.json"];
    for stop in [Stop::Pause, Stop::Cancel] {
        let (dir, chunks) = with_files(&theirs);
        let control = Control::new(Mode::Quiet);
        control.request(stop);
        transcribe_job(dir.path(), &FakeEngine::new(), &control, |_, _| {}).unwrap();
        kept(&chunks, &theirs);
    }
}

/// Intent: a transcription checkpoint and a person's edit keep each other.
#[test]
fn simultaneous_manifest_changes_are_all_kept() {
    let dir = job();
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let dir = dir.path().to_path_buf();
            std::thread::spawn(move || {
                for j in 0..5 {
                    Manifest::update(&dir, |m| {
                        m.participant_codes.insert(format!("{i}-{j}"), "P01".into());
                    })
                    .unwrap();
                }
            })
        })
        .collect();
    threads.into_iter().for_each(|t| t.join().unwrap());
    assert_eq!(
        Manifest::load(dir.path()).unwrap().participant_codes.len(),
        40
    );
}

/// Intent: instant pause and cancel, also when no chunk is left to run and when
/// the request comes with the last progress report.
#[test]
fn a_stop_is_honored_before_anything_is_published() {
    let dir = job();
    let control = Control::new(Mode::Quiet);
    let outcome = transcribe_job(dir.path(), &FakeEngine::new(), &control, |done, total| {
        if done == total {
            control.request(Stop::Pause);
        }
    })
    .unwrap();
    assert!(matches!(outcome, Outcome::Paused));
    assert!(!dir.path().join(RAW_FILE).exists());

    // Both chunks are now finished and checkpointed.
    let control = Control::new(Mode::Quiet);
    let outcome = transcribe_job(dir.path(), &FakeEngine::new(), &control, |_, _| {
        control.request(Stop::Cancel);
    })
    .unwrap();
    assert!(matches!(outcome, Outcome::Cancelled));
    assert!(!dir.path().join(RAW_FILE).exists());
    assert_eq!(Manifest::load(dir.path()).unwrap().transcription, None);
}

/// Intent: outputs carry participant codes, never a speaker label that may be a
/// name, and unnamed speakers stay distinct.
#[test]
fn a_speaker_without_a_code_is_numbered_not_named() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    let mut review = Review::load(dir.path()).unwrap();
    review.assign_speaker(0, 0, Some("Maria")).unwrap();
    review.assign_speaker(1, 1, Some("Jo")).unwrap();
    let manifest = Manifest::load(dir.path()).unwrap();
    for format in ExportFormat::ALL {
        let bytes = export::render(format, &review, &manifest).unwrap();
        let text = if format == ExportFormat::Docx {
            docx_paragraphs(&bytes)
                .into_iter()
                .map(|(_, text)| text + "\n")
                .collect()
        } else {
            String::from_utf8(bytes).unwrap()
        };
        assert!(
            text.contains("Speaker 1") && text.contains("Speaker 2"),
            "{text}"
        );
        assert!(!text.contains("Maria") && !text.contains("Jo"), "{text}");
    }
}

/// Intent: a quote is never attributed to someone who may not have said it.
#[test]
fn an_unlabelled_passage_is_not_given_to_the_only_coded_speaker() {
    let dir = job();
    run(dir.path(), &FakeEngine::new());
    let mut manifest = Manifest::load(dir.path()).unwrap();
    manifest.participant_codes.insert("1".into(), "P03".into());
    let mut review = Review::load(dir.path()).unwrap();
    let index = review.add_highlight(1, 1).unwrap();
    review
        .mark_heard(
            review.highlights[index].first,
            review.highlights[index].last,
        )
        .unwrap();
    review.set_checked(index, true).unwrap();
    assert_eq!(
        export::coded_quote(&review, &manifest, index).unwrap(),
        "“call2” — P03 · 5:03–5:03 · Interview 04"
    );
    review.assign_speaker(0, 0, Some("1")).unwrap();
    assert!(export::coded_quote(&review, &manifest, index).is_err());
}

/// Intent: notes stay local. A server path is refused without being contacted,
/// and a folder that cannot be resolved is not taken to be local.
#[test]
fn a_network_or_unresolved_notes_folder_is_refused() {
    assert_eq!(
        synced_folder_reason(Path::new(r"\\server\share\notes")).unwrap(),
        "it is on a network share"
    );
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        synced_folder_reason(&dir.path().join("missing")).unwrap(),
        "its location could not be resolved"
    );
}
