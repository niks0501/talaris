use super::*;
/// Repairs every recording that never finished and lists what happened.
fn recover_recordings(safe_root: &Path) -> Vec<RecoveryItemDto> {
    let mut recovery_items = Vec::new();
    let Ok(entries) = fs::read_dir(safe_root) else {
        return recovery_items;
    };
    for entry in entries.filter_map(Result::ok) {
        let dir = entry.path();
        let job_id = entry.file_name().to_string_lossy().to_string();
        if job_id.starts_with('.')
            || storage::is_link_or_reparse(&dir)
            || !dir.is_dir()
            || resolve_job_dir(safe_root, &job_id).is_err()
            || [STATE_FILE, AUDIO_FILE, SEALED_AUDIO_FILE]
                .iter()
                .any(|name| storage::is_link_or_reparse(&dir.join(name)))
        {
            continue;
        }
        let (duration_ms, error) = match recover_job(&dir) {
            Ok(None) => continue,
            Ok(Some(ms)) => (Some(ms), None),
            Err(_) => (None, Some("recording could not be recovered".into())),
        };
        let interview_id = Manifest::load(&dir)
            .map(|m| m.interview_id)
            .unwrap_or_else(|_| job_id.clone());
        recovery_items.push(RecoveryItemDto {
            job_id,
            interview_id,
            duration_ms,
            error,
        });
    }
    recovery_items
}

/// What opening the saved interviews found.
#[derive(Default)]
pub(super) struct Startup {
    pub(super) error: Option<String>,
    pub(super) recovery: Vec<RecoveryItemDto>,
    pub(super) instance: Option<InstanceLock>,
}

/// Opens the vault and repairs interrupted recordings. A locked vault changes
/// nothing. `instance` is set only when this copy may then encrypt what is still
/// plain.
pub(super) fn open_interviews(app_root: &Path) -> Startup {
    let mut startup = Startup::default();
    if let Err(err) = storage::preflight_no_network(app_root) {
        startup.error = Some(err);
        return startup;
    }
    scratch::set_root(app_root.join("tmp"));
    match vault::open(app_root) {
        Ok(vault::Status::Ready) => {}
        Ok(vault::Status::Locked) => {
            startup.error = Some(talaris_core::Error::Locked.to_string());
            return startup;
        }
        Err(err) => {
            startup.error = Some(err.to_string());
            return startup;
        }
    }
    startup.instance = migrate::lock_instance(app_root);
    if startup.instance.is_some() {
        migrate::sweep(app_root);
    }
    match ensure_safe_jobs_root(app_root) {
        Ok(safe_root) => startup.recovery = recover_recordings(&safe_root),
        Err(err) => {
            startup.error = Some(err);
            return startup;
        }
    }
    startup
}

/// Takes up the app folder again after it was unlocked or started fresh, as a
/// restart would.
pub fn reopen(app: &AppHandle, state: &AppState) {
    let startup = open_interviews(&state.app_root);
    let settings = Settings::load(&state.app_root);
    let (wake, mark) = {
        let s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (s.wake_shortcut.clone(), s.mark_shortcut.clone())
    };
    let shortcuts = crate::register_shortcuts_with_rollback(
        app,
        &settings.wake_shortcut,
        &settings.mark_shortcut,
        Some((&wake, &mark)),
    );
    state.queue.set_mode(settings.mode);
    *state.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings;
    *state.recovery.lock().unwrap_or_else(|e| e.into_inner()) = startup.recovery;
    if startup.instance.is_some() && startup.error.is_none() {
        state.migration.run(&state.app_root);
    }
    if let Some(instance) = startup.instance {
        *state.instance.lock().unwrap_or_else(|e| e.into_inner()) = Some(instance);
    }
    *state.last_error.lock().unwrap_or_else(|e| e.into_inner()) = startup
        .error
        .or_else(|| shortcuts.err())
        .or_else(|| state.migration.failure());
    protection::watch_preparing(app.clone());
    state.rescan();
    state.emit_state(app);
}

#[cfg(test)]
mod tests {
    use talaris_core::recording::RecordingSession;

    use super::*;

    /// Intent: approved comment hygiene plan, startup never repairs files that
    /// lie behind a linked folder.
    #[test]
    fn a_linked_folder_is_not_recovered() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let theirs = outside.path().join("job-1");
        let mut session = RecordingSession::create(&theirs, 16_000).unwrap();
        session.feed(&[0.1; 16_000]).unwrap();
        drop(session);
        let before = fs::read(theirs.join(STATE_FILE)).unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(root.path().join("linked"))
            .arg(&theirs)
            .output()
            .unwrap();
        assert!(made.status.success());

        assert!(recover_recordings(root.path()).is_empty());
        assert_eq!(fs::read(theirs.join(STATE_FILE)).unwrap(), before);
    }

    /// Intent: approved comment hygiene plan, a second copy of Talaris leaves
    /// alone what the first one is using.
    #[test]
    fn a_second_copy_sweeps_nothing() {
        let root = tempfile::tempdir().unwrap();
        let staged = root.path().join("jobs").join(".importing-1");
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("audio.wav"), b"half an import").unwrap();
        let first = migrate::lock_instance(root.path());
        assert!(first.is_some());

        let second = open_interviews(root.path());

        assert!(second.instance.is_none());
        assert!(staged.join("audio.wav").exists());
    }
}
