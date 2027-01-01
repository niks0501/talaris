//! Intent: the test's microphone is released by every end, also one that comes
//! while it is still opening, and by Record.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use talaris_core::recording::MicTestResult;

use super::{Listening, MicTests};
use crate::commands::{AppState, start_recording_inner};

struct Fake(Arc<AtomicBool>);

impl Listening for Fake {
    fn read(&mut self) -> MicTestResult {
        MicTestResult {
            level: 0.5,
            heard: true,
            failure: None,
        }
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

fn fake() -> (Box<dyn Listening>, Arc<AtomicBool>) {
    let closed = Arc::new(AtomicBool::new(false));
    (Box::new(Fake(closed.clone())), closed)
}

#[test]
fn a_test_that_is_no_longer_wanted_is_closed() {
    let tests = MicTests::default();
    let (first, first_closed) = fake();
    let (number, _) = tests.begin();
    assert!(!tests.try_is_idle());
    drop(tests.opened(number, first));
    assert!(tests.read().is_some());
    drop(tests.end());
    assert!(first_closed.load(Ordering::SeqCst));
    assert!(tests.read().is_none());
    assert!(tests.try_is_idle());

    let (late, late_closed) = fake();
    let (number, _) = tests.begin();
    drop(tests.end());
    drop(tests.opened(number, late));
    assert!(late_closed.load(Ordering::SeqCst));
    assert!(!tests.refused(number));

    let (stale, stale_closed) = fake();
    let (old, _) = tests.begin();
    let (new, _) = tests.begin();
    drop(tests.opened(old, stale));
    assert!(stale_closed.load(Ordering::SeqCst));
    assert!(tests.refused(new));
    assert!(tests.try_is_idle());
}

/// The jobs folder is blocked, so the recorder is never reached and no real
/// microphone is opened.
#[test]
fn starting_a_recording_ends_the_test() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let jobs = crate::storage::jobs_root(tmp.path());
    if jobs.is_dir() {
        std::fs::remove_dir_all(&jobs).unwrap();
    }
    std::fs::write(&jobs, b"not a folder").unwrap();
    let (test, closed) = fake();
    let (number, _) = state.mic_test.begin();
    drop(state.mic_test.opened(number, test));
    assert!(!state.try_is_idle());

    assert!(start_recording_inner(&state, None).is_err());
    assert!(closed.load(Ordering::SeqCst));
    assert!(state.try_is_idle());
}
