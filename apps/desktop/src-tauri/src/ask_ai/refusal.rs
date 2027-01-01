//! Why an Ask AI command did not run: a state the sheet acts on, or plain words.

use serde::Serialize;
use talaris_core::plain::Plain;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AskError {
    NoApp,
    Offline,
    Busy,
    Changed,
    #[serde(untagged)]
    Plain(Plain),
}

impl From<Plain> for AskError {
    fn from(words: Plain) -> Self {
        Self::Plain(words)
    }
}

impl From<talaris_core::Error> for AskError {
    fn from(error: talaris_core::Error) -> Self {
        Self::Plain(error.into())
    }
}
