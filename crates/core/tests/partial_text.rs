//! Reading the finished passages while the rest of a long recording is transcribed.

use std::path::Path;

use talaris_core::audio::write_wav;
use talaris_core::engine::{Control, Mode, Segment, Stop, TimedWord, TranscriptionEngine};
use talaris_core::job::{Outcome, partial_transcript, transcribe_job};
use talaris_core::manifest::Manifest;
use talaris_core::recording::AUDIO_FILE;
use talaris_core::transcript::join;

/// Hears one word five seconds in, and one in the two seconds that passages share.
struct Engine;

impl TranscriptionEngine for Engine {
    fn model(&self) -> String {
        "fake".into()
    }

    fn language(&self) -> String {
        "auto".into()
    }

    fn transcribe(&self, _: &[u8], _: &Control) -> talaris_core::Result<Option<Vec<Segment>>> {
        let word = |text: &str, start_ms| TimedWord {
            text: text.into(),
            start_ms,
            end_ms: start_ms + 500,
            p: None,
        };
        Ok(Some(vec![Segment {
            words: vec![word("early", 5_000), word("seam", 298_200)],
        }]))
    }
}

/// 700 seconds of audio, which is three passages.
fn job() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write_wav(&dir.path().join(AUDIO_FILE), &vec![0; 700 * 16_000]).unwrap();
    Manifest::create(dir.path(), "Interview 04").unwrap();
    dir
}

fn so_far(dir: &Path) -> Option<(String, Vec<u64>, u64)> {
    partial_transcript(dir).unwrap().map(|(text, up_to_ms)| {
        let starts = text.words.iter().map(|w| w.start_ms).collect();
        (join(&text.words), starts, up_to_ms)
    })
}

/// Intent: each finished passage is readable at once, with the recording's own
/// times and a shared word kept once, until the whole transcript is saved.
#[test]
fn finished_passages_are_readable_before_the_whole_recording() {
    let dir = job();
    assert_eq!(so_far(dir.path()), None);
    let mut seen = Vec::new();
    let control = Control::new(Mode::Quiet);
    let outcome = transcribe_job(dir.path(), &Engine, &control, |done, _| {
        seen.push(so_far(dir.path()));
        if done == 2 {
            control.request(Stop::Pause);
        }
    })
    .unwrap();
    assert!(matches!(outcome, Outcome::Paused));
    let first = ("early seam".to_string(), vec![5_000, 298_200], 300_000_u64);
    assert_eq!(seen[0], Some(first));
    let two = so_far(dir.path()).unwrap();
    assert_eq!(Some(&two), seen[1].as_ref());
    assert_eq!(two.1, [5_000, 298_200, 303_000, 596_200]);
    assert_eq!(two.2, 598_000);

    transcribe_job(dir.path(), &Engine, &Control::default(), |_, _| {}).unwrap();
    assert_eq!(so_far(dir.path()), None);
}
