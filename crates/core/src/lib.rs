//! Talaris core: offline interview recording, transcription, review and export.
//!
//! Nothing in this crate opens a network connection. Speech recognition runs in
//! a local `whisper-cli` process and every output is a file or a string.

pub mod ask;
pub mod audio;
pub mod chapter_note;
pub mod checking;
pub mod engine;
pub mod error;
pub mod excerpts;
pub mod export;
pub mod folders;
mod framed;
pub mod fsutil;
pub mod job;
pub mod manifest;
pub mod marks;
pub mod migrate;
pub mod models;
pub mod my_words;
mod names;
pub mod naming;
pub mod plain;
pub mod playback;
pub mod recording;
pub mod scratch;
pub mod search;
pub mod second_listen;
#[cfg(windows)]
mod soundpipe;
pub mod speaker;
pub mod speech;
pub mod study_cues;
pub mod theme_export;
pub mod themes;
#[cfg(windows)]
pub mod timing;
pub mod transcript;
pub mod vault;
#[cfg(windows)]
mod winjob;

pub use error::{Error, Result};
