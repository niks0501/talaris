//! Intent for every test here, from the approved encryption plan: a student's
//! interviews, settings and My words are unreadable on disk, stay usable in
//! Talaris, survive a crash or a half-finished upgrade, and are never
//! overwritten when they cannot be opened.

#![cfg(windows)]

use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};

use talaris_core::audio::{
    VoiceNoteSender, WAV_SPEC, import_audio, join_voice_notes, read_samples, wav_len, write_wav,
};
use talaris_core::engine::{Control, Mode, Segment, TimedWord, TranscriptionEngine};
use talaris_core::fsutil::{copy_dir_no_links, read_json, write_json};
use talaris_core::job::{Outcome, transcribe_job};
use talaris_core::manifest::Manifest;
use talaris_core::marks::{append_mark, load_marks};
use talaris_core::migrate::{Report, migrate_with, sweep};
use talaris_core::recording::{
    RecordingSession, audio_path, new_audio_path, recover_job, recover_unfinished,
};
use talaris_core::study_cues::{self, CueKind};
use talaris_core::transcript::{RAW_FILE, Review, Transcript, Word};
use talaris_core::{Error, vault};

const NAME: &str = "Ana Dimaculangan";
/// A frame of one second on disk: length, sound and tag.
const FRAME: u64 = 4 + 32_000 + 16;
const HEADER: u64 = 64;

/// Sound no two seconds of which are alike.
fn migrate(root: &Path) -> Report {
    migrate_with(root, &mut |_| {})
}

fn sound(seconds_times_ten: usize) -> Vec<i16> {
    (0..seconds_times_ten * 1_600)
        .map(|i| (i % 30_011) as i16 - 15_000)
        .collect()
}

fn opened() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    assert_eq!(vault::open(&root).unwrap(), vault::Status::Ready);
    fs::create_dir_all(root.join("jobs")).unwrap();
    (tmp, root)
}

/// A job with marks, a transcript naming a participant, and `samples` of sound.
fn job(root: &Path, id: &str, samples: &[i16]) -> PathBuf {
    let dir = root.join("jobs").join(id);
    fs::create_dir_all(&dir).unwrap();
    Manifest::create(&dir, id).unwrap();
    let source = tempfile::tempdir().unwrap();
    write_wav(&source.path().join("in.wav"), samples).unwrap();
    import_audio(&source.path().join("in.wav"), &new_audio_path(&dir)).unwrap();
    write_json(&dir.join(RAW_FILE), &transcript()).unwrap();
    append_mark(&dir, 1_000).unwrap();
    dir
}

fn transcript() -> Transcript {
    Transcript {
        words: NAME
            .split(' ')
            .zip([0, 500])
            .map(|(text, start_ms)| Word {
                text: text.into(),
                start_ms,
                end_ms: start_ms + 400,
                segment: 0,
                speaker: Some("Participant 1".into()),
                p: Some(0.9),
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect(),
    }
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files_under(&path));
        } else {
            found.push(path);
        }
    }
    found
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn bytes_of(samples: &[i16]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

/// No file below `root` holds the name or a stretch of the sound in the clear.
fn assert_nothing_readable(root: &Path, samples: &[i16]) {
    let sound = bytes_of(&samples[..400]);
    for path in files_under(root) {
        let bytes = fs::read(&path).unwrap_or_default();
        assert!(!contains(&bytes, b"Dimaculangan"), "{}", path.display());
        assert!(!contains(&bytes, &sound), "{}", path.display());
    }
}

fn flip(path: &Path, at: u64) {
    let mut bytes = fs::read(path).unwrap();
    bytes[at as usize] ^= 1;
    fs::write(path, bytes).unwrap();
}

/// What a Windows reset does: the sign-in can no longer open the vault key.
fn reset_windows(root: &Path) {
    let path = root.join(vault::VAULT_FILE);
    let mut file: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let blob = file["dpapi_vmk"].as_str().unwrap();
    let last = if blob.ends_with('0') { "1" } else { "0" };
    file["dpapi_vmk"] = format!("{}{last}", &blob[..blob.len() - 1]).into();
    fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
}

#[test]
fn a_saved_interview_is_unreadable_on_disk_and_reads_back_in_talaris() {
    let (_tmp, root) = opened();
    let samples = sound(35);
    write_json(
        &root.join("settings.json"),
        &serde_json::json!({ "my_words": [NAME] }),
    )
    .unwrap();
    let dir = job(&root, "INT-1", &samples);

    assert_nothing_readable(&root, &samples);
    assert!(!dir.join("audio.wav").exists());
    let audio = audio_path(&dir);
    assert_eq!(wav_len(&audio).unwrap(), samples.len() as u64);
    assert_eq!(
        read_samples(&audio, 15_000, 49_000).unwrap(),
        samples[15_000..49_000]
    );
    assert_eq!(
        read_json::<Transcript>(&dir.join(RAW_FILE)).unwrap(),
        transcript()
    );
    let settings: serde_json::Value = read_json(&root.join("settings.json")).unwrap();
    assert_eq!(settings["my_words"][0], NAME);
    assert_eq!(load_marks(&dir).unwrap()[0].offset_ms, 1_000);
}

#[test]
fn a_changed_or_swapped_file_is_refused() {
    let (_tmp, root) = opened();
    let samples = sound(35);
    let dir = job(&root, "INT-1", &samples);
    let audio = audio_path(&dir);

    flip(&audio, HEADER + FRAME + 100);
    assert!(read_samples(&audio, 16_000, 32_000).is_err());
    assert_eq!(
        read_samples(&audio, 32_000, 48_000).unwrap(),
        samples[32_000..48_000]
    );

    fs::copy(dir.join(RAW_FILE), dir.join("transcript.json")).unwrap();
    assert!(read_json::<Transcript>(&dir.join("transcript.json")).is_err());

    let raw = dir.join(RAW_FILE);
    flip(&raw, fs::metadata(&raw).unwrap().len() - 1);
    assert!(read_json::<Transcript>(&raw).is_err());
}

/// A recording of 3.5 seconds whose process died: only whole seconds are saved.
fn interrupted(root: &Path, id: &str) -> (PathBuf, Vec<i16>) {
    let dir = root.join("jobs").join(id);
    let samples = sound(35);
    let mut session = RecordingSession::create(&dir, 16_000).unwrap();
    let floats: Vec<f32> = samples
        .iter()
        .map(|&s| f32::from(s) / f32::from(i16::MAX))
        .collect();
    session.feed(&floats).unwrap();
    drop(session);
    (dir, samples)
}

#[test]
fn an_interrupted_recording_keeps_every_whole_second() {
    let (_tmp, root) = opened();
    let resize = |path: &Path, len: u64| {
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_len(len).unwrap();
    };
    let cases = [
        ("whole", HEADER + 3 * FRAME, 3),
        ("mid-third", HEADER + 2 * FRAME + 5_001, 2),
        ("junk-after", HEADER + 3 * FRAME + 1_000, 3),
        ("odd-junk", HEADER + 3 * FRAME + 3, 3),
        ("nothing", 0, 0),
    ];
    for (id, left, seconds) in cases {
        let (dir, samples) = interrupted(&root, id);
        let audio = audio_path(&dir);
        resize(&audio, left);

        assert_eq!(recover_job(&dir).unwrap(), Some(seconds * 1_000), "{id}");

        let kept = seconds as usize * 16_000;
        assert_eq!(
            read_samples(&audio, 0, u64::MAX).unwrap(),
            samples[..kept],
            "{id}"
        );
    }

    let (dir, _) = interrupted(&root, "damaged-twice");
    let audio = audio_path(&dir);
    flip(&audio, HEADER + FRAME + 100);
    flip(&audio, HEADER + 2 * FRAME + 100);
    let before = fs::read(&audio).unwrap();
    assert!(recover_job(&dir).is_err());
    assert_eq!(fs::read(&audio).unwrap(), before);
}

/// Answers each chunk with one word, and notes what it was handed and whether
/// any plain sound was on disk while it worked.
struct Listener<'a> {
    root: &'a Path,
    heard: RefCell<Vec<usize>>,
    plain_sound_on_disk: RefCell<bool>,
}

impl<'a> Listener<'a> {
    fn new(root: &'a Path) -> Self {
        Self {
            root,
            heard: RefCell::default(),
            plain_sound_on_disk: RefCell::default(),
        }
    }
}

impl TranscriptionEngine for Listener<'_> {
    fn model(&self) -> String {
        "fake".into()
    }

    fn language(&self) -> String {
        "tl".into()
    }

    fn transcribe(
        &self,
        chunk_wav: &[u8],
        _: &Control,
    ) -> talaris_core::Result<Option<Vec<Segment>>> {
        let reader = hound::WavReader::new(chunk_wav).unwrap();
        assert_eq!(reader.spec(), WAV_SPEC);
        self.heard.borrow_mut().push(reader.duration() as usize);
        if files_under(self.root)
            .iter()
            .any(|p| fs::read(p).is_ok_and(|b| b.starts_with(b"RIFF")))
        {
            *self.plain_sound_on_disk.borrow_mut() = true;
        }
        Ok(Some(vec![Segment {
            words: vec![TimedWord {
                text: "Dimaculangan".into(),
                start_ms: 0,
                end_ms: 300,
                p: None,
            }],
        }]))
    }
}

fn transcribe(dir: &Path, listener: &Listener) -> Outcome {
    transcribe_job(dir, listener, &Control::new(Mode::Fast), |_, _| {}).unwrap()
}

#[test]
fn transcription_hands_over_the_sound_without_writing_it_out() {
    let (_tmp, root) = opened();
    let samples = sound(35);
    let dir = job(&root, "INT-1", &samples);
    fs::remove_file(dir.join(RAW_FILE)).unwrap();
    let listener = Listener::new(&root);

    assert!(matches!(transcribe(&dir, &listener), Outcome::Completed(_)));

    assert_eq!(*listener.heard.borrow(), [samples.len()]);
    assert!(!*listener.plain_sound_on_disk.borrow());
    assert!(!dir.join("chunks").exists());
    assert_nothing_readable(&root, &samples);
}

#[test]
fn joined_voice_notes_leave_only_the_sealed_recording() {
    let (_tmp, root) = opened();
    let notes = tempfile::tempdir().unwrap();
    let samples = sound(20);
    let inputs: Vec<_> = [&samples[..16_000], &samples[16_000..]]
        .iter()
        .enumerate()
        .map(|(i, part)| {
            let path = notes.path().join(format!("{i}.wav"));
            write_wav(&path, part).unwrap();
            (path, VoiceNoteSender::Participant)
        })
        .collect();
    let dir = root.join("jobs").join("INT-1");
    fs::create_dir_all(&dir).unwrap();
    Manifest::create(&dir, "INT-1").unwrap();

    let entries = join_voice_notes(&inputs, &new_audio_path(&dir)).unwrap();

    assert_eq!(entries[1].start_ms, 1_500);
    let mut names: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    names.sort();
    assert_eq!(names, ["audio.enc", "interview.key", "run_manifest.json"]);
    assert_eq!(
        read_samples(&audio_path(&dir), 24_000, 40_000).unwrap(),
        samples[16_000..]
    );
}

/// What an earlier version saved: everything plain, transcribed, with a
/// passage replayed and added to the study cues.
fn earlier_version(root: &Path, samples: &[i16]) -> PathBuf {
    fs::create_dir_all(root.join("jobs")).unwrap();
    fs::write(
        root.join("settings.json"),
        format!("{{\"my_words\":[\"{NAME}\"]}}"),
    )
    .unwrap();
    let dir = job(root, "INT-OLD", samples);
    fs::remove_file(dir.join(RAW_FILE)).unwrap();
    assert!(matches!(
        transcribe(&dir, &Listener::new(root)),
        Outcome::Completed(_)
    ));
    let mut review = Review::load(&dir).unwrap();
    review.words[0].speaker = Some("Participant 1".into());
    review.mark_heard(0, 0).unwrap();
    let index = review.add_highlight(0, 0).unwrap();
    review.set_checked(index, true).unwrap();
    let id = review.highlights[index].id.clone();
    review.save(&dir).unwrap();
    let heard = study_cues::listening(&dir, &review, 0, 0).unwrap();
    study_cues::note_replay(&dir, heard).unwrap();
    study_cues::include(&dir, &id, CueKind::Revisit).unwrap();
    assert!(dir.join("audio.wav").is_file());
    dir
}

#[test]
fn an_earlier_version_is_sealed_and_still_works_as_it_did() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let samples = sound(35);
    let dir = earlier_version(root, &samples);
    let cues = study_cues::read(&dir, &[], &[]).unwrap();
    assert!(cues.cues[0].current);
    let changed = fs::metadata(&dir).unwrap().modified().unwrap();

    vault::open(root).unwrap();
    let report = migrate(root);

    assert_eq!(report.errors, []);
    assert!(!dir.join("audio.wav").exists());
    assert_nothing_readable(root, &samples);
    assert_eq!(fs::metadata(&dir).unwrap().modified().unwrap(), changed);
    assert_eq!(
        read_samples(&audio_path(&dir), 0, u64::MAX).unwrap(),
        samples
    );
    assert!(matches!(
        transcribe(&dir, &Listener::new(root)),
        Outcome::Completed(_)
    ));
    assert_eq!(study_cues::read(&dir, &[], &[]).unwrap(), cues);
}

#[test]
fn a_half_finished_upgrade_is_finished_and_never_loses_a_recording() {
    let (_tmp, root) = opened();
    let samples = sound(35);

    let both = job(&root, "INT-BOTH", &samples);
    write_wav(&both.join("audio.wav"), &samples).unwrap();
    let differ = job(&root, "INT-DIFFER", &samples);
    write_wav(&differ.join("audio.wav"), &sound(20)).unwrap();
    let half = job(&root, "INT-HALF", &samples);
    fs::write(half.join("transcript.json"), b"{\"words\":[]}").unwrap();
    let left = [
        half.join(".audio.wav.scrub"),
        half.join(".transcript.json1234.partial"),
        half.join("second_listen_tmp").join("win-0.wav"),
        half.join("chunks").join("chunk.wav"),
        root.join("tmp").join("run").join("chunk.wav"),
        root.join("jobs").join(".importing-9").join("audio.wav"),
    ];
    for path in &left {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_wav(path, &samples).unwrap();
    }

    sweep(&root);
    let report = migrate(&root);

    for path in &left {
        assert!(!path.exists(), "{}", path.display());
    }
    assert!(!both.join("audio.wav").exists());
    assert_eq!(
        report.errors.iter().map(|e| &*e.0).collect::<Vec<_>>(),
        ["INT-DIFFER"]
    );
    assert_eq!(wav_len(&differ.join("audio.wav")).unwrap(), 32_000);
    assert_eq!(wav_len(&differ.join("audio.enc")).unwrap(), 56_000);
    assert!(
        fs::read(half.join("transcript.json"))
            .unwrap()
            .starts_with(b"TALAENC\x01")
    );
}

#[test]
fn a_copy_taken_out_is_plain_and_is_sealed_again_when_copied_back() {
    let (_tmp, root) = opened();
    let samples = sound(35);
    let dir = job(&root, "INT-1", &samples);
    fs::copy(dir.join(RAW_FILE), dir.join(".transcript.json12.partial")).unwrap();
    let outside = tempfile::tempdir().unwrap();
    let copy = outside.path().join("INT-1");

    copy_dir_no_links(&dir, &copy).unwrap();

    assert!(!copy.join(vault::JOB_KEY_FILE).exists());
    assert!(!copy.join("audio.enc").exists());
    assert!(!copy.join(".transcript.json12.partial").exists());
    let mut reader = hound::WavReader::open(copy.join("audio.wav")).unwrap();
    let copied: Vec<i16> = reader.samples().map(Result::unwrap).collect();
    assert_eq!(copied, samples);
    let plain: Transcript =
        serde_json::from_slice(&fs::read(copy.join(RAW_FILE)).unwrap()).unwrap();
    assert_eq!(plain, transcript());

    let back = root.join("jobs").join("INT-BACK");
    copy_dir_no_links(&copy, &back).unwrap();
    assert_eq!(migrate(&root).errors, []);
    assert!(!back.join("audio.wav").exists());
    assert_nothing_readable(&root, &samples);
}

#[test]
fn after_a_windows_reset_nothing_is_overwritten_until_the_recovery_key_opens_it() {
    let (_tmp, root) = opened();
    let samples = sound(35);
    let settings = root.join("settings.json");
    write_json(&settings, &serde_json::json!({ "my_words": [NAME] })).unwrap();
    let dir = job(&root, "INT-1", &samples);
    let code = vault::create_recovery_key(&root).unwrap();
    assert_eq!(code.len(), 42);
    drop(RecordingSession::create(&root.join("jobs").join("INT-2"), 16_000).unwrap());

    let outside = tempfile::tempdir().unwrap();
    write_wav(&outside.path().join("in.wav"), &samples).unwrap();
    let plain = root.join("jobs").join("INT-PLAIN");
    fs::create_dir_all(&plain).unwrap();

    reset_windows(&root);
    assert_eq!(vault::open(&root).unwrap(), vault::Status::Locked);
    let folders = || fs::read_dir(root.join("jobs")).unwrap().count();
    let before = folders();
    assert!(matches!(
        import_audio(&outside.path().join("in.wav"), &plain.join("audio.wav")),
        Err(Error::Locked)
    ));
    assert_eq!(folders(), before);
    assert!(!plain.join("audio.wav").exists());
    let kept: Vec<_> = files_under(&root)
        .into_iter()
        .map(|p| (fs::read(&p).unwrap_or_default(), p))
        .collect();

    let locked = |e: Error| matches!(e, Error::Locked);
    assert!(locked(
        write_json(&settings, &serde_json::json!({})).unwrap_err()
    ));
    assert!(locked(
        read_json::<Transcript>(&dir.join(RAW_FILE)).unwrap_err()
    ));
    assert!(locked(wav_len(&audio_path(&dir)).unwrap_err()));
    assert!(locked(append_mark(&dir, 2_000).unwrap_err()));
    assert!(locked(
        RecordingSession::create(&root.join("jobs").join("INT-3"), 16_000)
            .map(drop)
            .unwrap_err()
    ));
    let recovered = recover_unfinished(&root.join("jobs")).unwrap();
    assert!(recovered.iter().all(|r| r.duration_ms.is_err()));
    sweep(&root);
    assert_eq!(migrate(&root).sealed, 0);
    for (bytes, path) in &kept {
        assert_eq!(
            &fs::read(path).unwrap_or_default(),
            bytes,
            "{}",
            path.display()
        );
    }

    let other = opened();
    let not_ours = vault::create_recovery_key(&other.1).unwrap();
    assert!(vault::unlock_with_recovery(&root, &not_ours).is_err());
    let typo = format!(
        "{}{}",
        &code[..41],
        if code.ends_with('7') { "8" } else { "7" }
    );
    assert!(vault::unlock_with_recovery(&root, &typo).is_err());

    vault::unlock_with_recovery(&root, &code.to_lowercase().replace('-', " ")).unwrap();

    assert_eq!(
        read_json::<Transcript>(&dir.join(RAW_FILE)).unwrap(),
        transcript()
    );
    assert_eq!(
        read_samples(&audio_path(&dir), 0, u64::MAX).unwrap(),
        samples
    );
    let read: serde_json::Value = read_json(&settings).unwrap();
    assert_eq!(read["my_words"][0], NAME);
    assert_eq!(vault::open(&root).unwrap(), vault::Status::Ready);
}

#[test]
fn a_single_interview_folder_opens_on_another_pc_with_the_recovery_key() {
    let (_old, old) = opened();
    let samples = sound(35);
    let dir = job(&old, "INT-1", &samples);
    let code = vault::create_recovery_key(&old).unwrap();
    let (_new, new) = opened();
    let moved = new.join("jobs").join("INT-1");
    fs::create_dir_all(&moved).unwrap();
    for path in files_under(&dir) {
        fs::copy(&path, moved.join(path.file_name().unwrap())).unwrap();
    }
    reset_windows(&old);
    vault::open(&old).unwrap();
    assert!(read_json::<Transcript>(&moved.join(RAW_FILE)).is_err());

    vault::unlock_with_recovery(&new, &code).unwrap();

    assert_eq!(
        read_samples(&audio_path(&moved), 0, u64::MAX).unwrap(),
        samples
    );
    assert_eq!(
        read_json::<Transcript>(&moved.join(RAW_FILE)).unwrap(),
        transcript()
    );
}

#[test]
fn another_pcs_recovery_key_does_not_take_over_a_locked_vault() {
    let (_tmp, root) = opened();
    job(&root, "INT-OURS", &sound(10));
    let (_other, other) = opened();
    let theirs = job(&other, "INT-THEIRS", &sound(10));
    let code = vault::create_recovery_key(&other).unwrap();
    let pasted = root.join("jobs").join("INT-THEIRS");
    fs::create_dir_all(&pasted).unwrap();
    for path in files_under(&theirs) {
        fs::copy(&path, pasted.join(path.file_name().unwrap())).unwrap();
    }
    reset_windows(&root);
    vault::open(&root).unwrap();
    let ours = fs::read(root.join(vault::VAULT_FILE)).unwrap();

    assert!(vault::unlock_with_recovery(&root, &code).is_err());

    assert_eq!(fs::read(root.join(vault::VAULT_FILE)).unwrap(), ours);
}

#[test]
fn starting_up_touches_nothing_behind_a_folder_link() {
    let (_tmp, root) = opened();
    let dir = job(&root, "INT-1", &sound(10));
    let outside = tempfile::tempdir().unwrap();
    let theirs = [".draft.partial", "cues.json"].map(|name| outside.path().join(name));
    for path in &theirs {
        fs::write(path, b"{\"mine\":true}").unwrap();
    }
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(dir.join("study"))
        .arg(outside.path())
        .output()
        .unwrap();
    assert!(made.status.success());

    sweep(&root);
    migrate(&root);

    for path in &theirs {
        assert_eq!(
            fs::read(path).unwrap(),
            b"{\"mine\":true}",
            "{}",
            path.display()
        );
    }
}

#[test]
fn a_lost_vault_key_is_not_replaced_over_sealed_interviews() {
    let (_tmp, root) = opened();
    job(&root, "INT-1", &sound(10));
    fs::remove_file(root.join(vault::VAULT_FILE)).unwrap();

    assert_eq!(vault::open(&root).unwrap(), vault::Status::Locked);
    assert!(!root.join(vault::VAULT_FILE).exists());
}

#[test]
fn the_recovery_key_can_be_shown_again_until_a_new_one_replaces_it() {
    let (_tmp, root) = opened();
    job(&root, "INT-1", &sound(10));
    assert!(vault::recovery_code(&root).unwrap().is_none());

    let first = vault::create_recovery_key(&root).unwrap();
    assert_eq!(*vault::recovery_code(&root).unwrap().unwrap(), *first);
    let second = vault::create_recovery_key(&root).unwrap();
    assert_eq!(*vault::recovery_code(&root).unwrap().unwrap(), *second);

    reset_windows(&root);
    vault::open(&root).unwrap();
    assert!(vault::recovery_code(&root).is_err());
    vault::unlock_with_recovery(&root, &second).unwrap();
    assert_eq!(*vault::recovery_code(&root).unwrap().unwrap(), *second);
}

#[test]
fn starting_fresh_keeps_locked_interviews_until_the_recovery_key_brings_them_back() {
    let (_tmp, root) = opened();
    let samples = sound(35);
    let settings = root.join("settings.json");
    write_json(&settings, &serde_json::json!({ "my_words": [NAME] })).unwrap();
    let dir = job(&root, "INT-1", &samples);
    let code = vault::create_recovery_key(&root).unwrap();
    reset_windows(&root);
    assert_eq!(vault::open(&root).unwrap(), vault::Status::Locked);
    assert!(vault::recovery_possible(&root));
    let locked: Vec<_> = [
        settings.clone(),
        root.join(vault::VAULT_FILE),
        dir.join(RAW_FILE),
    ]
    .iter()
    .map(|path| fs::read(path).unwrap())
    .collect();

    let aside = vault::set_aside(&root, "2026-12-26").unwrap();

    let kept: Vec<_> = [
        aside.join("settings.json"),
        aside.join(vault::VAULT_FILE),
        aside.join("jobs").join("INT-1").join(RAW_FILE),
    ]
    .iter()
    .map(|path| fs::read(path).unwrap())
    .collect();
    assert_eq!(kept, locked);
    assert!(!dir.exists());
    assert!(!settings.exists());
    assert_eq!(vault::set_aside_jobs(&root).len(), 1);
    assert!(vault::recovery_possible(&aside));

    let (_other, other) = opened();
    let not_ours = vault::create_recovery_key(&other).unwrap();
    assert_eq!(vault::bring_back(&root, &not_ours).unwrap(), 0);
    assert!(!dir.exists());

    assert_eq!(vault::bring_back(&root, &code).unwrap(), 1);
    assert_eq!(vault::locked_jobs(&root), std::slice::from_ref(&dir));
    vault::unlock_with_recovery(&root, &code).unwrap();

    assert!(vault::locked_jobs(&root).is_empty());
    assert!(vault::set_aside_jobs(&root).is_empty());
    assert_eq!(
        read_json::<Transcript>(&dir.join(RAW_FILE)).unwrap(),
        transcript()
    );
    assert_eq!(
        read_samples(&audio_path(&dir), 0, u64::MAX).unwrap(),
        samples
    );
}

#[test]
fn only_a_locked_vault_can_be_set_aside() {
    let (_tmp, root) = opened();
    let dir = job(&root, "INT-1", &sound(10));

    assert!(vault::set_aside(&root, "2026-12-26").is_err());

    assert!(dir.join(RAW_FILE).exists());
    assert!(root.join(vault::VAULT_FILE).exists());
}

#[test]
fn an_upgrade_says_how_far_it_has_come_by_the_size_of_each_recording() {
    let (_tmp, root) = opened();
    for (id, tenths) in [("INT-1", 10), ("INT-2", 30)] {
        let dir = root.join("jobs").join(id);
        fs::create_dir_all(&dir).unwrap();
        Manifest::create(&dir, id).unwrap();
        write_wav(&dir.join("audio.wav"), &sound(tenths)).unwrap();
    }
    let mut told = Vec::new();

    migrate_with(&root, &mut |p| told.push((p.done, p.total, p.percent)));

    assert_eq!(told.len(), 3);
    assert_eq!(told[0], (0, 2, 0));
    assert_eq!(told[2], (2, 2, 100));
    assert!(matches!(told[1], (1, 2, 24 | 25 | 75)), "{:?}", told[1]);

    let mut again = 0;
    migrate_with(&root, &mut |_| again += 1);
    assert_eq!(again, 0);
}

#[test]
fn an_upgrade_never_makes_a_second_key_for_sealed_files() {
    let (_tmp, root) = opened();
    let dir = job(&root, "INT-1", &sound(10));
    fs::remove_file(dir.join(vault::JOB_KEY_FILE)).unwrap();
    fs::write(dir.join("transcript.json"), b"{\"words\":[]}").unwrap();

    let report = migrate(&root);

    assert_eq!(
        report.errors.iter().map(|e| &*e.0).collect::<Vec<_>>(),
        ["INT-1"]
    );
    assert!(!dir.join(vault::JOB_KEY_FILE).exists());
    assert_eq!(
        fs::read(dir.join("transcript.json")).unwrap(),
        b"{\"words\":[]}"
    );
}

#[test]
fn a_sealed_file_is_not_written_over_in_the_clear() {
    let (_tmp, root) = opened();
    let dir = job(&root, "INT-1", &sound(10));
    let elsewhere = tempfile::tempdir().unwrap();
    let stray = elsewhere.path().join("marks.json");
    fs::copy(dir.join("marks.json"), &stray).unwrap();
    let before = fs::read(&stray).unwrap();

    assert!(matches!(
        write_json(&stray, &transcript()),
        Err(Error::Locked)
    ));
    assert_eq!(fs::read(&stray).unwrap(), before);
}
