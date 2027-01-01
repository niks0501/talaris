//! What the windows show and do about encrypted interviews: preparing what an
//! earlier version saved, the recovery key, and unlocking after a Windows reset.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use talaris_core::plain;
use talaris_core::plain::Plain;

use serde::Serialize;
use talaris_core::migrate::{self, Progress};
use talaris_core::vault;
use tauri::{AppHandle, Manager, State};

use crate::commands::{self, AppState};

/// Encrypting that ends sooner than this never shows a progress sheet.
const QUIET_FOR: Duration = Duration::from_secs(1);

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct PreparingDto {
    pub done: usize,
    pub total: usize,
    pub percent: u8,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize)]
pub struct ProtectionDto {
    pub locked: bool,
    /// Locked, and a recovery key was made that could open it.
    pub can_unlock: bool,
    pub recovery_key: bool,
    pub preparing: Option<PreparingDto>,
    /// Saved items that could not be encrypted.
    pub unsealed: usize,
    /// Interviews here that this Windows sign-in cannot open.
    pub locked_interviews: usize,
    pub set_aside_interviews: usize,
}

#[derive(Default)]
struct MigrationState {
    running: Option<Progress>,
    failed: usize,
}

/// Encrypting what an earlier version left plain, off the startup thread.
#[derive(Default)]
pub struct Migration(Arc<Mutex<MigrationState>>);

fn lock(state: &Mutex<MigrationState>) -> MutexGuard<'_, MigrationState> {
    state.lock().unwrap_or_else(|e| e.into_inner())
}

impl Migration {
    /// Returns once everything is encrypted, or after `QUIET_FOR` with the
    /// work still going.
    pub fn run(&self, root: &Path) {
        lock(&self.0).running = Some(Progress {
            done: 0,
            total: 0,
            percent: 0,
        });
        let shared = self.0.clone();
        let root = root.to_path_buf();
        let (finished, wait) = mpsc::channel();
        thread::spawn(move || {
            let report = migrate::migrate_with(&root, &mut |progress| {
                lock(&shared).running = Some(progress);
            });
            let mut state = lock(&shared);
            state.running = None;
            state.failed = report.errors.len();
            drop(state);
            let _ = finished.send(());
        });
        let _ = wait.recv_timeout(QUIET_FOR);
    }

    pub fn preparing(&self) -> Option<PreparingDto> {
        lock(&self.0).running.map(|p| PreparingDto {
            done: p.done,
            total: p.total,
            percent: p.percent,
        })
    }

    /// Non-blocking check for whether no migration is running or contended.
    pub fn try_is_idle(&self) -> bool {
        self.0.try_lock().is_ok_and(|s| s.running.is_none())
    }

    pub fn failed(&self) -> usize {
        lock(&self.0).failed
    }

    /// What the tray says once something could not be encrypted.
    pub fn failure(&self) -> Option<Plain> {
        match self.failed() {
            0 => None,
            n => Some(plain!(
                "Talaris could not encrypt {} saved item(s). They are left as they were.",
                n
            )),
        }
    }
}

pub fn snapshot(app_root: &Path, migration: &Migration) -> ProtectionDto {
    let locked = vault::check_writable(app_root).is_err();
    ProtectionDto {
        locked,
        can_unlock: locked && vault::recovery_possible(app_root),
        recovery_key: vault::has_recovery_key(app_root),
        preparing: migration.preparing(),
        unsealed: migration.failed(),
        locked_interviews: vault::locked_jobs(app_root).len(),
        set_aside_interviews: vault::set_aside_jobs(app_root).len(),
    }
}

/// Keeps the windows' progress current while encrypting goes on.
pub fn watch_preparing(app: AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    if state.migration.preparing().is_none() {
        return;
    }
    thread::spawn(move || {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        while state.migration.preparing().is_some() {
            state.emit_state(&app);
            thread::sleep(Duration::from_millis(500));
        }
        state.rescan();
        match state.migration.failure() {
            Some(message) => state.record_error(&app, message),
            None => state.emit_state(&app),
        }
    });
}

#[tauri::command(async)]
pub fn recovery_key_create(app: AppHandle, state: State<'_, AppState>) -> Result<String, Plain> {
    let code = vault::create_recovery_key(&state.app_root).map_err(Plain::from)?;
    state.rescan();
    state.emit_state(&app);
    Ok(code.to_string())
}

#[tauri::command(async)]
pub fn recovery_key_show(state: State<'_, AppState>) -> Result<Option<String>, Plain> {
    let code = vault::recovery_code(&state.app_root).map_err(Plain::from)?;
    Ok(code.map(|code| code.to_string()))
}

/// Writes the key where the student chose, which is never Talaris's own folder:
/// it would be lost, and readable, along with what it opens.
pub fn save_recovery_key(app_root: &Path, path: &Path) -> Result<(), Plain> {
    let code = vault::recovery_code(app_root)
        .map_err(Plain::from)?
        .ok_or_else(|| plain!("Make a recovery key first."))?;
    let folder = path
        .parent()
        .and_then(|folder| fs::canonicalize(folder).ok())
        .ok_or_else(|| plain!("Choose a folder that exists."))?;
    let own = fs::canonicalize(app_root).unwrap_or_else(|_| app_root.to_path_buf());
    if folder.starts_with(own) {
        return Err(plain!(
            "Choose a folder outside Talaris's own, such as a USB drive."
        ));
    }
    let text = format!(
        "Talaris recovery key\r\n\r\n{}\r\n\r\nKeep this somewhere other than this PC. It opens your Talaris interviews if Windows can no longer open them, such as after a reset.\r\n",
        *code
    );
    fs::write(path, text).map_err(|_| plain!("Talaris could not save the file there."))
}

#[tauri::command(async)]
pub fn recovery_key_save(state: State<'_, AppState>, path: String) -> Result<(), Plain> {
    save_recovery_key(&state.app_root, &PathBuf::from(path))
}

/// Opens with the recovery key whatever this sign-in cannot: a locked app
/// folder, interviews from another PC, or ones that were set aside.
pub fn unlock_with_key(app_root: &Path, code: &str) -> Result<(), Plain> {
    if vault::check_writable(app_root).is_ok() {
        vault::bring_back(app_root, code).map_err(Plain::from)?;
    }
    vault::unlock_with_recovery(app_root, code).map_err(Plain::from)
}

#[tauri::command(async)]
pub fn unlock_with_recovery_key(
    app: AppHandle,
    state: State<'_, AppState>,
    code: String,
) -> Result<(), Plain> {
    let was_locked = vault::check_writable(&state.app_root).is_err();
    unlock_with_key(&state.app_root, &code)?;
    if was_locked {
        commands::reopen(&app, &state);
    } else {
        state.rescan();
        state.emit_state(&app);
    }
    Ok(())
}

#[tauri::command(async)]
pub fn start_fresh(app: AppHandle, state: State<'_, AppState>) -> Result<(), Plain> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    vault::set_aside(&state.app_root, &now.to_string()).map_err(|_| {
        plain!(
            "Talaris could not move the locked interviews. Close anything using them and try again. Nothing has changed."
        )
    })?;
    commands::reopen(&app, &state);
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    //! Intent: the approved screens let a student save the recovery key and,
    //! after a Windows reset, unlock with it without anything being deleted.
    use super::*;

    fn opened_with_key() -> (tempfile::TempDir, String) {
        let tmp = tempfile::tempdir().unwrap();
        vault::open(tmp.path()).unwrap();
        fs::create_dir_all(tmp.path().join("jobs")).unwrap();
        let code = vault::create_recovery_key(tmp.path()).unwrap().to_string();
        (tmp, code)
    }

    /// What a Windows reset leaves: a vault this sign-in cannot unwrap.
    fn reset_windows(root: &Path) {
        let path = root.join("vault.key");
        let mut file: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let blob = file["dpapi_vmk"].as_str().unwrap();
        let last = if blob.ends_with('0') { '1' } else { '0' };
        file["dpapi_vmk"] = format!("{}{last}", &blob[..blob.len() - 1]).into();
        fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
        assert_eq!(vault::open(root).unwrap(), vault::Status::Locked);
    }

    #[test]
    fn the_recovery_key_is_saved_outside_talaris_but_never_inside_it() {
        let (tmp, code) = opened_with_key();
        let inside = tmp.path().join("jobs").join("key.txt");
        assert!(save_recovery_key(tmp.path(), &inside).is_err());
        assert!(!inside.exists());

        let usb = tempfile::tempdir().unwrap();
        let outside = usb.path().join("key.txt");
        save_recovery_key(tmp.path(), &outside).unwrap();
        assert!(fs::read_to_string(outside).unwrap().contains(&code));
    }

    #[test]
    fn only_the_right_recovery_key_unlocks_after_a_windows_reset() {
        let (tmp, code) = opened_with_key();
        reset_windows(tmp.path());
        let other = opened_with_key().1;
        assert!(unlock_with_key(tmp.path(), &other).is_err());
        assert!(vault::check_writable(tmp.path()).is_err());

        unlock_with_key(tmp.path(), &code).unwrap();
        assert!(vault::check_writable(tmp.path()).is_ok());
    }

    /// Intent: TALA-211 C, migration reports busy while running or contended
    /// and idle once finished.
    #[test]
    fn migration_try_is_idle_reflects_running_completed_and_contended() {
        let migration = Migration::default();
        assert!(migration.try_is_idle());

        {
            let mut guard = migration.0.lock().unwrap();
            guard.running = Some(Progress {
                done: 1,
                total: 2,
                percent: 50,
            });
            assert!(!migration.try_is_idle());
        }
        assert!(!migration.try_is_idle());

        migration.0.lock().unwrap().running = None;
        assert!(migration.try_is_idle());
    }
}
