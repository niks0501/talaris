//! Exports the theme table as Word (.docx), Excel CSV (.csv), and a defense
//! proof pack (Word table + one WAV clip per quote with hidden names muted).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};

use docx_rs::{
    AlignmentType, Docx, PageOrientationType, Paragraph, Run, Shading, Style, StyleType, Table,
    TableCell, TableRow, WidthType,
};
use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

use crate::audio::{WAV_SPEC, is_sealed_audio, read_samples, wav_len};
use crate::error::{Error, IoContext, Result};
use crate::export::{checked_passage, clock};
use crate::fsutil::{publish, temp_sibling, write_atomic};
use crate::themes::{InterviewData, build_themes};
use crate::transcript::{FixMode, Review};

/// UTF-8 byte order mark so Excel opens Tagalog letters, curly quotes, and en-dashes.
pub const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";

/// Half a second of air kept on each side of every defense proof clip.
pub const CLIP_PAD_MS: u64 = 500;

/// Default file name for the Word theme table.
pub const THEME_DOCX_NAME: &str = "Theme table.docx";

/// Default file name for the Excel CSV theme table.
pub const THEME_CSV_NAME: &str = "Theme table.csv";

/// Default folder name for the defense proof pack.
pub const PROOF_PACK_FOLDER_NAME: &str = "Defense proof pack";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WordsMode {
    #[default]
    Spoken,
    Trimmed,
}

/// Drops only `um`, `uh`, `uhm`, `erm`, and `hmm` (case-insensitive whole words).
/// Repeated words (such as Tagalog `araw-araw`) are always preserved.
pub fn trim_fillers(text: &str) -> String {
    let mut kept = Vec::new();
    for token in text.split_whitespace() {
        let stripped = token.trim_matches(|c: char| matches!(c, ',' | '.' | '!' | '?' | ';' | ':'));
        let lower = stripped.to_lowercase();
        let is_filler = matches!(lower.as_str(), "um" | "uh" | "uhm" | "erm" | "hmm");
        if !is_filler {
            kept.push(token);
        }
    }
    let joined = kept.join(" ");
    let trimmed = joined.trim_start_matches([',', ';', ' ']).trim();
    if trimmed.is_empty() {
        text.trim().to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeExportQuote {
    pub interview_id: String,
    pub interview_name: String,
    pub highlight_index: usize,
    pub highlight_id: String,
    pub speaker_code: String,
    pub text: String,
    pub first_words: String,
    pub note: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub hidden_spans_ms: Vec<(u64, u64)>,
    pub locked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeExportRow {
    pub key: String,
    pub name: String,
    pub people_count: usize,
    pub quotes: Vec<ThemeExportQuote>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeExportTable {
    pub rows: Vec<ThemeExportRow>,
    pub people: Vec<String>,
    pub interview_count: usize,
    pub quote_count: usize,
    pub total_clip_ms: u64,
    pub words_mode: WordsMode,
}

/// Returns the original engine words for any fix that overlaps `[hl_first, hl_last]`.
fn first_words_for_quote(review: &Review, hl_first: usize, hl_last: usize) -> String {
    let mut parts = Vec::new();
    for fix in &review.fixes {
        if fix.was.is_empty() {
            continue;
        }
        let overlaps = match fix.mode {
            FixMode::DeleteAt => fix.first >= hl_first && fix.first <= hl_last.saturating_add(1),
            FixMode::DeleteAfterAnchor | FixMode::DeleteBeforeAnchor | FixMode::Replace => {
                fix.first <= hl_last && fix.last >= hl_first
            }
        };
        if overlaps {
            let text = review.first_words(fix);
            if !text.trim().is_empty() {
                parts.push(text);
            }
        }
    }
    parts.join(" / ")
}

/// Builds the sorted theme export table from the exact same locked, labelled,
/// code-attributed quotes shown on screen. Hidden names stay `[name]`.
pub fn build_theme_export_table(
    interviews: &[InterviewData],
    excluded_ids: &[String],
    words_mode: WordsMode,
) -> ThemeExportTable {
    let core_rows = build_themes(interviews, excluded_ids);
    let by_id: BTreeMap<&str, &InterviewData> = interviews
        .iter()
        .map(|d| (d.manifest.interview_id.as_str(), d))
        .collect();

    let mut hidden_times: BTreeMap<&str, Vec<(u64, u64)>> = BTreeMap::new();
    let mut people_set = BTreeSet::new();
    let mut interviews_seen = BTreeSet::new();
    let mut unique_quotes = BTreeSet::new();
    let mut unique_quote_durations: BTreeMap<(String, String), u64> = BTreeMap::new();
    let mut rows = Vec::with_capacity(core_rows.len());

    for row in core_rows {
        let mut quotes = Vec::with_capacity(row.quotes.len());
        for q in row.quotes {
            let Some(data) = by_id.get(q.interview_id.as_str()) else {
                continue;
            };
            let Some(hl) = data.review.highlights.get(q.highlight_index) else {
                continue;
            };
            let Ok((masked_text, code, _)) = checked_passage(&data.review, &data.manifest, hl)
            else {
                continue;
            };
            let display_text = match words_mode {
                WordsMode::Spoken => masked_text,
                WordsMode::Trimmed => trim_fillers(&masked_text),
            };
            let interview_name = data
                .manifest
                .display_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&data.manifest.interview_id);
            let interview_name = data.review.mask_names(interview_name);
            let first_words = first_words_for_quote(&data.review, hl.first, hl.last);
            // Every hidden word the clip holds, whichever quote carries its mask.
            let from = q.start_ms.saturating_sub(CLIP_PAD_MS);
            let to = q.end_ms.saturating_add(CLIP_PAD_MS);
            let hidden_spans_ms: Vec<(u64, u64)> = hidden_times
                .entry(data.manifest.interview_id.as_str())
                .or_insert_with(|| data.review.hidden_times())
                .iter()
                .copied()
                .filter(|&(start, end)| end > from && start < to)
                .collect();
            let clip_ms = q
                .end_ms
                .saturating_add(CLIP_PAD_MS)
                .saturating_sub(q.start_ms.saturating_sub(CLIP_PAD_MS));
            people_set.insert(code.clone());
            interviews_seen.insert(q.interview_id.clone());
            let qkey = (q.interview_id.clone(), q.highlight_id.clone());
            unique_quotes.insert(qkey.clone());
            unique_quote_durations.entry(qkey).or_insert(clip_ms);

            quotes.push(ThemeExportQuote {
                interview_id: q.interview_id,
                interview_name,
                highlight_index: q.highlight_index,
                highlight_id: q.highlight_id,
                speaker_code: code,
                text: display_text,
                first_words,
                note: data.review.mask_names(&q.note),
                start_ms: q.start_ms,
                end_ms: q.end_ms,
                hidden_spans_ms,
                locked: true,
            });
        }
        rows.push(ThemeExportRow {
            key: row.key,
            // A theme spans interviews, so it is masked by the names any of them hides.
            name: interviews
                .iter()
                .fold(row.name, |name, d| d.review.mask_names(&name)),
            people_count: row.people_count,
            quotes,
        });
    }

    let total_clip_ms = unique_quote_durations.values().copied().sum();
    ThemeExportTable {
        rows,
        people: people_set.into_iter().collect(),
        interview_count: interviews_seen.len(),
        quote_count: unique_quotes.len(),
        total_clip_ms,
        words_mode,
    }
}

/// Guards spreadsheet formula prefixes (`=`, `+`, `-`, `@`) and RFC-4180 quotes
/// the cell when it contains a comma, double quote, or newline.
pub fn csv_cell(raw: &str) -> String {
    let guarded = if raw.starts_with(['=', '+', '-', '@']) {
        format!("'{raw}")
    } else {
        raw.to_string()
    };
    if guarded.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", guarded.replace('"', "\"\""))
    } else {
        guarded
    }
}

/// Renders the theme table as UTF-8 CSV with a BOM so Excel opens Tagalog letters cleanly.
pub fn render_theme_csv(table: &ThemeExportTable) -> Vec<u8> {
    let mut out = String::new();
    out.push_str("Theme,People,Code,Interview,Start,End,Quote,First words,Note,Locked\r\n");
    for row in &table.rows {
        let people_str = row.people_count.to_string();
        for q in &row.quotes {
            let fields = [
                csv_cell(&row.name),
                csv_cell(&people_str),
                csv_cell(&q.speaker_code),
                csv_cell(&q.interview_name),
                csv_cell(&clock(q.start_ms)),
                csv_cell(&clock(q.end_ms)),
                csv_cell(&q.text),
                csv_cell(&q.first_words),
                csv_cell(&q.note),
                csv_cell(if q.locked { "Yes" } else { "No" }),
            ];
            out.push_str(&fields.join(","));
            out.push_str("\r\n");
        }
    }
    let mut bytes = Vec::with_capacity(UTF8_BOM.len() + out.len());
    bytes.extend_from_slice(UTF8_BOM);
    bytes.extend_from_slice(out.as_bytes());
    bytes
}

/// Key identifying a quote instance inside a specific theme row for clip naming.
pub type QuoteClipKey = (String, String, String);

/// Builds the plain-word method line placed beneath the Word title.
fn method_line(table: &ThemeExportTable) -> String {
    let quote_word = if table.quote_count == 1 {
        "quote"
    } else {
        "quotes"
    };
    let people_word = if table.people.len() == 1 {
        "participant"
    } else {
        "participants"
    };
    let interview_word = if table.interview_count == 1 {
        "interview"
    } else {
        "interviews"
    };
    let words_note = match table.words_mode {
        WordsMode::Spoken => "Words shown as spoken.",
        WordsMode::Trimmed => "Fillers (um, uh, uhm, erm, hmm) trimmed.",
    };
    format!(
        "Checked by ear and locked: {} {quote_word} from {} {people_word} across {} {interview_word}. {words_note} Hidden names appear as [name].",
        table.quote_count,
        table.people.len(),
        table.interview_count,
    )
}

/// Patches the first `<w:trPr>` of the document table to include `<w:tblHeader />`
/// so Word repeats the heading row at the top of every printed page.
fn add_table_header_xml(docx_bytes: &[u8]) -> Result<Vec<u8>> {
    let reader = Cursor::new(docx_bytes);
    let mut archive = ZipArchive::new(reader)
        .map_err(|e| Error::Invalid(format!("cannot inspect the Word document: {e}")))?;

    let mut out = Cursor::new(Vec::with_capacity(docx_bytes.len() + 64));
    {
        let mut writer = ZipWriter::new(&mut out);
        for idx in 0..archive.len() {
            let mut entry = archive
                .by_index(idx)
                .map_err(|e| Error::Invalid(format!("cannot read the Word document: {e}")))?;
            let name = entry.name().to_string();
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| Error::Invalid(format!("cannot read {name}: {e}")))?;

            if name == "word/document.xml"
                && let Ok(xml) = String::from_utf8(buf.clone())
                && !xml.contains("<w:tblHeader")
                && let Some(pos) = xml.find("<w:trPr>")
            {
                let insert_at = pos + "<w:trPr>".len();
                let mut patched = String::with_capacity(xml.len() + 16);
                patched.push_str(&xml[..insert_at]);
                patched.push_str("<w:tblHeader />");
                patched.push_str(&xml[insert_at..]);
                buf = patched.into_bytes();
            }

            let options =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            writer
                .start_file(&name, options)
                .map_err(|e| Error::Invalid(format!("cannot write {name}: {e}")))?;
            writer
                .write_all(&buf)
                .map_err(|e| Error::Invalid(format!("cannot write {name}: {e}")))?;
        }
        writer
            .finish()
            .map_err(|e| Error::Invalid(format!("cannot finish the Word document: {e}")))?;
    }
    Ok(out.into_inner())
}

/// Renders the theme table as a Word `.docx` document with columns
/// `Theme | People | <participant codes...>`, repeating header row, non-splitting
/// rows, and landscape orientation whenever there are 4 or more columns.
pub fn render_theme_docx(
    table: &ThemeExportTable,
    clip_names: Option<&BTreeMap<QuoteClipKey, String>>,
) -> Result<Vec<u8>> {
    let total_cols = 2 + table.people.len();
    let landscape = total_cols >= 4;
    let (page_w, page_h) = if landscape {
        (15_840u32, 12_240u32)
    } else {
        (12_240u32, 15_840u32)
    };
    let usable_width = (page_w as usize).saturating_sub(2_880);
    let theme_w = (usable_width / 6).max(1_800);
    let people_w = 900usize;
    let quote_cols = table.people.len().max(1);
    let quote_w = usable_width
        .saturating_sub(theme_w + people_w)
        .checked_div(quote_cols)
        .unwrap_or(2_400)
        .max(1_600);

    let heading_style = |id: &str, name: &str, size: usize| {
        Style::new(id, StyleType::Paragraph)
            .name(name)
            .size(size)
            .bold()
    };

    let mut header_cells = vec![
        TableCell::new()
            .width(theme_w, WidthType::Dxa)
            .shading(Shading::new().fill("F4F3EF"))
            .add_paragraph(Paragraph::new().add_run(Run::new().add_text("Theme").bold())),
        TableCell::new()
            .width(people_w, WidthType::Dxa)
            .shading(Shading::new().fill("F4F3EF"))
            .add_paragraph(
                Paragraph::new()
                    .align(AlignmentType::Center)
                    .add_run(Run::new().add_text("People").bold()),
            ),
    ];
    for code in &table.people {
        header_cells.push(
            TableCell::new()
                .width(quote_w, WidthType::Dxa)
                .shading(Shading::new().fill("F4F3EF"))
                .add_paragraph(Paragraph::new().add_run(Run::new().add_text(code).bold())),
        );
    }

    let mut rows_vec = vec![TableRow::new(header_cells).cant_split()];

    for row in &table.rows {
        let mut cells = vec![
            TableCell::new()
                .width(theme_w, WidthType::Dxa)
                .add_paragraph(Paragraph::new().add_run(Run::new().add_text(&row.name).bold())),
            TableCell::new()
                .width(people_w, WidthType::Dxa)
                .add_paragraph(
                    Paragraph::new()
                        .align(AlignmentType::Center)
                        .add_run(Run::new().add_text(row.people_count.to_string())),
                ),
        ];

        for person in &table.people {
            let mut cell = TableCell::new().width(quote_w, WidthType::Dxa);
            let person_quotes: Vec<&ThemeExportQuote> = row
                .quotes
                .iter()
                .filter(|q| &q.speaker_code == person)
                .collect();
            if person_quotes.is_empty() {
                cell = cell.add_paragraph(Paragraph::new());
            } else {
                for q in person_quotes {
                    cell = cell.add_paragraph(
                        Paragraph::new().add_run(Run::new().add_text(format!("“{}”", q.text))),
                    );
                    let mut meta = format!(
                        "{} · {}–{}",
                        q.speaker_code,
                        clock(q.start_ms),
                        clock(q.end_ms)
                    );
                    if let Some(clips) = clip_names
                        && let Some(clip_name) = clips.get(&(
                            row.key.clone(),
                            q.interview_id.clone(),
                            q.highlight_id.clone(),
                        ))
                    {
                        meta.push_str(&format!(" · Clip: {clip_name}"));
                    }
                    cell = cell.add_paragraph(
                        Paragraph::new()
                            .add_run(Run::new().add_text(meta).size(18).color("4A4F58")),
                    );
                }
            }
            cells.push(cell);
        }
        rows_vec.push(TableRow::new(cells).cant_split());
    }

    let docx_table = Table::new(rows_vec).width(usable_width, WidthType::Dxa);

    let mut document = Docx::new()
        .add_style(heading_style("Heading1", "heading 1", 32))
        .page_size(page_w, page_h)
        .add_paragraph(
            Paragraph::new()
                .style("Heading1")
                .add_run(Run::new().add_text("Theme table")),
        )
        .add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(method_line(table))
                    .size(20)
                    .color("4A4F58"),
            ),
        )
        .add_table(docx_table);

    if landscape {
        document = document.page_orient(PageOrientationType::Landscape);
    }

    let mut bytes = Cursor::new(Vec::new());
    document
        .build()
        .pack(&mut bytes)
        .map_err(|e| Error::Invalid(format!("cannot build the Word document: {e}")))?;

    add_table_header_xml(&bytes.into_inner())
}

/// Replaces characters that Windows forbids in file names and trims outer dots/spaces.
pub fn sanitize_filename_part(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_matches(['.', ' ']);
    let clipped: String = trimmed.chars().take(48).collect();
    if clipped.is_empty() {
        "Quote".to_string()
    } else {
        clipped.trim_end_matches(['.', ' ']).to_string()
    }
}

fn clip_clock(ms: u64) -> String {
    let seconds = ms / 1000;
    let (h, m, s) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if h > 0 {
        format!("{h}-{m:02}-{s:02}")
    } else {
        format!("{m}-{s:02}")
    }
}

/// Builds a Windows-safe unique WAV clip name such as `P01 2-11 Cost.wav`.
pub fn clip_filename(
    code: &str,
    start_ms: u64,
    theme_name: &str,
    used: &mut BTreeSet<String>,
) -> String {
    let base = format!(
        "{} {} {}",
        sanitize_filename_part(code),
        clip_clock(start_ms),
        sanitize_filename_part(theme_name)
    );
    let first = format!("{base}.wav");
    if used.insert(first.to_lowercase()) {
        return first;
    }
    let mut n = 2usize;
    loop {
        let candidate = format!("{base} {n}.wav");
        if used.insert(candidate.to_lowercase()) {
            return candidate;
        }
        n += 1;
    }
}

/// Cuts one quote's WAV clip with 500 ms air on each side and replaces every
/// hidden word's time span with silence (zero samples). Writes atomically.
pub fn write_quote_clip(
    src_wav: &Path,
    dest_wav: &Path,
    start_ms: u64,
    end_ms: u64,
    hidden_spans_ms: &[(u64, u64)],
) -> Result<u64> {
    let sealed = is_sealed_audio(src_wav);
    let (spec, total_samples) = if sealed {
        (WAV_SPEC, wav_len(src_wav)?)
    } else {
        let reader = hound::WavReader::open(src_wav).at(src_wav)?;
        (reader.spec(), u64::from(reader.len()))
    };
    let channels = u64::from(spec.channels.max(1));
    let rate = u64::from(spec.sample_rate.max(1));
    let total_frames = total_samples / channels;

    let clip_start_ms = start_ms.saturating_sub(CLIP_PAD_MS);
    let clip_end_ms = end_ms.saturating_add(CLIP_PAD_MS);
    let start_frame = (clip_start_ms.saturating_mul(rate) / 1000).min(total_frames);
    let end_frame = (clip_end_ms.saturating_mul(rate) / 1000).min(total_frames);
    let frame_count = end_frame.saturating_sub(start_frame);

    let temp = temp_sibling(dest_wav)?;
    {
        let mut writer =
            hound::WavWriter::new(temp.as_file().try_clone().at(dest_wav)?, spec).at(dest_wav)?;
        let mut samples: Box<dyn Iterator<Item = hound::Result<i16>>> = if sealed {
            let end = start_frame + frame_count;
            Box::new(read_samples(src_wav, start_frame, end)?.into_iter().map(Ok))
        } else {
            let mut reader = hound::WavReader::open(src_wav).at(src_wav)?;
            reader
                .seek((start_frame * channels).min(u32::MAX as u64) as u32)
                .at(src_wav)?;
            Box::new(reader.into_samples::<i16>())
        };
        for rel_frame in 0..frame_count {
            let abs_frame = start_frame + rel_frame;
            let frame_ms = abs_frame.saturating_mul(1000) / rate;
            let muted = hidden_spans_ms
                .iter()
                .any(|&(hs, he)| frame_ms >= hs && frame_ms <= he);
            for _ in 0..channels {
                let sample = samples.next().transpose().at(src_wav)?.unwrap_or(0);
                writer
                    .write_sample(if muted { 0 } else { sample })
                    .at(dest_wav)?;
            }
        }
        writer.finalize().at(dest_wav)?;
    }
    publish(temp, dest_wav)?;
    Ok(frame_count.saturating_mul(1000) / rate)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProofPackResult {
    pub folder: PathBuf,
    pub docx_path: PathBuf,
    pub clip_count: usize,
    pub missing_audio_count: usize,
    pub total_duration_ms: u64,
}

/// Writes the defense proof pack folder: `Theme table.docx` plus one WAV clip
/// per quote (with 500 ms air on each side and hidden names silenced).
pub fn save_defense_proof_pack(
    table: &ThemeExportTable,
    audio_paths: &BTreeMap<String, PathBuf>,
    dest_dir: &Path,
) -> Result<ProofPackResult> {
    fs::create_dir_all(dest_dir).at(dest_dir)?;

    let mut used_names = BTreeSet::new();
    let mut clip_names: BTreeMap<QuoteClipKey, String> = BTreeMap::new();
    let mut clip_count = 0usize;
    let mut missing_audio_count = 0usize;
    let mut total_duration_ms = 0u64;

    for row in &table.rows {
        for q in &row.quotes {
            let Some(src_wav) = audio_paths.get(&q.interview_id) else {
                missing_audio_count += 1;
                continue;
            };
            if !src_wav.is_file() {
                missing_audio_count += 1;
                continue;
            }
            let file_name = clip_filename(&q.speaker_code, q.start_ms, &row.name, &mut used_names);
            let clip_path = dest_dir.join(&file_name);
            let dur = write_quote_clip(
                src_wav,
                &clip_path,
                q.start_ms,
                q.end_ms,
                &q.hidden_spans_ms,
            )?;
            total_duration_ms += dur;
            clip_count += 1;
            clip_names.insert(
                (
                    row.key.clone(),
                    q.interview_id.clone(),
                    q.highlight_id.clone(),
                ),
                file_name,
            );
        }
    }

    let docx_bytes = render_theme_docx(table, Some(&clip_names))?;
    let docx_path = dest_dir.join(THEME_DOCX_NAME);
    write_atomic(&docx_path, &docx_bytes)?;

    Ok(ProofPackResult {
        folder: dest_dir.to_path_buf(),
        docx_path,
        clip_count,
        missing_audio_count,
        total_duration_ms,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SaveErrorKind {
    FileOpen,
    DiskFull,
    FolderGone,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveErrorInfo {
    pub kind: SaveErrorKind,
    pub file_name: String,
    pub message: String,
}

/// Maps a save error into a plain message naming only the file (never a full path
/// or raw OS code).
pub fn classify_save_error(err: &Error, dest: &Path) -> SaveErrorInfo {
    let file_name = dest
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "the file".to_string());

    if let Error::Io { source, .. } = err {
        let raw = source.raw_os_error();
        let kind = source.kind();
        if matches!(raw, Some(32 | 33)) || kind == std::io::ErrorKind::PermissionDenied {
            return SaveErrorInfo {
                kind: SaveErrorKind::FileOpen,
                message: format!("{file_name} is open in Word. Close it there, then try again."),
                file_name,
            };
        }
        if matches!(raw, Some(39 | 112)) || kind == std::io::ErrorKind::StorageFull {
            return SaveErrorInfo {
                kind: SaveErrorKind::DiskFull,
                message: "There is not enough space on this disk. Free some space, then try again."
                    .to_string(),
                file_name,
            };
        }
        if kind == std::io::ErrorKind::NotFound {
            return SaveErrorInfo {
                kind: SaveErrorKind::FolderGone,
                message: "The folder could not be found. Choose another folder, then try again."
                    .to_string(),
                file_name,
            };
        }
    }

    SaveErrorInfo {
        kind: SaveErrorKind::Other,
        message: format!("Could not save {file_name}. Nothing in Talaris changed."),
        file_name,
    }
}

/// Picks the first unused copy path beside `dest`, e.g. `Theme table (2).docx`
/// or `Defense proof pack (2)`.
pub fn next_copy_path(dest: &Path) -> PathBuf {
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let stem = dest
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Copy".to_string());
    let ext = dest
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    for n in 2..=999 {
        let candidate = parent.join(format!("{stem} ({n}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    parent.join(format!("{stem} copy{ext}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::Manifest;
    use crate::transcript::{Fix, Highlight, Word};

    fn make_interview(
        id: &str,
        display_name: Option<&str>,
        speaker: &str,
        code: &str,
        words: &[(&str, u64, u64)],
        highlights: Vec<Highlight>,
        fixes: Vec<Fix>,
    ) -> InterviewData {
        let mut participant_codes = BTreeMap::new();
        participant_codes.insert(speaker.to_string(), code.to_string());
        InterviewData {
            manifest: Manifest {
                interview_id: id.to_string(),
                display_name: display_name.map(str::to_string),
                participant_codes,
                last_export_format: None,
                transcription: None,
            },
            review: Review {
                words: words
                    .iter()
                    .map(|(text, s, e)| Word {
                        text: (*text).to_string(),
                        start_ms: *s,
                        end_ms: *e,
                        segment: 0,
                        speaker: Some(speaker.to_string()),
                        p: Some(0.95),
                        speaker_source: None,
                        speaker_unsure: false,
                    })
                    .collect(),
                highlights,
                fixes,
                next_highlight_id: 10,
                ..Review::default()
            },
        }
    }

    fn read_docx_xml(bytes: &[u8]) -> String {
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut doc = archive.by_name("word/document.xml").unwrap();
        let mut xml = String::new();
        doc.read_to_string(&mut xml).unwrap();
        xml
    }

    /// Intent: Excel CSV starts with UTF-8 BOM, guards formula prefixes, keeps Tagalog
    /// letters, shows first words only where a fix was made, masks hidden names as [name],
    /// and includes only locked quotes.
    #[test]
    fn csv_round_trip_preserves_tagalog_guards_formulas_and_shows_first_words() {
        let interview = make_interview(
            "INT-1",
            Some("Interview 01"),
            "Maria Santos",
            "P01",
            &[
                ("Si", 0, 300),
                ("Maria", 300, 700),
                ("sa", 700, 900),
                ("Biñan", 900, 1400),
                ("tapos", 1400, 1900),
                ("mahal.", 1900, 2400),
            ],
            vec![
                Highlight {
                    id: "q-1".into(),
                    first: 0,
                    last: 5,
                    checked: true,
                    labels: vec!["Cost".into(), "Time lost".into()],
                    note: "=SUM(A1:A2)".into(),
                    heard: true,
                    hidden: vec![1], // "Maria"
                },
                Highlight {
                    id: "q-2".into(),
                    first: 0,
                    last: 2,
                    checked: false, // unlocked: must NOT appear
                    labels: vec!["Cost".into()],
                    note: "skip me".into(),
                    heard: false,
                    hidden: vec![],
                },
            ],
            vec![Fix {
                first: 4,
                last: 4,
                was: vec![Word {
                    text: "top us".into(),
                    start_ms: 1400,
                    end_ms: 1900,
                    segment: 0,
                    speaker: Some("Maria Santos".into()),
                    p: Some(0.3),
                    speaker_source: None,
                    speaker_unsure: false,
                }],
                mode: FixMode::Replace,
                saved_highlights: Vec::new(),
                removed_highlights: Vec::new(),
                removed_pending: Vec::new(),
                saved_pending: Vec::new(),
                picked: false,
            }],
        );

        let table = build_theme_export_table(&[interview], &[], WordsMode::Spoken);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(THEME_CSV_NAME);
        write_atomic(&path, &render_theme_csv(&table)).unwrap();

        let raw = fs::read(&path).unwrap();
        assert!(raw.starts_with(UTF8_BOM), "CSV must start with UTF-8 BOM");
        let text = std::str::from_utf8(&raw[UTF8_BOM.len()..]).unwrap();
        assert!(!text.contains("Maria Santos"), "real name leaked into CSV");
        assert!(!text.contains("skip me"), "unlocked quote leaked into CSV");
        assert!(text.contains("Biñan"), "Tagalog letter ñ missing");
        assert!(text.contains("[name]"), "hidden name not masked");
        assert!(text.contains("top us"), "first words missing");
        assert!(text.contains("'=SUM(A1:A2)"), "formula not guarded");

        // Header + 2 rows (one per label on the single locked quote).
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(
            lines[0]
                .starts_with("Theme,People,Code,Interview,Start,End,Quote,First words,Note,Locked")
        );
    }

    /// Intent: a hidden name is silent in every proof clip that holds it
    /// (DESIGN.md), not only in the clip of the quote that hid it.
    #[test]
    fn every_clip_holding_a_hidden_word_silences_it() {
        let quote = |id: &str, first, last, hidden| Highlight {
            id: id.into(),
            first,
            last,
            checked: true,
            labels: vec!["Cost".into()],
            note: String::new(),
            heard: true,
            hidden,
        };
        let interview = make_interview(
            "INT-1",
            None,
            "Ana",
            "P01",
            &[
                ("ask", 2_000, 2_400),
                ("Maria", 2_400, 2_800),
                ("today", 2_800, 3_200),
            ],
            vec![quote("q-1", 0, 1, vec![1]), quote("q-2", 1, 2, Vec::new())],
            Vec::new(),
        );

        let spans = |interview: &InterviewData| -> Vec<Vec<(u64, u64)>> {
            let table =
                build_theme_export_table(std::slice::from_ref(interview), &[], WordsMode::Spoken);
            table.rows[0]
                .quotes
                .iter()
                .map(|q| q.hidden_spans_ms.clone())
                .collect()
        };
        let silenced = [vec![(2_400, 2_800)], vec![(2_400, 2_800)]];
        assert_eq!(spans(&interview), silenced);

        // Its text deleted, the name is still in the recording.
        let mut deleted = interview;
        deleted.review.replace_words(0, 2, "ask today").unwrap();
        for quote in &mut deleted.review.highlights {
            quote.checked = true;
            quote.heard = true;
        }
        assert_eq!(spans(&deleted), silenced);
    }

    /// Intent: formula guard prefixes =, +, -, and @.
    #[test]
    fn csv_cell_guards_all_formula_prefixes() {
        assert_eq!(csv_cell("=1+1"), "'=1+1");
        assert_eq!(csv_cell("+63917"), "'+63917");
        assert_eq!(csv_cell("-5"), "'-5");
        assert_eq!(csv_cell("@cmd"), "'@cmd");
        assert_eq!(csv_cell("hello, world"), "\"hello, world\"");
        assert_eq!(csv_cell("normal"), "normal");
    }

    /// Intent: trimmed drops only um, uh, uhm, erm, and hmm while keeping repeated words.
    #[test]
    fn trim_fillers_keeps_repeated_words() {
        assert_eq!(
            trim_fillers("Um, araw-araw uhm very very mahal, hmm?"),
            "araw-araw very very mahal,"
        );
    }

    /// Intent: Word table has Theme | People | participant columns, repeats header row,
    /// prevents row splits, uses landscape from 4 columns, masks hidden names, and matches
    /// screen/CSV locked quotes.
    #[test]
    fn docx_round_trip_table_landscape_header_and_no_split() {
        let i1 = make_interview(
            "INT-1",
            Some("Interview 01"),
            "Juan Dela Cruz",
            "P01",
            &[("Si", 0, 300), ("Juan", 300, 700), ("mahal", 700, 1200)],
            vec![Highlight {
                id: "q-1".into(),
                first: 0,
                last: 2,
                checked: true,
                labels: vec!["Cost".into()],
                note: String::new(),
                heard: true,
                hidden: vec![1],
            }],
            vec![],
        );
        let i2 = make_interview(
            "INT-2",
            Some("Interview 02"),
            "Ana Reyes",
            "P02",
            &[("Sobrang", 0, 400), ("tagal", 400, 900)],
            vec![
                Highlight {
                    id: "q-1".into(),
                    first: 0,
                    last: 1,
                    checked: true,
                    labels: vec!["Cost".into()],
                    note: String::new(),
                    heard: true,
                    hidden: vec![],
                },
                Highlight {
                    id: "q-2".into(),
                    first: 0,
                    last: 0,
                    checked: false,
                    labels: vec!["Time".into()],
                    note: String::new(),
                    heard: false,
                    hidden: vec![],
                },
            ],
            vec![],
        );

        let table = build_theme_export_table(&[i1, i2], &[], WordsMode::Spoken);
        let bytes = render_theme_docx(&table, None).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(THEME_DOCX_NAME);
        write_atomic(&path, &bytes).unwrap();
        let read_back = fs::read(&path).unwrap();

        // Parsed cleanly by docx-rs.
        let _ = docx_rs::read_docx(&read_back).unwrap();
        let xml = read_docx_xml(&read_back);
        assert!(xml.contains("<w:tblHeader"), "heading row must repeat");
        assert!(xml.contains("<w:cantSplit"), "rows must not split");
        assert!(
            xml.contains("landscape"),
            "4-column table must be landscape"
        );
        assert!(xml.contains("People"), "People column missing");
        assert!(xml.contains("P01") && xml.contains("P02"));
        assert!(xml.contains("[name]"), "hidden name must be masked");
        assert!(!xml.contains("Juan Dela Cruz"), "real name leaked");
        assert!(!xml.contains("Ana Reyes"), "real name leaked");
        assert!(!xml.contains("Time"), "unlocked quote theme leaked");
    }

    /// Intent: defense proof pack writes Word table + one WAV clip per quote with 500 ms air
    /// on each side and silences hidden word samples while keeping other samples audible.
    #[test]
    fn proof_pack_cuts_padded_clips_and_silences_hidden_names() {
        let dir = tempfile::tempdir().unwrap();
        let src_wav = dir.path().join("source.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(&src_wav, spec).unwrap();
        // 4 seconds of constant audible tone (amplitude 10_000).
        for _ in 0..(16_000 * 4) {
            writer.write_sample(10_000i16).unwrap();
        }
        writer.finalize().unwrap();

        let interview = make_interview(
            "INT-1",
            Some("Interview 01"),
            "Pedro",
            "P01",
            &[
                ("Hi", 1000, 1400),
                ("Pedro", 1500, 2000), // hidden word: 1500..=2000 ms
                ("bye", 2100, 2500),
            ],
            vec![Highlight {
                id: "q-1".into(),
                first: 0,
                last: 2,
                checked: true,
                labels: vec!["Cost".into()],
                note: String::new(),
                heard: true,
                hidden: vec![1],
            }],
            vec![],
        );
        let table = build_theme_export_table(&[interview], &[], WordsMode::Spoken);
        let mut audio_paths = BTreeMap::new();
        audio_paths.insert("INT-1".to_string(), src_wav);

        let pack_dir = dir.path().join(PROOF_PACK_FOLDER_NAME);
        let result = save_defense_proof_pack(&table, &audio_paths, &pack_dir).unwrap();
        assert_eq!(result.clip_count, 1);
        assert_eq!(result.missing_audio_count, 0);
        // Quote 1000..2500 + 500 ms air each side = 500..3000 ms = 2500 ms.
        assert_eq!(result.total_duration_ms, 2500);

        let clip_path = pack_dir.join("P01 0-01 Cost.wav");
        assert!(clip_path.is_file(), "expected clip P01 0-01 Cost.wav");

        let mut reader = hound::WavReader::open(&clip_path).unwrap();
        let samples: Vec<i16> = reader.samples::<i16>().map(|s| s.unwrap()).collect();
        assert_eq!(samples.len(), 16_000 * 2500 / 1000);
        // Non-hidden sample near start (clip 600 ms -> source 1100 ms) must be audible.
        assert_eq!(samples[16_000 * 600 / 1000], 10_000);
        // Hidden word (source 1600 ms -> clip 1100 ms) must be silent (0).
        assert_eq!(samples[16_000 * 1100 / 1000], 0);
        // Non-hidden sample after hidden word (source 2300 ms -> clip 1800 ms) must be audible.
        assert_eq!(samples[16_000 * 1800 / 1000], 10_000);

        // Word file exists and names the clip.
        let xml = read_docx_xml(&fs::read(&result.docx_path).unwrap());
        assert!(xml.contains("P01 0-01 Cost.wav"));
    }

    /// Intent: save error mapping reports plain messages for open file, disk full, and gone folder.
    #[test]
    fn classify_save_error_maps_io_conditions_without_paths() {
        let dest = Path::new(r"C:\Users\alice\Documents\Theme table.docx");
        let open_err = Error::Io {
            path: dest.to_path_buf(),
            source: std::io::Error::from_raw_os_error(32),
        };
        let info = classify_save_error(&open_err, dest);
        assert_eq!(info.kind, SaveErrorKind::FileOpen);
        assert_eq!(info.file_name, "Theme table.docx");
        assert!(!info.message.contains("alice"));

        let disk_err = Error::Io {
            path: dest.to_path_buf(),
            source: std::io::Error::from_raw_os_error(112),
        };
        assert_eq!(
            classify_save_error(&disk_err, dest).kind,
            SaveErrorKind::DiskFull
        );

        let gone_err = Error::Io {
            path: dest.to_path_buf(),
            source: std::io::Error::new(std::io::ErrorKind::NotFound, "missing"),
        };
        assert_eq!(
            classify_save_error(&gone_err, dest).kind,
            SaveErrorKind::FolderGone
        );
    }

    /// Intent: Save a copy picks the first unused numbered sibling name.
    #[test]
    fn next_copy_path_skips_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join(THEME_DOCX_NAME);
        fs::write(&base, b"a").unwrap();
        assert_eq!(
            next_copy_path(&base),
            dir.path().join("Theme table (2).docx")
        );
        fs::write(dir.path().join("Theme table (2).docx"), b"b").unwrap();
        assert_eq!(
            next_copy_path(&base),
            dir.path().join("Theme table (3).docx")
        );
    }
}
