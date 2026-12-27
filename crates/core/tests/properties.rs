//! Intent: the approved Talaris test audit calls for generated checks of clipped
//! name masks, reversible edits, replay authorization and AI evidence ownership.

use std::sync::LazyLock;

use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestCaseResult, TestRunner};
use talaris_core::ask::{Question, Scope, ShareRequest, build_locked_share, parse_answer};
use talaris_core::manifest::Manifest;
use talaris_core::transcript::{FixMode, Review};

fn runner() -> TestRunner {
    TestRunner::new(Config {
        cases: 100,
        rng_seed: RngSeed::Fixed(0x54414C41),
        // Keep minimized failures as named Rust regressions, not local seed files.
        failure_persistence: None,
        ..Config::default()
    })
}

fn answer() -> Review {
    static SAVED: LazyLock<Review> = LazyLock::new(|| {
        serde_json::from_str(include_str!("fixtures/review-before-checks.json")).unwrap()
    });
    Review {
        words: SAVED.turns()[1].words.to_vec(),
        ..Review::default()
    }
}

#[test]
fn clipped_locked_passages_hide_the_union_of_overlapping_names() {
    let source = answer();
    let manifest: Manifest = serde_json::from_str(r#"{"interview_id":"INT-Library-01"}"#).unwrap();
    let names = prop::sample::select(vec![
        "Ate María Santos",
        "Ate Liza Peña",
        "María de la Cruz",
    ]);
    let cases = (
        names,
        any::<bool>(),
        1..=3usize,
        2..=4usize,
        0..=4usize,
        any::<bool>(),
    );
    runner()
        .run(
            &cases,
            |(name, clip_left, cut, context, manual, reverse)| {
                let sentence = format!("I study with {name} at the town library.");
                let tokens: Vec<_> = sentence.split_whitespace().collect();
                let mut review = source.clone();
                review.words.truncate(tokens.len());
                for (word, text) in review.words.iter_mut().zip(&tokens) {
                    word.text = text.to_string();
                }
                let start = 3;
                let end = tokens.len() - 4;
                let mut hidden = vec![
                    tokens[start..end - 1].join(" ").to_uppercase(),
                    tokens[start + 1..end].join(" "),
                    // A partial match must not redact the visible word “study”.
                    "Stu".into(),
                ];
                if reverse {
                    hidden.reverse();
                }
                let inside = start + cut.min(end - start - 1);
                let (first, last) = if clip_left {
                    (inside, end + context - 1)
                } else {
                    (start.saturating_sub(context), inside - 1)
                };
                let quote = review.add_highlight(first, last)?;
                let manual = first + manual % (last - first + 1);
                review.set_hidden(quote, vec![manual])?;
                review.set_heard(quote)?;
                review.set_checked(quote, true)?;
                let request = ShareRequest {
                    question: Question::Missed,
                    own_question: String::new(),
                    scope: Scope::Locked,
                    picked: vec![],
                    hidden,
                };
                let share = build_locked_share(&review, &manifest, &request)?;
                // Both phrases overlap, so their intersection with the excerpt is one run.
                let mut expected = Vec::new();
                for (i, &word) in tokens.iter().enumerate().take(last + 1).skip(first) {
                    if (start..end).contains(&i) {
                        if i == first.max(start) {
                            expected.push("[redacted]");
                        }
                    } else {
                        expected.push(if i == manual { "[name]" } else { word });
                    }
                }
                let expected = expected.join(" ");
                let passage = share.text.lines().last().and_then(|s| s.split_once("  "));
                prop_assert_eq!(passage.map(|(_, text)| text), Some(expected.as_str()));
                Ok(())
            },
        )
        .unwrap();
}

fn live_bounds(review: &Review) -> TestCaseResult {
    let len = review.words.len();
    for fix in &review.fixes {
        if fix.mode == FixMode::DeleteAt {
            prop_assert!(fix.first == fix.last && fix.first <= len);
        } else {
            prop_assert!(fix.first <= fix.last && fix.last < len);
        }
    }
    for quote in &review.highlights {
        prop_assert!(quote.first <= quote.last && quote.last < len);
        prop_assert!(quote.hidden.iter().all(|&i| i < len));
    }
    Ok(())
}

#[derive(Clone, Debug)]
enum Edit {
    Repeat,
    Insert,
    Replace,
    Delete,
}

#[test]
fn undo_restores_words_times_quote_spans_and_hidden_positions() {
    let mut source = answer();
    source.words.truncate(12);
    let action = prop_oneof![
        Just(Edit::Repeat),
        Just(Edit::Insert),
        Just(Edit::Replace),
        Just(Edit::Delete)
    ];
    let edits = prop::collection::vec((action, -1..=1isize, 1..=2usize), 2..=4);
    let cases = (
        2..=6usize,
        0..=3usize,
        0..=3usize,
        edits,
        prop::array::uniform4(0..4usize),
    );
    runner()
        .run(&cases, |(mut at, left, right, edits, order)| {
            let mut review = source.clone();
            let quote = review.add_highlight(at.saturating_sub(left), at + right)?;
            review.set_hidden(quote, vec![at])?;
            let original = review.highlights.clone();
            let mut line: Vec<_> = source.words.iter().map(|w| w.text.as_str()).collect();
            for (action, step, width) in edits {
                at = at.saturating_add_signed(step).min(line.len() - 1);
                let end = (at + width).min(line.len());
                match action {
                    Edit::Repeat => line.insert(at, line[at]),
                    Edit::Insert => line.insert(at, "about"),
                    Edit::Replace => {
                        line.splice(at..end, ["nearly", "sixty"]);
                    }
                    Edit::Delete => {
                        line.drain(at..end);
                    }
                }
                review.replace_words(0, review.words.len() - 1, &line.join(" "))?;
                prop_assert!(
                    review
                        .words
                        .iter()
                        .map(|w| w.text.as_str())
                        .eq(line.iter().copied())
                );
                live_bounds(&review)?;
            }
            for pick in order.into_iter().cycle().take(review.fixes.len()) {
                review.undo_fix(pick % review.fixes.len())?;
                live_bounds(&review)?;
            }
            prop_assert!(review.fixes.is_empty());
            prop_assert_eq!(&review.words, &source.words);
            prop_assert_eq!(review.highlights.len(), original.len());
            for saved in original {
                let (_, quote) = review
                    .highlight_by_id(&saved.id)
                    .ok_or_else(|| TestCaseError::fail("lost quote"))?;
                prop_assert_eq!(
                    (quote.first, quote.last, &quote.hidden),
                    (saved.first, saved.last, &saved.hidden)
                );
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn undoing_a_combined_deletion_and_repeat_keeps_the_original_quote() {
    let mut review = answer();
    review.words.truncate(12);
    let words = review.words.clone();
    let quote = review.add_highlight(2, 2).unwrap();
    review.set_hidden(quote, vec![2]).unwrap();
    review
        .replace_words(
            0,
            11,
            "We spent around thousand pesos just to finish the first half,",
        )
        .unwrap();
    review
        .replace_words(
            0,
            10,
            "We spent around around thousand pesos just to finish the first half,",
        )
        .unwrap();
    review.undo_fix(0).unwrap();
    assert_eq!(review.words, words);
    let restored = &review.highlights[quote];
    assert_eq!(restored.hidden, [2]);
    assert_eq!((restored.first, restored.last), (2, 2));
}

#[test]
fn a_single_replay_must_cover_the_check_and_unlock_only_clears_overlaps() {
    let source = answer();
    let cases = (2..=8usize, 1..=6usize, 0..=4usize, 0..=2usize, 0..=2usize);
    runner()
        .run(&cases, |(first, width, split, left, right)| {
            let mut review = source.clone();
            let last = first + width;
            let quote = review.add_highlight(first, last)?;
            let middle = first + split.min(width - 1);
            let mut heard = Vec::new();
            let mut checks = Vec::new();
            // The first two replays together cover the quote, but neither authorizes it.
            for (a, b) in [
                (first - 2, middle),
                (middle + 1, last + 2),
                (first - left, last + right),
            ] {
                review.mark_heard(a, b)?;
                heard.push((a, b));
                let covered = heard
                    .iter()
                    .any(|&(start, end)| start <= first && last <= end);
                prop_assert_eq!(review.is_heard(first, last), covered);
                if !covered {
                    let before = review.clone();
                    prop_assert!(review.add_check(first, last).is_err());
                    prop_assert_eq!(&review, &before);
                    prop_assert!(review.set_checked(quote, true).is_err());
                    prop_assert_eq!(&review, &before);
                } else {
                    review.set_checked(quote, true)?;
                    prop_assert!(review.highlights[quote].checked);
                }
                for (start, end) in [
                    (a, b),
                    (first - 2, first - 1),
                    (last + 1, last + 2),
                    (first, last),
                ] {
                    if heard.iter().any(|&(x, y)| x <= start && end <= y) {
                        review.add_check(start, end)?;
                        if !checks.contains(&(start, end)) {
                            checks.push((start, end));
                        }
                        review.add_check(start, end)?;
                        prop_assert_eq!(&review.checked_ranges(), &checks);
                    }
                }
            }
            review.set_checked(quote, false)?;
            checks.retain(|&(a, b)| b < first || last < a);
            prop_assert_eq!(review.checked_ranges(), checks);
            prop_assert!(!review.highlights[quote].checked);
            prop_assert_eq!(review.heard_ranges(), heard);
            Ok(())
        })
        .unwrap();
}

// Claims and evidence from the library interview answers in ask.rs.
const CLAIMS: [(&str, [&str; 2]); 5] = [
    (
        "Quietness",
        ["It is quiet", "It is quiet, and nobody asks me"],
    ),
    ("Chores", ["nobody asks me", "help with the dishes."]),
    (
        "Closing time",
        ["I walk to my aunt’s shop.", "after it closes?"],
    ),
    ("Internet access", ["lets me use her wifi", "Ate Liza"]),
    ("Work", ["if I watch the counter.", "the counter"]),
];

#[test]
fn numbered_findings_keep_only_their_own_evidence_in_order() {
    let style = (any::<bool>(), any::<bool>(), 0..4usize, any::<bool>());
    let cases = (
        prop::collection::vec(style, 2..=5),
        0..CLAIMS.len(),
        any::<bool>(),
        any::<bool>(),
    );
    runner()
        .run(&cases, |(items, offset, crlf, blank)| {
            let nl = if crlf { "\r\n" } else { "\n" };
            let mut answer = String::new();
            let mut expected = Vec::new();
            for (i, (bold, inline, marks, two)) in items.into_iter().enumerate() {
                let (id, quotes) = CLAIMS[(offset + i) % CLAIMS.len()];
                let quotes = &quotes[..if two { 2 } else { 1 }];
                expected.push((id, quotes.to_vec()));
                if i > 0 {
                    answer.push_str(nl);
                    if blank {
                        answer.push_str(nl);
                    }
                }
                let number = if bold { ')' } else { '.' };
                let md = if bold { "**" } else { "" };
                answer.push_str(&format!(
                    "{}{number} {md}{id}:{md} Write 'one participant said', not 'students want'.",
                    i + 1
                ));
                let (open, close) = [('"', '"'), ('“', '”'), ('„', '“'), ('«', '»')][marks];
                for quote in quotes {
                    if !inline {
                        answer.push_str(nl);
                        answer.push_str("   -");
                    }
                    answer.push_str(&format!(" {open}{quote}{close}"));
                }
            }
            let mut unclosed = answer.clone();
            unclosed.pop();
            prop_assert!(parse_answer(&unclosed).is_err());
            answer.push_str(&format!(
                "{nl}{nl}**Overall:** Say \"P01 said\", not \"students said\"."
            ));
            let findings = parse_answer(&answer)?;
            let actual: Vec<_> = findings
                .iter()
                .map(|f| {
                    (
                        f.finding.split(':').next().unwrap(),
                        f.quotes.iter().map(String::as_str).collect::<Vec<_>>(),
                    )
                })
                .collect();
            prop_assert_eq!(actual, expected);
            Ok(())
        })
        .unwrap();
}
