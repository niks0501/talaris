//! How long this computer takes to turn one hour of speech into text, measured
//! once from a short clip of real speech.

use std::path::Path;
use std::time::Duration;

use crate::audio::import_audio;
use crate::engine::{ClipRun, Control, WhisperCli};
use crate::error::{IoContext, Result};
use crate::manifest::CHUNK_MS;

/// 28 seconds of one reader, cut from LibriVox's recording of "The Art of War",
/// which is in the public domain (archive.org/details/art_of_war_librivox). It
/// stays under Whisper's 30-second window, so one run is one window.
const SPEECH: &[u8] = include_bytes!("../assets/timing-speech.flac");
/// The language of the clip. What the student speaks does not change the work
/// of a window enough to matter, and another language would set off retries.
pub const CLIP_LANGUAGE: &str = "en";
const WINDOW_MS: u64 = 30_000;
const HOUR_MS: u64 = 3_600_000;
/// A clip that takes longer means more than a day for each hour of speech.
const LIMIT: Duration = Duration::from_secs(15 * 60);

/// An hour is 120 windows, and a transcription reads the model again for each
/// piece it cuts the recording into.
fn seconds_per_hour(run: ClipRun) -> u32 {
    let windows = (HOUR_MS / WINDOW_MS) as u32;
    let pieces = (HOUR_MS / CHUNK_MS) as u32;
    let hour = run.total.saturating_sub(run.load) * windows + run.load * pieces;
    u32::try_from(hour.as_secs()).unwrap_or(u32::MAX).max(1)
}

/// Times `engine` on the clip, in a short-lived folder inside `dir`.
/// `None` means it was stopped before it finished.
pub fn time_one_hour(engine: &WhisperCli, dir: &Path, control: &Control) -> Result<Option<u32>> {
    let folder = crate::speech::Candidate::new(dir)?.destination()?;
    std::fs::create_dir_all(&folder).at(&folder)?;
    // A previous interrupted run may have left named entries under timing.
    let work = tempfile::tempdir_in(&folder).at(&folder)?;
    let dir = work.path();
    let speech = dir.join("speech.flac");
    std::fs::write(&speech, SPEECH).at(&speech)?;
    let clip = dir.join("clip.wav");
    import_audio(&speech, &clip)?;
    engine
        .time_clip(&clip, control, LIMIT)
        .map(|ran| ran.map(seconds_per_hour))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: the Listening choice page shows the measured time for one hour
    /// on this PC. The readings are whisper-cli's for the clip with the small
    /// model: 10558 ms in all, 1716 ms of it loading.
    #[test]
    fn one_hour_is_120_windows_and_12_model_loads() {
        let run = ClipRun {
            total: Duration::from_millis(10_558),
            load: Duration::from_millis(1_716),
        };
        assert_eq!(seconds_per_hour(run), 1_081);
    }
}
