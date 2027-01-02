use super::*;
use talaris_core::manifest::MANIFEST_FILE;
use talaris_core::search::{
    DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, SearchDoc, SearchDocInput, SearchIndex, SearchResults,
    build_search_doc,
};

#[derive(Default)]
pub(super) struct Library {
    entries: BTreeMap<String, Entry>,
    search: SearchIndex,
    folders: Vec<FolderDto>,
    protection: ProtectionDto,
}

struct Entry {
    order: u64,
    row: JobSummaryDto,
    labels: Vec<String>,
    themes: Option<ThemeTableDto>,
    search_doc: Option<SearchDoc>,
}

fn folder_name_map(folders: &[FolderDto]) -> BTreeMap<String, String> {
    folders
        .iter()
        .map(|folder| (folder.id.clone(), folder.name.clone()))
        .collect()
}

impl Entry {
    fn read(id: String, dir: PathBuf, words: &[MyWordEntry], saved: Option<&Review>) -> Self {
        let mut labels = Vec::new();
        let mut themes = None;
        let mut search_doc = None;
        let (order, row) = storage::read_row(id.clone(), dir.clone(), saved, |manifest, review| {
            search_doc = Some(build_search_doc(SearchDocInput {
                job_id: &id,
                interview_id: &manifest.interview_id,
                display_name: manifest.display_name.as_deref(),
                folder_id: manifest.folder_id.as_deref(),
                folder_name: None,
                duration_ms: review.words.last().map_or(0, |w| w.end_ms),
                review: Some(review),
                my_words: words,
                extra_hidden: &[],
                covered: None,
            }));
            labels = review
                .highlights
                .iter()
                .flat_map(|h| h.labels.iter().map(|l| clean_label(l)))
                .collect();
            if labels.is_empty() {
                return;
            }
            let hidden = if words.iter().any(|w| w.hidden) {
                Review::load_hiding(&dir, words).map(|review| review.into_review())
            } else {
                Ok(review.clone())
            };
            let mut unreadable = Vec::new();
            let mut loaded = Vec::new();
            match hidden {
                Ok(review) => loaded.push((
                    id.clone(),
                    dir.clone(),
                    audio_path(&dir).is_file(),
                    InterviewData {
                        manifest: manifest.clone(),
                        review,
                    },
                )),
                Err(error) => unreadable.push(UnreadableInterview {
                    name: manifest.name().into(),
                    reason: storage::unreadable_reason(&error),
                }),
            }
            themes = Some(build_theme_table_from_loaded(&loaded, unreadable));
        });
        let search_doc = if row.unreadable.is_some() {
            None
        } else {
            search_doc.or_else(|| {
                Some(build_search_doc(SearchDocInput {
                    job_id: &row.job_id,
                    interview_id: &row.interview_id,
                    display_name: row.display_name.as_deref(),
                    folder_id: row.folder_id.as_deref(),
                    folder_name: None,
                    duration_ms: row.duration_ms,
                    review: None,
                    my_words: words,
                    extra_hidden: &[],
                    covered: None,
                }))
            })
        };
        Self {
            order,
            row,
            labels,
            themes,
            search_doc,
        }
    }
}

impl AppState {
    fn library(&self) -> std::sync::MutexGuard<'_, Library> {
        self.rows.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn rescan(&self) {
        self.rescan_with(Entry::read);
    }

    fn rescan_with(
        &self,
        mut read: impl FnMut(String, PathBuf, &[MyWordEntry], Option<&Review>) -> Entry,
    ) {
        let mut library = self.library();
        library.entries.clear();
        library.search.clear();
        library.folders = super::folders::load_folder_dtos(&self.app_root);
        let folder_names = folder_name_map(&library.folders);
        if let Ok(root) = ensure_safe_jobs_root(&self.app_root) {
            let words = current_my_words(self);
            for (id, dir) in storage::interview_dirs(&root) {
                let entry = read(id.clone(), dir, &words, None);
                if let Some(doc) = entry.search_doc.clone() {
                    library.search.upsert(doc);
                }
                library.entries.insert(id, entry);
            }
        }
        library.search.sync_folder_names(&folder_names);
        library.protection = protection::snapshot(&self.app_root, &self.migration);
    }

    pub(crate) fn refresh_folders(&self) {
        let mut library = self.library();
        library.folders = super::folders::load_folder_dtos(&self.app_root);
        let folder_names = folder_name_map(&library.folders);
        library.search.sync_folder_names(&folder_names);
    }

    pub(crate) fn refresh_row(&self, id: &str, saved: Option<&Review>) {
        let mut library = self.library();
        let Ok(dir) = job_dir(self, id) else {
            library.entries.remove(id);
            library.search.remove(id);
            return;
        };
        if id.starts_with('.') || !(dir.join(MANIFEST_FILE).exists() || dir.join(RAW_FILE).exists())
        {
            library.entries.remove(id);
            library.search.remove(id);
            return;
        }
        let entry = Entry::read(id.into(), dir, &current_my_words(self), saved);
        if let Some(doc) = entry.search_doc.clone() {
            library.search.upsert(doc);
            let folder_names = folder_name_map(&library.folders);
            library.search.sync_folder_names(&folder_names);
        } else {
            library.search.remove(id);
        }
        library.entries.insert(id.into(), entry);
    }

    pub(crate) fn remove_row(&self, id: &str) {
        let mut library = self.library();
        library.entries.remove(id);
        library.search.remove(id);
        library.protection = protection::snapshot(&self.app_root, &self.migration);
    }

    pub(crate) fn search_index(
        &self,
        query: &str,
        folder_id: Option<&str>,
        limit: Option<usize>,
    ) -> SearchResults {
        let max_hits = limit
            .unwrap_or(DEFAULT_SEARCH_LIMIT)
            .clamp(1, MAX_SEARCH_LIMIT);
        let folder = folder_id.map(str::trim).filter(|s| !s.is_empty());
        self.library().search.search(query, folder, max_hits)
    }

    pub(super) fn cached_rows(
        &self,
        safe: bool,
    ) -> (Vec<JobSummaryDto>, Vec<FolderDto>, ProtectionDto) {
        let library = self.library();
        let mut protection = library.protection.clone();
        protection.preparing = self.migration.preparing();
        protection.unsealed = self.migration.failed();
        let mut entries: Vec<_> = library.entries.values().filter(|_| safe).collect();
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.order));
        (
            entries.into_iter().map(|e| e.row.clone()).collect(),
            if safe {
                library.folders.clone()
            } else {
                Vec::new()
            },
            protection,
        )
    }

    pub(super) fn jobs_with_label(&self, key: &str) -> Vec<String> {
        self.library()
            .entries
            .iter()
            .filter(|(_, entry)| entry.labels.iter().any(|label| label_key(label) == key))
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(super) fn known_labels(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        self.library()
            .entries
            .values()
            .flat_map(|e| &e.labels)
            .filter(|l| !l.is_empty() && seen.insert(label_key(l)))
            .cloned()
            .collect()
    }

    pub(super) fn cached_themes(&self) -> ThemeTableDto {
        let mut table = build_theme_table_from_loaded(&[], Vec::new());
        let mut rows = BTreeMap::new();
        let mut people = std::collections::BTreeSet::new();
        for entry in self.library().entries.values() {
            if let Some(reason) = &entry.row.unreadable {
                table.unreadable.push(UnreadableInterview {
                    name: entry
                        .row
                        .display_name
                        .clone()
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or_else(|| entry.row.interview_id.clone()),
                    reason: reason.clone(),
                });
            }
            let Some(part) = &entry.themes else {
                continue;
            };
            table.unreadable.extend_from_slice(&part.unreadable);
            table.left_out.extend_from_slice(&part.left_out);
            table.clip_count += part.clip_count;
            table.total_clip_ms += part.total_clip_ms;
            people.extend(part.people.iter().cloned());
            for row in &part.rows {
                rows.entry(row.key.clone())
                    .and_modify(|r: &mut ThemeRowDto| r.quotes.extend_from_slice(&row.quotes))
                    .or_insert_with(|| row.clone());
            }
        }
        table.rows = rows.into_values().collect();
        for row in &mut table.rows {
            row.quote_count = row.quotes.len();
            row.people_count = row
                .quotes
                .iter()
                .map(|q| &q.speaker_code)
                .collect::<HashSet<_>>()
                .len();
        }
        table.rows.sort_by_key(|r| {
            (
                std::cmp::Reverse(r.people_count),
                std::cmp::Reverse(r.quote_count),
                r.name.to_lowercase(),
            )
        });
        table.people = people.into_iter().collect();
        table.left_out_count = table.left_out.len();
        table.first_left_out = table.left_out.first().cloned();
        table.unreadable.sort_by(|a, b| a.name.cmp(&b.name));
        table
    }
}

#[cfg(test)]
mod tests {
    use std::sync::TryLockError;

    use super::*;

    /// Intent: approved comment hygiene plan, an older scan never overwrites a
    /// newer save.
    #[test]
    fn a_scan_holds_the_rows_while_it_reads() {
        let home = tempfile::tempdir().unwrap();
        let dir = ensure_safe_jobs_root(home.path()).unwrap().join("job-1");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(RAW_FILE), "{}").unwrap();
        let state = AppState::new(home.path().to_path_buf());

        let mut held = Vec::new();
        state.rescan_with(|id, dir, words, saved| {
            held.push(matches!(
                state.rows.try_lock(),
                Err(TryLockError::WouldBlock)
            ));
            Entry::read(id, dir, words, saved)
        });

        assert_eq!(held, [true], "a save could replace a row mid-scan");
    }
}
