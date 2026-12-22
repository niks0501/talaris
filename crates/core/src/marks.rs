//! Live interview bookmarks. A mark is only ever added.

use std::path::Path;
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::fsutil::{FileLock, read_json, unix_ms, write_json};

pub const MARKS_FILE: &str = "marks.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mark {
    /// Position in the recording.
    pub offset_ms: u64,
    pub created_unix_ms: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct MarksFile {
    marks: Vec<Mark>,
}

pub fn load_marks(job_dir: &Path) -> Result<Vec<Mark>> {
    let path = job_dir.join(MARKS_FILE);
    if !path.exists() {
        return Ok(Vec::new());
    }
    Ok(read_json::<MarksFile>(&path)?.marks)
}

/// Adds a mark. A file that cannot be read is left as it is and reported.
pub fn append_mark(job_dir: &Path, offset_ms: u64) -> Result<Mark> {
    let lock_path = job_dir.join("marks.lock");
    let mut attempts = 0;
    // Two shortcut presses may race; each must keep the other's mark.
    let _lock = loop {
        if let Some(lock) = FileLock::try_acquire(&lock_path)? {
            break lock;
        }
        attempts += 1;
        if attempts > 1000 {
            return Err(Error::Invalid("marks.json is locked".into()));
        }
        thread::sleep(Duration::from_millis(2));
    };
    let mut marks = load_marks(job_dir)?;
    let mark = Mark {
        offset_ms,
        created_unix_ms: unix_ms(),
    };
    marks.push(mark.clone());
    write_json(&job_dir.join(MARKS_FILE), &MarksFile { marks })?;
    Ok(mark)
}
