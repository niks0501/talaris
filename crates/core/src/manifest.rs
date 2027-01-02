//! `run_manifest.json`: what a job is, and how far its transcription got.

use crate::plain::Plain;
use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::export::ExportFormat;
use crate::fsutil::{UpdateLock, read_json, write_json};

pub const MANIFEST_FILE: &str = "run_manifest.json";
pub const CHUNK_MS: u64 = 300_000;
pub const OVERLAP_MS: u64 = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chunk {
    pub start_ms: u64,
    pub end_ms: u64,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transcription {
    /// Fingerprint of the audio the chunks were cut from.
    pub audio_sha256: String,
    pub model: String,
    pub language: String,
    /// Prompt recorded when transcription started so a resumed job uses the same words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    pub chunks: Vec<Chunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub interview_id: String,
    /// Human-readable name shown in the interface; folder ID and `interview_id` stay unchanged.
    #[serde(default)]
    pub display_name: Option<String>,
    /// Logical folder ID kept in metadata so OS job directories never move.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    /// Speaker label used in the transcript to the code that stands for them.
    #[serde(default)]
    pub participant_codes: BTreeMap<String, String>,
    #[serde(default)]
    pub last_export_format: Option<ExportFormat>,
    #[serde(default)]
    pub transcription: Option<Transcription>,
}

/// Display names stay readable and local; they never change the folder ID or participant codes.
fn check_display_name(value: &str) -> Result<()> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 80 {
        return Err(Error::Refused(crate::plain!(
            "An interview name must be 1 to 80 characters."
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(Error::Refused(crate::plain!(
            "An interview name cannot contain control characters."
        )));
    }
    Ok(())
}

/// Codes leave the computer in quotes, so they are short and have no spaces,
/// which refuses a full name. A single first name would still pass.
fn check_code(refusal: Plain, value: &str, max: usize, extra: &str) -> Result<()> {
    let allowed = |c: char| c.is_ascii_alphanumeric() || extra.contains(c);
    if value.trim().is_empty() || value.len() > max || !value.chars().all(allowed) {
        return Err(Error::Refused(refusal));
    }
    Ok(())
}

impl Manifest {
    pub fn create(job_dir: &Path, interview_id: &str) -> Result<Self> {
        if job_dir.join(MANIFEST_FILE).exists() {
            return Err(Error::Invalid("this job already has a manifest".into()));
        }
        let manifest = Self {
            interview_id: interview_id.to_string(),
            display_name: None,
            folder_id: None,
            participant_codes: BTreeMap::new(),
            last_export_format: None,
            transcription: None,
        };
        crate::vault::protect_job(job_dir)?;
        manifest.save(job_dir)?;
        Ok(manifest)
    }

    pub fn name(&self) -> &str {
        self.display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.interview_id)
    }

    pub fn load(job_dir: &Path) -> Result<Self> {
        read_json(&job_dir.join(MANIFEST_FILE))
    }

    /// Changes the saved manifest. Use this for any change to an existing job, so
    /// that a transcription checkpoint and a person's edit keep each other.
    pub fn update(job_dir: &Path, change: impl FnOnce(&mut Self)) -> Result<Self> {
        let _lock = UpdateLock::acquire(&job_dir.join("manifest.lock"))?;
        let mut manifest = Self::load(job_dir)?;
        change(&mut manifest);
        manifest.save(job_dir)?;
        Ok(manifest)
    }

    /// Validates interview ID (single safe path component), display name, and
    /// participant codes before saving or importing.
    pub fn validate(&self) -> Result<()> {
        let id_rule = crate::plain!(
            "The interview ID must be 1 to 40 letters, digits, spaces, hyphens or underscores."
        );
        check_code(id_rule, &self.interview_id, 40, " -_")?;
        let mut comps = Path::new(&self.interview_id).components();
        match (comps.next(), comps.next()) {
            (Some(std::path::Component::Normal(_)), None) => {}
            _ => {
                return Err(Error::Refused(crate::plain!(
                    "The interview ID must be a single folder name."
                )));
            }
        }
        if let Some(name) = &self.display_name {
            check_display_name(name)?;
        }
        if let Some(folder_id) = &self.folder_id {
            crate::folders::validate_folder_id(folder_id)?;
        }
        for code in self.participant_codes.values() {
            let code_rule = crate::plain!(
                "A participant code must be 1 to 12 letters, digits, hyphens or underscores."
            );
            check_code(code_rule, code, 12, "-_")?;
        }
        Ok(())
    }

    pub fn save(&self, job_dir: &Path) -> Result<()> {
        self.validate()?;
        write_json(&job_dir.join(MANIFEST_FILE), self)
    }
}

/// Five-minute pieces, each starting two seconds before the previous one ends.
pub fn plan_chunks(total_ms: u64) -> Vec<Chunk> {
    let mut chunks = Vec::new();
    let mut start_ms = 0;
    while start_ms < total_ms {
        let end_ms = (start_ms + CHUNK_MS).min(total_ms);
        chunks.push(Chunk {
            start_ms,
            end_ms,
            done: false,
        });
        if end_ms == total_ms {
            break;
        }
        start_ms = end_ms - OVERLAP_MS;
    }
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: 5-minute chunks with a 2-second overlap.
    #[test]
    fn chunks_are_five_minutes_with_two_seconds_overlap() {
        let spans = |total| {
            plan_chunks(total)
                .iter()
                .map(|c| (c.start_ms, c.end_ms))
                .collect::<Vec<_>>()
        };
        assert_eq!(spans(0), vec![]);
        assert_eq!(spans(300_000), vec![(0, 300_000)]);
        assert_eq!(spans(300_001), vec![(0, 300_000), (298_000, 300_001)]);
        assert_eq!(
            spans(600_000),
            vec![(0, 300_000), (298_000, 598_000), (596_000, 600_000)]
        );
    }

    /// Intent: outputs identify people by code and the interview by ID.
    #[test]
    fn a_full_name_is_not_accepted_as_a_participant_code() {
        let dir = tempfile::tempdir().unwrap();
        let mut manifest = Manifest::create(dir.path(), "Interview 04").unwrap();
        manifest
            .participant_codes
            .insert("1".into(), "Maria Santos".into());
        assert!(manifest.save(dir.path()).is_err());
        manifest.participant_codes.insert("1".into(), "P03".into());
        manifest.save(dir.path()).unwrap();
        assert_eq!(Manifest::load(dir.path()).unwrap(), manifest);
    }

    /// Intent: old manifests without `display_name` load unchanged, and renaming
    /// updates only `display_name` while keeping `interview_id`.
    #[test]
    fn old_manifest_loads_and_display_name_can_be_renamed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(MANIFEST_FILE),
            r#"{"interview_id":"INT-1234","participant_codes":{}}"#,
        )
        .unwrap();
        let old = Manifest::load(dir.path()).unwrap();
        assert_eq!(old.display_name, None);
        assert_eq!(old.name(), "INT-1234");

        let renamed = Manifest::update(dir.path(), |m| {
            m.display_name = Some("Interview 02, part 2".into());
        })
        .unwrap();
        assert_eq!(renamed.interview_id, "INT-1234");
        assert_eq!(renamed.name(), "Interview 02, part 2");

        let mut bad = renamed;
        bad.display_name = Some("   ".into());
        assert!(bad.save(dir.path()).is_err());
    }

    /// Intent: optional folder_id defaults to None, stays omitted in JSON when unset, and validates.
    #[test]
    fn optional_folder_id_round_trips_and_validates() {
        let dir = tempfile::tempdir().unwrap();
        let created = Manifest::create(dir.path(), "INT-9001").unwrap();
        assert_eq!(created.folder_id, None);
        let raw = std::fs::read_to_string(dir.path().join(MANIFEST_FILE)).unwrap();
        assert!(!raw.contains("folder_id"));

        let assigned = Manifest::update(dir.path(), |m| {
            m.folder_id = Some("fld-1700000000000-1".into());
        })
        .unwrap();
        assert_eq!(assigned.folder_id.as_deref(), Some("fld-1700000000000-1"));
        assert_eq!(
            Manifest::load(dir.path()).unwrap().folder_id.as_deref(),
            Some("fld-1700000000000-1")
        );

        let mut bad = assigned;
        bad.folder_id = Some("../escape".into());
        assert!(bad.save(dir.path()).is_err());
    }
}
