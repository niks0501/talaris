use std::path::{Path, PathBuf};

use crate::plain::Plain;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{path}: {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("{path} is not readable JSON: {source}")]
    Json {
        path: PathBuf,
        source: serde_json::Error,
    },
    #[error("audio: {0}")]
    Audio(String),
    #[error("microphone or speaker: {0}")]
    Device(String),
    /// Already in words for the person: what happened, then what to do.
    #[error("{0}")]
    Microphone(Plain),
    /// A refusal a person can meet, in words for them.
    #[error("{0}")]
    Refused(Plain),
    #[error("transcription engine: {0}")]
    Engine(String),
    #[error("{0}")]
    Invalid(String),
    #[error(
        "Your saved interviews are locked on this PC. Talaris changes nothing until they are unlocked."
    )]
    Locked,
}

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) trait IoContext<T> {
    fn at(self, path: &Path) -> Result<T>;
}

impl<T> IoContext<T> for std::io::Result<T> {
    fn at(self, path: &Path) -> Result<T> {
        self.map_err(|source| Error::Io {
            path: path.to_path_buf(),
            source,
        })
    }
}

impl<T> IoContext<T> for std::result::Result<T, hound::Error> {
    fn at(self, path: &Path) -> Result<T> {
        self.map_err(|e| match e {
            hound::Error::IoError(source) => Error::Io {
                path: path.to_path_buf(),
                source,
            },
            other => Error::Audio(format!("{}: {other}", path.display())),
        })
    }
}
