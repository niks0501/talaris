use super::*;
use talaris_core::audio::write_wav;
use talaris_core::recording::RecordingSession;

/// Intent: importing audio never replaces either recording format.
#[test]
fn importing_audio_refuses_existing_plain_or_sealed_recordings() {
    for name in [AUDIO_FILE, SEALED_AUDIO_FILE] {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join(name);
        write_wav(&existing, &vec![1; 16_000]).unwrap();
        let bytes = std::fs::read(&existing).unwrap();
        let error = import_job_audio(Path::new("missing-source"), dir.path()).unwrap_err();
        assert!(error.contains(name), "{error}");
        assert_eq!(std::fs::read(existing).unwrap(), bytes);
    }
}

/// Intent: a recording whose save failed can be transcribed without
/// restarting Talaris, and one still being recorded is left alone.
#[test]
fn an_unfinished_recording_is_repaired_once_its_writer_lets_go() {
    let tmp = tempfile::tempdir().unwrap();
    let job = tmp.path().join("job-1");
    let mut session = RecordingSession::create(&job, 16_000).unwrap();
    for _ in 0..3 {
        session.feed(&[0.1; 16_000]).unwrap();
    }

    assert!(repair_unfinished(&job).is_err());
    assert!(is_unfinished(&job));

    drop(session);
    repair_unfinished(&job).unwrap();

    let state: RecordingState = read_json(&job.join(STATE_FILE)).unwrap();
    assert_eq!(state.status, RecordingStatus::Recovered);
    assert!(state.duration_ms >= 2_000, "{}", state.duration_ms);
}

/// A full disk must not send the person to check the microphone.
#[test]
fn a_failed_save_is_not_blamed_on_the_microphone() {
    let full_disk = talaris_core::Error::Io {
        path: "audio".into(),
        source: std::io::ErrorKind::StorageFull.into(),
    };
    let tmp = tempfile::tempdir().unwrap();
    let interview = Manifest::create(tmp.path(), "Interview 02").unwrap();
    let saving = stop_failure_message(&full_disk, 760_000, Some(&interview));
    assert!(saving.starts_with("Saving stopped at 12:40."), "{saving}");
    assert!(!saving.contains("microphone"), "{saving}");
    assert!(saving.ends_with("The rest becomes Interview 02, part 2."));

    let unplugged = talaris_core::Error::Device("unplugged".into());
    let lost = stop_failure_message(&unplugged, 760_000, Some(&interview));
    assert!(
        lost.starts_with("The microphone stopped at 12:40."),
        "{lost}"
    );
}

/// Intent: an interviewer with the panel closed learns that the recording
/// stopped keeping sound, once each time, and the tray stops saying it records.
#[test]
fn a_closed_panel_is_told_when_a_recording_stops_keeping_sound() {
    use RecordingProblem::{MicrophoneLost, NotSaved};
    let mut watch = RecordingWatch::default();
    assert_eq!(watch.seen(None, false), None);
    let open = Some(WatchChange { open_panel: true });
    let leave = Some(WatchChange { open_panel: false });
    assert_eq!(watch.seen(Some(MicrophoneLost), false), open);
    assert_eq!(watch.seen(Some(MicrophoneLost), false), None);
    assert_eq!(watch.seen(None, false), leave);
    assert_eq!(watch.seen(Some(NotSaved), false), open);

    let in_front = RecordingWatch::default().seen(Some(MicrophoneLost), true);
    assert_eq!(in_front, leave);

    for (problem, heading) in [
        (MicrophoneLost, "The microphone stopped"),
        (NotSaved, "Saving stopped"),
    ] {
        let tray = tray_status(Some(Some(problem)), None);
        assert_eq!(
            tray.tooltip,
            format!("{heading}. Right-click to stop and save")
        );
        assert_eq!(tray.record_label, "Stop and save");
    }
}

/// Intent (the user's ask for visible recording and Stop): the tray says
/// Talaris is recording and offers Stop, even while an error is showing.
#[test]
fn tray_shows_recording_over_an_error() {
    let reason = talaris_core::plain!("No recording is running.");
    let recording = tray_status(Some(None), Some(&reason));
    assert_eq!(
        recording.tooltip,
        "Talaris is recording. Right-click to stop"
    );
    assert_eq!(recording.record_label, "Stop recording");

    let idle = tray_status(None, Some(&reason));
    assert_eq!(idle.tooltip, "Talaris — No recording is running.");
    assert_eq!(idle.record_label, "Start recording");
}

/// Intent: Help's two links open the pages of the one website Talaris has.
#[test]
fn help_links_point_at_the_published_site() {
    let settings = include_str!("../../../../site/src/settings.ts");
    let site = settings
        .split("siteUrl: \"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("site settings name the site address");
    assert_eq!(web_page_url(WebPage::Privacy), format!("{site}/privacy/"));
    assert_eq!(web_page_url(WebPage::Support), format!("{site}/support/"));
}

/// Intent: Download opens the very file the release inputs pin, whose bytes
/// are what an import accepts.
#[test]
fn speech_file_downloads_are_the_pinned_files() {
    let inputs: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../scripts/release-inputs.json"))
            .expect("release inputs are JSON");
    for (page, spec) in [
        (WebPage::FastSpeechFile, &models::SMALL),
        (WebPage::AccurateSpeechFile, &models::LARGE_V3_TURBO_Q5_0),
    ] {
        let pinned = inputs["models"]
            .as_array()
            .and_then(|all| all.iter().find(|m| m["file"] == spec.file))
            .expect("the release inputs pin both speech files");
        assert_eq!(web_page_url(page), pinned["url"].as_str().unwrap());
    }
}

/// Intent, from the approved encryption plan: starting Talaris seals what an
/// earlier version saved, keeping the student's settings; after a Windows
/// reset it says why and changes nothing.
#[test]
fn starting_seals_saved_data_and_changes_nothing_when_it_cannot_open_it() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let settings = root.join("settings.json");
    let chosen = Settings {
        notes_folder: "D:\\Thesis notes".into(),
        ..Settings::default()
    };
    chosen.save(root).unwrap();
    let job = root.join("jobs").join("job-1");
    fs::create_dir_all(&job).unwrap();
    Manifest::create(&job, "INT-1").unwrap();
    write_wav(&job.join(AUDIO_FILE), &vec![0; 16_000]).unwrap();
    assert!(fs::read(&settings).unwrap().starts_with(b"{"));

    let state = AppState::new(root.to_path_buf());
    let deadline = Instant::now() + std::time::Duration::from_secs(60);
    while state.migration.preparing().is_some() {
        assert!(Instant::now() < deadline, "sealing did not end");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    assert_eq!(state.migration.failed(), 0);
    assert_eq!(*state.last_error.lock().unwrap(), None);
    assert_eq!(*state.settings.lock().unwrap(), chosen);
    assert!(!job.join(AUDIO_FILE).exists());
    assert!(job.join(SEALED_AUDIO_FILE).is_file());
    assert!(!fs::read(&settings).unwrap().starts_with(b"{"));
    drop(state);

    fs::write(root.join(vault::VAULT_FILE), b"{}").unwrap();
    let sealed = fs::read(&settings).unwrap();
    let state = AppState::new(root.to_path_buf());

    assert_eq!(
        *state.last_error.lock().unwrap(),
        Some(talaris_core::plain::Plain::from(
            talaris_core::Error::Locked
        ))
    );
    assert!(chosen.save(root).is_err());
    assert_eq!(fs::read(&settings).unwrap(), sealed);
    assert!(create_job_dir(&jobs_root(root), None).is_err());
    assert!(storage::delete_job(&jobs_root(root), "job-1").is_err());
    assert!(job.join(SEALED_AUDIO_FILE).is_file());
    assert_eq!(fs::read_dir(jobs_root(root)).unwrap().count(), 1);
}

/// Intent: a panel opened after the tray's failed Start or Stop still
/// gets the reason, and only the first one does.
#[test]
fn a_failed_tray_action_waits_for_one_panel() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    state.hold_tray_failure(&talaris_core::plain!("No microphone was found."));
    assert_eq!(
        state.snapshot().tray_failure.as_deref(),
        Some("No microphone was found.")
    );
    state.drop_tray_failure();
    assert_eq!(state.snapshot().tray_failure, None);
}

/// Intent, from the approved recovery flow: a model that fails its hash on
/// use stops counting as ready, so a replacement is offered, not Go on.
#[cfg(windows)]
#[test]
fn a_model_that_fails_its_hash_on_use_stops_counting_as_ready() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let spec = find_model("Tiny").unwrap();
    let models = models_root(tmp.path());
    fs::create_dir_all(&models).unwrap();
    fs::File::create(models.join(spec.file))
        .unwrap()
        .set_len(spec.size)
        .unwrap();
    let exe = tmp.path().join("whisper-cli.exe");
    fs::write(&exe, b"").unwrap();
    {
        let mut settings = state.settings.lock().unwrap();
        settings.model_name = spec.name.to_string();
        settings.whisper_cli_path = exe.to_string_lossy().into_owned();
    }
    assert!(state.speech_file(spec).is_some());

    let refused = state.engine_factory()(tmp.path()).err().unwrap();
    assert!(refused.contains("did not pass verification"), "{refused}");
    assert!(state.speech_file(spec).is_none());
    assert!(!state.snapshot().selected_speech_ready);
}

/// Intent, DESIGN.md: when memory alone set More accurate aside and Fast
/// turns out damaged, the failure keeps saying so and Fast is not claimed.
#[cfg(windows)]
#[test]
fn a_damaged_fast_fallback_keeps_the_low_memory_reason() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let models = models_root(tmp.path());
    fs::create_dir_all(&models).unwrap();
    fs::File::create(models.join(models::SMALL.file))
        .unwrap()
        .set_len(models::SMALL.size)
        .unwrap();
    let exe = tmp.path().join("whisper-cli.exe");
    fs::write(&exe, b"").unwrap();
    {
        let mut settings = state.settings.lock().unwrap();
        settings.listening_choice = ListeningChoice::Accurate;
        settings.whisper_cli_path = exe.to_string_lossy().into_owned();
    }

    let refused = state.engine_factory_with(Some(0))(tmp.path())
        .err()
        .unwrap();
    assert_eq!(
        refused,
        "Not enough free memory for More accurate. Model Small did not pass verification."
    );
    assert_eq!(
        state.snapshot().listening_notice.as_deref(),
        Some("Not enough free memory for More accurate right now.")
    );
}

/// Intent: repeated Stop and idle tray Quit return cleanly without deadlocking.
#[test]
fn idle_stop_returns_snapshot_without_deadlocking() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let snap = stop_recording_inner(&state, None).unwrap();
    assert!(!snap.recording.active);
    assert!(snap.recording.saved_banner.is_none());
}

/// Intent: TALA-59, the finish card counts only the student's corrections,
/// so the job detail says which fixed words Talaris swapped on its own.
#[test]
fn build_job_detail_marks_the_words_talaris_swapped_itself() {
    let tmp = tempfile::tempdir().unwrap();
    let job_dir = tmp.path().join("job-swap");
    fs::create_dir_all(&job_dir).unwrap();
    Manifest::create(&job_dir, "INT-SWAP").unwrap();
    fs::write(job_dir.join(RAW_FILE), b"{}").unwrap();

    let mut review = Review {
        words: "sa ji kash kami"
            .split(' ')
            .zip(0u64..)
            .map(|(text, i)| talaris_core::transcript::Word {
                text: text.into(),
                start_ms: i * 400,
                end_ms: i * 400 + 350,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.95),
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect(),
        ..Review::default()
    };
    review
        .apply_auto_word_matches(&[talaris_core::my_words::MyWordEntry {
            text: "GCash".into(),
            hidden: false,
        }])
        .unwrap();
    review.replace_words(2, 2, "kaming").unwrap();
    review.save(&job_dir).unwrap();

    let detail = build_job_detail(tmp.path(), "job-swap").unwrap();
    let lines: Vec<_> = detail
        .fixes
        .iter()
        .map(|f| (f.was_text.as_str(), f.now_text.as_str(), f.by_talaris))
        .collect();
    assert_eq!(
        lines,
        [("ji kash", "GCash", true), ("kami", "kaming", false)]
    );
    let marks: Vec<_> = detail
        .words
        .iter()
        .map(|w| (w.text.as_str(), w.fixed, w.swapped_by_talaris))
        .collect();
    assert_eq!(
        marks,
        [
            ("sa", false, false),
            ("GCash", true, true),
            ("kaming", true, false),
        ]
    );
}

/// Intent: build_job_detail returns masked turn and quote text and keeps
/// all restored highlight metadata after removal, restore and reload.
#[test]
fn build_job_detail_masks_turn_and_quote_and_keeps_restored_metadata() {
    let tmp = tempfile::tempdir().unwrap();
    let job_id = "job-mask-undo";
    let job_dir = tmp.path().join(job_id);
    fs::create_dir_all(&job_dir).unwrap();
    Manifest::create(&job_dir, "INT-MASK-1").unwrap();
    fs::write(job_dir.join(RAW_FILE), b"{}").unwrap();

    let mut review = Review {
        words: vec![
            talaris_core::transcript::Word {
                text: "Met".into(),
                start_ms: 0,
                end_ms: 200,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.95),
                speaker_source: None,
                speaker_unsure: false,
            },
            talaris_core::transcript::Word {
                text: "Maria".into(),
                start_ms: 200,
                end_ms: 450,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.95),
                speaker_source: None,
                speaker_unsure: false,
            },
            talaris_core::transcript::Word {
                text: "today.".into(),
                start_ms: 450,
                end_ms: 700,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.95),
                speaker_source: None,
                speaker_unsure: false,
            },
        ],
        ..Review::default()
    };
    let hl_idx = review.add_highlight(0, 2).unwrap();
    review.highlights[hl_idx].labels = vec!["Privacy".into()];
    review.highlights[hl_idx].note = "keep this note".into();
    review.highlights[hl_idx].heard = true;
    review.highlights[hl_idx].checked = true;
    review.set_hidden(hl_idx, vec![1]).unwrap();
    let saved = review.highlights[hl_idx].clone();
    review.remove_highlight(hl_idx).unwrap();
    review.save(&job_dir).unwrap();

    let mut reloaded = Review::load(&job_dir).unwrap();
    reloaded.restore_highlight(0, saved.clone()).unwrap();
    reloaded.save(&job_dir).unwrap();

    let detail = build_job_detail(tmp.path(), job_id).unwrap();
    assert_eq!(detail.turns.len(), 1);
    assert!(detail.turns[0].text.contains("[name]"));
    assert!(!detail.turns[0].text.contains("Maria"));
    assert_eq!(detail.highlights.len(), 1);
    let hl = &detail.highlights[0];
    assert!(hl.text.contains("[name]"));
    assert!(!hl.text.contains("Maria"));
    assert_eq!(hl.id, saved.id);
    assert_eq!((hl.first, hl.last), (0, 2));
    assert_eq!(hl.labels, vec!["Privacy"]);
    assert_eq!(hl.note, "keep this note");
    assert!(hl.heard);
    assert!(hl.checked);
    assert_eq!(hl.hidden, vec![1]);
}

/// Intent: a refused Start says why and leaves no empty job behind.
#[test]
#[ignore = "needs a computer with no microphone"]
fn starting_without_a_microphone_is_refused_and_leaves_no_job() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let error = start_recording_inner(&state, None).unwrap_err();
    assert_eq!(
        error,
        "No microphone was found. Plug one in, then try again."
    );
    assert!(!state.recording_status().active);
    let jobs = fs::read_dir(jobs_root(tmp.path())).unwrap();
    assert_eq!(jobs.count(), 0);
}

/// Intent: the listening choice falls back to Fast when More accurate is damaged or
/// memory is short.
#[test]
fn listening_choice_falls_back_when_damaged_or_short_on_memory() {
    let mut settings = Settings {
        listening_choice: ListeningChoice::Accurate,
        ..Settings::default()
    };
    let min = storage::ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES;

    let (spec, notice) = select_model_for_settings(&settings, false, Some(min));
    assert_eq!(spec.file, models::LARGE_V3_TURBO_Q5_0.file);
    assert!(notice.is_none());

    let (spec, notice) = select_model_for_settings(&settings, false, Some(min - 1));
    assert_eq!(spec.file, models::SMALL.file);
    assert!(notice.is_some());

    let (spec, notice) = select_model_for_settings(&settings, true, Some(min * 2));
    assert_eq!(spec.file, models::SMALL.file);
    assert!(notice.is_some());

    settings.model_name = "Base".to_string();
    let (spec, notice) = select_model_for_settings(&settings, false, Some(min - 1));
    assert_eq!(spec.file, models::BASE.file);
    assert!(notice.is_none());
}

/// Intent: TALA-24 — 12 interviews with 60 locked labelled quotes load into
/// the theme table in under a second, and unlocked labelled quotes appear in
/// the left-out count.
#[test]
fn build_theme_table_handles_12_interviews_60_quotes_and_left_out() {
    let tmp = tempfile::tempdir().unwrap();
    let themes = ["Cost", "Time lost", "Safety", "Trust", "Routes", "Comfort"];
    for i in 0..12 {
        let job_id = format!("job-{i:02}");
        let dir = tmp.path().join(&job_id);
        fs::create_dir_all(&dir).unwrap();
        let mut manifest = Manifest::create(&dir, &format!("INT-{i:02}")).unwrap();
        manifest.display_name = Some(format!("Interview {:02}", i + 1));
        manifest
            .participant_codes
            .insert("S1".into(), format!("P{:02}", i + 1));
        manifest.save(&dir).unwrap();
        fs::write(dir.join(RAW_FILE), b"{}").unwrap();

        let mut review = Review::default();
        let mut cursor = 0usize;
        for q in 0..5 {
            for w in ["Um", "sample", "quote", "words", "here"] {
                review.words.push(talaris_core::transcript::Word {
                    text: w.into(),
                    start_ms: (cursor as u64) * 200,
                    end_ms: (cursor as u64) * 200 + 180,
                    segment: 0,
                    speaker: Some("S1".into()),
                    speaker_source: None,
                    speaker_unsure: false,
                    p: Some(0.95),
                });
                cursor += 1;
            }
            let hl_idx = review.add_highlight(cursor - 5, cursor - 1).unwrap();
            review.highlights[hl_idx].labels = vec![themes[(i + q) % themes.len()].into()];
            review.highlights[hl_idx].checked = true;
            review.highlights[hl_idx].heard = true;
        }
        if i == 0 {
            let hl_idx = review.add_highlight(0, 4).unwrap();
            review.highlights[hl_idx].labels = vec!["Cost".into()];
            review.highlights[hl_idx].checked = false;
        }
        review.save(&dir).unwrap();
    }

    let start = std::time::Instant::now();
    let table = build_theme_table(tmp.path(), &[]);
    let elapsed = start.elapsed();

    assert_eq!(table.people.len(), 12);
    let total_quotes: usize = table.rows.iter().map(|r| r.quote_count).sum();
    assert_eq!(total_quotes, 60);
    assert_eq!(table.left_out_count, 1);
    assert!(table.first_left_out.is_some());
    assert!(
        elapsed.as_millis() < 1000,
        "expected build_theme_table < 1000ms, got {}ms",
        elapsed.as_millis()
    );
}

/// Two spoken words and, unless `sound` is false, a sound file beside them.
fn heard_job(dir: &Path, sound: bool) -> Review {
    let word = |text: &str, start_ms, end_ms| talaris_core::transcript::Word {
        text: text.into(),
        start_ms,
        end_ms,
        segment: 0,
        speaker: Some("1".into()),
        p: Some(0.95),
        speaker_source: None,
        speaker_unsure: false,
    };
    let mut review = Review {
        words: vec![word("Mahal", 0, 400), word("talaga.", 420, 900)],
        ..Review::default()
    };
    review.mark_heard(0, 1).unwrap();
    if sound {
        write_wav(&dir.join(AUDIO_FILE), &vec![0; 16_000 * 4]).unwrap();
    }
    review
}

/// Intent: a new lock or check needs the sound, while a quote may still wait.
#[test]
fn a_missing_sound_file_takes_no_new_lock_or_check() {
    let tmp = tempfile::tempdir().unwrap();
    let mut review = heard_job(tmp.path(), false);
    review.add_check(0, 1).unwrap();

    quote_passage(&mut review, tmp.path(), 0, 1, false).unwrap();
    assert!(!review.highlights[0].checked);
    assert!(lock_quote(&mut review, tmp.path(), 0, true).is_err());
    assert!(check_and_lock(&mut review, tmp.path(), 0, 1).is_err());
    assert!(quote_passage(&mut review, tmp.path(), 0, 0, true).is_err());

    let wav = tmp.path().join(AUDIO_FILE);
    for unfit in [None, Some(0)] {
        match unfit {
            None => fs::write(&wav, b"sound").unwrap(),
            Some(samples) => write_wav(&wav, &vec![0; samples]).unwrap(),
        }
        assert!(lock_quote(&mut review, tmp.path(), 0, true).is_err());
        assert!(check_and_lock(&mut review, tmp.path(), 0, 1).is_err());
        assert!(quote_passage(&mut review, tmp.path(), 0, 0, true).is_err());
    }
    write_wav(&wav, &vec![0; 16_000 * 4]).unwrap();
    check_and_lock(&mut review, tmp.path(), 0, 1).unwrap();
    assert!(review.highlights[0].checked);
}

/// Intent: Undo puts back a quote that was taken out, lock and all, and
/// cannot make up a locked quote over words nobody heard or that changed.
#[test]
fn undo_restores_only_a_quote_that_was_really_taken_out() {
    let tmp = tempfile::tempdir().unwrap();
    let mut review = heard_job(tmp.path(), true);
    quote_passage(&mut review, tmp.path(), 0, 1, true).unwrap();
    let id = review.highlights[0].id.clone();
    assert!(restore_quote(None, &mut review, "a", 0, &id).is_err());
    let taken = remove_quote(&mut review, "a", 0).unwrap();
    assert!(restore_quote(Some(&taken), &mut review, "a", 0, "made-up").is_err());
    assert!(restore_quote(Some(&taken), &mut review, "b", 0, &id).is_err());

    review.replace_words(0, 0, "Mura").unwrap();
    assert!(restore_quote(Some(&taken), &mut review, "a", 0, &id).is_err());
    review.undo_fix(0).unwrap();

    restore_quote(Some(&taken), &mut review, "a", 0, &id).unwrap();
    assert!(review.highlights[0].checked);
    assert!(restore_quote(Some(&taken), &mut review, "a", 0, &id).is_err());
}

// Intent: a voice note that is left out is named by its file alone, with one thing to try.
#[test]
fn a_voice_note_that_cannot_be_read_says_why_without_its_path() {
    use capture::VoiceNoteFault::{CutOff, Empty, NoSound, Unreadable};
    for (said, fault, words) in [
        ("file is empty (0 bytes)", Empty, "note.opus is empty."),
        (
            "unexpected EOF while reading packet",
            CutOff,
            "note.opus was cut off",
        ),
        (
            "no audio track in file",
            NoSound,
            "note.opus has no sound in it.",
        ),
        (
            "unknown format",
            Unreadable,
            "note.opus is a kind Talaris cannot read.",
        ),
    ] {
        let error = talaris_core::Error::Audio(said.into());
        let failure = capture::voice_note_failure(r"C:\tmp\note.opus".into(), &error);
        assert_eq!(failure.reason, fault);
        assert!(failure.message.starts_with(words), "{}", failure.message);
    }
}
