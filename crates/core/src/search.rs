//! Offline, in-memory BM25-weighted inverted index over recordings.
//!
//! Nothing in this module writes to disk. Hidden names from My words,
//! quote-hidden words, email addresses, phone numbers, `[name]`/`[redacted]`
//! tokens and covered words are excluded before tokenization and break
//! contiguous runs so counts, phrases and snippets never leak hidden text.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::my_words::MyWordEntry;
use crate::transcript::Review;

#[cfg(test)]
mod folder_tests;
#[cfg(test)]
mod tests;
mod tokenize;

#[cfg(test)]
pub use tokenize::covered_word_indices;
use tokenize::{FieldToken, SnippetWord, TranscriptToken, tokenize_field, tokenize_transcript};
pub use tokenize::{blocked_word_indices, folded_runs};

pub const TITLE_WEIGHT: f64 = 4.0;
pub const FOLDER_WEIGHT: f64 = 2.5;
pub const TRANSCRIPT_WEIGHT: f64 = 1.0;

const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const PREFIX_FACTOR: f64 = 0.85;
pub const SNIPPET_WORDS: usize = 12;
pub const DEFAULT_SEARCH_LIMIT: usize = 50;
pub const MAX_SEARCH_LIMIT: usize = 200;

const FIELD_TITLE: usize = 0;
const FIELD_FOLDER: usize = 1;
const FIELD_TRANSCRIPT: usize = 2;

const FIELD_WEIGHTS: [f64; 3] = [TITLE_WEIGHT, FOLDER_WEIGHT, TRANSCRIPT_WEIGHT];

/// Which part of a recording produced the primary match.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MatchField {
    Title,
    Folder,
    Transcript,
}

/// One ranked recording hit returned by [`SearchIndex::search`].
#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "SearchHitDto"))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub job_id: String,
    pub interview_id: String,
    pub display_name: Option<String>,
    pub folder_id: Option<String>,
    pub folder_name: Option<String>,
    pub score: f32,
    pub snippet: Option<String>,
    pub snippet_terms: Vec<String>,
    pub matched_field: MatchField,
    pub first_word: Option<usize>,
    pub start_ms: Option<u64>,
    pub duration_ms: u64,
}

/// Results for one search query.
#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "SearchResultsDto")
)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct SearchResults {
    pub total: usize,
    pub hits: Vec<SearchHit>,
}

/// Inputs used to construct a redacted [`SearchDoc`] for one recording.
pub struct SearchDocInput<'a> {
    pub job_id: &'a str,
    pub interview_id: &'a str,
    pub display_name: Option<&'a str>,
    pub folder_id: Option<&'a str>,
    pub folder_name: Option<&'a str>,
    pub duration_ms: u64,
    pub review: Option<&'a Review>,
    pub my_words: &'a [MyWordEntry],
    pub extra_hidden: &'a [String],
    pub covered: Option<&'a BTreeSet<usize>>,
}

/// A pre-redacted recording ready to insert into [`SearchIndex`].
#[derive(Debug, Clone)]
pub struct SearchDoc {
    pub job_id: String,
    interview_id: String,
    display_name: Option<String>,
    folder_id: Option<String>,
    folder_name: Option<String>,
    duration_ms: u64,
    title_tokens: Vec<FieldToken>,
    folder_tokens: Vec<FieldToken>,
    transcript_tokens: Vec<TranscriptToken>,
    snippet_words: Vec<SnippetWord>,
}

#[derive(Debug, Default, Clone)]
struct TermPosting {
    tf: [u32; 3],
    positions: [Vec<u32>; 3],
}

#[derive(Debug, Clone)]
struct IndexedDoc {
    interview_id: String,
    display_name: Option<String>,
    folder_id: Option<String>,
    folder_name: Option<String>,
    duration_ms: u64,
    field_lens: [u32; 3],
    doc_terms: Vec<String>,
    transcript_tokens: Vec<TranscriptToken>,
    snippet_words: Vec<SnippetWord>,
}

/// Incremental, in-memory BM25 inverted index.
#[derive(Debug, Default, Clone)]
pub struct SearchIndex {
    docs: BTreeMap<String, IndexedDoc>,
    postings: BTreeMap<String, BTreeMap<String, TermPosting>>,
    total_field_len: [u64; 3],
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum QueryTerm {
    Word(String),
    Phrase(Vec<String>),
}

/// Builds a privacy-redacted [`SearchDoc`] containing only visible tokens.
pub fn build_search_doc(input: SearchDocInput<'_>) -> SearchDoc {
    let title_source = input
        .display_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(input.interview_id);
    let title_tokens = tokenize_field(title_source);
    let folder_tokens = input.folder_name.map(tokenize_field).unwrap_or_default();

    let (transcript_tokens, snippet_words) = if let Some(review) = input.review {
        let blocked =
            blocked_word_indices(review, input.my_words, input.extra_hidden, input.covered);
        tokenize_transcript(&review.words, &blocked)
    } else {
        (Vec::new(), Vec::new())
    };

    SearchDoc {
        job_id: input.job_id.to_string(),
        interview_id: input.interview_id.to_string(),
        display_name: input
            .display_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        folder_id: input.folder_id.map(str::to_string),
        folder_name: input.folder_name.map(str::to_string),
        duration_ms: input.duration_ms,
        title_tokens,
        folder_tokens,
        transcript_tokens,
        snippet_words,
    }
}

fn parse_query(query: &str) -> Vec<QueryTerm> {
    let mut terms = Vec::new();
    let mut chars = query.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' || ch == '\u{201c}' {
            let mut phrase_raw = String::new();
            for next in chars.by_ref() {
                if next == '"' || next == '\u{201d}' {
                    break;
                }
                phrase_raw.push(next);
            }
            let runs = folded_runs(&phrase_raw);
            if runs.len() == 1 {
                if let Some(single) = runs.into_iter().next() {
                    terms.push(QueryTerm::Word(single));
                }
            } else if !runs.is_empty() {
                terms.push(QueryTerm::Phrase(runs));
            }
        } else if ch.is_alphanumeric() {
            let mut word_raw = String::new();
            word_raw.push(ch);
            while let Some(&next) = chars.peek() {
                if next.is_alphanumeric() {
                    word_raw.push(next);
                    chars.next();
                } else {
                    break;
                }
            }
            for run in folded_runs(&word_raw) {
                terms.push(QueryTerm::Word(run));
            }
        }
    }
    terms
}

struct HitAccum {
    score: f64,
    field_scores: [f64; 3],
    transcript_anchor_pos: Option<u32>,
    transcript_anchor_len: usize,
    matched_terms: BTreeSet<String>,
}

impl HitAccum {
    fn new() -> Self {
        Self {
            score: 0.0,
            field_scores: [0.0; 3],
            transcript_anchor_pos: None,
            transcript_anchor_len: 1,
            matched_terms: BTreeSet::new(),
        }
    }
}

impl SearchIndex {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.docs.len()
    }

    pub fn clear(&mut self) {
        self.docs.clear();
        self.postings.clear();
        self.total_field_len = [0; 3];
    }

    /// Updates indexed folder names for every recording whose `folder_id` is set.
    ///
    /// Only documents whose effective folder name changed are re-tokenized.
    pub fn sync_folder_names(&mut self, folder_names: &BTreeMap<String, String>) {
        let changed: Vec<(String, Option<String>)> = self
            .docs
            .iter()
            .filter_map(|(job_id, doc)| {
                let fid = doc.folder_id.as_deref()?;
                let expected = folder_names.get(fid).map(String::as_str);
                if doc.folder_name.as_deref() == expected {
                    None
                } else {
                    Some((job_id.clone(), expected.map(str::to_string)))
                }
            })
            .collect();

        for (job_id, new_name) in changed {
            self.replace_folder_tokens(&job_id, new_name.as_deref());
        }
    }

    fn replace_folder_tokens(&mut self, job_id: &str, new_name: Option<&str>) {
        let Some(doc) = self.docs.get_mut(job_id) else {
            return;
        };
        self.total_field_len[FIELD_FOLDER] = self.total_field_len[FIELD_FOLDER]
            .saturating_sub(u64::from(doc.field_lens[FIELD_FOLDER]));
        let mut remaining_terms = BTreeSet::new();
        for term in doc.doc_terms.drain(..) {
            let keep = if let Some(map) = self.postings.get_mut(&term) {
                let drop_entry = if let Some(posting) = map.get_mut(job_id) {
                    posting.tf[FIELD_FOLDER] = 0;
                    posting.positions[FIELD_FOLDER].clear();
                    posting.tf == [0, 0, 0]
                } else {
                    false
                };
                if drop_entry {
                    map.remove(job_id);
                    if map.is_empty() {
                        self.postings.remove(&term);
                    }
                    false
                } else {
                    map.contains_key(job_id)
                }
            } else {
                false
            };
            if keep {
                remaining_terms.insert(term);
            }
        }
        let new_tokens = new_name.map(tokenize_field).unwrap_or_default();
        doc.field_lens[FIELD_FOLDER] = u32::try_from(new_tokens.len()).unwrap_or(u32::MAX);
        self.total_field_len[FIELD_FOLDER] = self.total_field_len[FIELD_FOLDER]
            .saturating_add(u64::from(doc.field_lens[FIELD_FOLDER]));
        for tok in new_tokens {
            let posting = self
                .postings
                .entry(tok.term.clone())
                .or_default()
                .entry(job_id.to_string())
                .or_default();
            posting.tf[FIELD_FOLDER] = posting.tf[FIELD_FOLDER].saturating_add(1);
            posting.positions[FIELD_FOLDER].push(tok.pos);
            remaining_terms.insert(tok.term);
        }
        doc.doc_terms = remaining_terms.into_iter().collect();
        doc.folder_name = new_name.map(str::to_string);
    }

    /// Removes a recording and all of its postings from the index.
    pub fn remove(&mut self, job_id: &str) {
        let Some(doc) = self.docs.remove(job_id) else {
            return;
        };
        for field in 0..3 {
            self.total_field_len[field] =
                self.total_field_len[field].saturating_sub(u64::from(doc.field_lens[field]));
        }
        for term in doc.doc_terms {
            if let Some(map) = self.postings.get_mut(&term) {
                map.remove(job_id);
                if map.is_empty() {
                    self.postings.remove(&term);
                }
            }
        }
    }

    /// Inserts or replaces one recording incrementally.
    pub fn upsert(&mut self, doc: SearchDoc) {
        self.remove(&doc.job_id);

        let job_id = doc.job_id;
        let field_lens = [
            u32::try_from(doc.title_tokens.len()).unwrap_or(u32::MAX),
            u32::try_from(doc.folder_tokens.len()).unwrap_or(u32::MAX),
            u32::try_from(doc.transcript_tokens.len()).unwrap_or(u32::MAX),
        ];
        for field in 0..3 {
            self.total_field_len[field] =
                self.total_field_len[field].saturating_add(u64::from(field_lens[field]));
        }

        let mut local: BTreeMap<String, TermPosting> = BTreeMap::new();
        for tok in &doc.title_tokens {
            let entry = local.entry(tok.term.clone()).or_default();
            entry.tf[FIELD_TITLE] = entry.tf[FIELD_TITLE].saturating_add(1);
            entry.positions[FIELD_TITLE].push(tok.pos);
        }
        for tok in &doc.folder_tokens {
            let entry = local.entry(tok.term.clone()).or_default();
            entry.tf[FIELD_FOLDER] = entry.tf[FIELD_FOLDER].saturating_add(1);
            entry.positions[FIELD_FOLDER].push(tok.pos);
        }
        for tok in &doc.transcript_tokens {
            let entry = local.entry(tok.term.clone()).or_default();
            entry.tf[FIELD_TRANSCRIPT] = entry.tf[FIELD_TRANSCRIPT].saturating_add(1);
            entry.positions[FIELD_TRANSCRIPT].push(tok.pos);
        }

        let doc_terms: Vec<String> = local.keys().cloned().collect();
        for (term, posting) in local {
            self.postings
                .entry(term)
                .or_default()
                .insert(job_id.clone(), posting);
        }

        self.docs.insert(
            job_id,
            IndexedDoc {
                interview_id: doc.interview_id,
                display_name: doc.display_name,
                folder_id: doc.folder_id,
                folder_name: doc.folder_name,
                duration_ms: doc.duration_ms,
                field_lens,
                doc_terms,
                transcript_tokens: doc.transcript_tokens,
                snippet_words: doc.snippet_words,
            },
        );
    }

    fn avg_field_lens(&self) -> [f64; 3] {
        let n = self.docs.len().max(1) as f64;
        [
            self.total_field_len[0] as f64 / n,
            self.total_field_len[1] as f64 / n,
            self.total_field_len[2] as f64 / n,
        ]
    }

    fn idf(&self, df: usize) -> f64 {
        let n = self.docs.len() as f64;
        let df_f = df as f64;
        ((n - df_f + 0.5) / (df_f + 0.5) + 1.0).ln()
    }

    fn score_posting(
        &self,
        posting: &TermPosting,
        doc: &IndexedDoc,
        avg_lens: &[f64; 3],
        idf: f64,
        scale: f64,
    ) -> ([f64; 3], f64) {
        let mut field_scores = [0.0; 3];
        let mut total = 0.0;
        for field in 0..3 {
            let tf = posting.tf[field] as f64;
            if tf <= 0.0 || avg_lens[field] <= 0.0 {
                continue;
            }
            let len_ratio = doc.field_lens[field] as f64 / avg_lens[field];
            let norm =
                (tf * (BM25_K1 + 1.0)) / (tf + BM25_K1 * (1.0 - BM25_B + BM25_B * len_ratio));
            let s = FIELD_WEIGHTS[field] * idf * norm * scale;
            field_scores[field] = s;
            total += s;
        }
        (field_scores, total)
    }

    fn matching_word_postings<'a>(
        &'a self,
        prefix: &str,
    ) -> Vec<(&'a str, f64, &'a BTreeMap<String, TermPosting>)> {
        let mut out = Vec::new();
        for (term, map) in self.postings.range(prefix.to_string()..) {
            if !term.starts_with(prefix) {
                break;
            }
            let scale = if term == prefix { 1.0 } else { PREFIX_FACTOR };
            out.push((term.as_str(), scale, map));
        }
        out
    }

    fn phrase_positions_in_field(&self, job_id: &str, phrase: &[String], field: usize) -> Vec<u32> {
        let Some(first_term) = phrase.first() else {
            return Vec::new();
        };
        let Some(first_pos) = self
            .postings
            .get(first_term)
            .and_then(|m| m.get(job_id))
            .map(|p| &p.positions[field])
        else {
            return Vec::new();
        };
        if first_pos.is_empty() {
            return Vec::new();
        }
        let mut rest_sets: Vec<&[u32]> = Vec::with_capacity(phrase.len() - 1);
        for term in &phrase[1..] {
            let Some(pos) = self
                .postings
                .get(term)
                .and_then(|m| m.get(job_id))
                .map(|p| &p.positions[field])
            else {
                return Vec::new();
            };
            if pos.is_empty() {
                return Vec::new();
            }
            rest_sets.push(pos.as_slice());
        }
        let mut matches = Vec::new();
        'outer: for &start in first_pos {
            for (offset, next_positions) in rest_sets.iter().enumerate() {
                let target = start.saturating_add(u32::try_from(offset + 1).unwrap_or(u32::MAX));
                if next_positions.binary_search(&target).is_err() {
                    continue 'outer;
                }
            }
            matches.push(start);
        }
        matches
    }

    fn collect_word_hits(
        &self,
        word: &str,
        folder_id: Option<&str>,
        candidates: Option<&BTreeMap<String, HitAccum>>,
        avg_lens: &[f64; 3],
    ) -> BTreeMap<String, HitAccum> {
        let mut hits: BTreeMap<String, HitAccum> = BTreeMap::new();
        for (actual_term, scale, doc_map) in self.matching_word_postings(word) {
            let idf = self.idf(doc_map.len());
            for (job_id, posting) in doc_map {
                let Some(doc) = self.docs.get(job_id) else {
                    continue;
                };
                if folder_id.is_some_and(|fid| doc.folder_id.as_deref() != Some(fid)) {
                    continue;
                }
                if candidates.is_some_and(|prev| !prev.contains_key(job_id)) {
                    continue;
                }
                let (fs, total) = self.score_posting(posting, doc, avg_lens, idf, scale);
                if total <= 0.0 {
                    continue;
                }
                let anchor = posting.positions[FIELD_TRANSCRIPT].first().copied();
                let entry = hits.entry(job_id.clone()).or_insert_with(HitAccum::new);
                entry.score += total;
                for f in 0..3 {
                    entry.field_scores[f] += fs[f];
                }
                if entry.transcript_anchor_pos.is_none() {
                    entry.transcript_anchor_pos = anchor;
                }
                entry.matched_terms.insert(actual_term.to_string());
            }
        }
        hits
    }

    fn collect_phrase_hits(
        &self,
        phrase: &[String],
        folder_id: Option<&str>,
        candidates: Option<&BTreeMap<String, HitAccum>>,
        avg_lens: &[f64; 3],
    ) -> BTreeMap<String, HitAccum> {
        let mut hits: BTreeMap<String, HitAccum> = BTreeMap::new();
        let Some(first_map) = phrase.first().and_then(|t| self.postings.get(t)) else {
            return hits;
        };
        let idf = self.idf(first_map.len());
        for job_id in first_map.keys() {
            let Some(doc) = self.docs.get(job_id) else {
                continue;
            };
            if folder_id.is_some_and(|fid| doc.folder_id.as_deref() != Some(fid)) {
                continue;
            }
            if candidates.is_some_and(|prev| !prev.contains_key(job_id)) {
                continue;
            }
            let mut acc = HitAccum::new();
            acc.transcript_anchor_len = phrase.len();
            for field in 0..3 {
                let positions = self.phrase_positions_in_field(job_id, phrase, field);
                if positions.is_empty() || avg_lens[field] <= 0.0 {
                    continue;
                }
                if field == FIELD_TRANSCRIPT && acc.transcript_anchor_pos.is_none() {
                    acc.transcript_anchor_pos = positions.first().copied();
                }
                let tf = positions.len() as f64;
                let len_ratio = doc.field_lens[field] as f64 / avg_lens[field];
                let norm =
                    (tf * (BM25_K1 + 1.0)) / (tf + BM25_K1 * (1.0 - BM25_B + BM25_B * len_ratio));
                let s = FIELD_WEIGHTS[field] * idf * norm * (phrase.len() as f64);
                acc.field_scores[field] = s;
                acc.score += s;
            }
            if acc.score > 0.0 {
                acc.matched_terms.extend(phrase.iter().cloned());
                hits.insert(job_id.clone(), acc);
            }
        }
        hits
    }

    /// Queries the index and returns BM25-ranked hits with safe bounded snippets.
    pub fn search(&self, query: &str, folder_id: Option<&str>, limit: usize) -> SearchResults {
        let parsed = parse_query(query);
        if parsed.is_empty() || self.docs.is_empty() {
            return SearchResults::default();
        }
        let avg_lens = self.avg_field_lens();
        let mut candidates: Option<BTreeMap<String, HitAccum>> = None;

        for qterm in &parsed {
            let term_hits = match qterm {
                QueryTerm::Word(word) => {
                    self.collect_word_hits(word, folder_id, candidates.as_ref(), &avg_lens)
                }
                QueryTerm::Phrase(phrase) => {
                    self.collect_phrase_hits(phrase, folder_id, candidates.as_ref(), &avg_lens)
                }
            };
            if term_hits.is_empty() {
                return SearchResults::default();
            }
            candidates = Some(match candidates {
                None => term_hits,
                Some(mut prev) => {
                    prev.retain(|job_id, _| term_hits.contains_key(job_id));
                    for (job_id, add) in term_hits {
                        if let Some(acc) = prev.get_mut(&job_id) {
                            acc.score += add.score;
                            for f in 0..3 {
                                acc.field_scores[f] += add.field_scores[f];
                            }
                            let prefer_new = acc.transcript_anchor_pos.is_none()
                                || (add.transcript_anchor_pos.is_some()
                                    && add.transcript_anchor_len > acc.transcript_anchor_len);
                            if prefer_new && add.transcript_anchor_pos.is_some() {
                                acc.transcript_anchor_pos = add.transcript_anchor_pos;
                                acc.transcript_anchor_len = add.transcript_anchor_len;
                            }
                            acc.matched_terms.extend(add.matched_terms);
                        }
                    }
                    prev
                }
            });
        }

        let Some(matched) = candidates else {
            return SearchResults::default();
        };

        let mut ranked: Vec<(String, HitAccum)> = matched.into_iter().collect();
        ranked.sort_by(|(id_a, a), (id_b, b)| {
            b.score.total_cmp(&a.score).then_with(|| id_a.cmp(id_b))
        });

        let total = ranked.len();
        let hits = ranked
            .into_iter()
            .take(limit)
            .filter_map(|(job_id, acc)| {
                let doc = self.docs.get(&job_id)?;
                let matched_field = if acc.field_scores[FIELD_TITLE]
                    >= acc.field_scores[FIELD_FOLDER]
                    && acc.field_scores[FIELD_TITLE] >= acc.field_scores[FIELD_TRANSCRIPT]
                {
                    MatchField::Title
                } else if acc.field_scores[FIELD_FOLDER] >= acc.field_scores[FIELD_TRANSCRIPT] {
                    MatchField::Folder
                } else {
                    MatchField::Transcript
                };
                let (snippet, first_word, start_ms) = acc
                    .transcript_anchor_pos
                    .and_then(|pos| extract_snippet(doc, pos))
                    .map_or((None, None, None), |(s, fw, ms)| {
                        (Some(s), Some(fw), Some(ms))
                    });
                Some(SearchHit {
                    job_id,
                    interview_id: doc.interview_id.clone(),
                    display_name: doc.display_name.clone(),
                    folder_id: doc.folder_id.clone(),
                    folder_name: doc.folder_name.clone(),
                    score: acc.score as f32,
                    snippet,
                    snippet_terms: acc.matched_terms.into_iter().collect(),
                    matched_field,
                    first_word,
                    start_ms,
                    duration_ms: doc.duration_ms,
                })
            })
            .collect();

        SearchResults { total, hits }
    }
}

/// Extracts a bounded (~12 word) snippet strictly inside one contiguous visible run.
fn extract_snippet(doc: &IndexedDoc, anchor_pos: u32) -> Option<(String, usize, u64)> {
    let tok = doc
        .transcript_tokens
        .binary_search_by_key(&anchor_pos, |t| t.pos)
        .ok()
        .and_then(|i| doc.transcript_tokens.get(i))?;
    let anchor_idx = tok.snippet_idx as usize;
    let anchor_word = doc.snippet_words.get(anchor_idx)?;
    let run_id = anchor_word.run_id;

    let mut run_start = anchor_idx;
    while run_start > 0
        && doc
            .snippet_words
            .get(run_start - 1)
            .is_some_and(|w| w.run_id == run_id)
    {
        run_start -= 1;
    }
    let mut run_end = anchor_idx + 1;
    while doc
        .snippet_words
        .get(run_end)
        .is_some_and(|w| w.run_id == run_id)
    {
        run_end += 1;
    }

    let before = SNIPPET_WORDS / 3;
    let mut win_start = anchor_idx.saturating_sub(before).max(run_start);
    let win_end = (win_start + SNIPPET_WORDS).min(run_end);
    if win_end - win_start < SNIPPET_WORDS {
        win_start = win_end.saturating_sub(SNIPPET_WORDS).max(run_start);
    }

    let slice = doc.snippet_words.get(win_start..win_end)?;
    let mut snippet = String::new();
    if win_start > run_start {
        snippet.push('\u{2026}');
    }
    for (i, w) in slice.iter().enumerate() {
        if i > 0 {
            snippet.push(' ');
        }
        snippet.push_str(&w.text);
    }
    if win_end < run_end {
        snippet.push('\u{2026}');
    }
    Some((snippet, anchor_word.word_idx, anchor_word.start_ms))
}
