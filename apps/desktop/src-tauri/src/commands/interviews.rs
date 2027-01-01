use super::*;

type LoadedJob = (String, PathBuf, bool, InterviewData);

#[derive(Default)]
pub(super) struct Interviews {
    pub readable: Vec<LoadedJob>,
    unreadable: Vec<UnreadableInterview>,
}

pub(super) fn load_all_jobs_with_data(j_root: &Path, my_words: &[MyWordEntry]) -> Interviews {
    let mut out = Interviews::default();
    for (job_id, dir) in storage::interview_dirs(j_root) {
        let manifest = match Manifest::load(&dir) {
            Ok(m) => m,
            Err(error) => {
                out.unreadable.push(UnreadableInterview {
                    name: storage::neutral_interview_id_for(&job_id),
                    reason: storage::unreadable_reason(&error),
                });
                continue;
            }
        };
        if !dir.join(RAW_FILE).is_file() {
            continue;
        }
        match Review::load_hiding(&dir, my_words) {
            Ok(review) => {
                let has_audio = audio_path(&dir).is_file();
                out.readable.push((
                    job_id,
                    dir,
                    has_audio,
                    InterviewData {
                        manifest,
                        review: review.into_review(),
                    },
                ));
            }
            Err(error) => out.unreadable.push(UnreadableInterview {
                name: manifest.name().into(),
                reason: storage::unreadable_reason(&error),
            }),
        }
    }
    out.unreadable.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

pub(super) fn build_theme_table_from_loaded(
    loaded: &[LoadedJob],
    unreadable: Vec<UnreadableInterview>,
) -> ThemeTableDto {
    let interviews: Vec<InterviewData> = loaded.iter().map(|(_, _, _, d)| d.clone()).collect();
    let core_rows = build_themes(&interviews, &[]);

    let mut job_meta: BTreeMap<&str, (&str, &str, bool, &InterviewData)> = BTreeMap::new();
    for (job_id, _dir, has_audio, data) in loaded {
        let display = data
            .manifest
            .display_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(data.manifest.interview_id.as_str());
        job_meta.insert(
            data.manifest.interview_id.as_str(),
            (job_id.as_str(), display, *has_audio, data),
        );
    }

    let mut people_set = std::collections::BTreeSet::new();
    let mut rows = Vec::with_capacity(core_rows.len());
    for row in core_rows {
        let mut quotes = Vec::with_capacity(row.quotes.len());
        for q in row.quotes {
            let Some((job_id, display, has_audio, data)) = job_meta.get(q.interview_id.as_str())
            else {
                continue;
            };
            let hl = data.review.highlights.get(q.highlight_index);
            let first_word = hl.map_or(0, |h| h.first);
            let labels = hl.map_or_else(Vec::new, |h| h.labels.clone());
            people_set.insert(q.speaker_code.clone());
            quotes.push(ThemeQuoteDto {
                job_id: (*job_id).to_string(),
                interview_id: q.interview_id,
                interview_name: (*display).to_string(),
                highlight_index: q.highlight_index,
                highlight_id: q.highlight_id,
                first_word,
                speaker_code: q.speaker_code,
                text: q.text,
                start_ms: q.start_ms,
                end_ms: q.end_ms,
                note: q.note,
                checked: q.checked,
                heard: q.heard,
                has_audio: *has_audio,
                labels,
            });
        }
        rows.push(ThemeRowDto {
            key: row.key,
            name: row.name,
            people_count: row.people_count,
            quote_count: quotes.len(),
            quotes,
        });
    }

    let mut left_out = Vec::new();
    for (job_id, _dir, _has_audio, data) in loaded {
        let display = data
            .manifest
            .display_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(data.manifest.interview_id.as_str());
        for (hl_idx, hl) in data.review.highlights.iter().enumerate() {
            if hl.checked || hl.labels.is_empty() {
                continue;
            }
            let slice = data.review.words.get(hl.first..=hl.last);
            let text = slice
                .map(talaris_core::transcript::join)
                .unwrap_or_default();
            let speaker_code = slice
                .and_then(|s| s.first())
                .and_then(|w| w.speaker.as_ref())
                .and_then(|sp| data.manifest.participant_codes.get(sp).cloned())
                .unwrap_or_else(|| "Speaker".to_string());
            left_out.push(LeftOutQuoteDto {
                job_id: job_id.clone(),
                interview_id: data.manifest.interview_id.clone(),
                interview_name: display.to_string(),
                highlight_index: hl_idx,
                first_word: hl.first,
                speaker_code,
                text,
                labels: hl.labels.clone(),
            });
        }
    }

    let left_out_count = left_out.len();
    let first_left_out = left_out.first().cloned();

    let mut clip_count = 0usize;
    let mut total_clip_ms = 0u64;
    for row in &rows {
        for q in &row.quotes {
            if q.has_audio {
                clip_count += 1;
                total_clip_ms += q
                    .end_ms
                    .saturating_add(CLIP_PAD_MS)
                    .saturating_sub(q.start_ms.saturating_sub(CLIP_PAD_MS));
            }
        }
    }

    ThemeTableDto {
        unreadable,
        rows,
        people: people_set.into_iter().collect(),
        left_out_count,
        first_left_out,
        left_out,
        clip_count,
        total_clip_ms,
    }
}

pub fn build_theme_table(j_root: &Path, my_words: &[MyWordEntry]) -> ThemeTableDto {
    let loaded = load_all_jobs_with_data(j_root, my_words);
    build_theme_table_from_loaded(&loaded.readable, loaded.unreadable)
}

#[tauri::command(async)]
pub fn get_theme_table(state: State<'_, AppState>) -> Result<ThemeTableDto, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    Ok(build_theme_table(&j_root, &current_my_words(&state)))
}

#[tauri::command(async)]
pub fn get_chapter_note(state: State<'_, AppState>) -> Result<ChapterNoteDto, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    Ok(chapter_note(load_all_jobs_with_data(
        &j_root,
        &current_my_words(&state),
    )))
}

fn chapter_note(loaded: Interviews) -> ChapterNoteDto {
    let (dirs, interviews): (Vec<PathBuf>, Vec<InterviewData>) = loaded
        .readable
        .into_iter()
        .map(|(_, dir, _, d)| (dir, d))
        .unzip();
    let mut counts = chapter_note_counts(&interviews, &[]);
    count_ai_reads(&dirs, &mut counts);
    ChapterNoteDto {
        counts,
        unreadable: loaded.unreadable,
    }
}

/// Interviews whose text an AI app read, and which apps, for the note to say so.
fn count_ai_reads(dirs: &[PathBuf], counts: &mut NoteCounts) {
    for dir in dirs {
        let Ok(record) = AskRecord::load(dir) else {
            continue;
        };
        let read: Vec<&str> = record
            .shares
            .iter()
            .filter(|s| s.read)
            .map(|s| s.app.as_str())
            .collect();
        counts.ai_interviews += usize::from(!read.is_empty());
        counts.ai_claude |= read.contains(&"Claude");
        counts.ai_chatgpt |= read.contains(&"ChatGPT");
        counts.ai_antigravity |= read.contains(&"Antigravity");
        counts.ai_other |= read
            .iter()
            .any(|app| !["Claude", "ChatGPT", "Antigravity"].contains(app));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use talaris_core::manifest::MANIFEST_FILE;
    use talaris_core::transcript::{Transcript, Word};

    fn interviews() -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        for i in 1..=3 {
            let dir = root.path().join(format!("job-{i}"));
            fs::create_dir(&dir).unwrap();
            let mut m = Manifest::create(&dir, &format!("INT-{i}")).unwrap();
            m.display_name = Some(format!("Interview {i}"));
            m.participant_codes.insert("S1".into(), format!("P0{i}"));
            m.save(&dir).unwrap();
            let word = Word {
                text: "Expensive.".into(),
                start_ms: 0,
                end_ms: 650,
                segment: 0,
                speaker: Some("S1".into()),
                speaker_source: None,
                speaker_unsure: false,
                p: Some(0.99),
            };
            write_json(&dir.join(RAW_FILE), &Transcript { words: vec![word] }).unwrap();
            if i != 3 {
                let mut review = Review::load(&dir).unwrap();
                let index = review.add_highlight(0, 0).unwrap();
                review.highlights[index].labels.push("Cost".into());
                review.highlights[index].checked = true;
                review.save(&dir).unwrap();
            }
        }
        root
    }

    fn check_missing(root: &Path, name: &str) {
        let rows = storage::list_jobs(root, &[], None, None);
        assert_eq!(rows.len(), 3);
        let row = rows.iter().find(|r| r.job_id == "job-3").unwrap();
        assert_eq!(row.unreadable.as_deref(), Some("Not readable."));
        assert_eq!(row.display_name.as_ref().unwrap_or(&row.interview_id), name);
        let table = build_theme_table(root, &[]);
        assert_eq!(table.rows[0].quote_count, 2);
        let note = chapter_note(load_all_jobs_with_data(root, &[]));
        assert_eq!((note.counts.transcribed, note.counts.quotes), (2, 2));
        for missing in [table.unreadable, note.unreadable] {
            assert_eq!(missing.len(), 1);
            assert_eq!(missing[0].name, name);
        }
    }

    /// Intent: Windows protection must retain its own explanation, not a damaged file warning.
    #[test]
    fn honest_locked_reason() {
        let locked = talaris_core::Error::Locked;
        assert_eq!(
            storage::unreadable_reason(&locked),
            talaris_core::plain::Plain::from(&locked)
        );
    }

    /// Intent: the audit requires naming the unreadable transcript beside both counts.
    #[test]
    fn honest_transcript_counts() {
        let root = interviews();
        fs::write(root.path().join("job-3").join(RAW_FILE), b"{\"words\": [").unwrap();
        check_missing(root.path(), "Interview 3");
    }

    /// Intent: the audit requires a stable row even when the saved name cannot be read.
    #[test]
    fn honest_manifest_counts() {
        let root = interviews();
        fs::write(
            root.path().join("job-3").join(MANIFEST_FILE),
            b"{\"interview_id\":",
        )
        .unwrap();
        check_missing(root.path(), "INT-3");
    }
}
