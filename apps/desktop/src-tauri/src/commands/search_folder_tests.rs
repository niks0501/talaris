use super::*;
use talaris_core::folders::FoldersStore;
use talaris_core::search::MatchField;
use talaris_core::transcript::{Transcript, Word};

fn seed_job_with_words(app_root: &Path, name: &str, words: Option<&[&str]>) -> String {
    let j_root = ensure_safe_jobs_root(app_root).unwrap();
    let (job_id, dir, mut manifest) = create_job_dir(&j_root, Some(name)).unwrap();
    manifest.participant_codes.insert("S1".into(), "P01".into());
    manifest.save(&dir).unwrap();
    if let Some(texts) = words {
        let transcript = Transcript {
            words: texts
                .iter()
                .enumerate()
                .map(|(i, text)| Word {
                    text: (*text).to_string(),
                    start_ms: u64::try_from(i).unwrap_or(0) * 500,
                    end_ms: u64::try_from(i).unwrap_or(0) * 500 + 400,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.95),
                    speaker_source: None,
                    speaker_unsure: false,
                })
                .collect(),
        };
        write_json(&dir.join(RAW_FILE), &transcript).unwrap();
    }
    job_id
}

/// Intent: startup scan, move, rename, delete, and restore keep folder_id and
/// folder_name synchronized in the in-memory search index from encrypted folders.json.
#[test]
fn search_index_populates_and_tracks_encrypted_folders() {
    let tmp = tempfile::tempdir().unwrap();
    let j_root = ensure_safe_jobs_root(tmp.path()).unwrap();
    let j_in = seed_job_with_words(
        tmp.path(),
        "Recording 01",
        Some(&["Quarterly", "budget", "review"]),
    );
    let j_no_transcript = seed_job_with_words(tmp.path(), "Recording 02", None);
    let j_other = seed_job_with_words(tmp.path(), "Recording 03", Some(&["Quarterly", "summary"]));

    let (_, clinic) = FoldersStore::update(tmp.path(), |s| s.create("Clinic interviews")).unwrap();
    super::super::folders::move_jobs_to_folder_inner(
        tmp.path(),
        &j_root,
        &[j_in.clone(), j_no_transcript.clone()],
        Some(&clinic.id),
    )
    .unwrap();

    let state = AppState::new(tmp.path().to_path_buf());

    let folder_hits = state.search_index("clinic", None, None);
    assert_eq!(folder_hits.total, 2);
    for hit in &folder_hits.hits {
        assert_eq!(hit.matched_field, MatchField::Folder);
        assert_eq!(hit.folder_id.as_deref(), Some(clinic.id.as_str()));
        assert_eq!(hit.folder_name.as_deref(), Some("Clinic interviews"));
    }

    let scoped = state.search_index("quarterly", Some(&clinic.id), None);
    assert_eq!(scoped.total, 1);
    assert_eq!(scoped.hits[0].job_id, j_in);
    assert_eq!(
        scoped.hits[0].folder_id.as_deref(),
        Some(clinic.id.as_str())
    );
    assert_eq!(
        scoped.hits[0].folder_name.as_deref(),
        Some("Clinic interviews")
    );

    let unscoped = state.search_index("quarterly", None, None);
    assert_eq!(unscoped.total, 2);

    FoldersStore::update(tmp.path(), |s| s.rename(&clinic.id, "Field visits")).unwrap();
    state.refresh_folders();
    assert_eq!(state.search_index("clinic", None, None).total, 0);
    let renamed = state.search_index("field", None, None);
    assert_eq!(renamed.total, 2);
    assert_eq!(renamed.hits[0].folder_name.as_deref(), Some("Field visits"));

    super::super::folders::move_jobs_to_folder_inner(
        tmp.path(),
        &j_root,
        std::slice::from_ref(&j_other),
        Some(&clinic.id),
    )
    .unwrap();
    state.refresh_row(&j_other, None);
    assert_eq!(state.search_index("field", None, None).total, 3);
    assert_eq!(
        state
            .search_index("quarterly", Some(&clinic.id), None)
            .total,
        2
    );

    let (removed, affected) =
        super::super::folders::delete_folder_inner(tmp.path(), &j_root, &clinic.id).unwrap();
    state.refresh_folders();
    for job_id in &affected {
        state.refresh_row(job_id, None);
    }
    assert_eq!(state.search_index("field", None, None).total, 0);
    assert_eq!(
        state
            .search_index("quarterly", Some(&clinic.id), None)
            .total,
        0
    );
    assert_eq!(state.search_index("quarterly", None, None).total, 2);

    let (_, reassigned) =
        super::super::folders::restore_folder_inner(tmp.path(), &j_root, removed, &affected)
            .unwrap();
    state.refresh_folders();
    for job_id in &reassigned {
        state.refresh_row(job_id, None);
    }
    assert_eq!(state.search_index("field", None, None).total, 3);
    assert_eq!(
        state
            .search_index("quarterly", Some(&clinic.id), None)
            .total,
        2
    );
}
