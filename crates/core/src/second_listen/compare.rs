use super::*;

/// Normalizes a token for comparison by lowercasing and stripping surrounding
/// commas, periods, and other punctuation.
pub fn normalize_token(word: &str) -> String {
    word.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '-')
        .to_lowercase()
}

/// Splits text into normalized non-empty tokens for word-by-word comparison.
pub fn normalize_for_compare(text: &str) -> Vec<String> {
    text.split_whitespace()
        .map(normalize_token)
        .filter(|w| !w.is_empty())
        .collect()
}

/// Groups key moments from `marks::key_moments` into windows of at most 28 s
/// with 1 s of air on each side, merging nearby moments.
/// Orders live marks first (earliest first), then unclear spots lowest score first.
pub fn group_and_order_windows(
    review: &Review,
    marks: &[Mark],
    threshold: f32,
    duration_ms: u64,
) -> Vec<SecondListenWindow> {
    let moments = key_moments(review, marks, threshold);
    if moments.is_empty() || review.words.is_empty() {
        return Vec::new();
    }

    struct Draft {
        start_ms: u64,
        end_ms: u64,
        turn_indices: Vec<usize>,
        has_live_mark: bool,
        min_score: Option<f32>,
        first_word: usize,
        last_word: usize,
    }

    let mut drafts: Vec<Draft> = Vec::new();
    for m in moments {
        let last_word = m.last_word.min(review.words.len() - 1);
        let first_word = m.first_word.min(last_word);
        let raw_start = review.words[first_word].start_ms;
        let raw_end = review.words[last_word].end_ms.max(raw_start);
        let padded_start = raw_start.saturating_sub(WINDOW_AIR_MS);
        let raw_padded_end = raw_end.saturating_add(WINDOW_AIR_MS);
        let padded_end = if duration_ms > 0 {
            raw_padded_end.min(duration_ms).max(padded_start)
        } else {
            raw_padded_end
        };
        let capped_end = padded_end.min(padded_start.saturating_add(MAX_WINDOW_MS));
        let score = if m.source == MomentKind::Unclear {
            review.words[first_word..=last_word]
                .iter()
                .filter_map(|w| w.p)
                .fold(None::<f32>, |acc, p| Some(acc.map_or(p, |cur| cur.min(p))))
        } else {
            None
        };

        // Merge into an existing draft when the combined span fits in MAX_WINDOW_MS.
        if let Some(existing) = drafts.iter_mut().find(|d| {
            let new_start = d.start_ms.min(padded_start);
            let new_end = d.end_ms.max(capped_end);
            new_end.saturating_sub(new_start) <= MAX_WINDOW_MS
        }) {
            existing.start_ms = existing.start_ms.min(padded_start);
            existing.end_ms = existing.end_ms.max(capped_end);
            if !existing.turn_indices.contains(&m.turn_index) {
                existing.turn_indices.push(m.turn_index);
            }
            existing.has_live_mark |= m.source == MomentKind::Marked;
            existing.min_score = match (existing.min_score, score) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, b) => b,
            };
            existing.first_word = existing.first_word.min(first_word);
            existing.last_word = existing.last_word.max(last_word);
        } else {
            drafts.push(Draft {
                start_ms: padded_start,
                end_ms: capped_end,
                turn_indices: vec![m.turn_index],
                has_live_mark: m.source == MomentKind::Marked,
                min_score: score,
                first_word,
                last_word,
            });
        }
    }

    // Order: live marks first (earliest first), then unclear spots lowest score first.
    drafts.sort_by(|a, b| {
        b.has_live_mark
            .cmp(&a.has_live_mark)
            .then_with(|| {
                if !a.has_live_mark {
                    let sa = a.min_score.unwrap_or(f32::INFINITY);
                    let sb = b.min_score.unwrap_or(f32::INFINITY);
                    sa.total_cmp(&sb)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.start_ms.cmp(&b.start_ms))
    });

    drafts
        .into_iter()
        // A clip cut short, by its length or the recording's end, was heard only
        // as far as it goes, so a window none of whose words fit is not listened to.
        .filter_map(|d| {
            let last_word = (d.first_word..=d.last_word)
                .rev()
                .find(|&i| review.words[i].end_ms <= d.end_ms)?;
            Some((d, last_word))
        })
        .enumerate()
        .map(|(id, (d, last_word))| {
            let mut turn_indices = d.turn_indices;
            turn_indices.sort_unstable();
            let read = &review.words[d.first_word..=last_word];
            let first_text = read
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            let read_ms = read
                .first()
                .map(|w| w.start_ms)
                .zip(read.iter().map(|w| w.end_ms).max());
            SecondListenWindow {
                id,
                read_ms,
                start_ms: d.start_ms,
                end_ms: d.end_ms,
                turn_indices,
                has_live_mark: d.has_live_mark,
                min_score: d.min_score,
                first_word: d.first_word,
                last_word,
                status: SecondListenWindowStatus::Pending,
                first_text,
                second_text: None,
                diffs: Vec::new(),
                outcome: None,
                decision: SecondListenDecision::None,
                heard_first: false,
                heard_second: false,
                error: None,
            }
        })
        .collect()
}

/// Aligns first and second texts word by word after removing case, commas, and stops.
pub fn compare_texts(
    first_text: &str,
    second_text: &str,
    first_word_offset: usize,
) -> (SecondListenOutcome, Vec<WordDiff>) {
    let raw_a: Vec<&str> = first_text.split_whitespace().collect();
    let raw_b: Vec<&str> = second_text.split_whitespace().collect();
    let norm_a: Vec<String> = raw_a.iter().map(|w| normalize_token(w)).collect();
    let norm_b: Vec<String> = raw_b.iter().map(|w| normalize_token(w)).collect();

    let n = norm_a.len();
    let m = norm_b.len();
    if n == 0 && m == 0 {
        return (SecondListenOutcome::Agree, Vec::new());
    }

    // Standard Levenshtein DP matrix.
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for (i, row) in dp.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in dp[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=n {
        for j in 1..=m {
            let cost = usize::from(norm_a[i - 1] != norm_b[j - 1]);
            dp[i][j] = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
        }
    }

    let mut diffs = Vec::new();
    let mut i = n;
    let mut j = m;
    let mut diff_count = 0usize;
    while i > 0 || j > 0 {
        if i > 0 && j > 0 {
            let same = norm_a[i - 1] == norm_b[j - 1];
            let cost = usize::from(!same);
            if dp[i][j] == dp[i - 1][j - 1] + cost {
                if !same {
                    diff_count += 1;
                }
                diffs.push(WordDiff {
                    first_text: raw_a[i - 1].to_string(),
                    second_text: raw_b[j - 1].to_string(),
                    same,
                    first_word_index: Some(first_word_offset + i - 1),
                    kept: false,
                    heard: false,
                });
                i -= 1;
                j -= 1;
                continue;
            }
        }
        if i > 0 && dp[i][j] == dp[i - 1][j] + 1 {
            diff_count += 1;
            diffs.push(WordDiff {
                first_text: raw_a[i - 1].to_string(),
                second_text: String::new(),
                same: false,
                first_word_index: Some(first_word_offset + i - 1),
                kept: false,
                heard: false,
            });
            i -= 1;
        } else {
            diff_count += 1;
            diffs.push(WordDiff {
                first_text: String::new(),
                second_text: raw_b[j - 1].to_string(),
                same: false,
                first_word_index: None,
                kept: false,
                heard: false,
            });
            j -= 1;
        }
    }
    diffs.reverse();

    let denom = n.max(m).max(1) as f32;
    let outcome = if diff_count == 0 {
        SecondListenOutcome::Agree
    } else if (diff_count as f32) / denom > WHOLE_LINE_DIFF_RATIO {
        SecondListenOutcome::WholeLineDiff
    } else {
        SecondListenOutcome::Diff
    };
    (outcome, diffs)
}
