//! Hearing, checking and quoting, run on a review the previous release saved:
//! `fixtures/review-before-checks.json` holds one locked quote with a label and
//! a note, one heard but open quote, and one fixed word.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use talaris_core::checking::{QueueKind, passage_extra_ms};
use talaris_core::export::highlights_markdown;
use talaris_core::manifest::Manifest;
use talaris_core::marks::{DEFAULT_UNCLEAR_THRESHOLD, Mark, key_moments};
use talaris_core::themes::{InterviewData, build_themes};
use talaris_core::transcript::{REVIEWED_FILE, Review, join};

/// The family answer, which the saved review neither quotes nor marks.
const FAMILY_TURN: usize = 5;

struct Job(PathBuf);

impl Job {
    fn saved_by_the_previous_release(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("talaris-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(REVIEWED_FILE),
            include_str!("fixtures/review-before-checks.json"),
        )
        .unwrap();
        Self(dir)
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open(name: &str) -> (Job, Review) {
    let job = Job::saved_by_the_previous_release(name);
    let review = Review::load(&job.0).unwrap();
    (job, review)
}

fn turn_range(review: &Review, turn: usize) -> (usize, usize) {
    let turns = review.turns();
    (
        turns[turn].first,
        turns[turn].first + turns[turn].words.len() - 1,
    )
}

/// Intent: "heard means the player reached the end, in the core as well".
#[test]
fn nothing_locks_or_checks_until_the_passage_was_heard() {
    let (_job, mut review) = open("unheard");
    let (first, last) = turn_range(&review, FAMILY_TURN);
    let quote = review.add_highlight(first, last).unwrap();

    for _ in 0..2 {
        assert!(review.set_checked(quote, true).is_err());
        assert!(review.add_check(first, last).is_err());
    }
    assert!(!review.highlights[quote].checked);
    assert!(!review.is_settled(first, last));

    review.mark_heard(first, last).unwrap();
    review.set_checked(quote, true).unwrap();
    assert!(review.highlights[quote].checked);

    // Unlocking takes the check back too, so the passage is open again.
    review.add_check(first, last).unwrap();
    review.set_checked(quote, false).unwrap();
    assert!(!review.is_settled(first, last));
}

/// Intent: a passage can be checked without being a quote, and themes
/// and exports read only locked quotes.
#[test]
fn a_checked_passage_leaves_the_queue_and_never_becomes_a_quote() {
    let (_job, mut review) = open("checked");
    // The student's second mark, during the last answer.
    let marks = [Mark {
        offset_ms: 51_290,
        created_unix_ms: 0,
    }];
    let moments = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
    let queue = review.check_queue(&moments);
    let kinds: Vec<QueueKind> = queue.iter().map(|q| q.kind).collect();
    assert_eq!(
        kinds,
        [QueueKind::Quote, QueueKind::Marked, QueueKind::Spot]
    );
    let (first, last) = (queue[1].first, queue[1].last);
    let spoken = join(&review.words[first..=last]);

    review.mark_heard(first, last).unwrap();
    review.add_check(first, last).unwrap();

    let after = review.check_queue(&moments);
    let left: Vec<QueueKind> = after.iter().map(|q| q.kind).collect();
    assert_eq!(left, [QueueKind::Quote, QueueKind::Spot]);
    assert_eq!(review.highlights.len(), 2);

    let manifest = Manifest {
        interview_id: "INT-01".into(),
        display_name: None,
        participant_codes: BTreeMap::from([("2".into(), "P03".into())]),
        last_export_format: None,
        transcription: None,
    };
    let markdown = highlights_markdown(&review, &manifest).unwrap();
    assert!(!markdown.contains(&spoken), "{markdown}");
    let themes = build_themes(&[InterviewData { manifest, review }], &[]);
    let quoted: Vec<&str> = themes
        .iter()
        .flat_map(|row| row.quotes.iter().map(|q| q.text.as_str()))
        .collect();
    assert_eq!(quoted.len(), 1);
    assert!(!quoted[0].contains(&spoken));
}

/// Intent: old saved interviews open with every lock, label, note and fix.
#[test]
fn a_review_saved_by_the_previous_release_opens_unchanged() {
    let (job, review) = open("old");
    let [locked, open_quote] = &review.highlights[..] else {
        panic!("two quotes were saved: {:?}", review.highlights);
    };
    assert_eq!((locked.first, locked.last, locked.checked), (9, 28, true));
    assert_eq!(locked.labels, ["Cost"]);
    assert_eq!(locked.note, "Use in chapter 4");
    assert_eq!(
        (
            open_quote.first,
            open_quote.last,
            open_quote.checked,
            open_quote.heard
        ),
        (34, 43, false, true)
    );
    assert_eq!(review.words[34].text, "Kami");
    assert_eq!(review.fixes.len(), 1);
    assert_eq!(review.fixes[0].was[0].text, "Hati-hati");
    assert!(review.checked_ranges().is_empty());
    // The previous release set `heard` as playback started, so it proves nothing.
    assert!(!review.is_heard(34, 43));
    assert!(review.clone().set_checked(1, true).is_err());

    review.save(&job.0).unwrap();
    let saved = fs::read_to_string(job.0.join(REVIEWED_FILE)).unwrap();
    assert!(!saved.contains("\"checks\""), "{saved}");
}

/// Intent: a fix inside a checked passage reopens it.
#[test]
fn a_fix_reopens_a_checked_passage_and_undo_settles_it_again() {
    let (job, mut review) = open("fix");
    let (first, last) = turn_range(&review, FAMILY_TURN);
    review.mark_heard(first, last).unwrap();
    review.add_check(first, last).unwrap();
    review.save(&job.0).unwrap();
    let mut review = Review::load(&job.0).unwrap();
    assert!(review.is_settled(first, last));

    review.replace_words(first, first, "Oo,").unwrap();
    let (first, last) = turn_range(&review, FAMILY_TURN);
    assert!(!review.is_settled(first, last));
    assert!(!review.is_heard(first, last));

    review.undo_fix(review.fixes.len() - 1).unwrap();
    let (first, last) = turn_range(&review, FAMILY_TURN);
    assert!(review.is_settled(first, last));
}

/// Intent: "add Can't tell as [unclear]".
#[test]
fn cant_tell_writes_unclear_over_a_heard_word_and_undo_restores_it() {
    let (_job, mut review) = open("unclear");
    let (first, last) = turn_range(&review, FAMILY_TURN);
    let was = review.words[first + 1].text.clone();
    assert!(review.mark_unclear(first, last, &[first + 1]).is_err());

    review.mark_heard(first, last).unwrap();
    review.mark_unclear(first, last, &[first + 1]).unwrap();
    assert_eq!(review.words[first + 1].text, "[unclear]");
    let (first, last) = turn_range(&review, FAMILY_TURN);
    assert!(review.is_heard(first, last));

    review.undo_fix(review.fixes.len() - 1).unwrap();
    assert_eq!(review.words[first + 1].text, was);
}

/// Intent: five seconds a passage until ten checks give the student's own middle time.
#[test]
fn the_time_per_passage_is_the_median_once_ten_checks_are_timed() {
    let nine = [9_000; 9];
    assert_eq!(passage_extra_ms(&nine), 5_000);
    let ten = [
        1_000, 2_000, 3_000, 4_000, 7_000, 9_000, 20_000, 20_000, 30_000, 90_000,
    ];
    assert_eq!(passage_extra_ms(&ten), 8_000);
}

/// Intent: heard means the player reached the end of the words, so words the
/// recording does not hold are never played as if they were there.
#[test]
fn a_passage_the_recording_does_not_reach_is_not_played() {
    let (_job, review) = open("short-sound");
    let (first, last) = turn_range(&review, FAMILY_TURN);
    let (starts, ends) = (review.words[first].start_ms, review.words[last].end_ms);

    let window = review.passage_window(first, last, ends - 200).unwrap();
    assert_eq!((window.start_ms, window.end_ms), (starts - 500, ends - 200));
    // Only the half second before the words is on the recording.
    assert!(review.passage_window(first, last, starts).is_err());
    // The recording stops as the last word begins, inside the drift allowed.
    let last_word = review.words[last].start_ms;
    assert!(review.passage_window(first, last, last_word).is_err());
    assert!(review.passage_window(first, last, ends - 1_001).is_err());

    // The engine may give a word no length, which leaves nothing of it to hear.
    let mut review = review;
    review.words[first].end_ms = starts;
    assert!(review.passage_window(first, first, ends).is_err());
}

/// Intent: a locked quote says who spoke, so quoting checked words nobody has
/// named leaves the quote waiting for the speaker question.
#[test]
fn quoting_checked_words_with_no_speaker_leaves_the_quote_unlocked() {
    let (_job, mut review) = open("unnamed");
    let (first, last) = turn_range(&review, FAMILY_TURN);
    review.mark_heard(first, last).unwrap();
    review.add_check(first, last).unwrap();

    review.assign_speaker(first, last, None).unwrap();
    let quote = review.add_highlight(first, last).unwrap();
    assert!(!review.highlights[quote].checked);

    review.remove_highlight(quote).unwrap();
    review.assign_speaker(first, last, Some("2")).unwrap();
    let quote = review.add_highlight(first, last).unwrap();
    assert!(review.highlights[quote].checked);
}
