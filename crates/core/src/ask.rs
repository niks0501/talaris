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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Question {
    Missed,
    Test,
    Own,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Locked,
    Picked,
    Whole,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub finding: String,
    #[serde(default)]
    pub quotes: Vec<String>,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckedQuote {
    pub text: String,
    #[serde(flatten)]
    pub verdict: Verdict,
}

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

/// One time text left this PC, or was made readable to an AI app.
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Found {
    pub start_ms: u64,
    pub end_ms: u64,
    pub app: String,
}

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
        let _lock = FileLock::acquire(&job_dir.join("ask_ai.lock"))?;
        let mut record = Self::load(job_dir)?;
        change(&mut record);
        write_json(&job_dir.join(ASK_FILE), &record)?;
        Ok(record)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The words of the made-up sample interview in the approved prototype.
    const TURNS: [(&str, &str); 4] = [
        (
            "Interviewer",
            "What do you like about working in the library?",
        ),
        (
            "Participant 1",
            "It is quiet, and nobody asks me to help with the dishes.",
        ),
        ("Interviewer", "What do you do after it closes?"),
        (
            "Participant 1",
            "I walk to my aunt’s shop. Ate Liza lets me use her wifi if I watch the counter.",
        ),
    ];

    fn review() -> Review {
        let mut words = Vec::new();
        for (segment, (speaker, text)) in TURNS.iter().enumerate() {
            for text in text.split(' ') {
                let at = words.len() as u64 * 500;
                words.push(Word {
                    text: text.into(),
                    start_ms: at,
                    end_ms: at + 400,
                    segment: segment as u32,
                    speaker: Some((*speaker).into()),
                    p: None,
                    speaker_source: None,
                    speaker_unsure: false,
                });
            }
        }
        let mut review = Review {
            words,
            ..Review::default()
        };
        review.highlights.push(crate::transcript::Highlight {
            first: 9,
            last: 20,
            checked: true,
            labels: vec!["Quiet".into()],
            ..Default::default()
        });
        review
    }

    fn manifest() -> Manifest {
        let mut manifest: Manifest =
            serde_json::from_str(r#"{"interview_id":"INT-Library-01"}"#).unwrap();
        manifest.display_name = Some("Liza at the library".into());
        manifest
            .participant_codes
            .insert("Participant 1".into(), "P02".into());
        manifest
    }

    fn request(question: Question, scope: Scope, hidden: &[&str]) -> ShareRequest {
        ShareRequest {
            question,
            own_question: "Why does Ate Liza matter?".into(),
            scope,
            picked: vec![(10_500, 13_900)],
            hidden: hidden.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    /// Intent: TALA-62, the box shows every word that leaves; a hidden word
    /// appears nowhere in it; sound, the interview's name and notes never go.
    #[test]
    fn the_shared_text_is_the_question_labels_codes_times_and_words() {
        let share = build_share(
            &review(),
            &manifest(),
            &request(Question::Missed, Scope::Whole, &["Ate Liza"]),
        )
        .unwrap();
        assert_eq!(
            share.text,
            "Question: What did I miss?\n\
             Give up to 5 findings as a numbered list, with nothing before or after it. \
             Put each quote in double quotation marks, copied word for word.\n\
             Labels you used: Quiet\n\
             \n\
             INT 0:00  What do you like about working in the library?\n\
             \n\
             P02 0:04  It is quiet, and nobody asks me to help with the dishes.\n\
             \n\
             INT 0:10  What do you do after it closes?\n\
             \n\
             P02 0:14  I walk to my aunt’s shop. [redacted] lets me use her wifi if I watch the counter."
        );
        assert_eq!((share.passages, share.hidden), (4, 1));
    }

    /// Intent: TALA-62, the smallest text a question needs, and hidden words
    /// gone from the student's own question too.
    #[test]
    fn locked_and_picked_share_only_their_passages() {
        let locked = build_share(
            &review(),
            &manifest(),
            &request(Question::Test, Scope::Locked, &[]),
        )
        .unwrap();
        assert!(locked.text.ends_with(
            "word for word.\n\
             Take the passages below as my quotes. I check their wording against the recording myself. \
             Use double quotation marks only for words copied from the passages. Put wording you \
             suggest, or tell me to avoid, in single quotation marks.\n\
             Labels you used: Quiet\n\
             \n\
             P02 0:04  It is quiet, and nobody asks me to help with the dishes."
        ));
        let picked = build_share(
            &review(),
            &manifest(),
            &request(Question::Own, Scope::Picked, &["Ate Liza"]),
        )
        .unwrap();
        assert_eq!(picked.question, "Why does [redacted] matter?");
        assert!(
            picked
                .text
                .ends_with("word for word.\n\nINT 0:10  What do you do after it closes?")
        );
    }

    /// Intent: TALA-62, the captain's choice that Antigravity reads only quotes
    /// already locked for the chapter.
    #[test]
    fn a_locked_only_share_leaves_unlocked_labels_and_wider_scopes_behind() {
        let mut review = review();
        review.highlights.push(crate::transcript::Highlight {
            first: 0,
            last: 3,
            checked: false,
            labels: vec!["Hard parts".into()],
            ..Default::default()
        });
        let request_locked = request(Question::Test, Scope::Locked, &[]);
        let share = build_locked_share(&review, &manifest(), &request_locked).unwrap();
        assert!(share.text.ends_with(
            "Labels you used: Quiet\n\nP02 0:04  It is quiet, and nobody asks me to help with the dishes."
        ));
        // TALA-64: the real agy ran a folder listing before answering.
        assert!(share.text.contains(
            "\nAnswer from this text alone. There are no files to look for and no commands to run.\n"
        ));
        for scope in [Scope::Whole, Scope::Picked] {
            let wider = request(Question::Missed, scope, &[]);
            assert!(build_locked_share(&review, &manifest(), &wider).is_err());
        }
    }

    fn verdict(quote: &str, hidden: &[String]) -> Verdict {
        let finding = Finding {
            finding: "x".into(),
            quotes: vec![quote.into()],
        };
        check_findings(&review(), hidden, &[finding])[0].quotes[0]
            .verdict
            .clone()
    }

    /// Intent: TALA-62, every returned quote shows Word for word, Words differ
    /// with the real words, or Not in this interview.
    #[test]
    fn a_quote_is_word_for_word_differs_or_is_missing() {
        assert_eq!(
            verdict("nobody asks me to help with the dishes", &[]),
            Verdict::Exact {
                first: 13,
                last: 20,
                turn: 1
            }
        );
        assert_eq!(
            verdict("nobody ever asks me to do the dishes", &[]),
            Verdict::Differs {
                first: 9,
                turn: 1,
                said: "It is quiet, and nobody asks me to help with the dishes.".into()
            }
        );
        assert_eq!(
            verdict("I am scared to walk home at night", &[]),
            Verdict::Missing
        );
        // Two speakers' words are not one person's quote.
        assert_ne!(
            std::mem::discriminant(&verdict("the dishes. What do you do", &[])),
            std::mem::discriminant(&Verdict::Exact {
                first: 0,
                last: 0,
                turn: 0
            })
        );
    }

    /// Intent: TALA-62, the AI only ever saw the hidden form, so a quote of it
    /// still matches what was said.
    #[test]
    fn a_quote_holding_a_hidden_word_matches_as_shared() {
        assert_eq!(
            verdict("[redacted] lets me use her wifi", &["Ate Liza".into()]),
            Verdict::Exact {
                first: 34,
                last: 40,
                turn: 3
            }
        );
    }

    /// Intent: hiding more must never reveal a surname beside a hidden first name.
    #[test]
    fn hiding_a_first_name_in_my_words_does_not_reveal_the_surname() {
        let job = tempfile::tempdir().unwrap();
        let mut said = review();
        said.words.truncate(9);
        for (word, text) in said
            .words
            .iter_mut()
            .zip("I study with Maria Santos at the town library.".split(' '))
        {
            word.text = text.into();
        }
        said.highlights.clear();
        write_json(&job.path().join("transcript.json"), &said).unwrap();
        write_json(
            &job.path().join("raw_transcript.json"),
            &serde_json::json!({
                "schema_version": 1,
                "model": "ggml-small.bin",
                "language": "en",
                "words": said.words,
            }),
        )
        .unwrap();
        let my_words: Vec<crate::my_words::MyWordEntry> =
            serde_json::from_str(r#"[{"text":"Maria","hidden":true}]"#).unwrap();
        let review = Review::load_hiding(job.path(), &my_words).unwrap();
        let mut asked = request(Question::Own, Scope::Whole, &["Maria Santos"]);
        asked.own_question = "Who is Maria Santos?".into();
        let share = build_share(&review, &manifest(), &asked).unwrap();
        assert_eq!(share.question, "Who is [redacted]?");
        assert!(
            share
                .text
                .ends_with("I study with [redacted] at the town library."),
            "{}",
            share.text
        );
    }

    /// Intent: TALA-62, a hidden word appears nowhere outside this PC.
    #[test]
    fn a_passage_ending_inside_a_hidden_phrase_hides_its_part() {
        let mut review = review();
        // "… to my aunt’s shop. Ate" ends between the two words of the name.
        review.highlights[0].first = 29;
        review.highlights[0].last = 34;
        let share = build_share(
            &review,
            &manifest(),
            &request(Question::Test, Scope::Locked, &["Ate Liza"]),
        )
        .unwrap();
        assert!(
            share.text.ends_with("my aunt’s shop. [redacted]"),
            "{}",
            share.text
        );
    }

    /// Intent: TALA-62, any other AI works by copy and paste back.
    #[test]
    fn a_pasted_answer_reads_as_findings_with_their_quotes() {
        let answer = "Here are two findings:\r\n\r\n\
            **1. Closing time moves study.** \"Quiet\" is not enough.\r\n\
            - \"lets me use her wifi\" (P02 0:14)\r\n\r\n\
            Walking home late feels unsafe, as in “I am scared to walk home”.";
        assert_eq!(
            parse_answer(answer).unwrap(),
            vec![
                Finding {
                    finding: "Closing time moves study. \"Quiet\" is not enough.".into(),
                    quotes: vec!["Quiet".into(), "lets me use her wifi".into()],
                },
                Finding {
                    finding: "Walking home late feels unsafe, as in “I am scared to walk home”."
                        .into(),
                    quotes: vec!["I am scared to walk home".into()],
                },
            ]
        );
        assert_eq!(parse_answer("Your themes look sound.").unwrap(), Vec::new());
    }

    /// Intent: TALA-127, wording an AI suggests is not listed as a quote when it
    /// stands in the marks the shared text asks for.
    #[test]
    fn wording_in_single_marks_is_not_read_as_a_quote() {
        let findings = parse_answer(
            "1. \"nobody asks me\" holds up. Write 'one participant said', not 'students want'.",
        )
        .unwrap();
        assert_eq!(findings[0].quotes, vec!["nobody asks me"]);
    }

    /// Intent: TALA-72, a listed answer shows one finding per item, with no stray
    /// markdown, and every quote in it is still checked. The shape is a real
    /// Antigravity answer.
    #[test]
    fn each_listed_item_is_its_own_finding_without_markdown() {
        let answer = "Partially. It is thin.\n\n\
            1. **Quietness:** At P02 0:04, `\"It is quiet\"` states it.\n\
            2. **Chores:** `\"nobody asks me to help with the dishes.\"` is about *being left alone*.\n\
            3. **No place:** it never names a _place_.\n   - not the library\n\
            4. `\"with the dishes\"` is all the evidence there is.";
        let findings = parse_answer(answer).unwrap();
        let said: Vec<(&str, Vec<&str>)> = findings
            .iter()
            .map(|f| {
                let quotes = f.quotes.iter().map(String::as_str).collect();
                (f.finding.as_str(), quotes)
            })
            .collect();
        assert_eq!(
            said,
            [
                ("Partially. It is thin.", vec![]),
                (
                    "Quietness: At P02 0:04, \"It is quiet\" states it.",
                    vec!["It is quiet"]
                ),
                (
                    "Chores: \"nobody asks me to help with the dishes.\" is about being left alone.",
                    vec!["nobody asks me to help with the dishes."]
                ),
                ("No place: it never names a place. not the library", vec![]),
                (
                    "\"with the dishes\" is all the evidence there is.",
                    vec!["with the dishes"]
                ),
            ]
        );
        assert!(
            check_findings(&review(), &[], &findings)
                .iter()
                .flat_map(|f| &f.quotes)
                .all(|q| matches!(q.verdict, Verdict::Exact { .. }))
        );
    }

    /// Intent: TALA-72, bullets split too, a quote listed under a claim stays with
    /// it, and a mark that is not markdown is kept.
    #[test]
    fn bulleted_claims_split_and_keep_their_listed_quotes() {
        let answer = "- Home is busy.\n- \"nobody asks me\" (P02 0:04)\n\
            • Rated 5 * 4 in file_name_a.\n- \"my aunt’s shop\", P02 0:14\n\
            - \"the counter\" (P02 0:14) is a trade.";
        assert_eq!(
            parse_answer(answer).unwrap(),
            vec![
                Finding {
                    finding: "Home is busy.".into(),
                    quotes: vec!["nobody asks me".into()],
                },
                Finding {
                    finding: "Rated 5 * 4 in file_name_a.".into(),
                    quotes: vec!["my aunt’s shop".into()],
                },
                Finding {
                    finding: "\"the counter\" (P02 0:14) is a trade.".into(),
                    quotes: vec!["the counter".into()],
                },
            ]
        );
    }

    /// Intent: TALA-116, an answer asked for up to 5 findings shows its
    /// findings, not its closing advice or questions. The first two shapes are
    /// real Claude answers on a made-up interview.
    #[test]
    fn notes_after_the_numbered_findings_are_not_findings() {
        let count = |answer: &str| parse_answer(answer).unwrap().len();
        let cautions = "I can't check yours yet. These are supported by exact quotes:\n\n\
            1. **The library is better (0:03).** \"It is quiet\"\n\n\
            2. **Home is shared (0:14).** \"ask me to help\"\n\n\
            **Limits on what these quotes can support:**\n\
            - They come from one participant, so say \"P01 said\", not \"students said\".\n\
            - P01 doesn't say where.";
        assert_eq!(count(cautions), 2);
        let summary = "I can't tell what you already caught.\n\n\
            1. **Space matters.** The table is shared.\n   \"It is quiet\"\n\n\
            2. **Lighting too.** You could ask about it.\n   \"ask me to help\"\n\n\
            **Overall:** P01 seems to lack a place, so treat these as leads.";
        // Its opening line is not a closing note.
        assert_eq!(count(summary), 3);
        let questions = "1. Quiet: \"It is quiet\"\n\n2. Chores.\n\n\"ask me to help\"\n\n\
            Questions to ask next:\n\n1. Was it once?\n2. Where now?\n\n\
            Paste your quotes and I'll check them.";
        assert_eq!(count(questions), 2);
    }

    /// Intent: TALA-116, only closing notes leave; findings under headings or
    /// outside a list are all still read and checked.
    #[test]
    fn findings_that_are_not_one_numbered_list_are_all_read() {
        let count = |answer: &str| parse_answer(answer).unwrap().len();
        // Grouped under headings, the numbering going on or starting again.
        for next in ["3", "1"] {
            let grouped =
                format!("1. A \"one\"\n2. B \"two\"\n\nWeak themes:\n\n{next}. C \"three\"");
            assert_eq!(count(&grouped), 3, "{grouped}");
        }
        // Each item's explanation is a paragraph of its own.
        let explained = "1. Quiet\n\nThey say \"it is quiet\".\n\n\
            2. Chores\n\nThey say \"ask me\".\n\nThis is the thinnest.";
        assert_eq!(count(explained), 5);
        // A numbered list that quotes nothing is not the findings.
        let steps = "Quiet: \"it is quiet\"\n\n1. Listen.\n2. Lock.\n\nChores: \"ask me\"";
        assert_eq!(count(steps), 4);
    }

    /// Intent: TALA-62, every returned quote is checked, one over two lines too,
    /// and nothing over the limits is checked as though it were whole.
    #[test]
    fn no_quote_is_dropped_or_cut_short() {
        let answer = "She said \"No\" to it.\n- \"nobody asks me\nto help\"";
        assert_eq!(
            parse_answer(answer).unwrap(),
            vec![Finding {
                finding: "She said \"No\" to it.".into(),
                quotes: vec!["No".into(), "nobody asks me to help".into()],
            }]
        );
        assert!(parse_answer("Home is loud: \"nobody asks me").is_err());
        let finding = |quotes: usize, length: usize| Finding {
            finding: "x".into(),
            quotes: vec!["a".repeat(length); quotes],
        };
        assert!(within_limits(&vec![finding(10, 2_000); 20]).is_ok());
        for over in [
            vec![finding(11, 1)],
            vec![finding(1, 2_001)],
            vec![finding(1, 1); 21],
        ] {
            assert!(within_limits(&over).is_err());
        }
        // TALA-72: a long list reads by its paragraphs instead of being refused.
        let listed = format!("{}- \"a b\" holds.", "- A point.\n".repeat(20));
        assert_eq!(parse_answer(&listed).unwrap().len(), 1);
        // A pasted answer is held to the same limit, not cut to it.
        assert!(parse_answer(&"\"a b\"\n\n".repeat(21)).is_err());
    }

    /// Intent: TALA-62, only a word-for-word quote may be used.
    #[test]
    fn a_changed_or_partial_word_is_not_word_for_word() {
        let mut said = review();
        said.words[1].text = "we’ll".into();
        said.words[2].text = "un-paid".into();
        let exact = |quote: &str| {
            let finding = Finding {
                finding: "x".into(),
                quotes: vec![quote.into()],
            };
            matches!(
                check_findings(&said, &[], &[finding])[0].quotes[0].verdict,
                Verdict::Exact { .. }
            )
        };
        assert!(exact("What we'll un-paid like"));
        assert!(!exact("What well un-paid like"));
        assert!(!exact("paid like about"));
    }

    /// Intent: TALA-62, speakers leave as codes, never as the names given to them.
    #[test]
    fn a_speaker_without_a_code_leaves_as_a_number() {
        let mut said = review();
        for word in &mut said.words {
            if word.speaker.as_deref() == Some("Participant 1") {
                word.speaker = Some("Maria".into());
            }
        }
        let share = build_share(
            &said,
            &manifest(),
            &request(Question::Missed, Scope::Whole, &[]),
        )
        .unwrap();
        assert!(
            share.text.contains("\nSpeaker 2 0:04  It is quiet"),
            "{}",
            share.text
        );
        assert!(!share.text.contains("Maria"));
    }

    /// Intent: TALA-81, each interview keeps its findings history, and a record
    /// saved by the release before it still opens.
    #[test]
    fn every_answer_is_kept_newest_first_after_the_one_from_an_older_record() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(ASK_FILE),
            r#"{"keep_on_pc":false,"shares":[],"answer":{"app":"Claude","at_unix_ms":5,"findings":[],"hidden":["Liza"],"share_id":"one"},"found":[]}"#,
        )
        .unwrap();
        let answer = |at_unix_ms, share: Option<&str>| Answer {
            app: "ChatGPT".into(),
            at_unix_ms,
            findings: Vec::new(),
            hidden: Vec::new(),
            share_id: share.map(str::to_string),
            question: "What did I miss?".into(),
        };
        let record = AskRecord::update(dir.path(), |record| {
            record.take_answer(answer(6, Some("two")));
            // Answered again for the same share.
            record.take_answer(answer(7, Some("two")));
            // Two pasted answers name no share, and both are kept.
            record.take_answer(answer(8, None));
            record.take_answer(answer(9, None));
        })
        .unwrap();
        assert_eq!(record.answer.as_ref().unwrap().at_unix_ms, 9);
        let earlier: Vec<u64> = record.earlier.iter().map(|a| a.at_unix_ms).collect();
        assert_eq!(earlier, [8, 7, 5]);
        assert_eq!(record.answered_at(5).unwrap().hidden, ["Liza"]);
        assert_eq!(record.answered_at(9).unwrap().share_id, None);
        assert!(record.answered_at(6).is_none());
    }
}
