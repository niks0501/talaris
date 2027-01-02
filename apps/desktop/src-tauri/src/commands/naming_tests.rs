use super::*;
use talaris_core::plain::Plain;

/// Intent: clearing a saved notice only clears it when the matching job is renamed or deleted.
#[test]
fn clear_saved_notice_for_only_clears_matching_job() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    state.set_saved_notice(Some("Saved Recording 01.".into()), Some("job-1".into()));

    state.clear_saved_notice_for("job-other");
    let status = state.recording_status();
    assert_eq!(status.saved_banner.as_deref(), Some("Saved Recording 01."));
    assert_eq!(status.saved_job_id.as_deref(), Some("job-1"));

    state.clear_saved_notice_for("job-1");
    let cleared = state.recording_status();
    assert_eq!(cleared.saved_banner, None);
    assert_eq!(cleared.saved_job_id, None);
}

/// Intent: importing with an optional custom name saves it while blank falls back to Recording NN.
#[test]
fn import_manifest_uses_custom_name_or_defaults_to_recording_number() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    let dir_a = root.join("job-a");
    fs::create_dir(&dir_a).unwrap();
    create_import_manifest(root, &dir_a, "job-a", None).unwrap();
    assert_eq!(
        Manifest::load(&dir_a).unwrap().display_name.as_deref(),
        Some("Recording 01")
    );

    let dir_b = root.join("job-b");
    fs::create_dir(&dir_b).unwrap();
    create_import_manifest(root, &dir_b, "job-b", Some("  Clinic follow-up  ")).unwrap();
    assert_eq!(
        Manifest::load(&dir_b).unwrap().display_name.as_deref(),
        Some("Clinic follow-up")
    );

    let dir_c = root.join("job-c");
    fs::create_dir(&dir_c).unwrap();
    create_import_manifest(root, &dir_c, "job-c", Some("   ")).unwrap();
    assert_eq!(
        Manifest::load(&dir_c).unwrap().display_name.as_deref(),
        Some("Recording 02")
    );
}

/// Intent: invalid optional names fail explicitly without replacing manifest validation.
#[test]
fn import_manifest_rejects_control_chars_and_overlong_names() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    let dir_a = root.join("job-ctrl");
    fs::create_dir(&dir_a).unwrap();
    assert!(create_import_manifest(root, &dir_a, "job-ctrl", Some("Bad\nName")).is_err());

    let dir_b = root.join("job-long");
    fs::create_dir(&dir_b).unwrap();
    let overlong = "a".repeat(81);
    assert!(create_import_manifest(root, &dir_b, "job-long", Some(&overlong)).is_err());
}

/// Intent: concurrent manifest renames serialize through manifest.lock and preserve interview_id.
#[test]
fn concurrent_renames_preserve_interview_id() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("job-concurrent");
    fs::create_dir(&dir).unwrap();
    let created = Manifest::create(&dir, "INT-01").unwrap();
    assert_eq!(created.interview_id, "INT-01");

    std::thread::scope(|s| {
        for i in 0..8 {
            let dir_ref = &dir;
            s.spawn(move || {
                Manifest::update(dir_ref, |m| {
                    m.display_name = Some(format!("Clinic part {i}"));
                })
                .unwrap();
            });
        }
    });

    let loaded = Manifest::load(&dir).unwrap();
    assert_eq!(loaded.interview_id, "INT-01");
    assert!(
        loaded
            .display_name
            .as_deref()
            .is_some_and(|n| n.starts_with("Clinic part "))
    );
}

/// Intent: plain filename suggestion command rejects phone codes and keeps descriptive stems.
#[test]
fn suggest_name_command_matches_core_rules() {
    assert_eq!(
        suggest_name_from_filename("Biology_lecture_week_4.m4a".into()).as_deref(),
        Some("Biology lecture week 4")
    );
    assert_eq!(
        suggest_name_from_filename("PTT-20260412-WA0003.opus".into()),
        None
    );
    let _check_plain: Plain = plain!("Renamed.");
}
