//! Documents, subtitles and copyable text made from the reviewed transcript.
//! The wording is never changed; only the prompt pack removes what it is told to.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::io::Cursor;
use std::path::Path;

use docx_rs::{Docx, Paragraph, Run, Style, StyleType};
use serde::{Deserialize, Serialize};

use crate::error::{Error, IoContext, Result};
use crate::fsutil::{parent_of, synced_folder_reason, write_atomic};
use crate::manifest::{MANIFEST_FILE, Manifest};
use crate::my_words::MyWordEntry;
use crate::recording::STATE_FILE;
use crate::transcript::{Highlight, RAW_FILE, Review, Word, join};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Docx,
    Markdown,
    Txt,
    Json,
    Srt,
    Vtt,
}

impl ExportFormat {
    pub const ALL: [Self; 6] = [
        Self::Docx,
        Self::Markdown,
        Self::Txt,
        Self::Json,
        Self::Srt,
        Self::Vtt,
    ];

    pub fn extension(self) -> &'static str {
        match self {
            Self::Docx => "docx",
            Self::Markdown => "md",
            Self::Txt => "txt",
            Self::Json => "json",
            Self::Srt => "srt",
            Self::Vtt => "vtt",
        }
    }
}

/// `m:ss`, or `h:mm:ss` from one hour.
pub fn clock(ms: u64) -> String {
    let seconds = ms / 1000;
    let (h, m, s) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

fn subtitle_time(ms: u64, separator: char) -> String {
    format!(
        "{:02}:{:02}:{:02}{separator}{:03}",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}

/// What each speaker label is called outside the app: its participant code, or
/// an anonymous number in order of first speaking. A label may be a real name,
/// so it is never written out.
fn speaker_names(review: &Review, manifest: &Manifest) -> BTreeMap<String, String> {
    let mut names = BTreeMap::new();
    for label in review.words.iter().filter_map(|w| w.speaker.as_ref()) {
        let number = names.len() + 1;
        names.entry(label.clone()).or_insert_with(|| {
            manifest
                .participant_codes
                .get(label)
                .cloned()
                .unwrap_or_else(|| format!("Speaker {number}"))
        });
    }
    names
}

pub fn render(format: ExportFormat, review: &Review, manifest: &Manifest) -> Result<Vec<u8>> {
    let masked = Review {
        words: review.masked_words(),
        ..Review::default()
    };
    Ok(match format {
        ExportFormat::Docx => docx(&masked, manifest)?,
        ExportFormat::Markdown => markdown(&masked, manifest).into_bytes(),
        ExportFormat::Txt => text(&masked, manifest).into_bytes(),
        ExportFormat::Json => json(&masked, manifest)?,
        ExportFormat::Srt => subtitles(&masked, manifest, false).into_bytes(),
        ExportFormat::Vtt => subtitles(&masked, manifest, true).into_bytes(),
    })
}

/// Writes one export to `dest` and remembers the format for next time.
pub fn save(
    job_dir: &Path,
    format: ExportFormat,
    dest: &Path,
    my_words: &[MyWordEntry],
) -> Result<()> {
    if format == ExportFormat::Markdown {
        check_notes_folder(dest)?;
    }
    check_outside_jobs(dest)?;
    let manifest = Manifest::load(job_dir)?;
    let bytes = render(format, &Review::load_hiding(job_dir, my_words)?, &manifest)?;
    write_atomic(dest, &bytes)?;
    Manifest::update(job_dir, |m| m.last_export_format = Some(format))?;
    Ok(())
}

/// Writes the checked highlights as Markdown into a local notes folder.
pub fn save_highlights(job_dir: &Path, dest: &Path, my_words: &[MyWordEntry]) -> Result<()> {
    check_notes_folder(dest)?;
    check_outside_jobs(dest)?;
    let text = highlights_markdown(
        &Review::load_hiding(job_dir, my_words)?,
        &Manifest::load(job_dir)?,
    )?;
    write_atomic(dest, text.as_bytes())
}

fn check_notes_folder(dest: &Path) -> Result<()> {
    let folder = parent_of(dest);
    if let Some(reason) = synced_folder_reason(folder) {
        return Err(Error::Invalid(format!(
            "choose a local notes folder that is not synced: {reason}"
        )));
    }
    if !folder.is_dir() {
        return Err(Error::Invalid("the notes folder does not exist".into()));
    }
    Ok(())
}

/// Refuses any folder of a job, so no export can replace a recording, a raw
/// transcript or other job state. The folder is resolved first, which sees
/// through short names, links, `..` and letter case.
fn check_outside_jobs(dest: &Path) -> Result<()> {
    let folder = parent_of(dest);
    let real = fs::canonicalize(folder).at(folder)?;
    let is_job = |dir: &Path| {
        [MANIFEST_FILE, STATE_FILE, RAW_FILE]
            .iter()
            .any(|file| dir.join(file).exists())
    };
    if real.ancestors().any(is_job) {
        return Err(Error::Invalid(
            "choose a folder outside the interview's job folder".into(),
        ));
    }
    Ok(())
}

/// `[time] speaker` for labelled turns, `[time]` alone otherwise.
fn heading(names: &BTreeMap<String, String>, start_ms: u64, speaker: Option<&str>) -> String {
    match speaker.and_then(|label| names.get(label)) {
        Some(name) => format!("[{}] {name}", clock(start_ms)),
        None => format!("[{}]", clock(start_ms)),
    }
}

fn text(review: &Review, manifest: &Manifest) -> String {
    let names = speaker_names(review, manifest);
    let mut out = format!("{}\n", manifest.interview_id);
    for turn in review.turns() {
        let head = heading(&names, turn.start_ms(), turn.speaker);
        let _ = write!(out, "\n{head}\n{}\n", turn.text());
    }
    out
}

fn markdown(review: &Review, manifest: &Manifest) -> String {
    let names = speaker_names(review, manifest);
    let mut out = format!("# {}\n", manifest.interview_id);
    for turn in review.turns() {
        match turn.speaker {
            Some(_) => {
                let head = heading(&names, turn.start_ms(), turn.speaker);
                let _ = write!(out, "\n## {head}\n\n{}\n", turn.text());
            }
            None => {
                let _ = write!(out, "\n**[{}]** {}\n", clock(turn.start_ms()), turn.text());
            }
        }
    }
    out
}

fn docx(review: &Review, manifest: &Manifest) -> Result<Vec<u8>> {
    let heading_style = |id: &str, name: &str, size: usize| {
        Style::new(id, StyleType::Paragraph)
            .name(name)
            .size(size)
            .bold()
    };
    let names = speaker_names(review, manifest);
    let paragraph = |text: &str| Paragraph::new().add_run(Run::new().add_text(text));
    let mut document = Docx::new()
        .add_style(heading_style("Heading1", "heading 1", 32))
        .add_style(heading_style("Heading2", "heading 2", 24))
        .add_paragraph(paragraph(&manifest.interview_id).style("Heading1"));
    for turn in review.turns() {
        document = match turn.speaker {
            Some(_) => {
                let head = heading(&names, turn.start_ms(), turn.speaker);
                document
                    .add_paragraph(paragraph(&head).style("Heading2"))
                    .add_paragraph(paragraph(&turn.text()))
            }
            None => {
                let line = format!("[{}] {}", clock(turn.start_ms()), turn.text());
                document.add_paragraph(paragraph(&line))
            }
        };
    }
    let mut bytes = Cursor::new(Vec::new());
    document
        .build()
        .pack(&mut bytes)
        .map_err(|e| Error::Invalid(format!("cannot build the Word document: {e}")))?;
    Ok(bytes.into_inner())
}

#[derive(Serialize)]
struct JsonExport<'a> {
    interview_id: &'a str,
    turns: Vec<JsonTurn<'a>>,
}

#[derive(Serialize)]
struct JsonTurn<'a> {
    speaker: Option<String>,
    start_ms: u64,
    end_ms: u64,
    text: String,
    words: &'a [Word],
}

fn json(review: &Review, manifest: &Manifest) -> Result<Vec<u8>> {
    // Word entries carry the speaker's label, which may be a name; only the
    // code belongs in an export.
    let names = speaker_names(review, manifest);
    let mut coded = review.words.clone();
    for word in &mut coded {
        word.speaker = word.speaker.take().and_then(|l| names.get(&l).cloned());
    }
    let turns = crate::transcript::turns(&coded)
        .into_iter()
        .map(|turn| JsonTurn {
            speaker: turn.speaker.map(str::to_string),
            start_ms: turn.start_ms(),
            end_ms: turn.end_ms(),
            text: turn.text(),
            words: turn.words,
        })
        .collect();
    serde_json::to_vec_pretty(&JsonExport {
        interview_id: &manifest.interview_id,
        turns,
    })
    .map_err(|e| Error::Invalid(format!("cannot build the JSON export: {e}")))
}

/// A cue per recognizer phrase, split again where the speaker changes.
fn subtitles(review: &Review, manifest: &Manifest, vtt: bool) -> String {
    let names = speaker_names(review, manifest);
    let mut out = String::from(if vtt { "WEBVTT\n\n" } else { "" });
    let cues = review
        .words
        .chunk_by(|a, b| a.segment == b.segment && a.speaker == b.speaker);
    for (index, cue) in cues.enumerate() {
        let (start, end) = (cue[0].start_ms, cue[cue.len() - 1].end_ms);
        let mut line = join(cue);
        if let Some(name) = cue[0].speaker.as_ref().and_then(|l| names.get(l)) {
            line = format!("{name}: {line}");
        }
        let separator = if vtt { '.' } else { ',' };
        if vtt {
            line = line.replace('&', "&amp;").replace('<', "&lt;");
        } else {
            let _ = writeln!(out, "{}", index + 1);
        }
        let _ = write!(
            out,
            "{} --> {}\n{line}\n\n",
            subtitle_time(start, separator),
            subtitle_time(end.max(start + 1), separator)
        );
    }
    out
}

/// A checked passage's masked text, participant code and time range.
pub(crate) fn checked_passage(
    review: &Review,
    manifest: &Manifest,
    highlight: &Highlight,
) -> Result<(String, String, String)> {
    if !highlight.checked {
        return Err(Error::Invalid(
            "check this passage against the audio before quoting it".into(),
        ));
    }
    let words = review.masked_slice(highlight.first, highlight.last)?;
    let raw_words = review.highlighted(highlight)?;
    if raw_words.iter().any(|w| w.speaker != raw_words[0].speaker) {
        return Err(Error::Invalid(
            "this passage has two speakers; quote each one separately".into(),
        ));
    }
    // Only with no labels anywhere is a single participant unambiguous.
    let code = match &raw_words[0].speaker {
        Some(label) => manifest.participant_codes.get(label),
        None if review.words.iter().all(|w| w.speaker.is_none()) => {
            let mut codes = manifest.participant_codes.values();
            codes.next().filter(|_| codes.next().is_none())
        }
        None => None,
    }
    .ok_or_else(|| Error::Invalid("give this speaker a participant code first".into()))?;
    let range = format!(
        "{}–{}",
        clock(raw_words[0].start_ms),
        clock(raw_words[raw_words.len() - 1].end_ms)
    );
    Ok((join(&words), code.clone(), range))
}

fn highlight(review: &Review, index: usize) -> Result<&Highlight> {
    review
        .highlights
        .get(index)
        .ok_or_else(|| Error::Invalid("no such highlight".into()))
}

/// `“words” — P03 · 18:39–18:46 · Interview 04`
pub fn coded_quote(review: &Review, manifest: &Manifest, index: usize) -> Result<String> {
    let (text, code, range) = checked_passage(review, manifest, highlight(review, index)?)?;
    Ok(format!(
        "“{text}” — {code} · {range} · {}",
        manifest.interview_id
    ))
}

pub fn highlights_markdown(review: &Review, manifest: &Manifest) -> Result<String> {
    let mut out = format!("# Checked highlights: {}\n", manifest.interview_id);
    for index in 0..review.highlights.len() {
        if review.highlights[index].checked {
            let (text, code, range) = checked_passage(review, manifest, &review.highlights[index])?;
            let _ = write!(
                out,
                "\n> {text}\n>\n> — {code} · {range} · {}\n",
                manifest.interview_id
            );
        }
    }
    Ok(out)
}

/// Text for a person to paste into their own AI chat: the chosen checked
/// passages with codes and times, with `redactions`, email addresses and long
/// numbers removed. Show it to them before they copy it.
pub fn prompt_pack(
    review: &Review,
    manifest: &Manifest,
    highlights: &[usize],
    redactions: &[String],
) -> Result<String> {
    if highlights.is_empty() {
        return Err(Error::Invalid("choose at least one checked passage".into()));
    }
    let mut out = String::from(
        "Summarize these interview excerpts. Keep each point tied to the participant \
         code and time it came from, quote only words that appear below, and say \
         when the excerpts do not support a conclusion.\n",
    );
    for &index in highlights {
        let (text, code, range) = checked_passage(review, manifest, highlight(review, index)?)?;
        let _ = write!(out, "\n[{code} · {range}] {}\n", redact(&text, redactions));
    }
    Ok(out)
}

const REDACTED: &str = "[redacted]";

/// Removes each listed name or phrase (whole words, any case), email addresses
/// and runs of seven or more digits such as telephone numbers.
pub fn redact(text: &str, terms: &[String]) -> String {
    let chars: Vec<char> = text.chars().collect();
    write_redacted(&chars, &redacted_chars(&chars, terms))
}

/// `redact` for a passage with words already masked: `shown` is `spoken` with
/// those masks. A term matches the words as spoken or as shown: a mask inside a
/// longer phrase never leaves the rest readable, and a phrase typed as it reads
/// on screen is hidden too.
pub(crate) fn redact_words(spoken: &[Word], shown: &[Word], terms: &[String]) -> String {
    let chars: Vec<char> = join(spoken).chars().collect();
    let mut hidden = redacted_chars(&chars, terms);
    let as_shown: Vec<char> = join(shown).chars().collect();
    let hidden_as_shown = redacted_chars(&as_shown, terms);
    let mut masks = Vec::new();
    let (mut at, mut shown_at) = (0, 0);
    for (word, mask) in spoken.iter().zip(shown) {
        let end = at + word.text.chars().count();
        if word.text != mask.text {
            // The spaces around a mask stay, so it never runs into the next one.
            hidden[at.saturating_sub(1)..(end + 1).min(chars.len())].fill(false);
            masks.push((at, end, mask.text.as_str()));
        } else {
            // The word and the space after it stand in both readings.
            for (to, &also) in hidden[at..]
                .iter_mut()
                .zip(&hidden_as_shown[shown_at..])
                .take(end - at + 1)
            {
                *to |= also;
            }
        }
        at = end + 1;
        shown_at += mask.text.chars().count() + 1;
    }
    let mut out = String::new();
    let mut done = 0;
    for (start, end, mask) in masks {
        out.push_str(&write_redacted(&chars[done..start], &hidden[done..start]));
        out.push_str(mask);
        done = end;
    }
    out.push_str(&write_redacted(&chars[done..], &hidden[done..]));
    out
}

fn redacted_chars(chars: &[char], terms: &[String]) -> Vec<bool> {
    let mut hidden = vec![false; chars.len()];
    let lower = |c: char| c.to_lowercase().next().unwrap_or(c);
    for term in terms {
        let term: Vec<char> = term.trim().chars().map(lower).collect();
        if term.is_empty() {
            continue;
        }
        for start in 0..chars.len().saturating_sub(term.len() - 1) {
            let end = start + term.len();
            let whole = (start == 0 || !chars[start - 1].is_alphanumeric())
                && chars.get(end).is_none_or(|c| !c.is_alphanumeric());
            if whole
                && chars[start..end]
                    .iter()
                    .map(|&c| lower(c))
                    .eq(term.iter().copied())
            {
                hidden[start..end].fill(true);
            }
        }
    }
    hide_emails(chars, &mut hidden);
    hide_numbers(chars, &mut hidden);
    hidden
}

fn write_redacted(chars: &[char], hidden: &[bool]) -> String {
    let mut out = String::new();
    for (index, &c) in chars.iter().enumerate() {
        if !hidden[index] {
            out.push(c);
        } else if index == 0 || !hidden[index - 1] {
            out.push_str(REDACTED);
        }
    }
    out
}

fn hide_emails(chars: &[char], hidden: &mut [bool]) {
    let part = |c: char| c.is_alphanumeric() || "._%+-".contains(c);
    for at in (0..chars.len()).filter(|&i| chars[i] == '@') {
        let start = chars[..at]
            .iter()
            .rposition(|&c| !part(c))
            .map_or(0, |i| i + 1);
        let mut end = chars[at + 1..]
            .iter()
            .position(|&c| !part(c))
            .map_or(chars.len(), |i| at + 1 + i);
        while end > at + 1 && chars[end - 1] == '.' {
            end -= 1;
        }
        if start < at && end > at + 1 {
            hidden[start..end].fill(true);
        }
    }
}

fn hide_numbers(chars: &[char], hidden: &mut [bool]) {
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let (start, mut end, mut digits) = (index, index, 0);
        while index < chars.len()
            && (chars[index].is_ascii_digit() || " -()".contains(chars[index]))
        {
            if chars[index].is_ascii_digit() {
                digits += 1;
                end = index + 1;
            }
            index += 1;
        }
        if digits >= 7 {
            let start = if start > 0 && chars[start - 1] == '+' {
                start - 1
            } else {
                start
            };
            hidden[start..end].fill(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: redacted AI-chat prompt pack.
    #[test]
    fn names_emails_and_phone_numbers_are_removed() {
        let terms = ["maria santos".to_string(), "Cebu".to_string()];
        assert_eq!(
            redact(
                "Si Maria Santos ng Cebu, maria.s@example.com, +63 917 555 0142. Cebuano noong 2019.",
                &terms
            ),
            "Si [redacted] ng [redacted], [redacted], [redacted]. Cebuano noong 2019."
        );
    }

    /// Intent: coded quote with a precise time range, as the plan's example shows.
    #[test]
    fn times_read_as_minutes_and_seconds() {
        assert_eq!(clock(1_119_400), "18:39");
        assert_eq!(clock(3_723_000), "1:02:03");
        assert_eq!(subtitle_time(3_723_004, ','), "01:02:03,004");
    }
}
