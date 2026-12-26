//! Intent for every test here: a student's study list copies only checked
//! passages as they read now, keeps every mark, and leaves the rest of the
//! interview as it was.

use super::*;
use crate::audio::{VoiceNoteEntry, VoiceNoteSender, WAV_SPEC, save_voice_notes};
use crate::marks::append_mark;
use crate::my_words::MyWordEntry;
use crate::recording::AUDIO_FILE;
use crate::second_listen::{
    SecondListenDecision, SecondListenOutcome, SecondListenState, SecondListenWindow, WordDiff,
    save_second_listen,
};
use crate::transcript::{Transcript, Word};

fn wav(dir: &Path, seconds: u32) {
    let mut writer = hound::WavWriter::create(dir.join(AUDIO_FILE), WAV_SPEC).unwrap();
    for _ in 0..16_000 * seconds {
        writer.write_sample(0i16).unwrap();
    }
    writer.finalize().unwrap();
}

fn word(text: &str, start_ms: u64) -> Word {
    Word {
        text: text.into(),
        start_ms,
        end_ms: start_ms + 400,
        segment: 0,
        speaker: Some("Participant 1".into()),
        p: Some(0.9),
        speaker_source: None,
        speaker_unsure: false,
    }
}

/// A replay of `first..=last` that ran to its end with nothing changing under it.
fn play(dir: &Path, first: usize, last: usize) {
    let review = Review::load(dir).unwrap();
    note_replay(dir, listening(dir, &review, first, last).unwrap()).unwrap();
}

/// A lecture with two locked, played passages: "Call 09171234567 about Maria" at 2 s
/// with Maria hidden, and "Cold water holds oxygen" at 30 s.
fn lecture() -> (tempfile::TempDir, String, String) {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    Manifest::create(dir, "INT-River").unwrap();
    wav(dir, 40);
    fs::write(dir.join(RAW_FILE), b"first transcription").unwrap();
    let texts = [
        "Call",
        "09171234567",
        "about",
        "Maria",
        "Cold",
        "water",
        "holds",
        "oxygen",
    ];
    let starts = [2_000, 2_500, 3_000, 3_500, 30_000, 30_500, 31_000, 31_500];
    let mut review = Review {
        words: texts.iter().zip(starts).map(|(t, s)| word(t, s)).collect(),
        ..Review::default()
    };
    // Added out of audio order so the list has to sort.
    for (first, last) in [(4, 7), (0, 3)] {
        review.mark_heard(first, last).unwrap();
        let index = review.add_highlight(first, last).unwrap();
        review.set_checked(index, true).unwrap();
    }
    review.set_hidden(1, vec![3]).unwrap();
    let late = review.highlights[0].id.clone();
    let early = review.highlights[1].id.clone();
    review.save(dir).unwrap();
    play(dir, 0, 3);
    play(dir, 4, 7);
    (tmp, early, late)
}

fn edit(dir: &Path, change: impl FnOnce(&mut Review)) {
    let mut review = Review::load(dir).unwrap();
    change(&mut review);
    review.save(dir).unwrap();
}

fn list(dir: &Path) -> Result<Vec<CueView>> {
    Ok(read(dir, &[], &[])?.cues)
}

fn text(dir: &Path, redactions: &[String]) -> Result<String> {
    Ok(read(dir, &[], redactions)?.text)
}

/// The second listen heard "oxygen" differently and nobody has chosen.
fn open_second_listen(dir: &Path, decision: SecondListenDecision) {
    let window = SecondListenWindow {
        id: 0,
        start_ms: 29_000,
        end_ms: 33_000,
        turn_indices: vec![0],
        has_live_mark: false,
        min_score: None,
        first_word: 4,
        last_word: 7,
        status: Default::default(),
        first_text: "Cold water holds oxygen".into(),
        second_text: Some("Cold water holds nitrogen".into()),
        diffs: [
            ("Cold", "Cold"),
            ("water", "water"),
            ("holds", "holds"),
            ("oxygen", "nitrogen"),
        ]
        .into_iter()
        .zip(4..)
        .map(|((first, second), index)| WordDiff {
            first_text: first.into(),
            second_text: second.into(),
            same: first == second,
            first_word_index: Some(index),
            kept: false,
            heard: false,
        })
        .collect(),
        outcome: Some(SecondListenOutcome::Diff),
        decision,
        heard_first: false,
        heard_second: false,
        error: None,
        read_ms: None,
    };
    let state = SecondListenState {
        windows: vec![window],
        ..SecondListenState::default()
    };
    save_second_listen(dir, &state).unwrap();
}

#[test]
fn a_passage_with_two_listens_to_choose_between_is_neither_added_nor_copied() {
    let (tmp, _, late) = lecture();
    open_second_listen(tmp.path(), SecondListenDecision::None);
    assert!(include(tmp.path(), &late, CueKind::Revisit).is_err());

    open_second_listen(tmp.path(), SecondListenDecision::First);
    include(tmp.path(), &late, CueKind::Revisit).unwrap();
    open_second_listen(tmp.path(), SecondListenDecision::None);

    assert_eq!(text(tmp.path(), &[]).unwrap(), "");
    assert!(!list(tmp.path()).unwrap()[0].current);
}

// A name locked in My words is hidden wherever text leaves Talaris.
#[test]
fn a_name_locked_in_my_words_is_not_copied() {
    let (tmp, _, late) = lecture();
    let dir = tmp.path();
    let words = Review::load(dir).unwrap().words;
    write_json(&dir.join(RAW_FILE), &Transcript { words }).unwrap();
    play(dir, 4, 7);
    include(dir, &late, CueKind::Revisit).unwrap();
    let names = [MyWordEntry {
        text: "oxygen".into(),
        hidden: true,
    }];

    let listing = read(dir, &names, &[]).unwrap();

    assert_eq!(
        listing.text,
        "\u{2022} 0:30 \u{b7} Revisit \u{2014} Cold water holds [name]"
    );
    assert!(listing.cues[0].current);
}

// Hiding more never shows more: a mask inside a phrase hidden for Study cues
// must not leave the rest of that phrase readable.
#[test]
fn a_mask_inside_a_hidden_phrase_keeps_the_whole_phrase_hidden() {
    let (tmp, early, _) = lecture();
    let dir = tmp.path();
    include(dir, &early, CueKind::Revisit).unwrap();

    // "Maria" is hidden by hand, inside the phrase hidden for Study cues, which
    // may be typed as it is spoken or as it reads on screen.
    for phrase in ["about Maria", "about [name]"] {
        let text = read(dir, &[], &[phrase.into()]).unwrap().text;

        assert!(
            text.ends_with("Call [redacted] [redacted] [name]"),
            "{phrase}: {text}"
        );
    }
}

#[test]
fn a_passage_nobody_is_named_for_cannot_be_added() {
    let (tmp, _, late) = lecture();
    edit(tmp.path(), |r| {
        r.assign_speaker(4, 7, None).unwrap();
        r.set_checked(0, true).unwrap();
    });
    // Played as it now is, so only the missing speaker can refuse it.
    play(tmp.path(), 4, 7);

    assert!(include(tmp.path(), &late, CueKind::Revisit).is_err());
}

#[cfg(windows)]
#[test]
fn a_list_behind_a_link_is_neither_read_nor_written() {
    let (tmp, _, late) = lecture();
    let outside = tempfile::tempdir().unwrap();
    let theirs = outside.path().join(CUES_FILE);
    fs::write(&theirs, br#"{"version":1,"cues":[]}"#).unwrap();
    fs::remove_dir_all(tmp.path().join(STUDY_DIR)).unwrap();
    let linked = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(tmp.path().join(STUDY_DIR))
        .arg(outside.path())
        .status()
        .unwrap()
        .success();
    assert!(linked, "expected junction creation to succeed");

    assert!(list(tmp.path()).is_err());
    assert!(include(tmp.path(), &late, CueKind::Revisit).is_err());
    assert_eq!(fs::read(&theirs).unwrap(), br#"{"version":1,"cues":[]}"#);
}

#[test]
fn copied_lines_are_masked_and_ordered_by_audio_time() {
    let (tmp, early, late) = lecture();
    include(tmp.path(), &late, CueKind::Revisit).unwrap();
    include(tmp.path(), &early, CueKind::ExamHint).unwrap();

    assert_eq!(
        text(tmp.path(), &[]).unwrap(),
        "\u{2022} 0:02 \u{b7} Exam hint \u{2014} Call [redacted] about [name]\n\
         \u{2022} 0:30 \u{b7} Revisit \u{2014} Cold water holds oxygen"
    );
    assert!(
        text(tmp.path(), &["oxygen".into()])
            .unwrap()
            .ends_with("Cold water holds [redacted]")
    );
}

#[test]
fn an_unlocked_passage_cannot_be_added() {
    let (tmp, early, _) = lecture();
    edit(tmp.path(), |r| r.set_checked(1, false).unwrap());

    assert!(include(tmp.path(), &early, CueKind::Revisit).is_err());
    assert!(list(tmp.path()).unwrap().is_empty());
}

#[test]
fn a_changed_passage_stays_listed_but_is_not_copied() {
    type Change = fn(&Path);
    let changes: [(&str, Change); 5] = [
        ("unlock", |d| edit(d, |r| r.set_checked(0, false).unwrap())),
        ("hidden word", |d| {
            edit(d, |r| r.set_hidden(0, vec![5]).unwrap());
        }),
        ("speaker", |d| {
            edit(d, |r| {
                r.assign_speaker(4, 7, Some("Participant 2")).unwrap()
            });
        }),
        ("speaker code", |d| {
            Manifest::update(d, |m| {
                m.participant_codes
                    .insert("Participant 1".into(), "P07".into());
            })
            .unwrap();
        }),
        ("replaced audio", |d| wav(d, 41)),
    ];
    for (name, change) in changes {
        let (tmp, _, late) = lecture();
        include(tmp.path(), &late, CueKind::Revisit).unwrap();
        change(tmp.path());

        let cues = list(tmp.path()).unwrap();
        assert_eq!((cues.len(), cues[0].current), (1, false), "{name}");
        assert_eq!(text(tmp.path(), &[]).unwrap(), "", "{name}");
    }
}

/// The student asked for a replay only when the passage cannot be verified as
/// it now is.
#[test]
fn a_passage_is_added_only_after_it_was_played_as_it_now_is() {
    let (tmp, _, late) = lecture();
    let dir = tmp.path();
    let refused = || include(dir, &late, CueKind::Revisit).is_err();

    // Locked before anything recorded what was heard.
    fs::remove_file(dir.join(STUDY_DIR).join(CUES_FILE)).unwrap();
    assert!(refused());
    // A replay that stops short of the passage proves nothing.
    play(dir, 4, 6);
    assert!(refused());
    play(dir, 4, 7);
    assert!(!refused());

    // Replaced before the passage was ever added again.
    wav(dir, 41);
    assert!(refused());
    remove(dir, &late).unwrap();
    assert!(refused());
    play(dir, 4, 7);
    assert!(!refused());
}

#[test]
fn a_replay_the_passage_changed_under_does_not_verify_it() {
    let (tmp, _, late) = lecture();
    let dir = tmp.path();
    let review = Review::load(dir).unwrap();
    let before = listening(dir, &review, 4, 7).unwrap();

    edit(dir, |r| {
        r.assign_speaker(4, 7, Some("Participant 2")).unwrap()
    });
    note_replay(dir, before).unwrap();

    assert!(include(dir, &late, CueKind::Revisit).is_err());
}

#[test]
fn only_a_difference_still_open_inside_the_passage_holds_it_back() {
    let (tmp, _, late) = lecture();
    let dir = tmp.path();
    // "Cold water", inside the stretch listened to twice but before its difference.
    edit(dir, |r| {
        r.mark_heard(4, 5).unwrap();
        r.add_highlight(4, 5).unwrap();
    });
    play(dir, 4, 5);
    let beside = Review::load(dir)
        .unwrap()
        .highlights
        .last()
        .unwrap()
        .id
        .clone();
    open_second_listen(dir, SecondListenDecision::None);

    include(dir, &beside, CueKind::Revisit).unwrap();
    assert!(include(dir, &late, CueKind::Revisit).is_err());
}

#[test]
fn another_recording_of_the_same_size_and_time_is_not_the_one_heard() {
    let (tmp, _, late) = lecture();
    let dir = tmp.path();
    include(dir, &late, CueKind::Revisit).unwrap();
    let audio = dir.join(AUDIO_FILE);
    let modified = fs::metadata(&audio).unwrap().modified().unwrap();

    let mut writer = hound::WavWriter::create(&audio, WAV_SPEC).unwrap();
    for _ in 0..16_000 * 40 {
        writer.write_sample(900i16).unwrap();
    }
    writer.finalize().unwrap();
    let file = fs::File::options().write(true).open(&audio).unwrap();
    file.set_modified(modified).unwrap();

    assert!(!list(dir).unwrap()[0].current);
    assert!(include(dir, &late, CueKind::Revisit).is_err());
}

#[test]
fn a_new_transcription_never_inherits_a_cue() {
    let (tmp, _, late) = lecture();
    include(tmp.path(), &late, CueKind::Revisit).unwrap();
    fs::write(tmp.path().join(RAW_FILE), b"second transcription").unwrap();

    assert!(list(tmp.path()).unwrap().is_empty());
}

#[test]
fn undo_of_remove_does_not_bless_a_passage_that_changed_meanwhile() {
    let (tmp, _, late) = lecture();
    include(tmp.path(), &late, CueKind::ExamHint).unwrap();
    let cue = remove(tmp.path(), &late).unwrap().unwrap();
    assert!(list(tmp.path()).unwrap().is_empty());
    edit(tmp.path(), |r| r.set_hidden(0, vec![5]).unwrap());

    restore(tmp.path(), cue).unwrap();

    let cues = list(tmp.path()).unwrap();
    assert_eq!((cues[0].kind, cues[0].current), (CueKind::ExamHint, false));
}

#[test]
fn a_damaged_list_is_refused_and_left_as_it_is() {
    let (tmp, _, late) = lecture();
    let path = tmp.path().join(STUDY_DIR).join(CUES_FILE);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"{ half a file").unwrap();

    assert!(list(tmp.path()).is_err());
    assert!(include(tmp.path(), &late, CueKind::Revisit).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"{ half a file");
}

#[test]
fn a_missing_sound_file_leaves_the_list_readable() {
    let (tmp, _, late) = lecture();
    include(tmp.path(), &late, CueKind::Revisit).unwrap();
    append_mark(tmp.path(), 30_000).unwrap();
    fs::remove_file(tmp.path().join(AUDIO_FILE)).unwrap();

    assert!(mark_contexts(tmp.path()).unwrap().is_empty());
    assert_eq!(list(tmp.path()).unwrap().len(), 1);
    assert!(include(tmp.path(), &late, CueKind::ExamHint).is_err());
}

#[test]
fn mark_contexts_start_ten_seconds_back_inside_the_sound() {
    let tmp = tempfile::tempdir().unwrap();
    wav(tmp.path(), 60);
    for tap in [3_000, 30_000, 30_400, 59_000] {
        append_mark(tmp.path(), tap).unwrap();
    }

    append_mark(tmp.path(), 75_000).unwrap();

    let contexts = mark_contexts(tmp.path()).unwrap();

    let windows: Vec<(u64, u64, u64)> = contexts
        .iter()
        .map(|c| (c.mark_ms, c.start_ms, c.end_ms))
        .collect();
    assert_eq!(
        windows,
        [
            (3_000, 0, 8_000),
            (30_000, 20_000, 35_000),
            (30_400, 20_400, 35_400),
            (59_000, 49_000, 60_000),
            (75_000, 60_000, 60_000)
        ]
    );
    let past: Vec<bool> = contexts.iter().map(|c| c.past_sound).collect();
    assert_eq!(past, [false, false, false, false, true]);
    assert_eq!(
        times_text(&contexts[..2]),
        "\u{2022} 0:00 \u{2014} Marked at 0:03\n\u{2022} 0:20 \u{2014} Marked at 0:30"
    );
}

#[test]
fn a_mark_context_stays_in_its_voice_note() {
    let tmp = tempfile::tempdir().unwrap();
    wav(tmp.path(), 60);
    let note = |start_ms, duration_ms| VoiceNoteEntry {
        file_name: "note.ogg".into(),
        start_ms,
        duration_ms,
        sender: VoiceNoteSender::Me,
    };
    save_voice_notes(tmp.path(), &[note(0, 20_000), note(21_000, 8_000)]).unwrap();
    append_mark(tmp.path(), 25_000).unwrap();

    let context = mark_contexts(tmp.path()).unwrap()[0];

    assert_eq!((context.start_ms, context.end_ms), (21_000, 29_000));
}

#[test]
fn a_sound_that_cannot_be_read_in_full_verifies_nothing() {
    let (tmp, _, late) = lecture();
    let dir = tmp.path();
    include(dir, &late, CueKind::Revisit).unwrap();
    // The header still promises the whole lecture; the samples stop early.
    let file = fs::File::options()
        .write(true)
        .open(dir.join(AUDIO_FILE))
        .unwrap();
    file.set_len(1_000).unwrap();
    drop(file);

    assert!(listening(dir, &Review::load(dir).unwrap(), 4, 7).is_err());
    assert!(include(dir, &late, CueKind::ExamHint).is_err());
    let cues = list(dir).unwrap();
    assert_eq!(cues.len(), 1);
    assert!(!cues[0].current);
}
