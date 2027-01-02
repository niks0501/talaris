use talaris_core::folders::{Folder, FoldersStore, validate_folder_id};

use super::*;

fn folder_dto(folder: Folder) -> FolderDto {
    FolderDto {
        id: folder.id,
        name: folder.name,
        created_unix_ms: folder.created_unix_ms,
    }
}

pub(super) fn load_folder_dtos(app_root: &Path) -> Vec<FolderDto> {
    FoldersStore::load(app_root)
        .map(|store| store.folders.into_iter().map(folder_dto).collect())
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn create_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Result<FolderDto, Plain> {
    let (_, created) =
        FoldersStore::update(&state.app_root, |store| store.create(&name)).map_err(Plain::from)?;
    state.refresh_folders();
    state.emit_state(&app);
    Ok(folder_dto(created))
}

#[tauri::command(async)]
pub fn rename_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    name: String,
) -> Result<FolderDto, Plain> {
    let (_, updated) =
        FoldersStore::update(&state.app_root, |store| store.rename(&folder_id, &name))
            .map_err(Plain::from)?;
    state.refresh_folders();
    state.emit_state(&app);
    Ok(folder_dto(updated))
}

pub(super) fn delete_folder_inner(
    app_root: &Path,
    j_root: &Path,
    folder_id: &str,
) -> Result<(FolderDto, Vec<String>), Plain> {
    validate_folder_id(folder_id).map_err(Plain::from)?;
    let mut affected_job_ids = Vec::new();
    let (_, removed) =
        FoldersStore::update(app_root, |store| store.delete(folder_id)).map_err(Plain::from)?;
    for (job_id, dir) in storage::interview_dirs(j_root) {
        let Ok(manifest) = Manifest::load(&dir) else {
            continue;
        };
        if manifest.folder_id.as_deref() != Some(folder_id) {
            continue;
        }
        if Manifest::update(&dir, |m| {
            if m.folder_id.as_deref() == Some(folder_id) {
                m.folder_id = None;
            }
        })
        .is_ok()
        {
            affected_job_ids.push(job_id);
        }
    }
    Ok((folder_dto(removed), affected_job_ids))
}

#[tauri::command(async)]
pub fn delete_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<Vec<String>, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let (_, affected_job_ids) = delete_folder_inner(&state.app_root, &j_root, &folder_id)?;
    for job_id in &affected_job_ids {
        state.refresh_row(job_id, None);
    }
    state.refresh_folders();
    state.emit_state(&app);
    Ok(affected_job_ids)
}

pub(super) fn restore_folder_inner(
    app_root: &Path,
    j_root: &Path,
    folder: FolderDto,
    job_ids: &[String],
) -> Result<(FolderDto, Vec<String>), Plain> {
    let (_, restored) = FoldersStore::update(app_root, |store| {
        store.restore(Folder {
            id: folder.id,
            name: folder.name,
            created_unix_ms: folder.created_unix_ms,
        })
    })
    .map_err(Plain::from)?;
    let mut reassigned = Vec::new();
    for job_id in job_ids {
        let Ok(dir) = resolve_job_dir(j_root, job_id) else {
            continue;
        };
        if !dir.join(talaris_core::manifest::MANIFEST_FILE).is_file() {
            continue;
        }
        if Manifest::update(&dir, |m| {
            m.folder_id = Some(restored.id.clone());
        })
        .is_ok()
        {
            reassigned.push(job_id.clone());
        }
    }
    Ok((folder_dto(restored), reassigned))
}

#[tauri::command(async)]
pub fn restore_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder: FolderDto,
    job_ids: Vec<String>,
) -> Result<FolderDto, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let (restored, reassigned) = restore_folder_inner(&state.app_root, &j_root, folder, &job_ids)?;
    for job_id in &reassigned {
        state.refresh_row(job_id, None);
    }
    state.refresh_folders();
    state.emit_state(&app);
    Ok(restored)
}

pub(super) fn move_jobs_to_folder_inner(
    app_root: &Path,
    j_root: &Path,
    job_ids: &[String],
    folder_id: Option<&str>,
) -> Result<Vec<String>, Plain> {
    if let Some(id) = folder_id {
        validate_folder_id(id).map_err(Plain::from)?;
        let store = FoldersStore::load(app_root).map_err(Plain::from)?;
        if !store.contains(id) {
            return Err(plain!("That folder could not be found."));
        }
    }
    let mut dirs = Vec::with_capacity(job_ids.len());
    for job_id in job_ids {
        let dir = resolve_job_dir(j_root, job_id)?;
        if !dir.join(talaris_core::manifest::MANIFEST_FILE).is_file() {
            return Err(plain!("That interview could not be found."));
        }
        dirs.push((job_id.clone(), dir));
    }
    let mut moved = Vec::with_capacity(dirs.len());
    for (job_id, dir) in dirs {
        Manifest::update(&dir, |m| {
            m.folder_id = folder_id.map(str::to_string);
        })
        .map_err(Plain::from)?;
        moved.push(job_id);
    }
    Ok(moved)
}

#[tauri::command(async)]
pub fn move_jobs_to_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    job_ids: Vec<String>,
    folder_id: Option<String>,
) -> Result<Vec<String>, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let moved =
        move_jobs_to_folder_inner(&state.app_root, &j_root, &job_ids, folder_id.as_deref())?;
    for job_id in &moved {
        state.refresh_row(job_id, None);
    }
    state.emit_state(&app);
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use talaris_core::export::ExportFormat;
    use talaris_core::transcript::{Transcript, Word};

    /// Intent: create, rename, move, non-destructive delete, and restore keep OS job dirs
    /// in place and never delete audio or transcript files.
    #[test]
    fn folder_commands_never_move_or_delete_job_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let j_root = ensure_safe_jobs_root(tmp.path()).unwrap();
        let (job_a, dir_a, _) = create_job_dir(&j_root, Some("Recording 01")).unwrap();
        let (job_b, dir_b, _) = create_job_dir(&j_root, Some("Recording 02")).unwrap();
        fs::write(dir_a.join("audio.wav"), b"fake-audio").unwrap();

        let (_, folder) =
            FoldersStore::update(tmp.path(), |s| s.create("Clinic interviews")).unwrap();
        assert!(FoldersStore::update(tmp.path(), |s| s.create("clinic interviews")).is_err());

        let moved = move_jobs_to_folder_inner(
            tmp.path(),
            &j_root,
            &[job_a.clone(), job_b.clone()],
            Some(&folder.id),
        )
        .unwrap();
        assert_eq!(moved, vec![job_a.clone(), job_b.clone()]);
        assert_eq!(
            Manifest::load(&dir_a).unwrap().folder_id.as_deref(),
            Some(folder.id.as_str())
        );

        assert!(
            move_jobs_to_folder_inner(
                tmp.path(),
                &j_root,
                std::slice::from_ref(&job_a),
                Some("fld-999-9")
            )
            .is_err()
        );

        let (_, renamed) =
            FoldersStore::update(tmp.path(), |s| s.rename(&folder.id, "Field visits")).unwrap();
        assert_eq!(renamed.id, folder.id);
        assert_eq!(renamed.name, "Field visits");

        let (deleted_folder, affected_job_ids) =
            delete_folder_inner(tmp.path(), &j_root, &folder.id).unwrap();
        assert_eq!(deleted_folder.id, folder.id);
        assert_eq!(affected_job_ids.len(), 2);
        assert!(affected_job_ids.contains(&job_a));
        assert!(affected_job_ids.contains(&job_b));
        assert_eq!(Manifest::load(&dir_a).unwrap().folder_id, None);
        assert_eq!(Manifest::load(&dir_b).unwrap().folder_id, None);
        assert!(dir_a.join("audio.wav").is_file());
        assert!(dir_b.is_dir());

        let (restored, reassigned) =
            restore_folder_inner(tmp.path(), &j_root, deleted_folder, &affected_job_ids).unwrap();
        assert_eq!(restored.id, folder.id);
        assert_eq!(reassigned.len(), 2);
        assert_eq!(
            Manifest::load(&dir_a).unwrap().folder_id.as_deref(),
            Some(folder.id.as_str())
        );
    }

    /// Intent: folder names stay local and never appear in plain exports or coded quotes.
    #[test]
    fn folder_names_never_leak_into_exports_or_interview_codes() {
        let tmp = tempfile::tempdir().unwrap();
        let j_root = ensure_safe_jobs_root(tmp.path()).unwrap();
        let (job_id, dir, _) = create_job_dir(&j_root, Some("Recording 01")).unwrap();
        let (_, folder) =
            FoldersStore::update(tmp.path(), |s| s.create("Secret Clinic Group")).unwrap();
        move_jobs_to_folder_inner(tmp.path(), &j_root, &[job_id], Some(&folder.id)).unwrap();
        let word = Word {
            text: "Hello.".into(),
            start_ms: 0,
            end_ms: 400,
            segment: 0,
            speaker: Some("1".into()),
            speaker_source: None,
            speaker_unsure: false,
            p: Some(0.95),
        };
        write_json(&dir.join(RAW_FILE), &Transcript { words: vec![word] }).unwrap();
        let manifest = Manifest::load(&dir).unwrap();
        assert!(manifest.interview_id.starts_with("INT-"));
        let review = Review::load(&dir).unwrap();
        for fmt in [
            ExportFormat::Txt,
            ExportFormat::Markdown,
            ExportFormat::Json,
            ExportFormat::Srt,
            ExportFormat::Vtt,
        ] {
            let rendered =
                String::from_utf8_lossy(&export::render(fmt, &review, &manifest).unwrap())
                    .into_owned();
            assert!(!rendered.contains("Secret Clinic Group"), "fmt={fmt:?}");
            assert!(!rendered.contains(&folder.id), "fmt={fmt:?}");
        }
    }
}
