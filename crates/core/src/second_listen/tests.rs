use super::*;
use crate::audio::write_wav;
use crate::marks::DEFAULT_UNCLEAR_THRESHOLD;
use crate::recording::AUDIO_FILE;
use crate::transcript::Highlight;

fn w(text: &str, start_ms: u64, end_ms: u64, seg: u32, p: Option<f32>) -> Word {
    Word {
        text: text.into(),
        start_ms,
        end_ms,
        segment: seg,
        speaker: Some(format!("S{}", seg % 2)),
        speaker_source: None,
        speaker_unsure: false,
        p,
    }
}

/// Intent: a second listen's choice covers only what the student has not
/// answered, wherever edits have since moved its words.
#[test]
fn a_choice_follows_moved_words_and_keeps_earlier_answers() {
    let text = ["Kasi", "sobrang", "mahal", "ng", "pamasahe", "doon"];
    let mut review = Review {
        words: text
            .iter()
            .zip(0..)
            .map(|(t, i)| w(t, 2_000 + i * 500, 2_400 + i * 500, 0, None))
            .collect(),
        ..Review::default()
    };
    let mut window = SecondListenWindow {
        id: 0,
        start_ms: 1_000,
        end_ms: 6_000,
        turn_indices: vec![0],
        has_live_mark: false,
        min_score: None,
        first_word: 0,
        last_word: 5,
        read_ms: Some((2_000, 4_900)),
        status: SecondListenWindowStatus::Done,
        first_text: text.join(" "),
        second_text: Some("Kasi sobrang mura ng pamasahe dito".into()),
        diffs: Vec::new(),
        outcome: None,
        decision: SecondListenDecision::None,
        heard_first: true,
        heard_second: true,
        error: None,
    };
    window.diffs = compare_texts(&window.first_text, "Kasi sobrang mura ng pamasahe dito", 0).1;

    // A word typed in front moves every index; one disagreement is told.
    review.replace_words(0, 0, "Ay Kasi").unwrap();
    review.replace_words(3, 3, "[unclear]").unwrap();
    let now = window.against(&review);
    assert_eq!((now.first_word, now.last_word), (1, 6));
    let waiting: Vec<_> = now
        .diffs
        .iter()
        .filter(|d| !d.same)
        .map(|d| (d.first_word_index, d.second_text.as_str()))
        .collect();
    assert_eq!(waiting, [(Some(6), "dito")]);

    let mut state = SecondListenState {
        windows: vec![window],
        ..SecondListenState::default()
    };
    apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second).unwrap();
    assert_eq!(
        crate::transcript::join(&review.words),
        "Ay Kasi sobrang [unclear] ng pamasahe dito"
    );
}

fn second_heard(text: &str, second: &str) -> (Review, SecondListenState) {
    let said: Vec<&str> = text.split(' ').collect();
    let review = Review {
        words: said
            .iter()
            .zip(0..)
            .map(|(t, i)| w(t, 2_000 + i * 500, 2_400 + i * 500, 0, None))
            .collect(),
        ..Review::default()
    };
    let window = SecondListenWindow {
        id: 0,
        start_ms: 1_000,
        end_ms: 6_000,
        turn_indices: vec![0],
        has_live_mark: false,
        min_score: None,
        first_word: 0,
        last_word: said.len() - 1,
        read_ms: review.words.last().map(|w| (2_000, w.end_ms)),
        status: SecondListenWindowStatus::Done,
        first_text: text.into(),
        second_text: Some(second.into()),
        diffs: compare_texts(text, second, 0).1,
        outcome: None,
        decision: SecondListenDecision::None,
        heard_first: true,
        heard_second: true,
        error: None,
    };
    let state = SecondListenState {
        windows: vec![window],
        ..SecondListenState::default()
    };
    (review, state)
}

fn use_second(review: &mut Review, state: &mut SecondListenState) -> String {
    apply_second_listen_choice(review, state, 0, SecondListenDecision::Second).unwrap();
    crate::transcript::join(&review.words)
}

/// Intent: a choice never writes over a word other than the one it was
/// heard on, also where the same word stands twice.
#[test]
fn a_repeated_word_already_answered_is_left_alone() {
    let (mut review, mut state) = second_heard("no no today", "on no today");
    review.replace_words(0, 0, "[unclear]").unwrap();
    assert!(
        state.windows[0]
            .against(&review)
            .diffs
            .iter()
            .all(|d| d.same)
    );
    assert_eq!(use_second(&mut review, &mut state), "[unclear] no today");

    // The twin was not edited, so its own difference still waits.
    let (mut review, mut state) = second_heard("no no today", "no on today");
    review.replace_words(0, 0, "[unclear]").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "[unclear] on today");

    // Which of two equal words was deleted cannot be known.
    let (mut review, mut state) = second_heard("no no today", "on no today");
    review.replace_words(0, 2, "no today").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "no today");
}

/// Intent: a choice adds only what is still unanswered and keeps the
/// student's own capitals and stops (DESIGN.md).
#[test]
fn a_choice_keeps_typed_additions_and_punctuation() {
    let (mut review, mut state) = second_heard("I like tea", "I love tea too");
    review.replace_words(2, 2, "Tea. too").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "I love Tea. too");
}

/// Intent: a hidden name stays hidden in both readings (DESIGN.md).
#[test]
fn a_hidden_name_is_hidden_in_both_readings() {
    let (mut review, state) = second_heard("ask Maria today", "ask Marie Santos today");
    review.highlights.push(Highlight {
        first: 0,
        last: 2,
        hidden: vec![1],
        ..Highlight::default()
    });
    let shown = state.windows[0].shown(&review, &review.masked_words());
    assert_eq!(shown.first_text, "ask [name] today");
    assert_eq!(
        shown.second_text.as_deref(),
        Some("ask [name] [name] today")
    );
    let readings = format!("{:?}", shown.diffs);
    assert!(
        !readings.contains("Mari") && !readings.contains("Santos"),
        "{readings}"
    );
}

/// Intent: a choice adds a word in the gap it was heard in, and only words
/// typed into that gap answer it (DESIGN.md).
#[test]
fn an_added_word_keeps_its_own_gap() {
    // The tea already read is not the second one the other listen heard.
    let (mut review, mut state) = second_heard("I like tea", "I like tea tea");
    assert!(
        state.windows[0]
            .against(&review)
            .diffs
            .iter()
            .any(|d| !d.same)
    );
    assert_eq!(use_second(&mut review, &mut state), "I like tea tea");

    let (mut review, mut state) = second_heard("we drink tea", "we drink hot tea");
    review.replace_words(1, 1, "sip").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "we sip hot tea");

    let (mut review, mut state) = second_heard("we drink tea", "we drink hot tea");
    review.replace_words(1, 1, "sip up").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "we sip up hot tea");
}

/// Intent: a choice never writes over another speaker's equal word.
#[test]
fn a_twin_at_an_old_place_is_not_written_over() {
    let (mut review, mut state) = second_heard("yes", "yeah");
    review.words.push(w("yes", 2_600, 2_900, 1, None));
    review.words.insert(0, w("so", 500, 900, 1, None));
    // A word typed in front moves the first yes to where the second was.
    review.replace_words(0, 0, "and so").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "and so yeah yes");
}

/// Intent: a choice never writes over the next speaker's equal word, heard
/// only in the air after the window's own words.
#[test]
fn a_deleted_word_is_not_looked_for_in_the_air_after_it() {
    // The air after the line is a full second, or cut short by the recording.
    for (kept, end_ms) in [(true, 4_400), (false, 4_400), (false, 4_000)] {
        let (mut review, mut state) = second_heard("we said yes", "we said yeah");
        review.words.push(w("yes", 3_600, 3_900, 1, None));
        state.windows[0].end_ms = end_ms;
        if !kept {
            // A window saved before its span was kept.
            state.windows[0].read_ms = None;
        }
        review.replace_words(0, 2, "we said").unwrap();
        let said = use_second(&mut review, &mut state);
        assert!(said.starts_with("we said yes"), "{said}");
    }
}

/// Intent: an older window that opens with the recording keeps to the passage
/// marked, though another speaker said the same word just before it.
#[test]
fn an_older_window_at_the_start_keeps_to_the_marked_word() {
    let opening = |fixed: bool| {
        let (mut review, mut state) = second_heard("yes", "yeah");
        review.words = vec![w("yes", 100, 300, 0, None), w("yes", 550, 900, 1, None)];
        let window = &mut state.windows[0];
        (window.start_ms, window.end_ms) = (0, 1_900);
        (window.first_word, window.last_word) = (1, 1);
        window.read_ms = None;
        if fixed {
            // Its indices can no longer be trusted, and the two are alike.
            review.replace_words(0, 0, "oh yes").unwrap();
        }
        use_second(&mut review, &mut state)
    };
    assert_eq!(opening(false), "yes yeah");
    assert_eq!(opening(true), "oh yes yes");
}

/// Intent: what is left of a heard addition keeps its order beside what the
/// student has typed of it (DESIGN.md).
#[test]
fn a_partly_typed_addition_keeps_its_order() {
    let (mut review, mut state) = second_heard("we drink tea", "we drink very hot tea");
    review.replace_words(1, 1, "drink very").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "we drink very hot tea");

    let (mut review, mut state) = second_heard("I like tea", "I like tea very much");
    review.replace_words(2, 2, "tea very").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "I like tea very much");

    // Also before the first word read, with the later addition typed.
    let (mut review, mut state) = second_heard("tea", "very hot tea");
    review.replace_words(0, 0, "hot tea").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "very hot tea");

    let (mut review, mut state) = second_heard("tea", "very very tea");
    review.replace_words(0, 0, "very very tea").unwrap();
    assert_eq!(use_second(&mut review, &mut state), "very very tea");

    // And where the word the addition followed can no longer be told.
    let (mut review, mut state) = second_heard("so we tea", "so we very hot tea");
    review.replace_words(1, 1, "they all hot").unwrap();
    assert_eq!(
        use_second(&mut review, &mut state),
        "so they all very hot tea"
    );
}

/// Intent: a choice changes only what the second listen was given to hear,
/// so the end of a line longer than its clip stays.
#[test]
fn a_line_longer_than_the_clip_keeps_its_unheard_end() {
    let words: Vec<Word> = (0..40)
        .map(|i| {
            let text = format!("w{i}");
            w(&text, 2_000 + i * 1_000, 2_900 + i * 1_000, 0, Some(0.2))
        })
        .collect();
    let mut review = Review {
        words,
        ..Review::default()
    };
    let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 90_000);
    assert_eq!(windows[0].end_ms, 29_000);
    assert!(windows[0].first_text.ends_with("w26"));
    let heard = windows[0].first_text.replace("w26", "so");
    let mut state = SecondListenState {
        windows,
        ..SecondListenState::default()
    };
    record_window_result(&mut state, 0, &heard).unwrap();
    state.windows[0].heard_second = true;
    let said = use_second(&mut review, &mut state);
    assert!(said.contains("w25 so w27"), "{said}");
    assert!(said.ends_with("w38 w39"), "{said}");

    // The recording can end before the window's length does.
    let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 10_000);
    assert_eq!(windows[0].end_ms, 10_000);
    assert!(windows[0].first_text.ends_with("w7"));
    assert_eq!(windows[0].read_ms, Some((2_000, 9_900)));
    // Or before any word of the line does.
    let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 2_500);
    assert!(windows.is_empty());
}

/// Intent: a name stays hidden once the second listen's reading is taken,
/// and putting the first words back hides nothing else (DESIGN.md).
#[test]
fn a_word_added_beside_a_name_is_written_hidden() {
    let (mut review, mut state) = second_heard("ask Maria today", "ask Maria Santos today");
    review.highlights.push(Highlight {
        first: 0,
        last: 2,
        hidden: vec![1],
        ..Highlight::default()
    });
    let fixes =
        apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
            .unwrap();
    let masked = |review: &Review| crate::transcript::join(&review.masked_words());
    assert_eq!(masked(&review), "ask [name] [name] today");
    review.undo_fix(fixes[0]).unwrap();
    assert_eq!(masked(&review), "ask [name] today");

    // Nor do the first words kept for Undo say it, typed over or deleted.
    let typed = review.replace_words(1, 1, "Marie").unwrap()[0];
    assert_eq!(review.first_words(&review.fixes[typed]), "[name]");
    let gone = review.replace_words(0, 2, "ask today").unwrap()[0];
    let first_words = review.first_words(&review.fixes[gone]);
    assert!(!first_words.contains("Maria"), "{first_words}");

    // Also once a later edit folds the deletion into one of equal length.
    let (mut review, _) = second_heard("ask Maria today", "ask Maria today");
    review.highlights.push(Highlight {
        first: 0,
        last: 2,
        hidden: vec![1],
        ..Highlight::default()
    });
    review.replace_words(0, 2, "ask today").unwrap();
    let folded = review.replace_words(0, 0, "please call").unwrap()[0];
    let first_words = review.first_words(&review.fixes[folded]);
    assert!(!first_words.contains("Maria"), "{first_words}");
}

/// Intent: TALA-28 part 4 grouping merges nearby key moments into windows
/// <= 28s with 1s air, and separates moments farther apart.
#[test]
fn groups_nearby_moments_within_28s_with_air() {
    let words = vec![
        w("one", 5_000, 5_500, 0, Some(0.2)),
        w("two", 5_500, 6_000, 0, Some(0.2)),
        w("three", 6_000, 6_500, 0, Some(0.2)),
        // 10s later -> merges into same 28s window
        w("four", 15_000, 15_500, 1, Some(0.3)),
        w("five", 15_500, 16_000, 1, Some(0.3)),
        w("six", 16_000, 16_500, 1, Some(0.3)),
        // 60s later -> separate window
        w("seven", 65_000, 65_500, 2, Some(0.1)),
        w("eight", 65_500, 66_000, 2, Some(0.1)),
        w("nine", 66_000, 66_500, 2, Some(0.1)),
    ];
    let review = Review {
        words,
        ..Review::default()
    };
    let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 90_000);
    assert_eq!(windows.len(), 2);
    // Lowest unclear score (0.1) is ordered first.
    assert_eq!(windows[0].start_ms, 64_000);
    assert_eq!(windows[0].end_ms, 67_500);
    assert_eq!(windows[1].start_ms, 4_000);
    assert_eq!(windows[1].end_ms, 17_500);
    assert_eq!(windows[1].turn_indices, vec![0, 1]);
    assert!(windows[1].end_ms - windows[1].start_ms <= MAX_WINDOW_MS);
}

/// Intent: TALA-28 part 4 order puts live marks first, then unclear spots
/// ordered lowest score first.
#[test]
fn orders_live_marks_before_unclear_lowest_first() {
    let words = vec![
        // Turn 0: unclear score 0.4
        w("a", 2_000, 2_500, 0, Some(0.4)),
        w("b", 2_500, 3_000, 0, Some(0.4)),
        w("c", 3_000, 3_500, 0, Some(0.4)),
        // Turn 1: unclear score 0.1 (far away)
        w("d", 40_000, 40_500, 1, Some(0.1)),
        w("e", 40_500, 41_000, 1, Some(0.1)),
        w("f", 41_000, 41_500, 1, Some(0.1)),
        // Turn 2: live mark (clear words, latest in time)
        w("g", 80_000, 80_500, 2, Some(0.95)),
        w("h", 80_500, 81_000, 2, Some(0.95)),
    ];
    let review = Review {
        words,
        ..Review::default()
    };
    let marks = vec![Mark {
        offset_ms: 82_000,
        created_unix_ms: 1,
    }];
    let windows = group_and_order_windows(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD, 120_000);
    assert_eq!(windows.len(), 3);
    assert!(windows[0].has_live_mark);
    assert_eq!(windows[0].turn_indices, vec![2]);
    assert_eq!(windows[1].turn_indices, vec![1]);
    assert_eq!(windows[2].turn_indices, vec![0]);
}

/// Intent: TALA-28 part 4 restart resumes at the next pending or interrupted
/// running window without repeating finished windows.
#[test]
fn restart_persists_state_and_resumes_next_pending_window() {
    let dir = tempfile::tempdir().unwrap();
    let review = Review {
        words: vec![
            w("a", 2_000, 2_500, 0, Some(0.2)),
            w("b", 2_500, 3_000, 0, Some(0.2)),
            w("c", 3_000, 3_500, 0, Some(0.2)),
            w("d", 50_000, 50_500, 1, Some(0.3)),
            w("e", 50_500, 51_000, 1, Some(0.3)),
            w("f", 51_000, 51_500, 1, Some(0.3)),
        ],
        ..Review::default()
    };
    let mut state = SecondListenState {
        enabled: true,
        windows: group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 90_000),
        ..SecondListenState::default()
    };
    record_window_result(&mut state, 0, "a b c").unwrap();
    state.windows[1].status = SecondListenWindowStatus::Running;
    save_second_listen(dir.path(), &state).unwrap();

    let reloaded = load_second_listen(dir.path()).unwrap().unwrap();
    assert_eq!(reloaded.windows[0].status, SecondListenWindowStatus::Done);
    assert_eq!(next_pending_window(&reloaded), Some(1));
}

/// Intent: TALA-28 part 4 comparison ignores case/commas/stops, flags a
/// single-word diff, and switches to WholeLineDiff above 50%.
#[test]
fn comparison_detects_agree_diff_and_whole_line_diff() {
    let (agree, _) = compare_texts("Hello, world.", "hello world", 0);
    assert_eq!(agree, SecondListenOutcome::Agree);

    let (diff, items) = compare_texts(
        "Minsan nakakapagod kasi inuuna ko yung orders",
        "Minsan nakaka-guilty kasi inuuna ko yung orders",
        10,
    );
    assert_eq!(diff, SecondListenOutcome::Diff);
    let changed: Vec<_> = items.iter().filter(|d| !d.same).collect();
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0].first_text, "nakakapagod");
    assert_eq!(changed[0].second_text, "nakaka-guilty");
    assert_eq!(changed[0].first_word_index, Some(11));

    let (whole, _) = compare_texts("one two three four", "alpha beta gamma four", 0);
    assert_eq!(whole, SecondListenOutcome::WholeLineDiff);
}

/// Intent: TALA-28 part 4 choice keeps first text, requires hearing first,
/// preserves unchanged word times, and clears `heard` on overlapping quotes.
#[test]
fn choice_requires_hearing_keeps_word_times_and_clears_quote_heard() {
    let mut review = Review {
        words: vec![
            w("Minsan", 1_000, 1_400, 0, Some(0.9)),
            w("nakakapagod", 1_400, 2_000, 0, Some(0.3)),
            w("kasi", 2_000, 2_300, 0, Some(0.9)),
            w("orders", 2_300, 2_800, 0, Some(0.9)),
        ],
        highlights: vec![Highlight {
            id: "q1".into(),
            first: 0,
            last: 3,
            checked: false,
            heard: true,
            ..Highlight::default()
        }],
        ..Review::default()
    };
    let mut state = SecondListenState {
        enabled: true,
        windows: vec![SecondListenWindow {
            id: 0,
            start_ms: 0,
            end_ms: 3_800,
            turn_indices: vec![0],
            has_live_mark: true,
            min_score: Some(0.3),
            first_word: 0,
            last_word: 3,
            read_ms: None,
            status: SecondListenWindowStatus::Pending,
            first_text: "Minsan nakakapagod kasi orders".into(),
            second_text: None,
            diffs: Vec::new(),
            outcome: None,
            decision: SecondListenDecision::None,
            heard_first: false,
            heard_second: false,
            error: None,
        }],
        ..SecondListenState::default()
    };
    record_window_result(&mut state, 0, "Minsan nakaka-guilty kasi orders").unwrap();

    // Refused before hearing.
    assert!(
        apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
            .is_err()
    );
    assert_eq!(review.words[1].text, "nakakapagod");

    state.windows[0].heard_second = true;
    let fixes =
        apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
            .unwrap();
    assert_eq!(fixes.len(), 1);
    assert_eq!(review.words[1].text, "nakaka-guilty");
    // Unchanged word times stay exact.
    assert_eq!(
        (review.words[0].start_ms, review.words[0].end_ms),
        (1_000, 1_400)
    );
    assert_eq!(
        (review.words[2].start_ms, review.words[2].end_ms),
        (2_000, 2_300)
    );
    assert_eq!(
        (review.words[3].start_ms, review.words[3].end_ms),
        (2_300, 2_800)
    );
    // Replaced word keeps original first text in fix history.
    assert_eq!(review.fixes[fixes[0]].was[0].text, "nakakapagod");
    // Student must hear again before Lock.
    assert!(!review.highlights[0].heard);
}

/// An interview with one word a second, so a word's index is its second.
fn interview(words: usize) -> Review {
    let said = ["Kasi", "sobrang", "mahal", "ng", "pamasahe", "doon"];
    Review {
        words: (0..words as u64)
            .map(|i| {
                let text = said[i as usize % said.len()];
                w(text, i * 1_000, i * 1_000 + 600, 0, None)
            })
            .collect(),
        ..Review::default()
    }
}

fn quoted(first: usize, last: usize, checked: bool) -> Highlight {
    Highlight {
        first,
        last,
        checked,
        ..Highlight::default()
    }
}

fn spans(state: &SecondListenState) -> Vec<(usize, usize)> {
    state
        .windows
        .iter()
        .map(|w| (w.first_word, w.last_word))
        .collect()
}

/// Intent: each new quote gets a second listen, first in line; quotes that
/// fit one clip share it, and one taken back before its listen is dropped.
#[test]
fn a_new_quote_goes_first_and_leaves_with_its_quote() {
    let mut review = interview(80);
    let mut state = SecondListenState {
        windows: vec![window_over(&review, 60, 65, 80_000)],
        ..SecondListenState::default()
    };

    assert!(state.add_quote(&review, 2, 4, 80_000));
    assert_eq!(spans(&state), [(2, 4), (60, 65)]);
    assert!(state.add_quote(&review, 10, 12, 80_000));
    assert_eq!(spans(&state), [(2, 12), (60, 65)]);

    review.highlights.push(quoted(10, 12, false));
    assert!(!state.drop_unquoted(&review));
    review.highlights.clear();
    assert!(state.drop_unquoted(&review));
    // The key moment was never a quote's to take back.
    assert_eq!(spans(&state), [(60, 65)]);
}

/// Intent: a quote a finished second listen already covers gets no other.
#[test]
fn a_quote_already_listened_to_gets_no_other() {
    let review = interview(30);
    let mut done = window_over(&review, 0, 9, 30_000);
    done.status = SecondListenWindowStatus::Done;
    let mut state = SecondListenState {
        windows: vec![done],
        ..SecondListenState::default()
    };
    assert!(!state.add_quote(&review, 2, 4, 30_000));
    assert_eq!(spans(&state), [(0, 9)]);
}

/// Intent: a quote longer than one 28-second clip is listened to whole.
#[test]
fn a_long_quote_is_listened_to_in_clips() {
    let review = interview(60);
    let mut state = SecondListenState::default();
    assert!(state.add_quote(&review, 0, 59, 60_000));
    assert_eq!(spans(&state), [(0, 25), (26, 51), (52, 59)]);
}

/// Intent: words heard in the clip's air belong to the neighbouring lines,
/// also where the line's own last words were heard differently.
#[test]
fn neighbours_heard_in_the_air_are_left_out() {
    assert_eq!(
        without_air(
            "maglola. Oo",
            "but as a wood cutter siya, impreverage siya.",
            "So ang ginawa niya, tinalungan",
            "Oo but as a woodcutter, syempre, brave siya. So, ang ginawa niya,"
        ),
        "but as a woodcutter, syempre, brave siya."
    );
    assert_eq!(
        without_air(
            "sobrang mura ng",
            "pamasahe doon",
            "Tapos ayun",
            "ng pamasahe dito Tapos"
        ),
        "pamasahe dito"
    );
}

/// Intent: a word the first listen never wrote at the edge of a line, a lost
/// "not" above all, is not mistaken for a neighbour's. Real readings of one
/// recording.
#[test]
fn a_word_no_neighbour_has_stays_at_the_edge() {
    assert_eq!(
        without_air(
            "Ayun, natopad na yung gusto ng lobo.",
            "So, iwa ko ba di pa siya wala sa bahay",
            "na yan? Ayun ako, alam.",
            "gusto ng lobo. So, ewan ko ba't di po siya umali sa bahay. Ito na yan. And then,"
        ),
        "So, ewan ko ba't di po siya umali sa bahay. Ito"
    );
}

struct Heard(std::result::Result<Option<&'static str>, &'static str>);

impl TranscriptionEngine for Heard {
    fn model(&self) -> String {
        "turbo".into()
    }

    fn language(&self) -> String {
        "tl".into()
    }

    fn transcribe(&self, _: &[u8], _: &Control) -> Result<Option<Vec<crate::engine::Segment>>> {
        match self.0 {
            Err(said) => Err(Error::Invalid(said.into())),
            Ok(text) => Ok(text.map(|text| {
                vec![crate::engine::Segment {
                    words: text
                        .split(' ')
                        .zip(0..)
                        .map(|(t, i)| crate::engine::TimedWord {
                            text: t.into(),
                            start_ms: i * 1_000,
                            end_ms: i * 1_000 + 600,
                            p: None,
                        })
                        .collect(),
                }]
            })),
        }
    }
}

/// Intent: a listen records what it heard; one stopped by a recording goes
/// on later, and one that fails says why and is not tried again.
#[test]
fn a_listen_records_its_reading_or_waits() {
    let dir = tempfile::tempdir().unwrap();
    write_wav(&dir.path().join(AUDIO_FILE), &vec![0; 16_000 * 6]).unwrap();
    let mut review = interview(6);
    review.words.insert(0, w("Oo", 0, 200, 0, None));
    review.words.push(w("Tapos", 5_800, 6_000, 0, None));
    review.save(dir.path()).unwrap();
    let waiting = SecondListenState {
        windows: vec![window_over(&review, 1, 6, 6_000)],
        ..SecondListenState::default()
    };
    let file = Mutex::new(());
    let listen =
        |engine: Heard| listen_next(dir.path(), &file, &engine, &Control::default()).unwrap();
    let saved = || {
        let state = load_second_listen(dir.path()).unwrap().unwrap();
        state.windows[0].clone()
    };

    save_second_listen(dir.path(), &waiting).unwrap();
    assert!(listen(Heard(Ok(None))));
    assert_eq!(saved().status, SecondListenWindowStatus::Pending);

    // "Oo" ends the line before and "Tapos" starts the next: both were in the air.
    let said = "Oo Kasi sobrang mura ng pamasahe doon Tapos";
    assert!(listen(Heard(Ok(Some(said)))));
    // The clip it listened to is never written out.
    assert!(!dir.path().join("second_listen_tmp").exists());
    let done = saved();
    assert_eq!(done.status, SecondListenWindowStatus::Done);
    assert_eq!(
        done.second_text.as_deref(),
        Some("Kasi sobrang mura ng pamasahe doon")
    );
    let differing: Vec<_> = done
        .diffs
        .iter()
        .filter(|d| !d.same)
        .map(|d| (d.first_text.as_str(), d.second_text.as_str()))
        .collect();
    assert_eq!(differing, [("mahal", "mura")]);
    assert!(!listen(Heard(Ok(None))));

    save_second_listen(dir.path(), &waiting).unwrap();
    assert!(listen(Heard(Err("out of memory"))));
    assert_eq!(saved().status, SecondListenWindowStatus::Failed);
    assert!(saved().error.unwrap().contains("out of memory"));
    assert!(!listen(Heard(Ok(None))));
}

/// Intent: a difference that arrives after a quote is locked changes no
/// words and keeps the lock; the quote comes back to be heard again, and
/// each answer settles only the difference it was asked about.
#[test]
fn a_late_difference_reopens_a_locked_quote_until_answered() {
    let (mut review, mut state) = second_heard(
        "Kasi sobrang mahal ng pamasahe doon",
        "Kasi sobrang mura ng pamasahe dito",
    );
    review.highlights.push(quoted(0, 5, true));
    review.mark_heard(0, 5).unwrap();
    let queued = |state: &SecondListenState, review: &Review| {
        let mut queue = Vec::new();
        state.reopen_quotes(review, &mut queue);
        queue.iter().map(|q| (q.first, q.last)).collect::<Vec<_>>()
    };

    assert_eq!(queued(&state, &review), [(0, 5)]);
    assert_eq!(state.unheard_words(&review), [2, 5]);
    assert!(review.highlights[0].checked);
    assert_eq!(
        crate::transcript::join(&review.words),
        "Kasi sobrang mahal ng pamasahe doon"
    );
    // Heard before the difference arrived is not heard for it.
    assert!(
        state
            .choose(&mut review, 0, &[2], SecondListenDecision::First, (0, 5))
            .is_err()
    );

    assert!(state.mark_heard(&review, 0, 5));
    state
        .choose(&mut review, 0, &[2], SecondListenDecision::First, (0, 5))
        .unwrap();
    assert_eq!(queued(&state, &review), [(0, 5)]);
    state
        .choose(&mut review, 0, &[5], SecondListenDecision::Second, (0, 5))
        .unwrap();
    assert_eq!(
        crate::transcript::join(&review.words),
        "Kasi sobrang mahal ng pamasahe dito"
    );
    assert!(queued(&state, &review).is_empty());
}

/// Intent: a reading the student picked is not their typing, until they
/// type over it.
#[test]
fn a_picked_reading_is_kept_apart_from_typing() {
    let (mut review, mut state) = second_heard(
        "Kasi sobrang mahal ng pamasahe doon",
        "Kasi sobrang mura ng pamasahe doon",
    );
    review.mark_heard(0, 5).unwrap();
    assert!(state.mark_heard(&review, 0, 5));
    state
        .choose(&mut review, 0, &[2], SecondListenDecision::Second, (0, 5))
        .unwrap();
    assert!(review.fixes[0].picked);

    review.replace_words(2, 2, "libre").unwrap();
    assert!(!review.fixes[0].picked);
}
