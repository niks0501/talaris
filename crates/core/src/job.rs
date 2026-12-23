//! Turns a job's recording into its raw transcript, one checkpointed chunk at a time.

use std::fs;
use std::path::Path;

use crate::audio::{ms_to_samples, read_samples, samples_to_ms, wav_len, write_wav};
use crate::engine::{Control, Segment, Stop, TranscriptionEngine};
use crate::error::{Error, IoContext, Result};
use crate::fsutil::{FileLock, read_json, sha256_file_unless, write_json};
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
    let stop_asked = || control.stop_requested().is_some();
    let Some(audio_sha256) = sha256_file_unless(&audio, &stop_asked)? else {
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
    // Chunks made with another model or language are not mixed with new ones.
    // A resumed job keeps the prompt recorded when it first started.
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
        Manifest::update(job_dir, |m| m.transcription = Some(transcription.clone()))?;
        progress(index + 1, count);
    }

    let mut results = Vec::with_capacity(count);
    for (index, chunk) in transcription.chunks.iter().enumerate() {
        let path = chunk_dir.join(result_name(index));
        results.push((*chunk, read_json::<Vec<Segment>>(&path)?));
    }
    let transcript = merge_chunks(&results);
    // A stop asked for during the last chunk still counts.
    if let Some(stop) = control.stop_requested() {
        return stopped(job_dir, stop);
    }
    write_json(&raw, &transcript)?;
    clear_scratch(&chunk_dir, count)?;
    Ok(Outcome::Completed(transcript))
}

fn result_name(index: usize) -> String {
    format!("chunk-{index:04}.json")
}

/// Removes the copy of the audio, the recognizer's files and the results of the
/// `chunks` planned. Anything else in the folder is left there.
fn clear_scratch(chunk_dir: &Path, chunks: usize) -> Result<()> {
    let working = ["chunk.wav", "whisper.json", "whisper.log"].map(String::from);
    for name in working.into_iter().chain((0..chunks).map(result_name)) {
        let path = chunk_dir.join(name);
        if path.is_file() {
            fs::remove_file(&path).at(&path)?;
        }
    }
    // Fails, as intended, while something that is not ours remains.
    let _ = fs::remove_dir(chunk_dir);
    Ok(())
}

fn stopped(job_dir: &Path, stop: Stop) -> Result<Outcome> {
    let chunk_dir = job_dir.join(CHUNK_DIR);
    // Nothing in that folder is ours until a transcription has been recorded.
    let recorded = Manifest::load(job_dir)?.transcription;
    match stop {
        Stop::Pause => {
            let wav = chunk_dir.join("chunk.wav");
            if recorded.is_some() && wav.exists() {
                fs::remove_file(&wav).at(&wav)?;
            }
            Ok(Outcome::Paused)
        }
        Stop::Cancel => {
            if let Some(transcription) = recorded {
                clear_scratch(&chunk_dir, transcription.chunks.len())?;
                // A finished transcription is not undone by a late cancel.
                if !job_dir.join(RAW_FILE).exists() {
                    Manifest::update(job_dir, |m| m.transcription = None)?;
                }
            }
            Ok(Outcome::Cancelled)
        }
    }
}
