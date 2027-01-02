//! Decoding and resampling. Everything downstream works on 16 kHz mono 16-bit WAV.

use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Indexing, Resampler};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::common::Tier;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia_opus::OpusDecoder;

use crate::error::{Error, IoContext, Result};
use crate::framed::{self, FrameReader, FrameWriter};
use crate::fsutil::{hex, read_json, temp_sibling, write_json};
use crate::vault;

pub const SAMPLE_RATE: u32 = 16_000;
/// Silence placed between joined phone voice notes so words never touch.
pub const VOICE_NOTE_GAP_MS: u64 = 500;
pub const VOICE_NOTES_FILE: &str = "voice_notes.json";

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VoiceNoteSender {
    Participant,
    Me,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceNoteEntry {
    pub file_name: String,
    pub start_ms: u64,
    pub duration_ms: u64,
    pub sender: VoiceNoteSender,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceNotesMetadata {
    pub gap_ms: u64,
    pub notes: Vec<VoiceNoteEntry>,
}

pub fn save_voice_notes(job_dir: &Path, notes: &[VoiceNoteEntry]) -> Result<()> {
    let meta = VoiceNotesMetadata {
        gap_ms: VOICE_NOTE_GAP_MS,
        notes: notes.to_vec(),
    };
    write_json(&job_dir.join(VOICE_NOTES_FILE), &meta)
}

pub fn load_voice_notes(job_dir: &Path) -> Result<VoiceNotesMetadata> {
    read_json(&job_dir.join(VOICE_NOTES_FILE))
}

fn codec_registry() -> &'static CodecRegistry {
    static REGISTRY: OnceLock<CodecRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let mut registry = CodecRegistry::new();
        symphonia::default::register_enabled_codecs(&mut registry);
        registry.register_audio_decoder_at_tier::<OpusDecoder>(Tier::Fallback);
        registry
    })
}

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

/// Decodes a WAV, M4A, MP4, AAC, MP3, FLAC, or OGG/Opus file into `dst` as
/// 16 kHz mono and returns the number of samples. `dst` is sealed when it is
/// named `.enc`, and appears only on success.
pub fn import_audio(src: &Path, dst: &Path) -> Result<u64> {
    let mut samples = 0;
    new_recording(dst, |writer| {
        samples = decode(src, &mut |block| writer.push(block))?;
        Ok(())
    })?;
    Ok(samples)
}

/// Decodes multiple phone voice notes in order, joins them with
/// [`VOICE_NOTE_GAP_MS`] of silence between notes, writes the result atomically
/// to `dst`, and returns each note's timing and stated sender.
/// Original source files are never changed, moved, or deleted.
pub fn join_voice_notes(
    inputs: &[(std::path::PathBuf, VoiceNoteSender)],
    dst: &Path,
) -> Result<Vec<VoiceNoteEntry>> {
    if inputs.is_empty() {
        return Err(Error::Invalid("no voice notes to join".into()));
    }
    let gap_samples = ms_to_samples(VOICE_NOTE_GAP_MS) as usize;
    let silence = vec![0i16; gap_samples];
    let mut entries = Vec::with_capacity(inputs.len());
    new_recording(dst, |writer| {
        let mut cursor_samples = 0u64;
        for (idx, (src, sender)) in inputs.iter().enumerate() {
            if idx > 0 {
                writer.push(&silence)?;
                cursor_samples += gap_samples as u64;
            }
            let note_samples = decode(src, &mut |block| writer.push(block))?;
            let file_name = src
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("voice-note")
                .to_string();
            entries.push(VoiceNoteEntry {
                file_name,
                start_ms: samples_to_ms(cursor_samples),
                duration_ms: samples_to_ms(note_samples),
                sender: *sender,
            });
            cursor_samples += note_samples;
        }
        Ok(())
    })?;
    Ok(entries)
}

/// Streams multiple existing 16 kHz mono recordings (sealed or plain) in order,
/// joins them with [`VOICE_NOTE_GAP_MS`] of silence between clips, writes the
/// result atomically to `dst`, and returns each clip's break metadata.
/// Original source recordings are never changed, moved, or deleted.
pub fn join_existing_recordings(
    inputs: &[(PathBuf, String)],
    dst: &Path,
) -> Result<Vec<VoiceNoteEntry>> {
    if inputs.len() < 2 {
        return Err(Error::Invalid(
            "choose at least two recordings to combine".into(),
        ));
    }
    let gap_samples = ms_to_samples(VOICE_NOTE_GAP_MS) as usize;
    let silence = vec![0i16; gap_samples];
    let mut entries = Vec::with_capacity(inputs.len());
    new_recording(dst, |writer| {
        let mut cursor_samples = 0u64;
        for (idx, (src, label)) in inputs.iter().enumerate() {
            if !src.is_file() {
                return Err(Error::Audio(format!(
                    "{}: missing audio file",
                    src.display()
                )));
            }
            let clip_samples = wav_len(src)?;
            if clip_samples == 0 {
                return Err(Error::Audio(format!("{}: no audio in file", src.display())));
            }
            if idx > 0 {
                writer.push(&silence)?;
                cursor_samples += gap_samples as u64;
            }
            let mut copied = 0u64;
            copy_samples(src, &mut |block| {
                writer.push(block)?;
                copied += block.len() as u64;
                Ok(())
            })?;
            let file_name = if label.trim().is_empty() {
                "Recording".to_string()
            } else {
                label.trim().to_string()
            };
            entries.push(VoiceNoteEntry {
                file_name,
                start_ms: samples_to_ms(cursor_samples),
                duration_ms: samples_to_ms(copied),
                sender: VoiceNoteSender::Participant,
            });
            cursor_samples += copied;
        }
        Ok(())
    })?;
    Ok(entries)
}

/// The length in samples a file would import as; also refuses what cannot be
/// decoded, without writing anything.
pub fn probe_audio(src: &Path) -> Result<u64> {
    decode(src, &mut |_| Ok(()))
}

fn new_recording(dst: &Path, fill: impl FnOnce(&mut AudioWriter) -> Result<()>) -> Result<()> {
    vault::check_writable(dst)?;
    if dst.exists() {
        return Err(Error::Invalid(format!("{} already exists", dst.display())));
    }
    let partial = temp_sibling(dst)?.into_temp_path();
    let file = File::options().write(true).open(&partial).at(&partial)?;
    let mut writer = AudioWriter::create(file, dst, false)?;
    fill(&mut writer)?;
    writer.finish()?;
    partial.persist_noclobber(dst).map_err(|e| e.error).at(dst)
}

/// Writes recording samples, sealed when the file is named `.enc`.
pub(crate) struct AudioWriter {
    path: PathBuf,
    sink: Sink,
}

enum Sink {
    Wav {
        writer: hound::WavWriter<BufWriter<File>>,
        disk: File,
    },
    Sealed(Box<FrameWriter>),
}

impl AudioWriter {
    /// Starts a recording in the empty `file`, which will be named `path`. A
    /// `live` sealed recording reaches disk after every second.
    pub(crate) fn create(file: File, path: &Path, live: bool) -> Result<Self> {
        let sealed = path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("enc"));
        let sink = if sealed {
            let dek = path
                .parent()
                .map(vault::job_key)
                .transpose()?
                .flatten()
                .ok_or(Error::Locked)?;
            Sink::Sealed(Box::new(FrameWriter::new(file, &dek, live, path)?))
        } else {
            let disk = file.try_clone().at(path)?;
            let mut writer = hound::WavWriter::new(BufWriter::new(file), WAV_SPEC).at(path)?;
            writer.flush().at(path)?;
            Sink::Wav { writer, disk }
        };
        Ok(Self {
            path: path.to_path_buf(),
            sink,
        })
    }

    pub(crate) fn push(&mut self, samples: &[i16]) -> Result<()> {
        match &mut self.sink {
            Sink::Wav { writer, .. } => {
                for &sample in samples {
                    writer.write_sample(sample).at(&self.path)?;
                }
                Ok(())
            }
            Sink::Sealed(frames) => frames.push(samples, &self.path),
        }
    }

    /// Makes what a plain recording holds so far reach the disk. A sealed one
    /// already has every whole second there.
    pub(crate) fn flush(&mut self) -> Result<()> {
        if let Sink::Wav { writer, disk } = &mut self.sink {
            writer.flush().at(&self.path)?;
            disk.sync_data().at(&self.path)?;
        }
        Ok(())
    }

    pub(crate) fn finish(self) -> Result<()> {
        match self.sink {
            Sink::Wav { writer, disk } => {
                writer.finalize().at(&self.path)?;
                disk.sync_all().at(&self.path)
            }
            Sink::Sealed(mut frames) => frames.finish(&self.path),
        }
    }
}

fn probe_format(src: &Path) -> Result<Box<dyn symphonia::core::formats::FormatReader>> {
    let open_stream = || -> Result<MediaSourceStream<'_>> {
        let file = File::open(src).at(src)?;
        let len = file.metadata().at(src)?.len();
        if len == 0 {
            return Err(Error::Audio(format!("{}: empty file", src.display())));
        }
        Ok(MediaSourceStream::new(Box::new(file), Default::default()))
    };

    let stream = open_stream()?;
    if let Ok(format) = symphonia::default::get_probe().probe(
        &Hint::new(),
        stream,
        FormatOptions::default(),
        MetadataOptions::default(),
    ) {
        return Ok(format);
    }

    let mut hint = Hint::new();
    if let Some(extension) = src.extension().and_then(|e| e.to_str()) {
        hint.with_extension(extension);
    }
    let stream = open_stream()?;
    symphonia::default::get_probe()
        .probe(
            &hint,
            stream,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| {
            Error::Audio(format!(
                "{}: not a supported audio file: {e}",
                src.display()
            ))
        })
}

/// Hands `src`, as 16 kHz mono, to `sink` a block at a time.
fn decode(src: &Path, sink: &mut dyn FnMut(&[i16]) -> Result<()>) -> Result<u64> {
    let unreadable =
        |what: &str, e: SymphoniaError| Error::Audio(format!("{}: {what}: {e}", src.display()));
    let mut format = probe_format(src)?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| Error::Audio(format!("{}: no audio track", src.display())))?;
    let track_id = track.id;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or_else(|| Error::Audio(format!("{}: unknown audio codec", src.display())))?;
    let mut decoder = codec_registry()
        .make_audio_decoder(params, &AudioDecoderOptions::default())
        .map_err(|e| unreadable("unsupported codec", e))?;

    let mut resampler: Option<(u32, Resampler16k)> = None;
    let (mut interleaved, mut mono, mut resampled) = (Vec::<f32>::new(), Vec::new(), Vec::new());
    let mut written = 0u64;
    let mut write = |samples: &[f32]| -> Result<()> {
        sink(&samples.iter().map(|&s| to_i16(s)).collect::<Vec<_>>())?;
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
    if written == 0 {
        return Err(Error::Audio(format!("{}: no audio in file", src.display())));
    }
    Ok(written)
}

/// True when `path` holds a sealed recording, whatever its name.
pub(crate) fn is_sealed_audio(path: &Path) -> bool {
    let mut head = [0u8; 8];
    File::open(path)
        .and_then(|mut file| file.read_exact(&mut head))
        .is_ok_and(|()| head == *framed::MAGIC)
}

fn plain_reader(path: &Path) -> Result<hound::WavReader<std::io::BufReader<File>>> {
    let reader = hound::WavReader::open(path).at(path)?;
    if reader.spec() != WAV_SPEC {
        return Err(Error::Audio(format!(
            "{}: expected 16 kHz mono 16-bit WAV",
            path.display()
        )));
    }
    Ok(reader)
}

/// Number of samples in a 16 kHz mono recording, plain or sealed, refusing any
/// other layout.
pub fn wav_len(path: &Path) -> Result<u64> {
    if is_sealed_audio(path) {
        return Ok(FrameReader::open(path)?.samples());
    }
    Ok(u64::from(plain_reader(path)?.duration()))
}

/// Reads `[start, end)` in samples, clipped to the recording.
pub fn read_samples(path: &Path, start: u64, end: u64) -> Result<Vec<i16>> {
    if is_sealed_audio(path) {
        return FrameReader::open(path)?.read(start, end, path);
    }
    let mut reader = plain_reader(path)?;
    let total = u64::from(reader.duration());
    let start = start.min(total);
    let end = end.clamp(start, total);
    reader.seek(start as u32).at(path)?;
    reader
        .samples::<i16>()
        .take((end - start) as usize)
        .collect::<std::result::Result<_, _>>()
        .at(path)
}

/// Hands the whole recording to `sink` a minute at a time.
pub(crate) fn copy_samples(path: &Path, sink: &mut dyn FnMut(&[i16]) -> Result<()>) -> Result<()> {
    const BLOCK: u64 = SAMPLE_RATE as u64 * 60;
    let total = wav_len(path)?;
    for start in (0..total).step_by(BLOCK as usize) {
        sink(&read_samples(path, start, start + BLOCK)?)?;
    }
    Ok(())
}

/// The header a WAV file of `samples` samples starts with.
pub(crate) fn wav_header(samples: u64) -> Result<Vec<u8>> {
    let mut bytes = wav_bytes(&[])?;
    let end = bytes.len();
    let data = u32::try_from(samples * 2)
        .ok()
        .filter(|&n| n <= u32::MAX - end as u32)
        .ok_or_else(|| Error::Audio("the recording is too long for a WAV file".into()))?;
    bytes[4..8].copy_from_slice(&(data + end as u32 - 8).to_le_bytes());
    bytes[end - 4..].copy_from_slice(&data.to_le_bytes());
    Ok(bytes)
}

/// The SHA-256 of the recording as a WAV file, so it is the same before and
/// after sealing. `None` when `stop` turned true part way through.
pub(crate) fn audio_sha256(path: &Path, stop: &dyn Fn() -> bool) -> Result<Option<String>> {
    if !is_sealed_audio(path) {
        return crate::fsutil::sha256_file_unless(path, stop);
    }
    let mut reader = FrameReader::open(path)?;
    let total = reader.samples();
    let mut hash = Sha256::new();
    hash.update(wav_header(total)?);
    for start in (0..total).step_by(SAMPLE_RATE as usize) {
        if stop() {
            return Ok(None);
        }
        for sample in reader.read(start, start + u64::from(SAMPLE_RATE), path)? {
            hash.update(sample.to_le_bytes());
        }
    }
    Ok(Some(hex(&hash.finalize())))
}

/// Writes a plain WAV copy of a recording, for a person who asked for one.
pub fn export_wav(src: &Path, dst: &Path) -> Result<()> {
    let mut writer = hound::WavWriter::create(dst, WAV_SPEC).at(dst)?;
    copy_samples(src, &mut |samples| {
        for &sample in samples {
            writer.write_sample(sample).at(dst)?;
        }
        Ok(())
    })?;
    writer.finalize().at(dst)?;
    let modified = fs::metadata(src).and_then(|m| m.modified()).at(src)?;
    File::options()
        .write(true)
        .open(dst)
        .and_then(|f| f.set_modified(modified))
        .at(dst)
}

/// A WAV file held in memory, for the programs that take one.
pub fn wav_bytes(samples: &[i16]) -> Result<Vec<u8>> {
    let mut bytes = Cursor::new(Vec::with_capacity(44 + samples.len() * 2));
    let memory = Path::new("memory");
    let mut writer = hound::WavWriter::new(&mut bytes, WAV_SPEC).at(memory)?;
    for &sample in samples {
        writer.write_sample(sample).at(memory)?;
    }
    writer.finalize().at(memory)?;
    Ok(bytes.into_inner())
}

pub fn write_wav(path: &Path, samples: &[i16]) -> Result<()> {
    let mut writer = hound::WavWriter::create(path, WAV_SPEC).at(path)?;
    for &sample in samples {
        writer.write_sample(sample).at(path)?;
    }
    writer.finalize().at(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fsutil::sha256_file_unless;
    #[cfg(windows)]
    use crate::recording::{SEALED_AUDIO_FILE, new_audio_path};

    fn tone(samples: usize, amp: i16) -> Vec<i16> {
        (0..samples)
            .map(|i| if i % 20 < 10 { amp } else { -amp })
            .collect()
    }

    /// Intent: streaming combine joins plain clips with 500 ms silence gaps,
    /// returns clip-break metadata, and never modifies the original files.
    #[test]
    fn join_existing_recordings_streams_with_gaps_and_preserves_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let src_a = tmp.path().join("a.wav");
        let src_b = tmp.path().join("b.wav");
        write_wav(&src_a, &tone(16_000, 3_000)).unwrap();
        write_wav(&src_b, &tone(8_000, 5_000)).unwrap();

        let hash_a_before = sha256_file_unless(&src_a, &|| false).unwrap();
        let hash_b_before = sha256_file_unless(&src_b, &|| false).unwrap();

        let dst = tmp.path().join("combined.wav");
        let entries = join_existing_recordings(
            &[
                (src_a.clone(), "Part 1".into()),
                (src_b.clone(), "   ".into()),
            ],
            &dst,
        )
        .unwrap();

        let gap = ms_to_samples(VOICE_NOTE_GAP_MS);
        assert_eq!(wav_len(&dst).unwrap(), 16_000 + gap + 8_000);
        let silence = read_samples(&dst, 16_000, 16_000 + gap).unwrap();
        assert!(silence.iter().all(|&s| s == 0));

        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].file_name, "Part 1");
        assert_eq!(entries[0].start_ms, 0);
        assert_eq!(entries[0].duration_ms, 1_000);
        assert_eq!(entries[1].file_name, "Recording");
        assert_eq!(entries[1].start_ms, 1_000 + VOICE_NOTE_GAP_MS);
        assert_eq!(entries[1].duration_ms, 500);

        assert_eq!(
            sha256_file_unless(&src_a, &|| false).unwrap(),
            hash_a_before
        );
        assert_eq!(
            sha256_file_unless(&src_b, &|| false).unwrap(),
            hash_b_before
        );
    }

    /// Intent: streaming combine handles sealed recordings and writes a sealed output
    /// while preserving original sealed audio untouched.
    #[cfg(windows)]
    #[test]
    fn join_existing_recordings_streams_sealed_audio_with_gaps() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        assert_eq!(vault::open(&root).unwrap(), vault::Status::Ready);

        let src_a = root.join("a.wav");
        write_wav(&src_a, &tone(16_000, 3_000)).unwrap();
        let jobs = root.join("jobs");
        fs::create_dir_all(&jobs).unwrap();
        let src_b_dir = jobs.join("job-b");
        fs::create_dir(&src_b_dir).unwrap();
        vault::protect_job(&src_b_dir).unwrap();
        let src_b_raw = root.join("b-raw.wav");
        let src_b = src_b_dir.join(SEALED_AUDIO_FILE);
        write_wav(&src_b_raw, &tone(8_000, 5_000)).unwrap();
        import_audio(&src_b_raw, &src_b).unwrap();

        let hash_b_before = sha256_file_unless(&src_b, &|| false).unwrap();

        let out_dir = jobs.join("out");
        fs::create_dir(&out_dir).unwrap();
        vault::protect_job(&out_dir).unwrap();
        let dst = new_audio_path(&out_dir);

        let entries = join_existing_recordings(
            &[(src_a, "Part 1".into()), (src_b.clone(), "Part 2".into())],
            &dst,
        )
        .unwrap();

        let gap = ms_to_samples(VOICE_NOTE_GAP_MS);
        assert!(is_sealed_audio(&dst));
        assert_eq!(wav_len(&dst).unwrap(), 16_000 + gap + 8_000);
        assert!(
            read_samples(&dst, 16_000, 16_000 + gap)
                .unwrap()
                .iter()
                .all(|&s| s == 0)
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(
            sha256_file_unless(&src_b, &|| false).unwrap(),
            hash_b_before
        );
    }

    /// Intent: invalid combine inputs fail explicitly without leaving a partial output file.
    #[test]
    fn join_existing_recordings_refuses_invalid_inputs_without_partial_output() {
        let tmp = tempfile::tempdir().unwrap();
        let good = tmp.path().join("good.wav");
        let empty = tmp.path().join("empty.wav");
        let missing = tmp.path().join("missing.wav");
        write_wav(&good, &tone(4_000, 2_000)).unwrap();
        write_wav(&empty, &[]).unwrap();
        let dst = tmp.path().join("combined.wav");

        assert!(join_existing_recordings(&[], &dst).is_err());
        assert!(join_existing_recordings(&[(good.clone(), "One".into())], &dst).is_err());
        assert!(
            join_existing_recordings(
                &[(good.clone(), "One".into()), (missing, "Missing".into())],
                &dst
            )
            .is_err()
        );
        assert!(
            join_existing_recordings(&[(good, "One".into()), (empty, "Empty".into())], &dst)
                .is_err()
        );
        assert!(!dst.exists());
    }
}
