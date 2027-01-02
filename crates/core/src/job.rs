//! Turns a job's recording into its raw transcript, one checkpointed chunk at a time.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use crate::audio::{audio_sha256, ms_to_samples, read_samples, samples_to_ms, wav_bytes, wav_len};
use crate::engine::{Control, Segment, Stop, TranscriptionEngine};
use crate::error::{Error, IoContext, Result};
use crate::fsutil::{FileLock, read_json, write_json};
use crate::manifest::{Manifest, Transcription, plan_chunks};
use crate::recording::{RecordingState, RecordingStatus, STATE_FILE, audio_path};
use crate::transcript::{RAW_FILE, Transcript, merge_chunks};

const CHUNK_DIR: &str = "chunks";

#[derive(Debug)]
pub enum Outcome {
    Completed(Transcript),
    Paused,
    Cancelled,
}

/// Transcribes, or resumes transcribing, the job. `progress` receives the number
/// of finished chunks and the total. The job needs a manifest and a recording.
pub fn transcribe_job(
    job_dir: &Path,
    engine: &dyn TranscriptionEngine,
    control: &Control,
    mut progress: impl FnMut(usize, usize),
) -> Result<Outcome> {
    let _lock = FileLock::try_acquire(&job_dir.join("job.lock"))?
        .ok_or_else(|| Error::Invalid("this job is already being transcribed".into()))?;
    let state_path = job_dir.join(STATE_FILE);
    if state_path.exists()
        && read_json::<RecordingState>(&state_path)?.status == RecordingStatus::Recording
    {
        return Err(Error::Invalid(
            "the recording is not finished; recover it first".into(),
        ));
    }
    let audio = audio_path(job_dir);
    let total = wav_len(&audio)?;
    let stop_asked = || control.stop_requested().is_some();
    let Some(audio_sha256) = audio_sha256(&audio, &stop_asked)? else {
        return stopped(job_dir, control.stop_requested().unwrap_or(Stop::Pause));
    };
    let manifest = Manifest::load(job_dir)?;
    if let Some(earlier) = &manifest.transcription
        && earlier.audio_sha256 != audio_sha256
    {
        return Err(Error::Invalid(
            "the audio changed since this job started; make a new job for it".into(),
        ));
    }
    let raw = job_dir.join(RAW_FILE);
    if raw.exists() {
        return read_json(&raw).map(Outcome::Completed);
    }

    let chunk_dir = job_dir.join(CHUNK_DIR);
    fs::create_dir_all(&chunk_dir).at(&chunk_dir)?;
    let resumable = manifest
        .transcription
        .filter(|t| t.model == engine.model() && t.language == engine.language());
    let mut transcription = resumable.unwrap_or_else(|| Transcription {
        audio_sha256,
        model: engine.model(),
        language: engine.language(),
        prompt: engine.prompt().map(str::to_string),
        chunks: plan_chunks(samples_to_ms(total)),
    });
    Manifest::update(job_dir, |m| m.transcription = Some(transcription.clone()))?;

    let count = transcription.chunks.len();
    for index in 0..count {
        if let Some(stop) = control.stop_requested() {
            return stopped(job_dir, stop);
        }
        let result_path = chunk_dir.join(result_name(index));
        let chunk = transcription.chunks[index];
        if chunk.done && result_path.exists() {
            progress(index + 1, count);
            continue;
        }
        let end = if index + 1 == count {
            total
        } else {
            ms_to_samples(chunk.end_ms)
        };
        let wav = wav_bytes(&read_samples(&audio, ms_to_samples(chunk.start_ms), end)?)?;
        let Some(segments) = engine.transcribe(&wav, control)? else {
            let stop = control.stop_requested().unwrap_or(Stop::Pause);
            return stopped(job_dir, stop);
        };
        write_json(&result_path, &segments)?;
        transcription.chunks[index].done = true;
        Manifest::update(job_dir, |m| m.transcription = Some(transcription.clone()))?;
        progress(index + 1, count);
    }

    let mut results = Vec::with_capacity(count);
    for (index, chunk) in transcription.chunks.iter().enumerate() {
        let path = chunk_dir.join(result_name(index));
        results.push((*chunk, read_json::<Vec<Segment>>(&path)?));
    }
    let transcript = merge_chunks(&results);
    if let Some(stop) = control.stop_requested() {
        return stopped(job_dir, stop);
    }
    write_json(&raw, &transcript)?;
    clear_scratch(&chunk_dir, count)?;
    Ok(Outcome::Completed(transcript))
}

/// The finished passages of a job still being transcribed, to read while the rest
/// is turned into text, and how far into the sound they reach. Nothing is
/// written. `None` before the first passage and once the whole transcript is saved.
pub fn partial_transcript(job_dir: &Path) -> Result<Option<(Transcript, u64)>> {
    let Some(transcription) = Manifest::load(job_dir)?.transcription else {
        return Ok(None);
    };
    let chunk_dir = job_dir.join(CHUNK_DIR);
    let mut results = Vec::new();
    for (index, chunk) in transcription.chunks.iter().enumerate() {
        if !chunk.done {
            break;
        }
        match read_json::<Vec<Segment>>(&chunk_dir.join(result_name(index))) {
            Ok(segments) => results.push((*chunk, segments)),
            // WHY: The whole transcript is saved before the passage files are removed.
            Err(Error::Io { source, .. }) if source.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(e),
        }
    }
    if job_dir.join(RAW_FILE).exists() {
        return Ok(None);
    }
    let up_to_ms = results.last().map(|(chunk, _)| chunk.end_ms);
    Ok(up_to_ms.map(|up_to_ms| (merge_chunks(&results), up_to_ms)))
}

fn result_name(index: usize) -> String {
    format!("chunk-{index:04}.json")
}

/// Removes the results of the `chunks` planned, and the copy of the audio and
/// recognizer files an earlier version left. Anything else is left there.
fn clear_scratch(chunk_dir: &Path, chunks: usize) -> Result<()> {
    let working = ["chunk.wav", "whisper.json", "whisper.log"].map(String::from);
    for name in working.into_iter().chain((0..chunks).map(result_name)) {
        let path = chunk_dir.join(name);
        if path.is_file() {
            fs::remove_file(&path).at(&path)?;
        }
    }
    let _ = fs::remove_dir(chunk_dir);
    Ok(())
}

fn stopped(job_dir: &Path, stop: Stop) -> Result<Outcome> {
    let chunk_dir = job_dir.join(CHUNK_DIR);
    let recorded = Manifest::load(job_dir)?.transcription;
    match stop {
        Stop::Pause => Ok(Outcome::Paused),
        Stop::Cancel => {
            if let Some(transcription) = recorded {
                clear_scratch(&chunk_dir, transcription.chunks.len())?;
                if !job_dir.join(RAW_FILE).exists() {
                    Manifest::update(job_dir, |m| m.transcription = None)?;
                }
            }
            Ok(Outcome::Cancelled)
        }
    }
}
