use super::*;
use crate::transcript::HidingReview;

/// The words of the made-up sample interview in the approved prototype.
const TURNS: [(&str, &str); 4] = [
    (
        "Interviewer",
        "What do you like about working in the library?",
    ),
    (
        "Participant 1",
        "It is quiet, and nobody asks me to help with the dishes.",
    ),
    ("Interviewer", "What do you do after it closes?"),
    (
        "Participant 1",
        "I walk to my aunt’s shop. Ate Liza lets me use her wifi if I watch the counter.",
    ),
];

fn review() -> Review {
    let mut words = Vec::new();
    for (segment, (speaker, text)) in TURNS.iter().enumerate() {
        for text in text.split(' ') {
            let at = words.len() as u64 * 500;
            words.push(Word {
                text: text.into(),
                start_ms: at,
                end_ms: at + 400,
                segment: segment as u32,
                speaker: Some((*speaker).into()),
                p: None,
                speaker_source: None,
                speaker_unsure: false,
            });
        }
    }
    let mut review = Review {
        words,
        ..Review::default()
    };
    review.highlights.push(crate::transcript::Highlight {
        first: 9,
        last: 20,
        checked: true,
        labels: vec!["Quiet".into()],
        ..Default::default()
    });
    review
}

fn shared(review: &Review) -> HidingReview {
    let job = tempfile::tempdir().unwrap();
    review.save(job.path()).unwrap();
    Review::load_hiding(job.path(), &[]).unwrap()
}

fn manifest() -> Manifest {
    let mut manifest: Manifest =
        serde_json::from_str(r#"{"interview_id":"INT-Library-01"}"#).unwrap();
    manifest.display_name = Some("Liza at the library".into());
    manifest
        .participant_codes
        .insert("Participant 1".into(), "P02".into());
    manifest
}

fn request(question: Question, scope: Scope, hidden: &[&str]) -> ShareRequest {
    ShareRequest {
        question,
        own_question: "Why does Ate Liza matter?".into(),
        scope,
        picked: vec![(10_500, 13_900)],
        hidden: hidden.iter().map(|s| (*s).to_string()).collect(),
    }
}

/// Intent: TALA-62, the box shows every word that leaves; a hidden word
/// appears nowhere in it; sound, the interview's name and notes never go.
#[test]
fn the_shared_text_is_the_question_labels_codes_times_and_words() {
    let share = build_share(
        &shared(&review()),
        &manifest(),
        &request(Question::Missed, Scope::Whole, &["Ate Liza"]),
    )
    .unwrap();
    assert_eq!(
        share.text,
        "Question: What did I miss?\n\
         Give up to 5 findings as a numbered list, with nothing before or after it. \
         Put each quote in double quotation marks, copied word for word.\n\
         Labels you used: Quiet\n\
         \n\
         INT 0:00  What do you like about working in the library?\n\
         \n\
         P02 0:04  It is quiet, and nobody asks me to help with the dishes.\n\
         \n\
         INT 0:10  What do you do after it closes?\n\
         \n\
         P02 0:14  I walk to my aunt’s shop. [redacted] lets me use her wifi if I watch the counter."
    );
    assert_eq!((share.passages, share.hidden), (4, 1));
}

/// Intent: TALA-62, the smallest text a question needs, and hidden words
/// gone from the student's own question too.
#[test]
fn locked_and_picked_share_only_their_passages() {
    let locked = build_share(
        &shared(&review()),
        &manifest(),
        &request(Question::Test, Scope::Locked, &[]),
    )
    .unwrap();
    assert!(locked.text.ends_with(
        "word for word.\n\
         Take the passages below as my quotes. I check their wording against the recording myself. \
         Use double quotation marks only for words copied from the passages. Put wording you \
         suggest, or tell me to avoid, in single quotation marks.\n\
         Labels you used: Quiet\n\
         \n\
         P02 0:04  It is quiet, and nobody asks me to help with the dishes."
    ));
    let picked = build_share(
        &shared(&review()),
        &manifest(),
        &request(Question::Own, Scope::Picked, &["Ate Liza"]),
    )
    .unwrap();
    assert_eq!(picked.question, "Why does [redacted] matter?");
    assert!(
        picked
            .text
            .ends_with("word for word.\n\nINT 0:10  What do you do after it closes?")
    );
}

/// Intent: TALA-62, the captain's choice that Antigravity reads only quotes
/// already locked for the chapter.
#[test]
fn a_locked_only_share_leaves_unlocked_labels_and_wider_scopes_behind() {
    let mut review = review();
    review.highlights.push(crate::transcript::Highlight {
        first: 0,
        last: 3,
        checked: false,
        labels: vec!["Hard parts".into()],
        ..Default::default()
    });
    let request_locked = request(Question::Test, Scope::Locked, &[]);
    let share = build_locked_share(&shared(&review), &manifest(), &request_locked).unwrap();
    assert!(share.text.ends_with(
        "Labels you used: Quiet\n\nP02 0:04  It is quiet, and nobody asks me to help with the dishes."
    ));
    // TALA-64: the real agy ran a folder listing before answering.
    assert!(share.text.contains(
        "\nAnswer from this text alone. There are no files to look for and no commands to run.\n"
    ));
    for scope in [Scope::Whole, Scope::Picked] {
        let wider = request(Question::Missed, scope, &[]);
        assert!(build_locked_share(&shared(&review), &manifest(), &wider).is_err());
    }
}

fn verdict(quote: &str, hidden: &[String]) -> Verdict {
    let finding = Finding {
        finding: "x".into(),
        quotes: vec![quote.into()],
    };
    check_findings(&review(), hidden, &[finding])[0].quotes[0]
        .verdict
        .clone()
}

/// Intent: TALA-62, every returned quote shows Word for word, Words differ
/// with the real words, or Not in this interview.
#[test]
fn a_quote_is_word_for_word_differs_or_is_missing() {
    assert_eq!(
        verdict("nobody asks me to help with the dishes", &[]),
        Verdict::Exact {
            first: 13,
            last: 20,
            turn: 1
        }
    );
    assert_eq!(
        verdict("nobody ever asks me to do the dishes", &[]),
        Verdict::Differs {
            first: 9,
            turn: 1,
            said: "It is quiet, and nobody asks me to help with the dishes.".into()
        }
    );
    assert_eq!(
        verdict("I am scared to walk home at night", &[]),
        Verdict::Missing
    );
    // Two speakers' words are not one person's quote.
    assert_ne!(
        std::mem::discriminant(&verdict("the dishes. What do you do", &[])),
        std::mem::discriminant(&Verdict::Exact {
            first: 0,
            last: 0,
            turn: 0
        })
    );
}

/// Intent: TALA-62, the AI only ever saw the hidden form, so a quote of it
/// still matches what was said.
#[test]
fn a_quote_holding_a_hidden_word_matches_as_shared() {
    assert_eq!(
        verdict("[redacted] lets me use her wifi", &["Ate Liza".into()]),
        Verdict::Exact {
            first: 34,
            last: 40,
            turn: 3
        }
    );
}

/// Intent: hiding more must never reveal a surname beside a hidden first name.
#[test]
fn hiding_a_first_name_in_my_words_does_not_reveal_the_surname() {
    let job = tempfile::tempdir().unwrap();
    let mut said = review();
    said.words.truncate(9);
    for (word, text) in said
        .words
        .iter_mut()
        .zip("I study with Maria Santos at the town library.".split(' '))
    {
        word.text = text.into();
    }
    said.highlights.clear();
    write_json(&job.path().join("transcript.json"), &said).unwrap();
    write_json(
        &job.path().join("raw_transcript.json"),
        &serde_json::json!({
            "schema_version": 1,
            "model": "ggml-small.bin",
            "language": "en",
            "words": said.words,
        }),
    )
    .unwrap();
    let my_words: Vec<crate::my_words::MyWordEntry> =
        serde_json::from_str(r#"[{"text":"Maria","hidden":true}]"#).unwrap();
    let review = Review::load_hiding(job.path(), &my_words).unwrap();
    let mut asked = request(Question::Own, Scope::Whole, &["Maria Santos"]);
    asked.own_question = "Who is Maria Santos?".into();
    let share = build_share(&review, &manifest(), &asked).unwrap();
    assert_eq!(share.question, "Who is [redacted]?");
    assert!(
        share
            .text
            .ends_with("I study with [redacted] at the town library."),
        "{}",
        share.text
    );
}

/// Intent: TALA-62, a hidden word appears nowhere outside this PC.
#[test]
fn a_passage_ending_inside_a_hidden_phrase_hides_its_part() {
    let mut review = review();
    // "… to my aunt’s shop. Ate" ends between the two words of the name.
    review.highlights[0].first = 29;
    review.highlights[0].last = 34;
    let share = build_share(
        &shared(&review),
        &manifest(),
        &request(Question::Test, Scope::Locked, &["Ate Liza"]),
    )
    .unwrap();
    assert!(
        share.text.ends_with("my aunt’s shop. [redacted]"),
        "{}",
        share.text
    );
}

/// Intent: TALA-62, any other AI works by copy and paste back.
#[test]
fn a_pasted_answer_reads_as_findings_with_their_quotes() {
    let answer = "Here are two findings:\r\n\r\n\
        **1. Closing time moves study.** \"Quiet\" is not enough.\r\n\
        - \"lets me use her wifi\" (P02 0:14)\r\n\r\n\
        Walking home late feels unsafe, as in “I am scared to walk home”.";
    assert_eq!(
        parse_answer(answer).unwrap(),
        vec![
            Finding {
                finding: "Closing time moves study. \"Quiet\" is not enough.".into(),
                quotes: vec!["Quiet".into(), "lets me use her wifi".into()],
            },
            Finding {
                finding: "Walking home late feels unsafe, as in “I am scared to walk home”.".into(),
                quotes: vec!["I am scared to walk home".into()],
            },
        ]
    );
    assert_eq!(parse_answer("Your themes look sound.").unwrap(), Vec::new());
}

/// Intent: TALA-127, wording an AI suggests is not listed as a quote when it
/// stands in the marks the shared text asks for.
#[test]
fn wording_in_single_marks_is_not_read_as_a_quote() {
    let findings = parse_answer(
        "1. \"nobody asks me\" holds up. Write 'one participant said', not 'students want'.",
    )
    .unwrap();
    assert_eq!(findings[0].quotes, vec!["nobody asks me"]);
}

/// Intent: TALA-72, a listed answer shows one finding per item, with no stray
/// markdown, and every quote in it is still checked. The shape is a real
/// Antigravity answer.
#[test]
fn each_listed_item_is_its_own_finding_without_markdown() {
    let answer = "Partially. It is thin.\n\n\
        1. **Quietness:** At P02 0:04, `\"It is quiet\"` states it.\n\
        2. **Chores:** `\"nobody asks me to help with the dishes.\"` is about *being left alone*.\n\
        3. **No place:** it never names a _place_.\n   - not the library\n\
        4. `\"with the dishes\"` is all the evidence there is.";
    let findings = parse_answer(answer).unwrap();
    let said: Vec<(&str, Vec<&str>)> = findings
        .iter()
        .map(|f| {
            let quotes = f.quotes.iter().map(String::as_str).collect();
            (f.finding.as_str(), quotes)
        })
        .collect();
    assert_eq!(
        said,
        [
            ("Partially. It is thin.", vec![]),
            (
                "Quietness: At P02 0:04, \"It is quiet\" states it.",
                vec!["It is quiet"]
            ),
            (
                "Chores: \"nobody asks me to help with the dishes.\" is about being left alone.",
                vec!["nobody asks me to help with the dishes."]
            ),
            ("No place: it never names a place. not the library", vec![]),
            (
                "\"with the dishes\" is all the evidence there is.",
                vec!["with the dishes"]
            ),
        ]
    );
    assert!(
        check_findings(&review(), &[], &findings)
            .iter()
            .flat_map(|f| &f.quotes)
            .all(|q| matches!(q.verdict, Verdict::Exact { .. }))
    );
}

/// Intent: TALA-72, bullets split too, a quote listed under a claim stays with
/// it, and a mark that is not markdown is kept.
#[test]
fn bulleted_claims_split_and_keep_their_listed_quotes() {
    let answer = "- Home is busy.\n- \"nobody asks me\" (P02 0:04)\n\
        • Rated 5 * 4 in file_name_a.\n- \"my aunt’s shop\", P02 0:14\n\
        - \"the counter\" (P02 0:14) is a trade.";
    assert_eq!(
        parse_answer(answer).unwrap(),
        vec![
            Finding {
                finding: "Home is busy.".into(),
                quotes: vec!["nobody asks me".into()],
            },
            Finding {
                finding: "Rated 5 * 4 in file_name_a.".into(),
                quotes: vec!["my aunt’s shop".into()],
            },
            Finding {
                finding: "\"the counter\" (P02 0:14) is a trade.".into(),
                quotes: vec!["the counter".into()],
            },
        ]
    );
}

/// Intent: TALA-116, an answer asked for up to 5 findings shows its
/// findings, not its closing advice or questions. The first two shapes are
/// real Claude answers on a made-up interview.
#[test]
fn notes_after_the_numbered_findings_are_not_findings() {
    let count = |answer: &str| parse_answer(answer).unwrap().len();
    let cautions = "I can't check yours yet. These are supported by exact quotes:\n\n\
        1. **The library is better (0:03).** \"It is quiet\"\n\n\
        2. **Home is shared (0:14).** \"ask me to help\"\n\n\
        **Limits on what these quotes can support:**\n\
        - They come from one participant, so say \"P01 said\", not \"students said\".\n\
        - P01 doesn't say where.";
    assert_eq!(count(cautions), 2);
    let summary = "I can't tell what you already caught.\n\n\
        1. **Space matters.** The table is shared.\n   \"It is quiet\"\n\n\
        2. **Lighting too.** You could ask about it.\n   \"ask me to help\"\n\n\
        **Overall:** P01 seems to lack a place, so treat these as leads.";
    // Its opening line is not a closing note.
    assert_eq!(count(summary), 3);
    let questions = "1. Quiet: \"It is quiet\"\n\n2. Chores.\n\n\"ask me to help\"\n\n\
        Questions to ask next:\n\n1. Was it once?\n2. Where now?\n\n\
        Paste your quotes and I'll check them.";
    assert_eq!(count(questions), 2);
}

/// Intent: TALA-116, only closing notes leave; findings under headings or
/// outside a list are all still read and checked.
#[test]
fn findings_that_are_not_one_numbered_list_are_all_read() {
    let count = |answer: &str| parse_answer(answer).unwrap().len();
    // Grouped under headings, the numbering going on or starting again.
    for next in ["3", "1"] {
        let grouped = format!("1. A \"one\"\n2. B \"two\"\n\nWeak themes:\n\n{next}. C \"three\"");
        assert_eq!(count(&grouped), 3, "{grouped}");
    }
    // Each item's explanation is a paragraph of its own.
    let explained = "1. Quiet\n\nThey say \"it is quiet\".\n\n\
        2. Chores\n\nThey say \"ask me\".\n\nThis is the thinnest.";
    assert_eq!(count(explained), 5);
    // A numbered list that quotes nothing is not the findings.
    let steps = "Quiet: \"it is quiet\"\n\n1. Listen.\n2. Lock.\n\nChores: \"ask me\"";
    assert_eq!(count(steps), 4);
}

/// Intent: TALA-62, every returned quote is checked, one over two lines too,
/// and nothing over the limits is checked as though it were whole.
#[test]
fn no_quote_is_dropped_or_cut_short() {
    let answer = "She said \"No\" to it.\n- \"nobody asks me\nto help\"";
    assert_eq!(
        parse_answer(answer).unwrap(),
        vec![Finding {
            finding: "She said \"No\" to it.".into(),
            quotes: vec!["No".into(), "nobody asks me to help".into()],
        }]
    );
    assert!(parse_answer("Home is loud: \"nobody asks me").is_err());
    let finding = |quotes: usize, length: usize| Finding {
        finding: "x".into(),
        quotes: vec!["a".repeat(length); quotes],
    };
    assert!(within_limits(&vec![finding(10, 2_000); 20]).is_ok());
    for over in [
        vec![finding(11, 1)],
        vec![finding(1, 2_001)],
        vec![finding(1, 1); 21],
    ] {
        assert!(within_limits(&over).is_err());
    }
    // TALA-72: a long list reads by its paragraphs instead of being refused.
    let listed = format!("{}- \"a b\" holds.", "- A point.\n".repeat(20));
    assert_eq!(parse_answer(&listed).unwrap().len(), 1);
    // A pasted answer is held to the same limit, not cut to it.
    assert!(parse_answer(&"\"a b\"\n\n".repeat(21)).is_err());
}

/// Intent: TALA-62, only a word-for-word quote may be used.
#[test]
fn a_changed_or_partial_word_is_not_word_for_word() {
    let mut said = review();
    said.words[1].text = "we’ll".into();
    said.words[2].text = "un-paid".into();
    let exact = |quote: &str| {
        let finding = Finding {
            finding: "x".into(),
            quotes: vec![quote.into()],
        };
        matches!(
            check_findings(&said, &[], &[finding])[0].quotes[0].verdict,
            Verdict::Exact { .. }
        )
    };
    assert!(exact("What we'll un-paid like"));
    assert!(!exact("What well un-paid like"));
    assert!(!exact("paid like about"));
}

/// Intent: TALA-62, speakers leave as codes, never as the names given to them.
#[test]
fn a_speaker_without_a_code_leaves_as_a_number() {
    let mut said = review();
    for word in &mut said.words {
        if word.speaker.as_deref() == Some("Participant 1") {
            word.speaker = Some("Maria".into());
        }
    }
    let share = build_share(
        &shared(&said),
        &manifest(),
        &request(Question::Missed, Scope::Whole, &[]),
    )
    .unwrap();
    assert!(
        share.text.contains("\nSpeaker 2 0:04  It is quiet"),
        "{}",
        share.text
    );
    assert!(!share.text.contains("Maria"));
}

/// Intent: TALA-81, each interview keeps its findings history, and a record
/// saved by the release before it still opens.
#[test]
fn every_answer_is_kept_newest_first_after_the_one_from_an_older_record() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join(ASK_FILE),
        r#"{"keep_on_pc":false,"shares":[],"answer":{"app":"Claude","at_unix_ms":5,"findings":[],"hidden":["Liza"],"share_id":"one"},"found":[]}"#,
    )
    .unwrap();
    let answer = |at_unix_ms, share: Option<&str>| Answer {
        app: "ChatGPT".into(),
        at_unix_ms,
        findings: Vec::new(),
        hidden: Vec::new(),
        share_id: share.map(str::to_string),
        question: "What did I miss?".into(),
    };
    let record = AskRecord::update(dir.path(), |record| {
        record.take_answer(answer(6, Some("two")));
        // Answered again for the same share.
        record.take_answer(answer(7, Some("two")));
        // Two pasted answers name no share, and both are kept.
        record.take_answer(answer(8, None));
        record.take_answer(answer(9, None));
    })
    .unwrap();
    assert_eq!(record.answer.as_ref().unwrap().at_unix_ms, 9);
    let earlier: Vec<u64> = record.earlier.iter().map(|a| a.at_unix_ms).collect();
    assert_eq!(earlier, [8, 7, 5]);
    assert_eq!(record.answered_at(5).unwrap().hidden, ["Liza"]);
    assert_eq!(record.answered_at(9).unwrap().share_id, None);
    assert!(record.answered_at(6).is_none());
}
