//! `run_manifest.json`: what a job is, and how far its transcription got.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::export::ExportFormat;
use crate::fsutil::{FileLock, read_json, write_json};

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
    pub chunks: Vec<Chunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub interview_id: String,
    /// Speaker label used in the transcript to the code that stands for them.
    #[serde(default)]
    pub participant_codes: BTreeMap<String, String>,
    #[serde(default)]
    pub last_export_format: Option<ExportFormat>,
    #[serde(default)]
    pub transcription: Option<Transcription>,
}

/// Codes leave the computer in quotes, so they are short and have no spaces,
/// which refuses a full name. A single first name would still pass.
fn check_code(what: &str, value: &str, max: usize, extra: &str) -> Result<()> {
    let allowed = |c: char| c.is_ascii_alphanumeric() || extra.contains(c);
    if value.trim().is_empty() || value.len() > max || !value.chars().all(allowed) {
        return Err(Error::Invalid(format!(
            "{what} must be 1 to {max} letters, digits or \"{extra}\""
        )));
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
            participant_codes: BTreeMap::new(),
            last_export_format: None,
            transcription: None,
        };
        manifest.save(job_dir)?;
        Ok(manifest)
    }

    pub fn load(job_dir: &Path) -> Result<Self> {
        read_json(&job_dir.join(MANIFEST_FILE))
    }

    /// Changes the saved manifest. Use this for any change to an existing job, so
    /// that a transcription checkpoint and a person's edit keep each other.
    pub fn update(job_dir: &Path, change: impl FnOnce(&mut Self)) -> Result<Self> {
        let _lock = FileLock::acquire(&job_dir.join("manifest.lock"))?;
        let mut manifest = Self::load(job_dir)?;
        change(&mut manifest);
        manifest.save(job_dir)?;
        Ok(manifest)
    }

    pub fn save(&self, job_dir: &Path) -> Result<()> {
        check_code("The interview ID", &self.interview_id, 40, " -_")?;
        for code in self.participant_codes.values() {
            check_code("A participant code", code, 12, "-_")?;
        }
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
}
