use super::*;

/// One time text left this PC, or was made readable to an AI app.
#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "AskShareRecordDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareRecord {
    pub id: String,
    /// The AI app, by plain name.
    pub app: String,
    pub at_unix_ms: u64,
    pub scope: Scope,
    pub passages: usize,
    pub hidden: usize,
    pub text: String,
    /// The words the student listed to hide in it.
    #[serde(default)]
    pub terms: Vec<String>,
    /// Set when an AI app is known to have had it: its program was handed it,
    /// or an answer to the copied text was brought back.
    #[serde(default)]
    pub read: bool,
    /// The question as it reads in `text`.
    #[serde(default)]
    pub question: String,
}

/// An answer whose quotes are checked whenever it is shown.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "AskAnswerDto"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub app: String,
    pub at_unix_ms: u64,
    pub findings: Vec<Finding>,
    /// The words the student listed to hide in the text this answers.
    #[serde(default)]
    pub hidden: Vec<String>,
    /// The share this answer came for.
    #[serde(default)]
    pub share_id: Option<String>,
    #[serde(default)]
    pub question: String,
}

/// A question prepared without internet and not sent. Only a press sends it.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Draft {
    /// Absent, as 0, in a question saved before there was a version.
    #[serde(default)]
    pub version: u8,
    /// The AI app, by the sheet's own key.
    pub app: String,
    pub request: ShareRequest,
    /// What the AI would have read when it was saved. A send that would differ
    /// is refused, so that nothing leaves which the student has not seen.
    pub text: String,
    pub hiding: Hiding,
    pub at_unix_ms: u64,
}

/// A passage the student opened from an answer, kept by its sound so an edit
/// elsewhere does not move it.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Found {
    pub start_ms: u64,
    pub end_ms: u64,
    pub app: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskRecord {
    /// The participant said no to AI.
    #[serde(default)]
    pub keep_on_pc: bool,
    #[serde(default)]
    pub shares: Vec<ShareRecord>,
    /// The newest answer.
    #[serde(default)]
    pub answer: Option<Answer>,
    /// The answers before it, newest first.
    #[serde(default)]
    pub earlier: Vec<Answer>,
    #[serde(default)]
    pub draft: Option<Draft>,
    #[serde(default)]
    pub found: Vec<Found>,
}

impl AskRecord {
    /// Keeps the answer this one takes the place of. Another answer for the
    /// same share corrects the first, which is not a second one.
    pub fn take_answer(&mut self, answer: Answer) {
        if let Some(old) = self.answer.replace(answer) {
            let new = self.answer.as_ref().and_then(|a| a.share_id.as_ref());
            if old.share_id.is_none() || old.share_id.as_ref() != new {
                self.earlier.insert(0, old);
            }
        }
    }

    /// The answer that came at this moment, newest or earlier.
    pub fn answered_at(&self, at_unix_ms: u64) -> Option<&Answer> {
        self.answer
            .iter()
            .chain(&self.earlier)
            .find(|a| a.at_unix_ms == at_unix_ms)
    }

    pub fn load(job_dir: &Path) -> Result<Self> {
        let path = job_dir.join(ASK_FILE);
        if path.exists() {
            read_json(&path)
        } else {
            Ok(Self::default())
        }
    }

    pub fn update(job_dir: &Path, change: impl FnOnce(&mut Self)) -> Result<Self> {
        let _lock = UpdateLock::acquire(&job_dir.join("ask_ai.lock"))?;
        let mut record = Self::load(job_dir)?;
        change(&mut record);
        write_json(&job_dir.join(ASK_FILE), &record)?;
        Ok(record)
    }
}
