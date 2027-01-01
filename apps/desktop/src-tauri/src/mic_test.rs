//! The one microphone test that may be open. Every way of leaving it ends it here.

use std::sync::{Mutex, MutexGuard};

use talaris_core::recording::{MicTest, MicTestResult};

/// An open test. Dropping it closes the microphone.
pub trait Listening: Send {
    fn read(&mut self) -> MicTestResult;
}

impl Listening for MicTest {
    fn read(&mut self) -> MicTestResult {
        MicTest::read(self)
    }
}

#[derive(Default)]
struct Slot {
    /// Counts starts and ends, so a microphone that finishes opening after the
    /// person left is recognised.
    latest: u64,
    opening: bool,
    open: Option<Box<dyn Listening>>,
}

/// Devices are closed by whoever is handed them, never while the lock is held.
#[derive(Default)]
pub struct MicTests(Mutex<Slot>);

impl MicTests {
    fn slot(&self) -> MutexGuard<'_, Slot> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The number to open under, and the test this one replaces.
    pub fn begin(&self) -> (u64, Option<Box<dyn Listening>>) {
        let mut slot = self.slot();
        slot.latest += 1;
        slot.opening = true;
        (slot.latest, slot.open.take())
    }

    /// Keeps the opened test, or hands it back when it is no longer wanted.
    #[must_use]
    pub fn opened(&self, number: u64, test: Box<dyn Listening>) -> Option<Box<dyn Listening>> {
        let mut slot = self.slot();
        if slot.latest != number {
            return Some(test);
        }
        slot.opening = false;
        slot.open.replace(test)
    }

    /// The microphone under `number` did not open. False when nobody still waits.
    pub fn refused(&self, number: u64) -> bool {
        let mut slot = self.slot();
        let wanted = slot.latest == number;
        if wanted {
            slot.opening = false;
        }
        wanted
    }

    pub fn read(&self) -> Option<MicTestResult> {
        self.slot().open.as_mut().map(|test| test.read())
    }

    /// Ends the test, opening or open.
    #[must_use]
    pub fn end(&self) -> Option<Box<dyn Listening>> {
        let mut slot = self.slot();
        slot.latest += 1;
        slot.opening = false;
        slot.open.take()
    }

    /// For the window's own thread, which closing a device would hold up.
    pub fn end_off_thread(&self) {
        if let Some(test) = self.end() {
            std::thread::spawn(move || drop(test));
        }
    }

    pub fn try_is_idle(&self) -> bool {
        self.0
            .try_lock()
            .is_ok_and(|slot| !slot.opening && slot.open.is_none())
    }
}

#[cfg(test)]
#[path = "mic_test_tests.rs"]
mod tests;
