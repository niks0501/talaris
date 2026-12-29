use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};

use docx_rs::{
    AlignmentType, Docx, PageOrientationType, Paragraph, Run, Shading, Style, StyleType, Table,
    TableCell, TableRow, WidthType,
};
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

use super::{QuoteClipKey, ThemeExportQuote, ThemeExportTable, WordsMode};
use crate::error::{Error, Result};
use crate::export::clock;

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
