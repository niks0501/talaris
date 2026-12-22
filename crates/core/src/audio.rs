//! Decoding and resampling. Everything downstream works on 16 kHz mono 16-bit WAV.

use std::fs::{self, File};
use std::io::BufWriter;
use std::path::Path;

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Indexing, Resampler};
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

use crate::error::{Error, IoContext, Result};
use crate::fsutil::sibling;

pub const SAMPLE_RATE: u32 = 16_000;

pub const WAV_SPEC: hound::WavSpec = hound::WavSpec {
    channels: 1,
    sample_rate: SAMPLE_RATE,
    bits_per_sample: 16,
    sample_format: hound::SampleFormat::Int,
};

pub fn samples_to_ms(samples: u64) -> u64 {
    samples * 1000 / u64::from(SAMPLE_RATE)
}

pub fn ms_to_samples(ms: u64) -> u64 {
    ms * u64::from(SAMPLE_RATE) / 1000
}

pub(crate) fn to_i16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)).round() as i16
}

const CHUNK: usize = 1024;

/// Streams mono audio at any input rate to 16 kHz.
pub struct Resampler16k {
    inner: Option<Fft<f32>>,
    pending: Vec<f32>,
    output: Vec<f32>,
    /// Output frames still to discard: the filter's start-up delay.
    skip: usize,
    input_rate: u32,
    frames_in: u64,
    frames_out: u64,
}

impl Resampler16k {
    pub fn new(input_rate: u32) -> Result<Self> {
        let inner = if input_rate == SAMPLE_RATE {
            None
        } else {
            let resampler = Fft::<f32>::new(
                input_rate as usize,
                SAMPLE_RATE as usize,
                CHUNK,
                1,
                FixedSync::Input,
            )
            .map_err(|e| Error::Audio(format!("cannot resample from {input_rate} Hz: {e}")))?;
            Some(resampler)
        };
        let skip = inner.as_ref().map_or(0, |r| r.output_delay());
        let output = vec![0.0; inner.as_ref().map_or(0, |r| r.output_frames_max())];
        Ok(Self {
            inner,
            pending: Vec::new(),
            output,
            skip,
            input_rate,
            frames_in: 0,
            frames_out: 0,
        })
    }

    pub fn push(&mut self, samples: &[f32], out: &mut Vec<f32>) -> Result<()> {
        self.frames_in += samples.len() as u64;
        if self.inner.is_none() {
            out.extend_from_slice(samples);
            return Ok(());
        }
        self.pending.extend_from_slice(samples);
        while self
            .inner
            .as_ref()
            .is_some_and(|r| self.pending.len() >= r.input_frames_next())
        {
            self.process(None, out)?;
        }
        Ok(())
    }

    /// Emits the tail the filter still holds, so the output lasts as long as the input.
    pub fn finish(&mut self, out: &mut Vec<f32>) -> Result<()> {
        if self.inner.is_none() {
            return Ok(());
        }
        let expected =
            (self.frames_in * u64::from(SAMPLE_RATE)).div_ceil(u64::from(self.input_rate));
        while self.frames_out < expected {
            let partial = self.pending.len();
            self.process(Some(partial), out)?;
        }
        let extra = (self.frames_out - expected) as usize;
        out.truncate(out.len().saturating_sub(extra));
        self.frames_out = expected;
        Ok(())
    }

    fn process(&mut self, partial: Option<usize>, out: &mut Vec<f32>) -> Result<()> {
        let Some(resampler) = self.inner.as_mut() else {
            return Ok(());
        };
        let needed = resampler.input_frames_next();
        let available = self.pending.len().min(needed);
        let mut input = self.pending[..available].to_vec();
        input.resize(needed, 0.0);
        let capacity = self.output.len();
        let mut indexing = Indexing::new();
        if let Some(len) = partial {
            indexing = indexing.partial_len(len.min(needed));
        }
        let failed = |e: &dyn std::fmt::Display| Error::Audio(format!("resampling: {e}"));
        let input_adapter = InterleavedSlice::new(&input, 1, needed).map_err(|e| failed(&e))?;
        let mut output_adapter =
            InterleavedSlice::new_mut(&mut self.output, 1, capacity).map_err(|e| failed(&e))?;
        let (_, produced) = resampler
            .process_into_buffer(&input_adapter, &mut output_adapter, Some(&indexing))
            .map_err(|e| failed(&e))?;
        self.pending.drain(..available);
        let skipped = self.skip.min(produced);
        self.skip -= skipped;
        out.extend_from_slice(&self.output[skipped..produced]);
        self.frames_out += (produced - skipped) as u64;
        Ok(())
    }
}

pub(crate) fn downmix(interleaved: &[f32], channels: usize, out: &mut Vec<f32>) {
    out.extend(
        interleaved
            .chunks_exact(channels.max(1))
            .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32),
    );
}

/// Decodes a WAV, M4A, MP3, FLAC or OGG (Vorbis) file into `dst` as 16 kHz mono
/// WAV and returns the number of samples. `dst` appears only on success.
pub fn import_audio(src: &Path, dst: &Path) -> Result<u64> {
    if dst.exists() {
        return Err(Error::Invalid(format!("{} already exists", dst.display())));
    }
    let partial = sibling(dst, ".partial");
    match decode_into(src, &partial) {
        Ok(samples) => {
            fs::rename(&partial, dst).at(dst)?;
            Ok(samples)
        }
        Err(e) => {
            let _ = fs::remove_file(&partial);
            Err(e)
        }
    }
}

fn decode_into(src: &Path, dst: &Path) -> Result<u64> {
    let unreadable =
        |what: &str, e: SymphoniaError| Error::Audio(format!("{}: {what}: {e}", src.display()));
    let file = File::open(src).at(src)?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(extension) = src.extension().and_then(|e| e.to_str()) {
        hint.with_extension(extension);
    }
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            stream,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| unreadable("not a supported audio file", e))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| Error::Audio(format!("{}: no audio track", src.display())))?;
    let track_id = track.id;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or_else(|| Error::Audio(format!("{}: unknown audio codec", src.display())))?;
    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(params, &AudioDecoderOptions::default())
        .map_err(|e| unreadable("unsupported codec (Opus is not supported)", e))?;

    let file = File::create(dst).at(dst)?;
    let mut writer = hound::WavWriter::new(BufWriter::new(file), WAV_SPEC).at(dst)?;
    let mut resampler: Option<(u32, Resampler16k)> = None;
    let (mut interleaved, mut mono, mut resampled) = (Vec::<f32>::new(), Vec::new(), Vec::new());
    let mut written = 0u64;
    let mut write = |samples: &[f32]| -> Result<()> {
        for &sample in samples {
            writer.write_sample(to_i16(sample)).at(dst)?;
        }
        written += samples.len() as u64;
        Ok(())
    };
    while let Some(packet) = format
        .next_packet()
        .map_err(|e| unreadable("damaged file", e))?
    {
        if packet.track_id != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            // One damaged packet must not lose the rest of an interview.
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(e) => return Err(unreadable("cannot decode", e)),
        };
        let rate = decoded.spec().rate();
        let channels = decoded.spec().channels().count();
        decoded.copy_to_vec_interleaved(&mut interleaved);
        let (current_rate, resampler) = match &mut resampler {
            Some(pair) => pair,
            empty => empty.insert((rate, Resampler16k::new(rate)?)),
        };
        if *current_rate != rate {
            return Err(Error::Audio(format!(
                "{}: the sample rate changes part way through",
                src.display()
            )));
        }
        mono.clear();
        downmix(&interleaved, channels, &mut mono);
        resampled.clear();
        resampler.push(&mono, &mut resampled)?;
        write(&resampled)?;
    }
    if let Some((_, resampler)) = &mut resampler {
        resampled.clear();
        resampler.finish(&mut resampled)?;
        write(&resampled)?;
    }
    writer.finalize().at(dst)?;
    if written == 0 {
        return Err(Error::Audio(format!("{}: no audio in file", src.display())));
    }
    Ok(written)
}

/// Number of samples in a 16 kHz mono WAV, refusing any other layout.
pub fn wav_len(path: &Path) -> Result<u64> {
    let reader = hound::WavReader::open(path).at(path)?;
    if reader.spec() != WAV_SPEC {
        return Err(Error::Audio(format!(
            "{}: expected 16 kHz mono 16-bit WAV",
            path.display()
        )));
    }
    Ok(u64::from(reader.duration()))
}

/// Reads `[start, end)` in samples, clipped to the file.
pub fn read_samples(path: &Path, start: u64, end: u64) -> Result<Vec<i16>> {
    let total = wav_len(path)?;
    let start = start.min(total);
    let end = end.clamp(start, total);
    let mut reader = hound::WavReader::open(path).at(path)?;
    reader.seek(start as u32).at(path)?;
    reader
        .samples::<i16>()
        .take((end - start) as usize)
        .collect::<std::result::Result<_, _>>()
        .at(path)
}

pub fn write_wav(path: &Path, samples: &[i16]) -> Result<()> {
    let mut writer = hound::WavWriter::create(path, WAV_SPEC).at(path)?;
    for &sample in samples {
        writer.write_sample(sample).at(path)?;
    }
    writer.finalize().at(path)
}
