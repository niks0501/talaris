//! Single-level logical folders stored encrypted at the app root (`folders.json`).
//!
//! Moving a recording into or out of a folder updates only `Manifest.folder_id`
//! so OS job directories under `jobs/` never move and active recording or
//! transcription is never interrupted.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::fsutil::{UpdateLock, read_json, write_json};
use crate::plain;

pub const FOLDERS_FILE: &str = "folders.json";
pub const MAX_FOLDER_NAME_CHARS: usize = 60;
const MAX_FOLDER_ID_LEN: usize = 64;
const FOLDERS_LOCK_FILE: &str = "folders.lock";

static FOLDER_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub created_unix_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FoldersStore {
    #[serde(default)]
    pub folders: Vec<Folder>,
}

pub fn validate_folder_name(value: &str) -> Result<String> {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > MAX_FOLDER_NAME_CHARS {
        return Err(Error::Refused(plain!(
            "A folder name must be 1 to 60 characters."
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(Error::Refused(plain!(
            "A folder name cannot contain control characters."
        )));
    }
    Ok(trimmed.to_string())
}

pub fn validate_folder_id(id: &str) -> Result<()> {
    let ok = id.starts_with("fld-")
        && id.len() > 4
        && id.len() <= MAX_FOLDER_ID_LEN
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !ok {
        return Err(Error::Refused(plain!("That folder could not be found.")));
    }
    Ok(())
}

pub fn next_folder_id() -> String {
    let millis = now_unix_ms();
    let seq = FOLDER_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("fld-{millis}-{seq}")
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn fold_name(name: &str) -> String {
    name.trim().to_lowercase()
}

impl FoldersStore {
    pub fn load(app_root: &Path) -> Result<Self> {
        let path = app_root.join(FOLDERS_FILE);
        if !path.exists() {
            return Ok(Self::default());
        }
        let store: Self = read_json(&path)?;
        store.validate()?;
        Ok(store)
    }

    pub fn validate(&self) -> Result<()> {
        let mut seen_ids = std::collections::HashSet::new();
        let mut seen_names = std::collections::HashSet::new();
        for folder in &self.folders {
            validate_folder_id(&folder.id)?;
            let name = validate_folder_name(&folder.name)?;
            if !seen_ids.insert(folder.id.as_str()) {
                return Err(Error::Invalid("duplicate folder ID".into()));
            }
            if !seen_names.insert(fold_name(&name)) {
                return Err(Error::Refused(plain!(
                    "A folder with that name already exists."
                )));
            }
        }
        Ok(())
    }

    pub fn save(&self, app_root: &Path) -> Result<()> {
        self.validate()?;
        write_json(&app_root.join(FOLDERS_FILE), self)
    }

    pub fn update<T>(
        app_root: &Path,
        change: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<(Self, T)> {
        let _lock = UpdateLock::acquire(&app_root.join(FOLDERS_LOCK_FILE))?;
        let mut store = Self::load(app_root)?;
        let out = change(&mut store)?;
        store.save(app_root)?;
        Ok((store, out))
    }

    pub fn contains(&self, id: &str) -> bool {
        self.folders.iter().any(|f| f.id == id)
    }

    pub fn create(&mut self, name: &str) -> Result<Folder> {
        let cleaned = validate_folder_name(name)?;
        let folded = fold_name(&cleaned);
        if self.folders.iter().any(|f| fold_name(&f.name) == folded) {
            return Err(Error::Refused(plain!(
                "A folder with that name already exists."
            )));
        }
        let folder = Folder {
            id: next_folder_id(),
            name: cleaned,
            created_unix_ms: now_unix_ms(),
        };
        self.folders.push(folder.clone());
        Ok(folder)
    }

    pub fn rename(&mut self, id: &str, name: &str) -> Result<Folder> {
        let cleaned = validate_folder_name(name)?;
        let folded = fold_name(&cleaned);
        if !self.folders.iter().any(|f| f.id == id) {
            return Err(Error::Refused(plain!("That folder could not be found.")));
        }
        if self
            .folders
            .iter()
            .any(|f| f.id != id && fold_name(&f.name) == folded)
        {
            return Err(Error::Refused(plain!(
                "A folder with that name already exists."
            )));
        }
        let Some(folder) = self.folders.iter_mut().find(|f| f.id == id) else {
            return Err(Error::Refused(plain!("That folder could not be found.")));
        };
        folder.name = cleaned;
        Ok(folder.clone())
    }

    pub fn delete(&mut self, id: &str) -> Result<Folder> {
        let Some(pos) = self.folders.iter().position(|f| f.id == id) else {
            return Err(Error::Refused(plain!("That folder could not be found.")));
        };
        Ok(self.folders.remove(pos))
    }

    pub fn restore(&mut self, folder: Folder) -> Result<Folder> {
        validate_folder_id(&folder.id)?;
        let cleaned = validate_folder_name(&folder.name)?;
        if self.folders.iter().any(|f| f.id == folder.id) {
            return Err(Error::Refused(plain!("That folder is already back.")));
        }
        let folded = fold_name(&cleaned);
        if self.folders.iter().any(|f| fold_name(&f.name) == folded) {
            return Err(Error::Refused(plain!(
                "A folder with that name already exists."
            )));
        }
        let restored = Folder {
            id: folder.id,
            name: cleaned,
            created_unix_ms: folder.created_unix_ms,
        };
        self.folders.push(restored.clone());
        Ok(restored)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: folder names enforce 1 to 60 Unicode chars and reject control characters.
    #[test]
    fn validates_folder_names_and_lengths() {
        assert_eq!(
            validate_folder_name("  Clinic interviews  ").unwrap(),
            "Clinic interviews"
        );
        assert_eq!(
            validate_folder_name(&"é".repeat(60))
                .unwrap()
                .chars()
                .count(),
            60
        );
        assert!(validate_folder_name("").is_err());
        assert!(validate_folder_name("   ").is_err());
        assert!(validate_folder_name(&"é".repeat(61)).is_err());
        assert!(validate_folder_name("Clinic\nnotes").is_err());
        assert!(validate_folder_name("Clinic\0notes").is_err());
    }

    /// Intent: folder IDs are immutable fld-<millis>-<seq> identifiers and unsafe IDs fail.
    #[test]
    fn validates_immutable_folder_ids() {
        let a = next_folder_id();
        let b = next_folder_id();
        assert!(a.starts_with("fld-"));
        assert_ne!(a, b);
        assert!(validate_folder_id(&a).is_ok());
        assert!(validate_folder_id("").is_err());
        assert!(validate_folder_id("../bad").is_err());
        assert!(validate_folder_id("job-123-1").is_err());
        assert!(validate_folder_id("fld-").is_err());
    }

    /// Intent: create, rename, duplicate checks, delete, and restore keep IDs immutable.
    #[test]
    fn lifecycle_enforces_case_insensitive_uniqueness_and_keeps_id() {
        let mut store = FoldersStore::default();
        let created = store.create("Clinic interviews").unwrap();
        assert!(store.contains(&created.id));
        assert!(store.create("clinic INTERVIEWS").is_err());

        let recased = store.rename(&created.id, "clinic interviews").unwrap();
        assert_eq!(recased.id, created.id);
        assert_eq!(recased.name, "clinic interviews");

        let second = store.create("Biology 101").unwrap();
        assert!(store.rename(&second.id, "CLINIC INTERVIEWS").is_err());

        let deleted = store.delete(&created.id).unwrap();
        assert_eq!(deleted.id, created.id);
        assert!(!store.contains(&created.id));

        let restored = store.restore(deleted).unwrap();
        assert_eq!(restored.id, created.id);
        assert!(store.contains(&created.id));
    }

    /// Intent: folders.json is sealed on disk under an opened vault so folder names stay encrypted.
    #[cfg(windows)]
    #[test]
    fn folders_json_is_encrypted_at_rest_in_opened_vault() {
        use crate::vault;
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(vault::open(tmp.path()).unwrap(), vault::Status::Ready);

        let (_, created) =
            FoldersStore::update(tmp.path(), |s| s.create("Confidential clinic")).unwrap();
        let raw = std::fs::read(tmp.path().join(FOLDERS_FILE)).unwrap();
        assert!(raw.starts_with(vault::SEALED_MAGIC));
        assert!(!String::from_utf8_lossy(&raw).contains("Confidential clinic"));

        let loaded = FoldersStore::load(tmp.path()).unwrap();
        assert_eq!(loaded.folders.len(), 1);
        assert_eq!(loaded.folders[0].id, created.id);
        assert_eq!(loaded.folders[0].name, "Confidential clinic");
    }
}
