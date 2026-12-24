//! Replaying the moments worth checking.

use std::num::NonZero;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use rodio::buffer::SamplesBuffer;
use rodio::{DeviceSinkBuilder, MixerDeviceSink, Player};

use crate::audio::{SAMPLE_RATE, ms_to_samples, read_samples};
use crate::error::{Error, Result};

pub const MARK_PRE_ROLL_MS: u64 = 5_000;
pub const BOUNDARY_PAD_MS: u64 = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub start_ms: u64,
    pub end_ms: u64,
}

fn around(center_ms: u64, before: u64, after: u64, total_ms: u64) -> Window {
    let end_ms = (center_ms + after).min(total_ms);
    Window {
        start_ms: center_ms.saturating_sub(before).min(end_ms),
        end_ms,
    }
}

/// A marked moment, from five seconds before the key was pressed to five after.
pub fn mark_window(mark_ms: u64, total_ms: u64) -> Window {
    around(mark_ms, MARK_PRE_ROLL_MS, MARK_PRE_ROLL_MS, total_ms)
}

/// Two seconds either side of a change of speaker.
pub fn boundary_window(boundary_ms: u64, total_ms: u64) -> Window {
    around(boundary_ms, BOUNDARY_PAD_MS, BOUNDARY_PAD_MS, total_ms)
}

/// From `start_ms` to the end of the interview, for continuous playback.
pub fn full_window(start_ms: u64, total_ms: u64) -> Window {
    Window {
        start_ms: start_ms.min(total_ms),
        end_ms: total_ms,
    }
}

/// Sound in progress. Dropping it stops playback.
pub struct Playback {
    id: u64,
    player: Player,
    _device: MixerDeviceSink,
}

impl Playback {
    /// Tells this sound apart from whatever replaced it.
    pub fn id(&self) -> u64 {
        self.id
    }

    /// True once nothing is left to play. A stopped player is empty too, so a
    /// caller who needs "reached the end" must know nobody stopped it.
    pub fn is_done(&self) -> bool {
        self.player.empty()
    }

    pub fn wait(&self) {
        self.player.sleep_until_end();
    }

    pub fn stop(&self) {
        self.player.stop();
    }
}

/// Plays part of a 16 kHz mono WAV on the default speakers.
pub fn play(wav: &Path, window: Window) -> Result<Playback> {
    let samples: Vec<f32> = read_samples(
        wav,
        ms_to_samples(window.start_ms),
        ms_to_samples(window.end_ms),
    )?
    .into_iter()
    .map(|s| f32::from(s) / 32768.0)
    .collect();
    let mut device = DeviceSinkBuilder::open_default_sink()
        .map_err(|e| Error::Device(format!("cannot open the speakers: {e}")))?;
    device.log_on_drop(false);
    let player = Player::connect_new(device.mixer());
    let rate = NonZero::new(SAMPLE_RATE).unwrap_or(NonZero::<u32>::MIN);
    player.append(SamplesBuffer::new(NonZero::<u16>::MIN, rate, samples));
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    Ok(Playback {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        player,
        _device: device,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcript::{Review, Word};

    #[test]
    fn a_speaker_change_replays_two_seconds_either_side() {
        let word = |speaker: &str, start_ms, end_ms| Word {
            text: "oo".into(),
            start_ms,
            end_ms,
            segment: 0,
            speaker: Some(speaker.into()),
            p: None,
            speaker_source: None,
            speaker_unsure: false,
        };
        let review = Review {
            words: vec![word("1", 3_500, 4_000), word("2", 5_000, 5_400)],
            highlights: Vec::new(),
            fixes: Vec::new(),
            next_highlight_id: 1,
            last_word: None,
            pending_moments: Vec::new(),
            ..Review::default()
        };
        let at = review.boundary_ms(0).unwrap();
        assert_eq!(at, 4_500);
        let window = |center, total| {
            let w = boundary_window(center, total);
            (w.start_ms, w.end_ms)
        };
        assert_eq!(window(at, 11_000), (2_500, 6_500));
        assert_eq!(window(500, 11_000), (0, 2_500));
        assert_eq!(window(10_000, 11_000), (8_000, 11_000));
        assert_eq!(review.boundary_ms(1), None);
    }

    /// Intent: the player plays the whole interview from any point and clamps past the end.
    #[test]
    fn full_window_plays_from_start_to_end() {
        assert_eq!(
            full_window(0, 60_000),
            Window {
                start_ms: 0,
                end_ms: 60_000
            }
        );
        assert_eq!(
            full_window(12_500, 60_000),
            Window {
                start_ms: 12_500,
                end_ms: 60_000
            }
        );
        assert_eq!(
            full_window(99_000, 60_000),
            Window {
                start_ms: 60_000,
                end_ms: 60_000
            }
        );
    }
}
