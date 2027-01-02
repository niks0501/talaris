use super::*;
use talaris_core::audio::{
    VOICE_NOTE_GAP_MS, VOICE_NOTES_FILE, load_voice_notes, ms_to_samples, read_samples, write_wav,
};
use talaris_core::recording::SEALED_AUDIO_FILE;

fn make_sealed_job(j_root: &Path, job_id: &str, name: &str, samples: usize) -> (PathBuf, PathBuf) {
    let dir = j_root.join(job_id);
    fs::create_dir(&dir).unwrap();
    Manifest::create(&dir, &format!("INT-{job_id}")).unwrap();
    Manifest::update(&dir, |m| m.display_name = Some(name.into())).unwrap();
    let wav = j_root.join(format!("{job_id}-tmp.wav"));
    let data: Vec<i16> = (0..samples)
        .map(|i| if i % 16 < 8 { 2_500 } else { -2_500 })
        .collect();
    write_wav(&wav, &data).unwrap();
    let enc = dir.join(SEALED_AUDIO_FILE);
    import_audio(&wav, &enc).unwrap();
    fs::remove_file(&wav).unwrap();
    (dir, enc)
}

/// Intent: combining refuses fewer than 2 IDs, duplicate IDs, missing audio, and unfinished recordings.
#[test]
fn prepare_combine_sources_refuses_invalid_and_unfinished_jobs() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let j_root = ensure_safe_jobs_root(&state.app_root).unwrap();
    make_sealed_job(&j_root, "job-1", "Clip 1", 8_000);
    make_sealed_job(&j_root, "job-2", "Clip 2", 8_000);

    let no_audio_dir = j_root.join("job-no-audio");
    fs::create_dir(&no_audio_dir).unwrap();
    Manifest::create(&no_audio_dir, "INT-no-audio").unwrap();

    let rec_dir = j_root.join("job-recording");
    fs::create_dir(&rec_dir).unwrap();
    Manifest::create(&rec_dir, "INT-rec").unwrap();
    write_json(
        &rec_dir.join(STATE_FILE),
        &RecordingState {
            status: RecordingStatus::Recording,
            duration_ms: 1_000,
            started_unix_ms: 1,
        },
    )
    .unwrap();

    assert!(prepare_combine_sources(&state, &j_root, &[]).is_err());
    assert!(prepare_combine_sources(&state, &j_root, &["job-1".into()]).is_err());
    assert!(prepare_combine_sources(&state, &j_root, &["job-1".into(), "job-1".into()]).is_err());
    assert!(
        prepare_combine_sources(&state, &j_root, &["job-1".into(), "job-no-audio".into()]).is_err()
    );
    assert!(
        prepare_combine_sources(&state, &j_root, &["job-1".into(), "job-recording".into()])
            .is_err()
    );

    let (sources, guards) =
        prepare_combine_sources(&state, &j_root, &["job-2".into(), "job-1".into()]).unwrap();
    assert_eq!(sources.len(), 2);
    assert_eq!(sources[0].1, "Clip 2");
    assert_eq!(sources[1].1, "Clip 1");
    drop(guards);
}

/// Intent: combining valid sealed jobs creates one sealed recording with 500 ms gaps and
/// encrypted clip-break metadata while leaving source audio and manifests untouched.
#[test]
fn combine_recordings_into_job_seals_output_and_keeps_originals_untouched() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let j_root = ensure_safe_jobs_root(&state.app_root).unwrap();
    let (dir_1, enc_1) = make_sealed_job(&j_root, "job-a", "Phone 1", 16_000);
    let (dir_2, enc_2) = make_sealed_job(&j_root, "job-b", "Phone 2", 8_000);

    let bytes_1 = fs::read(&enc_1).unwrap();
    let bytes_2 = fs::read(&enc_2).unwrap();
    let manifest_1 = Manifest::load(&dir_1).unwrap();
    let manifest_2 = Manifest::load(&dir_2).unwrap();

    let (sources, guards) =
        prepare_combine_sources(&state, &j_root, &["job-a".into(), "job-b".into()]).unwrap();
    let count =
        combine_recordings_into_job(&j_root, "job-combined", &sources, Some("Clinic united"))
            .unwrap();
    drop(guards);

    assert_eq!(count, 2);
    let out_dir = j_root.join("job-combined");
    let out_audio = out_dir.join(SEALED_AUDIO_FILE);
    assert!(out_audio.is_file());
    assert!(out_dir.join(VOICE_NOTES_FILE).is_file());
    let gap = ms_to_samples(VOICE_NOTE_GAP_MS);
    assert_eq!(wav_len(&out_audio).unwrap(), 16_000 + gap + 8_000);
    assert!(
        read_samples(&out_audio, 16_000, 16_000 + gap)
            .unwrap()
            .iter()
            .all(|&s| s == 0)
    );

    let manifest_out = Manifest::load(&out_dir).unwrap();
    assert_eq!(manifest_out.display_name.as_deref(), Some("Clinic united"));
    let breaks = load_voice_notes(&out_dir).unwrap();
    assert_eq!(breaks.gap_ms, VOICE_NOTE_GAP_MS);
    assert_eq!(breaks.notes.len(), 2);
    assert_eq!(breaks.notes[0].file_name, "Phone 1");
    assert_eq!(breaks.notes[0].start_ms, 0);
    assert_eq!(breaks.notes[0].duration_ms, 1_000);
    assert_eq!(breaks.notes[1].file_name, "Phone 2");
    assert_eq!(breaks.notes[1].start_ms, 1_000 + VOICE_NOTE_GAP_MS);
    assert_eq!(breaks.notes[1].duration_ms, 500);

    assert_eq!(fs::read(&enc_1).unwrap(), bytes_1);
    assert_eq!(fs::read(&enc_2).unwrap(), bytes_2);
    assert_eq!(Manifest::load(&dir_1).unwrap(), manifest_1);
    assert_eq!(Manifest::load(&dir_2).unwrap(), manifest_2);
}

/// Intent: invalid custom name fails combine and leaves no staging directory behind.
#[test]
fn combine_recordings_cleans_up_stage_on_invalid_name() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let j_root = ensure_safe_jobs_root(&state.app_root).unwrap();
    make_sealed_job(&j_root, "job-1", "First", 4_000);
    make_sealed_job(&j_root, "job-2", "Second", 4_000);

    let (sources, guards) =
        prepare_combine_sources(&state, &j_root, &["job-1".into(), "job-2".into()]).unwrap();
    assert!(combine_recordings_into_job(&j_root, "job-bad", &sources, Some("Bad\nName")).is_err());
    drop(guards);

    assert!(!j_root.join("job-bad").exists());
    let leftover = fs::read_dir(&j_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().starts_with(".importing-"));
    assert!(!leftover);
}
