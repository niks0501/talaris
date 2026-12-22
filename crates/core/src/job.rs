//! Turns a job's recording into its raw transcript, one checkpointed chunk at a time.

use std::fs;
use std::path::Path;

use crate::audio::{ms_to_samples, read_samples, samples_to_ms, wav_len, write_wav};
use crate::engine::{Control, Segment, Stop, TranscriptionEngine};
use crate::error::{Error, IoContext, Result};
use crate::fsutil::{FileLock, read_json, sha256_file, write_json};
use crate::manifest::{Manifest, Transcription, plan_chunks};
use crate::recording::{AUDIO_FILE, RecordingState, RecordingStatus, STATE_FILE};
use crate::transcript::{RAW_FILE, Transcript, merge_chunks};

const CHUNK_DIR: &str = "chunks";

#[derive(Debug)]
pub enum Outcome {
    Completed(Transcript),
    Paused,
    Cancelled,
}

/// Transcribes, or resumes transcribing, the job. `progress` receives the number
/// of finished chunks and the total. The job needs a manifest and `audio.wav`.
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
    let audio = job_dir.join(AUDIO_FILE);
    let total = wav_len(&audio)?;
    let audio_sha256 = sha256_file(&audio)?;
    let mut manifest = Manifest::load(job_dir)?;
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
    // Chunks made with another model or language are not mixed with new ones.
    let resumable = manifest
        .transcription
        .take()
        .filter(|t| t.model == engine.model() && t.language == engine.language());
    let mut transcription = resumable.unwrap_or_else(|| Transcription {
        audio_sha256,
        model: engine.model(),
        language: engine.language(),
        chunks: plan_chunks(samples_to_ms(total)),
    });
    manifest.transcription = Some(transcription.clone());
    manifest.save(job_dir)?;

    let count = transcription.chunks.len();
    for index in 0..count {
        let result_path = chunk_dir.join(format!("chunk-{index:04}.json"));
        let chunk = transcription.chunks[index];
        if chunk.done && result_path.exists() {
            progress(index + 1, count);
            continue;
        }
        if let Some(stop) = control.stop_requested() {
            return stopped(job_dir, stop);
        }
        let wav = chunk_dir.join("chunk.wav");
        // The last chunk takes the samples a whole number of milliseconds would cut off.
        let end = if index + 1 == count {
            total
        } else {
            ms_to_samples(chunk.end_ms)
        };
        write_wav(
            &wav,
            &read_samples(&audio, ms_to_samples(chunk.start_ms), end)?,
        )?;
        let Some(segments) = engine.transcribe(&wav, control)? else {
            let stop = control.stop_requested().unwrap_or(Stop::Pause);
            return stopped(job_dir, stop);
        };
        write_json(&result_path, &segments)?;
        transcription.chunks[index].done = true;
        // Reloaded so that codes set while a chunk ran are not overwritten.
        manifest = Manifest::load(job_dir)?;
        manifest.transcription = Some(transcription.clone());
        manifest.save(job_dir)?;
        progress(index + 1, count);
    }

    let mut results = Vec::with_capacity(count);
    for (index, chunk) in transcription.chunks.iter().enumerate() {
        let path = chunk_dir.join(format!("chunk-{index:04}.json"));
        results.push((*chunk, read_json::<Vec<Segment>>(&path)?));
    }
    let transcript = merge_chunks(&results);
    write_json(&raw, &transcript)?;
    // Only copies of the audio and the recognizer's scratch files are in here.
    fs::remove_dir_all(&chunk_dir).at(&chunk_dir)?;
    Ok(Outcome::Completed(transcript))
}

fn stopped(job_dir: &Path, stop: Stop) -> Result<Outcome> {
    let chunk_dir = job_dir.join(CHUNK_DIR);
    match stop {
        Stop::Pause => {
            let wav = chunk_dir.join("chunk.wav");
            if wav.exists() {
                fs::remove_file(&wav).at(&wav)?;
            }
            Ok(Outcome::Paused)
        }
        Stop::Cancel => {
            fs::remove_dir_all(&chunk_dir).at(&chunk_dir)?;
            let mut manifest = Manifest::load(job_dir)?;
            manifest.transcription = None;
            manifest.save(job_dir)?;
            Ok(Outcome::Cancelled)
        }
    }
}
