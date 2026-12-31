use super::*;
use talaris_core::manifest::{Transcription, plan_chunks};
use talaris_core::second_listen::{SecondListenState, save_second_listen};
use talaris_core::speaker::{SpeakerSegment, apply_speaker_guess};
use talaris_core::transcript::{Transcript, Word};

fn library() -> (tempfile::TempDir, Arc<AppState>, String) {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(root.path().to_owned()));
    let jobs = jobs_root(root.path());
    let mut ids = Vec::new();
    for name in ["Morning class", "Afternoon class", "Evening class"] {
        let (id, dir, _) = create_job_dir(&jobs, Some(name)).unwrap();
        let words = ["Tuition", "costs", "more."]
            .into_iter()
            .enumerate()
            .map(|(i, text)| Word {
                text: text.into(),
                start_ms: i as u64 * 400,
                end_ms: i as u64 * 400 + 380,
                segment: 0,
                speaker: None,
                speaker_source: None,
                speaker_unsure: false,
                p: Some(0.97),
            })
            .collect();
        write_json(&dir.join(RAW_FILE), &Transcript { words }).unwrap();
        Review::load(&dir).unwrap().save(&dir).unwrap();
        ids.push(id);
    }
    state.rescan();
    (root, state, ids.remove(1))
}

fn parity(state: &AppState) {
    let parsed = state.snapshot();
    let rows = storage::list_jobs(&jobs_root(&state.app_root), &[], None, None);
    assert_eq!(
        serde_json::to_value(parsed.jobs).unwrap(),
        serde_json::to_value(rows).unwrap()
    );
}

/// Intent: the faster-saves plan limits the edit, its detail and snapshot to one interview.
#[test]
fn a_save_reads_only_the_changed_interview() {
    let (_root, state, id) = library();
    storage::JOB_READS.with(|reads| reads.borrow_mut().clear());
    storage::ROW_READS.with(|reads| reads.borrow_mut().clear());
    let (review, _) = edit(&state, &id, |r, _| {
        r.add_highlight(0, 2).map_err(|e| e.to_string())
    })
    .unwrap();
    let detail =
        review::detail_with_review(&jobs_root(&state.app_root), &id, &[], Some(&review)).unwrap();
    assert_eq!(detail.highlights.len(), 1);
    assert_eq!(state.snapshot().jobs.len(), 3);
    storage::JOB_READS.with(|reads| {
        let reads = reads.borrow();
        assert!(!reads.is_empty() && reads.iter().all(|job| job == &id));
    });
    storage::ROW_READS.with(|reads| assert_eq!(*reads.borrow(), [id]));
    parity(&state);
}

/// Intent: edits already received must both land, in order, without an export between them.
#[test]
fn queued_edits_keep_arrival_order() {
    let (_root, state, id) = library();
    let (release, wait) = std::sync::mpsc::channel();
    state.writes.submit(move || wait.recv().unwrap());
    let (reply, answers) = std::sync::mpsc::channel();
    for index in [2, 0] {
        let guard = state.reserve_edit(&id).unwrap();
        let editor = state.clone();
        let job = id.clone();
        let sender = reply.clone();
        state.writes.submit(move || {
            let (review, ()) = edit(&editor, &job, |r, _| {
                r.set_last_word(Some(index)).map_err(|e| e.to_string())
            })
            .unwrap();
            drop(guard);
            sender.send(review.last_word).unwrap();
        });
    }
    assert!(state.try_reserve_job_op(&id, false).is_err());
    drop(reply);
    release.send(()).unwrap();
    assert_eq!(answers.into_iter().collect::<Vec<_>>(), [Some(2), Some(0)]);
    assert_eq!(
        Review::load(&job_dir(&state, &id).unwrap())
            .unwrap()
            .last_word,
        Some(0)
    );
    assert!(state.try_reserve_job_op(&id, false).is_ok());
}

/// Intent: the faster-saves plan retains refusal during an export rather than waiting it out.
#[test]
fn edit_during_export_is_refused() {
    let (_root, state, id) = library();
    let _export = state.try_reserve_job_op(&id, false).unwrap();
    assert!(state.reserve_edit(&id).is_err());
}

/// Intent: after each background writer the faster-saves row must agree with a new scan.
#[test]
fn background_rows_match_disk() {
    let (_root, state, id) = library();
    let dir = job_dir(&state, &id).unwrap();
    let refresh = || {
        state.refresh_row(&id, None);
        parity(&state);
    };
    append_mark(&dir, 400).unwrap();
    refresh();
    let mut chunks = plan_chunks(1180);
    chunks[0].done = true;
    Manifest::update(&dir, |m| {
        m.transcription = Some(Transcription {
            audio_sha256: "a".repeat(64),
            model: "small".into(),
            language: "en".into(),
            prompt: None,
            chunks,
        })
    })
    .unwrap();
    refresh();
    let mut review = Review::load(&dir).unwrap();
    assert!(
        apply_speaker_guess(
            &mut review,
            &[SpeakerSegment {
                speaker: "Speaker 1".into(),
                start_ms: 0,
                end_ms: 1180,
                unsure: false
            }]
        ) > 0
    );
    review.save(&dir).unwrap();
    refresh();
    let mut listen = SecondListenState::default();
    assert!(listen.add_quote(&review, 0, 2, 1180));
    save_second_listen(&dir, &listen).unwrap();
    refresh();
    AskRecord::update(&dir, |r| r.keep_on_pc = true).unwrap();
    refresh();
}

/// Intent: moving one quote must keep the other interviews' labels and counts without rereading them.
#[test]
fn moving_a_quote_uses_the_saved_theme_projection() {
    let (_root, state, id) = library();
    let jobs = jobs_root(&state.app_root);
    for (i, (job, dir)) in storage::interview_dirs(&jobs).enumerate() {
        Manifest::update(&dir, |m| {
            m.participant_codes
                .insert("Student".into(), format!("P{i}"));
        })
        .unwrap();
        edit(&state, &job, |review, _| {
            let index = review.add_highlight(0, 2).map_err(|e| e.to_string())?;
            review.highlights[index].checked = true;
            review.highlights[index]
                .labels
                .push(if job == id { "Fees" } else { "Costs" }.into());
            Ok(())
        })
        .unwrap();
    }
    storage::JOB_READS.with(|reads| reads.borrow_mut().clear());
    storage::ROW_READS.with(|reads| reads.borrow_mut().clear());
    edit(&state, &id, |review, _| {
        move_quote(
            review,
            0,
            Some("Fees"),
            Some("costs"),
            &state.known_labels(),
        )
        .map_err(|e| e.to_string())
    })
    .unwrap();
    let table = state.cached_themes();
    storage::JOB_READS.with(|reads| {
        let reads = reads.borrow();
        assert!(!reads.is_empty() && reads.iter().all(|job| job == &id));
    });
    storage::ROW_READS.with(|reads| assert_eq!(*reads.borrow(), [id]));
    assert_eq!(table.rows.len(), 1);
    assert_eq!(table.rows[0].name, "Costs");
    assert_eq!(
        (table.rows[0].people_count, table.rows[0].quote_count),
        (3, 3)
    );
    assert_eq!(
        serde_json::to_value(table).unwrap(),
        serde_json::to_value(build_theme_table(&jobs, &[])).unwrap()
    );
}

/// Intent: a study tap made while an edit is being saved waits its turn instead of being refused.
#[test]
fn a_study_save_accepts_a_pending_edit() {
    let (_root, state, id) = library();
    let _edit = state.reserve_edit(&id).unwrap();
    assert!(crate::study::with_job(&state, &id, |_| Ok(())).is_ok());
}

// Intent (the user's plan, "redraw only the passage that changed"): job-changed events say which
// edit caused them, so Review can skip its own. The page reads these names.
#[test]
fn a_job_change_names_the_command_that_caused_it_and_only_while_it_runs() {
    let event = || {
        serde_json::to_value(JobChanged {
            job_id: "one",
            by: cause(),
        })
        .unwrap()
    };
    let during = caused_by(
        Some(Cause {
            window: "review".into(),
            command: "add_highlight".into(),
        }),
        event,
    );
    assert_eq!(
        during,
        serde_json::json!({"jobId": "one", "by": {"window": "review", "command": "add_highlight"}})
    );
    assert_eq!(event(), serde_json::json!({"jobId": "one", "by": null}));
}
