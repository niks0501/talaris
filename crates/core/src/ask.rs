//! Ask AI: the text a student shares with an AI app, the check every quote that
//! comes back goes through, and the record of what left this PC.
//!
//! The text is built here and nowhere else, so what the sheet shows, what is
//! copied and what an AI app reads are the same string.

use std::collections::BTreeSet;
use std::ops::Range;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::export::{REDACTED, clock, hidden_mask, speaker_names};
use crate::fsutil::{FileLock, read_json, write_json};
use crate::manifest::Manifest;
use crate::my_words::MyWordEntry;
use crate::speaker::INTERVIEWER_LABEL;
use crate::transcript::{MASKED_NAME, Review, Word, join};

/// The record, inside the interview's own folder so deleting the interview deletes it.
pub const ASK_FILE: &str = "ask_ai.json";

#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "AskQuestion"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Question {
    Missed,
    Test,
    Own,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "AskScope"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Locked,
    Picked,
    Whole,
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "AskShareRequest")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareRequest {
    pub question: Question,
    #[serde(default)]
    pub own_question: String,
    pub scope: Scope,
    /// Start and end of each turn ticked in the transcript, for `Scope::Picked`.
    /// By sound, so an edit that moves or reshapes turns drops a tick instead of
    /// passing it to other words.
    #[serde(default)]
    pub picked: Vec<(u64, u64)>,
    /// Words and names the student listed to hide.
    #[serde(default)]
    pub hidden: Vec<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "AskShareDto"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Share {
    /// Every word that leaves.
    pub text: String,
    /// The question as it reads in `text`, hidden words and all.
    pub question: String,
    pub passages: usize,
    /// Places in `text` where something is hidden.
    pub hidden: usize,
}

/// What is hidden at one moment, to tell whether more has been hidden since.
/// A share made before then still holds it, so that share has to end.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hiding {
    names: BTreeSet<String>,
    times: BTreeSet<(u64, u64)>,
}

impl Hiding {
    pub fn now(job_dir: &Path, my_words: &[MyWordEntry]) -> Result<Self> {
        let review = Review::load_hiding(job_dir, my_words)?;
        Ok(Self {
            names: my_words
                .iter()
                .filter(|entry| entry.hidden)
                .map(|entry| entry.text.clone())
                .collect(),
            times: review.hidden_times().into_iter().collect(),
        })
    }

    pub fn adds_to(&self, earlier: &Self) -> bool {
        !self.names.is_subset(&earlier.names) || !self.times.is_subset(&earlier.times)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mark {
    Shown,
    Name,
    Redacted,
}

/// Text with every mask found on its original characters and only then laid
/// together, so that hiding one thing never stops another from being found:
/// a name hidden in My words must not keep a longer phrase from matching.
struct Masked {
    chars: Vec<char>,
    marks: Vec<Mark>,
}

impl Masked {
    fn new(text: &str, terms: &[String]) -> Self {
        let chars: Vec<char> = text.chars().collect();
        let marks = hidden_mask(&chars, terms)
            .into_iter()
            .map(|hidden| if hidden { Mark::Redacted } else { Mark::Shown })
            .collect();
        Self { chars, marks }
    }

    fn name(&mut self, range: Range<usize>) {
        for mark in &mut self.marks[range] {
            if *mark == Mark::Shown {
                *mark = Mark::Name;
            }
        }
    }

    /// Text the student typed or chose, rather than said.
    fn typed(review: &Review, text: &str, terms: &[String]) -> String {
        let mut masked = Self::new(text, terms);
        for span in review.name_spans(text) {
            let from = text[..span.start].chars().count();
            masked.name(from..from + text[span].chars().count());
        }
        masked.render(0..masked.chars.len())
    }

    /// One marker for each unbroken hidden stretch.
    fn render(&self, range: Range<usize>) -> String {
        let mut out = String::new();
        let mut at = range.start;
        while at < range.end {
            if self.marks[at] == Mark::Shown {
                out.push(self.chars[at]);
                at += 1;
                continue;
            }
            let mut marker = MASKED_NAME;
            while at < range.end && self.marks[at] != Mark::Shown {
                if self.marks[at] == Mark::Redacted {
                    marker = REDACTED;
                }
                at += 1;
            }
            out.push_str(marker);
        }
        out
    }
}

/// The interview's words as they may leave. The whole interview is masked at
/// once, so a passage that ends inside a hidden phrase still hides its part.
struct Spoken {
    masked: Masked,
    words: Vec<Range<usize>>,
}

impl Spoken {
    fn new(review: &Review, terms: &[String]) -> Self {
        let mut masked = Masked::new(&join(&review.words), terms);
        let mut at = 0;
        let words: Vec<Range<usize>> = review
            .words
            .iter()
            .map(|word| {
                let range = at..at + word.text.chars().count();
                // The space `join` puts between words.
                at = range.end + 1;
                range
            })
            .collect();
        for (index, range) in words.iter().enumerate() {
            if review.is_hidden(index) {
                masked.name(range.clone());
            }
        }
        Self { masked, words }
    }

    fn text(&self, first: usize, last: usize) -> String {
        self.masked
            .render(self.words[first].start..self.words[last].end)
    }
}

/// The list is asked for by shape so that `without_closing_notes` can tell where
/// the findings end.
const ANSWER_RULE: &str = "Give up to 5 findings as a numbered list, with nothing before or \
     after it. Put each quote in double quotation marks, copied word for word.";

/// The text never says which passages the student quoted, so without this an AI
/// spends a finding on saying it was not given their quotes, or that it cannot
/// check their wording against the source.
///
/// It also writes wording to use or to avoid, such as "students said", which in
/// double marks is checked as a quote nobody said. Single marks are not read.
const TEST_RULE: &str = "Take the passages below as my quotes. I check their wording against the \
     recording myself. Use double quotation marks only for words copied from the passages. Put \
     wording you suggest, or tell me to avoid, in single quotation marks.";

/// Antigravity is a coding agent: unasked, it starts by listing its working
/// folder, which ends the run. It has no setting that takes its tools away.
const NO_TOOLS_RULE: &str =
    "Answer from this text alone. There are no files to look for and no commands to run.";

/// `review` must come from `Review::load_hiding`, so names marked Hidden in My
/// words are already masked.
pub fn build_share(review: &Review, manifest: &Manifest, request: &ShareRequest) -> Result<Share> {
    share_of(review, manifest, request, false)
}

/// For an app that may read locked quotes and nothing else: the labels of quotes
/// not yet locked stay here too.
pub fn build_locked_share(
    review: &Review,
    manifest: &Manifest,
    request: &ShareRequest,
) -> Result<Share> {
    if request.scope != Scope::Locked {
        return Err(Error::Invalid("Only locked quotes can be shared".into()));
    }
    share_of(review, manifest, request, true)
}

fn share_of(
    review: &Review,
    manifest: &Manifest,
    request: &ShareRequest,
    locked_only: bool,
) -> Result<Share> {
    let spoken = Spoken::new(review, &request.hidden);
    let words = &review.words;
    let terms = &request.hidden;
    let question = match request.question {
        Question::Missed => "What did I miss?",
        Question::Test => "Do my quotes hold up?",
        Question::Own => request.own_question.trim(),
    };
    if question.is_empty() {
        return Err(Error::Invalid("Write your question".into()));
    }
    let question = Masked::typed(review, question, terms);

    // A label without a code can be a person's name, so it leaves as a number.
    let names = speaker_names(review, manifest);
    let code = |speaker: Option<&str>| match speaker {
        Some(label)
            if label == INTERVIEWER_LABEL && !manifest.participant_codes.contains_key(label) =>
        {
            "INT".to_string()
        }
        Some(label) => names[label].clone(),
        None => "Speaker".to_string(),
    };
    let line = |first: usize, last: usize| {
        format!(
            "{} {}  {}",
            Masked::typed(review, &code(words[first].speaker.as_deref()), terms),
            clock(words[first].start_ms),
            spoken.text(first, last)
        )
    };

    let turns = crate::transcript::turns(words);
    let lines: Vec<String> = match request.scope {
        Scope::Locked => review
            .highlights
            .iter()
            .filter(|h| h.checked)
            .filter(|h| h.first <= h.last && h.last < words.len())
            .map(|h| line(h.first, h.last))
            .collect(),
        Scope::Picked => turns
            .iter()
            .filter(|turn| request.picked.contains(&(turn.start_ms(), turn.end_ms())))
            .map(|turn| line(turn.first, turn.first + turn.words.len() - 1))
            .collect(),
        Scope::Whole => turns
            .iter()
            .map(|turn| line(turn.first, turn.first + turn.words.len() - 1))
            .collect(),
    };
    if lines.is_empty() {
        return Err(Error::Invalid(
            match request.scope {
                Scope::Locked => "Lock a quote first",
                Scope::Picked => "Tick a passage to share",
                Scope::Whole => "This interview has no words yet",
            }
            .into(),
        ));
    }

    let mut text = format!("Question: {question}\n{ANSWER_RULE}\n");
    if request.question == Question::Test {
        text.push_str(&format!("{TEST_RULE}\n"));
    }
    // Only Antigravity is held to locked quotes.
    if locked_only {
        text.push_str(&format!("{NO_TOOLS_RULE}\n"));
    }
    // A question of the student's own need not be about their labels.
    if request.question != Question::Own {
        let mut labels: Vec<&str> = Vec::new();
        let quoted = review
            .highlights
            .iter()
            .filter(|h| h.checked || !locked_only);
        for label in quoted.flat_map(|h| &h.labels) {
            if !labels.contains(&label.as_str()) {
                labels.push(label);
            }
        }
        if !labels.is_empty() {
            let labels = Masked::typed(review, &labels.join(", "), terms);
            text.push_str(&format!("Labels you used: {labels}\n"));
        }
    }
    text.push('\n');
    text.push_str(&lines.join("\n\n"));
    let hidden = text.matches("[redacted]").count() + text.matches("[name]").count();
    Ok(Share {
        passages: lines.len(),
        question,
        hidden,
        text,
    })
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub finding: String,
    #[serde(default)]
    pub quotes: Vec<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Verdict {
    /// The words stand in one speaker's turn exactly, whatever the case and
    /// punctuation.
    Exact {
        first: usize,
        last: usize,
        turn: usize,
    },
    /// Close to a turn, which reads `said`.
    Differs {
        first: usize,
        turn: usize,
        said: String,
    },
    Missing,
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "CheckedQuoteDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckedQuote {
    pub text: String,
    #[serde(flatten)]
    pub verdict: Verdict,
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "CheckedFindingDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckedFinding {
    pub finding: String,
    pub quotes: Vec<CheckedQuote>,
}

const MAX_FINDINGS: usize = 20;
const MAX_QUOTES: usize = 10;
const MAX_CHARS: usize = 2_000;
/// The longest quote looked for among near matches, to bound the work.
const MAX_NEAR_WORDS: usize = 100;

struct Quoted {
    /// Byte offset of each opening and closing mark, and the words between.
    spans: Vec<(usize, usize, String)>,
    /// A mark was opened and never closed.
    open: bool,
}

/// Words in double quotation marks, in order, across lines.
fn quoted(text: &str) -> Quoted {
    let mut spans = Vec::new();
    let mut open: Option<(usize, char)> = None;
    for (at, c) in text.char_indices() {
        match open {
            Some((from, mark)) => {
                let closes = match mark {
                    '"' => c == '"',
                    '«' => c == '»',
                    _ => c == '”' || c == '“' || c == '"',
                };
                if closes {
                    let words: Vec<&str> = text[from + mark.len_utf8()..at]
                        .split_whitespace()
                        .collect();
                    if !words.is_empty() {
                        spans.push((from, at, words.join(" ")));
                    }
                    open = None;
                }
            }
            None if matches!(c, '"' | '“' | '„' | '«') => open = Some((at, c)),
            None => {}
        }
    }
    Quoted {
        spans,
        open: open.is_some(),
    }
}

/// Whether nothing but a list mark stands before byte `at` on its line.
fn starts_its_line(text: &str, at: usize) -> bool {
    let before = &text[text[..at].rfind('\n').map_or(0, |i| i + 1)..at];
    before
        .trim_start_matches(['-', '*', '•', '>', ' ', '\t'])
        .trim_start_matches(|c: char| c.is_ascii_digit())
        .trim_start_matches(['.', ')', ' '])
        .is_empty()
}

/// Refuses what is over the limits whole: a clipped quote would be checked as
/// though it were the one the app gave.
fn within_limits(findings: &[Finding]) -> Result<()> {
    let long = |text: &String| text.chars().count() > MAX_CHARS;
    if findings.len() > MAX_FINDINGS
        || findings
            .iter()
            .any(|f| f.quotes.len() > MAX_QUOTES || long(&f.finding) || f.quotes.iter().any(long))
    {
        return Err(Error::Invalid(format!(
            "Too long to check. Send up to {MAX_FINDINGS} findings, each with up to \
             {MAX_QUOTES} quotes of {MAX_CHARS} characters."
        )));
    }
    Ok(())
}

/// Text without the markdown an AI writes around its words: code marks, bold and
/// italics. A mark standing alone, or inside a word as in "a_b", is kept.
fn unmarked(text: &str) -> String {
    let text = text.replace('`', "").replace("**", "").replace("__", "");
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            let chars: Vec<char> = line.chars().collect();
            let mut marks = BTreeSet::new();
            for mark in ['*', '_'] {
                let mut open = None;
                for (at, _) in chars.iter().enumerate().filter(|(_, c)| **c == mark) {
                    let before = at.checked_sub(1).map(|i| chars[i]);
                    let after = chars.get(at + 1).copied();
                    let word = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
                    let ink = |c: Option<char>| c.is_some_and(|c| !c.is_whitespace());
                    match open {
                        Some(from) if ink(before) && !word(after) => {
                            marks.extend([from, at]);
                            open = None;
                        }
                        _ if ink(after) && !word(before) => open = Some(at),
                        _ => {}
                    }
                }
            }
            chars
                .iter()
                .enumerate()
                .filter(|(at, _)| !marks.contains(at))
                .map(|(_, c)| c)
                .collect()
        })
        .collect();
    lines.join("\n")
}

/// What follows a list mark: "- ", "• ", "2. " or "2) ". The flag is true for a
/// numbered one.
fn list_item(line: &str) -> Option<(bool, &str)> {
    let line = line.trim_start();
    let number = line.len() - line.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let (numbered, rest) = match number {
        0 => (false, line.strip_prefix(['-', '*', '+', '•'])?),
        1..=3 => (true, line[number..].strip_prefix(['.', ')'])?),
        _ => return None,
    };
    rest.starts_with([' ', '\t'])
        .then(|| (numbered, rest.trim_start()))
}

/// Whether a line is a quote with at most its source, such as "(P02 0:14)".
fn only_a_quote(line: &str) -> bool {
    let line = list_item(line).map_or(line, |(_, rest)| rest).trim();
    if !line.starts_with(['"', '“', '„', '«']) {
        return false;
    }
    // One that closes on a later line has nothing else on this one.
    let Some(&(_, close, _)) = quoted(line).spans.first() else {
        return true;
    };
    let after =
        |text: &'_ str| -> String { text.trim_start_matches([' ', '.', ',', ';']).to_string() };
    let mut rest = after(line[close..].trim_start_matches(['"', '”', '“', '»']));
    // A source in brackets; words after it are the claim again.
    if rest.starts_with(['(', '['])
        && let Some(end) = rest.find([')', ']'])
    {
        rest = after(&rest[end + 1..]);
    }
    rest.starts_with(['-', '–', '—'])
        || rest
            .split_whitespace()
            .all(|word| word.chars().any(|c| c.is_ascii_digit()))
}

/// The pieces of a block that each make their own finding: its outermost list
/// items, numbered ones before bullets so that bullets under a number stay with
/// it. An item that is only a quote stays with what it supports.
fn items(block: &str) -> Vec<&str> {
    let spans = quoted(block).spans;
    let mut marks: Vec<(usize, bool, usize, &str)> = Vec::new();
    let mut at = 0;
    for line in block.split('\n') {
        let quoted_speech = spans
            .iter()
            .any(|(open, close, _)| *open < at && at <= *close);
        if let Some((numbered, _)) = list_item(line)
            && !quoted_speech
        {
            let indent = line.len() - line.trim_start().len();
            marks.push((at, numbered, indent, line));
        }
        at += line.len() + 1;
    }
    let outer = marks.iter().map(|m| m.2).min();
    marks.retain(|m| Some(m.2) == outer);
    let numbered = marks.iter().any(|m| m.1);
    let mut pieces = Vec::new();
    let mut from = 0;
    for (at, _, _, line) in marks.into_iter().filter(|m| m.1 == numbered) {
        if at > from && !only_a_quote(line) {
            pieces.push(&block[from..at - 1]);
            from = at;
        }
    }
    pieces.push(&block[from..]);
    pieces
}

/// The pieces without what an AI adds after its numbered findings, asked not
/// to or not: cautions, a summary, questions. Nothing is dropped unless most
/// items of the list quote and no numbered item further on does, since a list
/// split under headings goes on.
fn without_closing_notes(mut pieces: Vec<&str>) -> Vec<&str> {
    fn first_line(piece: &str) -> Option<&str> {
        piece.lines().find(|line| !line.trim().is_empty())
    }
    let numbered =
        |piece: &str| first_line(piece).is_some_and(|l| matches!(list_item(l), Some((true, _))));
    let quotes = |piece: &str| !quoted(piece).spans.is_empty();
    // An indented piece or a quote on its own belongs to the item above it.
    let continues = |piece: &str| {
        first_line(piece).is_none_or(|line| line.starts_with([' ', '\t']))
            || (quotes(piece) && claim(piece, &quoted(piece).spans).is_empty())
    };
    let Some(start) = pieces.iter().position(|p| numbered(p)) else {
        return pieces;
    };
    let Some(end) = pieces[start..]
        .iter()
        .position(|p| !numbered(p) && !continues(p))
        .map(|length| start + length)
    else {
        return pieces;
    };
    let mut items: Vec<bool> = Vec::new();
    for piece in &pieces[start..end] {
        if numbered(piece) {
            items.push(quotes(piece));
        } else if let Some(item) = items.last_mut() {
            *item |= quotes(piece);
        }
    }
    let quoting = items.iter().filter(|quoting| **quoting).count();
    let goes_on = pieces[end..].iter().any(|p| numbered(p) && quotes(p));
    if items.len() >= 2 && quoting * 2 > items.len() && !goes_on {
        pieces.truncate(end);
    }
    pieces
}

/// A line of an answer as it reads in a finding.
fn plain(line: &str) -> String {
    let line = line.trim().trim_start_matches('#').trim_start();
    // A rule between sections says nothing.
    if line.chars().all(|c| matches!(c, '-' | '*' | '_' | ' ')) {
        return String::new();
    }
    list_item(line)
        .map_or(line, |(_, rest)| rest)
        .trim()
        .to_string()
}

/// Reads an answer pasted back from any AI. Each block of lines is one finding,
/// and each item of a list is one of its own. Notes after a numbered list of
/// findings are not findings.
pub fn parse_answer(answer: &str) -> Result<Vec<Finding>> {
    let answer = unmarked(&answer.replace("\r\n", "\n"));
    let pieces = answer.split("\n\n").flat_map(items).collect();
    let mut findings = read_findings(without_closing_notes(pieces).into_iter())?;
    // A list longer than the limit reads by its paragraphs rather than being refused.
    if findings.len() > MAX_FINDINGS {
        findings = read_findings(answer.split("\n\n"))?;
    }
    if findings.iter().all(|f| f.quotes.is_empty()) {
        return Ok(Vec::new());
    }
    within_limits(&findings)?;
    Ok(findings)
}

/// What a block says beside the lines that are only a quote, perhaps with its
/// source.
fn claim(block: &str, spans: &[(usize, usize, String)]) -> String {
    let mut at = 0;
    let lines: Vec<String> = block
        .split('\n')
        .filter(|line| {
            let (from, to) = (at, at + line.len());
            at = to + 1;
            // A list item that goes on past its quote is the claim itself.
            let says_more = list_item(line).is_some() && !only_a_quote(line);
            says_more
                || !spans.iter().any(|(open, close, _)| {
                    starts_its_line(block, *open) && *open <= to && *close >= from
                })
        })
        .map(plain)
        .filter(|line| !line.is_empty())
        .collect();
    lines.join(" ")
}

/// One finding for each block that says something.
fn read_findings<'a>(blocks: impl Iterator<Item = &'a str>) -> Result<Vec<Finding>> {
    let mut findings: Vec<Finding> = Vec::new();
    for block in blocks {
        let found = quoted(block);
        if found.open {
            return Err(Error::Invalid(
                "A quotation mark is not closed. Fix it and check again.".into(),
            ));
        }
        let claim = claim(block, &found.spans);
        let quotes: Vec<String> = found.spans.into_iter().map(|(_, _, words)| words).collect();
        if quotes.is_empty() {
            if claim.is_empty() || claim.ends_with(':') {
                continue;
            }
        } else if claim.is_empty()
            && let Some(last) = findings.last_mut()
            && last.quotes.is_empty()
        {
            last.quotes = quotes;
            continue;
        }
        findings.push(Finding {
            finding: claim,
            quotes,
        });
    }
    Ok(findings)
}

/// One comparable word and the transcript words it stands for.
struct Token {
    text: String,
    first: usize,
    last: usize,
}

const HIDDEN: &str = "[]";

/// Lowercased runs of letters and digits. A hidden span is one token however
/// many words it covered. An apostrophe inside a word is part of it, since
/// "we'll" is not "well".
fn tokens(text: &str) -> Vec<String> {
    let text = text
        .replace("[redacted]", " \u{1} ")
        .replace("[name]", " \u{1} ")
        .replace(['’', '‘'], "'")
        .to_lowercase();
    let mut out: Vec<String> = text
        .split(|c: char| !c.is_alphanumeric() && c != '\'' && c != '\u{1}')
        .map(|s| s.trim_matches('\''))
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s == "\u{1}" {
                HIDDEN.into()
            } else {
                s.into()
            }
        })
        .collect();
    out.dedup_by(|a, b| a == HIDDEN && b == HIDDEN);
    out
}

fn turn_tokens(first: usize, len: usize, spoken: &Spoken) -> Vec<Token> {
    let mut out: Vec<Token> = Vec::new();
    for index in first..first + len {
        for text in tokens(&spoken.text(index, index)) {
            match out.last_mut() {
                Some(last) if last.text == HIDDEN && text == HIDDEN => last.last = index,
                _ => out.push(Token {
                    text,
                    first: index,
                    last: index,
                }),
            }
        }
    }
    out
}

struct Near {
    cost: usize,
    matched: usize,
    start: usize,
    end: usize,
}

/// The stretch of `said` closest to `quote`, by edits counted in words.
fn nearest(quote: &[String], said: &[Token]) -> Option<Near> {
    // (edits, words matched, where the stretch starts), one column per word said.
    let mut column: Vec<(usize, usize, usize)> = (0..=quote.len()).map(|i| (i, 0, 0)).collect();
    let mut best: Option<Near> = None;
    for (j, token) in said.iter().enumerate() {
        let mut diagonal = column[0];
        column[0] = (0, 0, j + 1);
        for i in 1..=quote.len() {
            let same = quote[i - 1] == token.text;
            let step = (
                diagonal.0 + usize::from(!same),
                diagonal.1 + usize::from(same),
                diagonal.2,
            );
            diagonal = column[i];
            let skip_said = (column[i].0 + 1, column[i].1, column[i].2);
            let skip_quote = (column[i - 1].0 + 1, column[i - 1].1, column[i - 1].2);
            column[i] = [step, skip_said, skip_quote]
                .into_iter()
                .min_by_key(|&(cost, matched, _)| (cost, usize::MAX - matched))
                .unwrap_or(step);
        }
        let (cost, matched, start) = column[quote.len()];
        if start <= j
            && best
                .as_ref()
                .is_none_or(|b| (cost, b.matched) < (b.cost, matched))
        {
            best = Some(Near {
                cost,
                matched,
                start,
                end: j,
            });
        }
    }
    best
}

/// The whole sentences holding `first..=last` within `turn`.
fn sentences(words: &[Word], turn: (usize, usize), first: usize, last: usize) -> (usize, usize) {
    let ends = |i: usize| words[i].text.ends_with(['.', '?', '!']);
    let from = (turn.0..first)
        .rev()
        .find(|&i| ends(i))
        .map_or(turn.0, |i| i + 1);
    let to = (last..=turn.1).find(|&i| ends(i)).unwrap_or(turn.1);
    (from, to)
}

/// Checks every quote against what was said, with the same words hidden as in
/// the text that was shared.
pub fn check_findings(
    review: &Review,
    terms: &[String],
    findings: &[Finding],
) -> Vec<CheckedFinding> {
    let spoken = Spoken::new(review, terms);
    let words = &review.words;
    let turns: Vec<((usize, usize), Vec<Token>)> = crate::transcript::turns(words)
        .iter()
        .map(|t| {
            (
                (t.first, t.first + t.words.len() - 1),
                turn_tokens(t.first, t.words.len(), &spoken),
            )
        })
        .collect();
    let check = |quote: &str| {
        let wanted = tokens(quote);
        if wanted.is_empty() {
            return Verdict::Missing;
        }
        for (turn, (_, said)) in turns.iter().enumerate() {
            for window in said.windows(wanted.len()) {
                if !window.iter().zip(&wanted).all(|(a, b)| a.text == *b) {
                    continue;
                }
                let (first, last) = (window[0].first, window[window.len() - 1].last);
                // A match that begins or ends inside a word is not those words.
                if tokens(&spoken.text(first, last)) == wanted {
                    return Verdict::Exact { first, last, turn };
                }
            }
        }
        if wanted.len() > MAX_NEAR_WORDS {
            return Verdict::Missing;
        }
        let close = turns
            .iter()
            .enumerate()
            .filter_map(|(turn, (range, said))| {
                nearest(&wanted, said).map(|near| (turn, *range, said, near))
            })
            .filter(|(_, _, _, n)| n.cost * 2 <= wanted.len() && n.matched >= 2)
            .min_by_key(|(_, _, _, n)| (n.cost, usize::MAX - n.matched));
        match close {
            Some((turn, range, said, near)) => {
                let (from, to) =
                    sentences(words, range, said[near.start].first, said[near.end].last);
                Verdict::Differs {
                    first: from,
                    turn,
                    said: spoken.text(from, to),
                }
            }
            None => Verdict::Missing,
        }
    };
    findings
        .iter()
        .map(|f| CheckedFinding {
            finding: Masked::typed(review, &f.finding, terms),
            quotes: f
                .quotes
                .iter()
                .map(|q| CheckedQuote {
                    text: q.clone(),
                    verdict: check(q),
                })
                .collect(),
        })
        .collect()
}

mod record;
pub use record::*;

#[cfg(test)]
mod tests;
