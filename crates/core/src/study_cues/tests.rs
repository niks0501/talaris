//! Intent for every test here: the approved Study cues plan, "Implementation
//! contract and existing features to protect".

use super::*;
use crate::audio::{VoiceNoteEntry, VoiceNoteSender, WAV_SPEC, save_voice_notes};
use crate::marks::append_mark;
use crate::transcript::Word;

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

/// A lecture with two locked passages: "Call 09171234567 about Maria" at 2 s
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
        let index = review.add_highlight(first, last).unwrap();
        review.set_checked(index, true).unwrap();
    }
    review.set_hidden(1, vec![3]).unwrap();
    let late = review.highlights[0].id.clone();
    let early = review.highlights[1].id.clone();
    review.save(dir).unwrap();
    (tmp, early, late)
}

fn edit(dir: &Path, change: impl FnOnce(&mut Review)) {
    let mut review = Review::load(dir).unwrap();
    change(&mut review);
    review.save(dir).unwrap();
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
            (59_000, 49_000, 60_000)
        ]
    );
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
