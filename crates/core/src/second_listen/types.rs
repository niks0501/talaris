use super::*;

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SecondListenWindowStatus {
    #[default]
    Pending,
    Running,
    Done,
    Skipped,
    Failed,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecondListenOutcome {
    Agree,
    Diff,
    WholeLineDiff,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SecondListenDecision {
    #[default]
    None,
    First,
    Second,
}

/// Proof metadata recorded for each listen inside `second_listen.json`.
#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "ListenProofDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListenProof {
    pub model_file: String,
    pub model_sha256: String,
    pub language: String,
    pub threads: usize,
    pub quiet_mode: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "WordDiffDto"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WordDiff {
    pub first_text: String,
    pub second_text: String,
    pub same: bool,
    pub first_word_index: Option<usize>,
    /// The student heard it and kept the first reading.
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub kept: bool,
    /// The passage was heard to its end after this difference arrived.
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub heard: bool,
}

/// What stopped a second read, kept in the saved file and never shown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Diagnostic(pub String);

impl std::ops::Deref for Diagnostic {
    type Target = str;
    fn deref(&self) -> &str {
        &self.0
    }
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "SecondListenWindowDto")
)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecondListenWindow {
    pub id: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub turn_indices: Vec<usize>,
    pub has_live_mark: bool,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_score: Option<f32>,
    pub first_word: usize,
    pub last_word: usize,
    /// Where the words first read begin and end, inside the air around them.
    /// Absent in a window saved before it was kept.
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_ms: Option<(u64, u64)>,
    #[serde(default)]
    pub status: SecondListenWindowStatus,
    pub first_text: String,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_text: Option<String>,
    #[serde(default)]
    pub diffs: Vec<WordDiff>,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<SecondListenOutcome>,
    #[serde(default)]
    pub decision: SecondListenDecision,
    #[serde(default)]
    pub heard_first: bool,
    #[serde(default)]
    pub heard_second: bool,
    #[cfg_attr(feature = "typescript", ts(skip))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<Diagnostic>,
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "SecondListenStateDto")
)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct SecondListenState {
    #[serde(default)]
    pub enabled: bool,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_reason: Option<String>,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_proof: Option<ListenProof>,
    #[cfg_attr(feature = "typescript", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_proof: Option<ListenProof>,
    #[serde(default)]
    pub windows: Vec<SecondListenWindow>,
    /// Windows asked for by a quote, which leave when it is taken back.
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<usize>>", optional))]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quote_windows: Vec<usize>,
    /// Key moments are planned once, though quote windows may come first.
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub moments_planned: bool,
}
