use super::*;
use crate::transcript::{Highlight, RAW_FILE, Transcript, Word};

const TURNS: [(&str, &str); 3] = [
    ("Participant 1", "Ate Liza lets me use her wifi."),
    (
        "Interviewer",
        "Call 0917 555 1234 or mail ana@example.org by Friday.",
    ),
    (
        "Participant 1",
        "Ben said Friday, not Thursday, near Mango Street.",
    ),
];
const FIRST: (u64, u64) = (0, 3_400);
const SECOND: (u64, u64) = (3_500, 7_900);
const THIRD: (u64, u64) = (8_000, 11_900);

fn words() -> Vec<Word> {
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
    words
}

fn job(review: &Review) -> tempfile::TempDir {
    let job = tempfile::tempdir().unwrap();
    review.save(job.path()).unwrap();
    let raw = Transcript { words: words() };
    crate::fsutil::write_json(&job.path().join(RAW_FILE), &raw).unwrap();
    job
}

fn hidden_name(text: &str) -> MyWordEntry {
    MyWordEntry {
        text: text.into(),
        hidden: true,
    }
}

#[test]
fn chosen_passages_leave_in_spoken_order_without_anything_hidden() {
    let mut review = Review {
        words: words(),
        ..Review::default()
    };
    review.highlights.push(Highlight {
        first: 16,
        last: 23,
        hidden: vec![16],
        note: "secret note".into(),
        ..Default::default()
    });
    let dir = job(&review);
    let names = [hidden_name("Liza")];
    let terms = ["Mango Street".to_string()];
    let made = |picked: &[(u64, u64)], covered: &[(u64, u64)]| {
        excerpts(dir.path(), &names, &terms, picked, &[], covered)
    };

    let all = made(&[THIRD, FIRST, SECOND, FIRST], &[(9_500, 9_900)]).unwrap();

    assert_eq!(
        all.text,
        "Transcript excerpts, not verified minutes\n\
         \n\u{2022} 0:00 \u{2014} Ate [name] lets me use her wifi.\
         \n\u{2022} 0:03 \u{2014} Call [redacted] or mail [redacted] by Friday.\
         \n\u{2022} 0:08 \u{2014} [name] said Friday, [redacted] Thursday, near [redacted]."
    );
    assert_eq!(
        all,
        made(&[FIRST, SECOND, THIRD], &[(9_500, 9_900)]).unwrap()
    );
    assert!(made(&[], &[]).is_err());
    assert!(made(&[FIRST, (8_000, 11_500)], &[]).is_err());

    let before = made(&[FIRST], &[]).unwrap();
    review.words[1].text = "Lisa".into();
    review.highlights[0].hidden.push(1);
    review.save(dir.path()).unwrap();
    let after = made(&[FIRST], &[]).unwrap();
    assert_eq!(before.text, after.text);
    assert_ne!(before.stamp, after.stamp);
}

#[test]
fn two_passages_at_the_same_time_are_refused() {
    let mut twin = words();
    for word in &mut twin {
        word.start_ms = 0;
        word.end_ms = 400;
    }
    let dir = job(&Review {
        words: twin,
        ..Review::default()
    });

    assert!(excerpts(dir.path(), &[], &[], &[(0, 400)], &[], &[]).is_err());
    assert!(excerpts(dir.path(), &[], &[], &[], &[(0, 400)], &[]).is_err());
}

#[test]
fn selected_words_leave_alone_and_never_twice() {
    let dir = job(&Review {
        words: words(),
        ..Review::default()
    });
    let names = [hidden_name("Liza")];
    let made = |picked: &[(u64, u64)], selected: &[(u64, u64)]| {
        excerpts(dir.path(), &names, &[], picked, selected, &[]).map(|made| made.text)
    };

    assert_eq!(
        made(&[], &[(500, 1_400)]).unwrap(),
        "Transcript excerpts, not verified minutes\n\n\u{2022} 0:00 \u{2014} [name] lets"
    );
    assert_eq!(
        made(&[FIRST], &[(500, 1_400)]).unwrap(),
        made(&[FIRST], &[]).unwrap()
    );
    assert!(made(&[], &[(500, 1_300)]).is_err());
    assert!(made(&[FIRST], &[(500, 1_300)]).is_err());
}
