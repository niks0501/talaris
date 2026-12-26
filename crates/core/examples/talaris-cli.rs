//! A command line over the core, for trying it on real devices and models
//! before the desktop app exists.

use std::error::Error;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use talaris_core::audio::{import_audio, read_samples, samples_to_ms, wav_len};
use talaris_core::engine::{Control, Mode, Stop, WhisperCli};
use talaris_core::export::{self, ExportFormat};
use talaris_core::job::{Outcome, transcribe_job};
use talaris_core::manifest::Manifest;
use talaris_core::marks::{append_mark, load_marks};
use talaris_core::recording::{MicRecorder, RecordingSession, audio_path, recover_unfinished};
use talaris_core::transcript::Review;
use talaris_core::{models, playback, scratch, vault};

const USAGE: &str = "talaris-cli <command>
  record <job> <seconds>                 record the microphone
  feed <job> <wav>                       record a 16 kHz mono WAV in real time
  recover <jobs-root>                    repair unfinished recordings
  mark <job> <ms> | marks <job>          add or list bookmarks
  import <audio> <out.wav>               decode to 16 kHz mono WAV
  play <wav> <mark-ms>                   replay around a mark
  boundary <job> <turn>                  replay the speaker change after a turn
  model <file> <models-dir>              verify and install a model
  init <job> <interview-id>              create the job's manifest
  transcribe <job> <whisper-cli> <model> quiet|fast [pause|cancel <seconds>]
  code <job> <label> <code>              set a participant code
  speaker <job> <first> <last> <label>   label words
  move <job> <turn> next|previous <n>    move words across a turn
  turns <job>                            list the reviewed turns
  highlight <job> <first> <last>         play the words, then add them checked
  quote <job> <highlight>                print a coded quote
  export <job> docx|md|txt|json|srt|vtt <out>
  highlights <job> <out.md>

A job inside a folder named `jobs` is encrypted as the app's are, with the
keys kept beside that folder.";

type CliResult = Result<(), Box<dyn Error>>;

fn main() -> CliResult {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    for arg in &args {
        open_vault_over(Path::new(arg))?;
    }
    match args.as_slice() {
        ["record", job, seconds] => record(Path::new(job), seconds.parse()?),
        ["feed", job, wav] => feed(Path::new(job), Path::new(wav)),
        ["recover", root] => {
            for found in recover_unfinished(Path::new(root))? {
                match found.duration_ms {
                    Ok(ms) => println!("recovered {} ({ms} ms)", found.dir.display()),
                    Err(e) => println!("could not recover {}: {e}", found.dir.display()),
                }
            }
            Ok(())
        }
        ["mark", job, ms] => {
            println!("{:?}", append_mark(Path::new(job), ms.parse()?)?);
            Ok(())
        }
        ["marks", job] => {
            for mark in load_marks(Path::new(job))? {
                println!("{} ms", mark.offset_ms);
            }
            Ok(())
        }
        ["import", src, dst] => {
            let samples = import_audio(Path::new(src), Path::new(dst))?;
            println!(
                "{src}: {samples} samples, {} ms at 16 kHz mono",
                samples_to_ms(samples)
            );
            Ok(())
        }
        ["play", wav, mark] => {
            let wav = Path::new(wav);
            let window = playback::mark_window(mark.parse()?, samples_to_ms(wav_len(wav)?));
            let started = Instant::now();
            playback::play(wav, window)?.wait();
            println!(
                "played {}..{} ms in {} ms",
                window.start_ms,
                window.end_ms,
                started.elapsed().as_millis()
            );
            Ok(())
        }
        ["boundary", job, turn] => {
            let job = Path::new(job);
            let wav = audio_path(job);
            let at = Review::load(job)?
                .boundary_ms(turn.parse()?)
                .ok_or("no speaker change follows that turn")?;
            let window = playback::boundary_window(at, samples_to_ms(wav_len(&wav)?));
            let started = Instant::now();
            playback::play(&wav, window)?.wait();
            println!(
                "played {}..{} ms around {at} ms in {} ms",
                window.start_ms,
                window.end_ms,
                started.elapsed().as_millis()
            );
            Ok(())
        }
        ["model", file, dir] => {
            let model = models::import_model(Path::new(file), Path::new(dir))?;
            println!("installed {} as {}", model.name, model.file);
            Ok(())
        }
        ["init", job, id] => {
            std::fs::create_dir_all(job)?;
            Manifest::create(Path::new(job), id)?;
            Ok(())
        }
        ["transcribe", job, exe, model, mode, rest @ ..] => {
            transcribe(Path::new(job), exe, model, mode, rest)
        }
        ["code", job, label, code] => {
            Manifest::update(Path::new(job), |manifest| {
                manifest
                    .participant_codes
                    .insert((*label).into(), (*code).into());
            })?;
            Ok(())
        }
        ["speaker", job, first, last, label] => edit(job, |review| {
            review.assign_speaker(first.parse()?, last.parse()?, Some(label))?;
            Ok(())
        }),
        ["move", job, turn, direction, count] => edit(job, |review| {
            match *direction {
                "next" => review.move_to_next(turn.parse()?, count.parse()?)?,
                "previous" => review.move_to_previous(turn.parse()?, count.parse()?)?,
                _ => return Err(USAGE.into()),
            }
            Ok(())
        }),
        ["highlight", job, first, last] => {
            let wav = audio_path(Path::new(job));
            edit(job, |review| {
                let (first, last) = (first.parse()?, last.parse()?);
                let total_ms = samples_to_ms(wav_len(&wav)?);
                let window = review.passage_window(first, last, total_ms)?;
                playback::play(&wav, window)?.wait();
                review.mark_heard(first, last)?;
                let index = review.add_highlight(first, last)?;
                review.set_checked(index, true)?;
                println!("highlight {index}");
                Ok(())
            })
        }
        ["turns", job] => {
            let review = Review::load(Path::new(job))?;
            for (index, turn) in review.turns().iter().enumerate() {
                println!(
                    "{index} words {}..{} {:?} {}",
                    turn.first,
                    turn.first + turn.words.len() - 1,
                    turn.speaker,
                    turn.text()
                );
            }
            Ok(())
        }
        ["quote", job, index] => {
            let job = Path::new(job);
            let quote =
                export::coded_quote(&Review::load(job)?, &Manifest::load(job)?, index.parse()?)?;
            println!("{quote}");
            Ok(())
        }
        ["export", job, format, out] => {
            let format = ExportFormat::ALL
                .into_iter()
                .find(|f| f.extension() == *format)
                .ok_or(USAGE)?;
            Ok(export::save(Path::new(job), format, Path::new(out), &[])?)
        }
        ["highlights", job, out] => Ok(export::save_highlights(
            Path::new(job),
            Path::new(out),
            &[],
        )?),
        _ => Err(USAGE.into()),
    }
}

/// Opens the vault of the app folder `path` sits in, when it is under `jobs`.
fn open_vault_over(path: &Path) -> CliResult {
    let path = std::path::absolute(path)?;
    let jobs = path
        .ancestors()
        .find(|p| p.file_name().is_some_and(|n| n == "jobs"));
    if let Some(root) = jobs.and_then(Path::parent) {
        if vault::open(root)? == vault::Status::Locked {
            return Err(talaris_core::Error::Locked.into());
        }
        scratch::set_root(root.join("tmp"));
    }
    Ok(())
}

fn edit(job: &str, change: impl FnOnce(&mut Review) -> CliResult) -> CliResult {
    let job = Path::new(job);
    let mut review = Review::load(job)?;
    change(&mut review)?;
    Ok(review.save(job)?)
}

fn record(job: &Path, seconds: u64) -> CliResult {
    let recorder = MicRecorder::start(job)?;
    println!(
        "recording {} at {} Hz, {} channel(s)",
        recorder.device_name, recorder.input_rate, recorder.input_channels
    );
    for _ in 0..seconds * 10 {
        thread::sleep(Duration::from_millis(100));
        if let Some(problem) = recorder.problem() {
            println!("problem: {problem}");
            break;
        }
    }
    let state = recorder.stop()?;
    let audio = audio_path(job);
    let peak = read_samples(&audio, 0, wav_len(&audio)?)?
        .iter()
        .map(|s| s.unsigned_abs())
        .max()
        .unwrap_or(0);
    println!(
        "{:?}: {} ms, peak level {peak} of 32767",
        state.status, state.duration_ms
    );
    Ok(())
}

fn feed(job: &Path, wav: &Path) -> CliResult {
    let samples = read_samples(wav, 0, wav_len(wav)?)?;
    let mut session = RecordingSession::create(job, 16_000)?;
    let started = Instant::now();
    for (index, block) in samples.chunks(1600).enumerate() {
        let block: Vec<f32> = block.iter().map(|&s| f32::from(s) / 32768.0).collect();
        session.feed(&block)?;
        let due = Duration::from_millis(100 * (index as u64 + 1));
        thread::sleep(due.saturating_sub(started.elapsed()));
        if index % 10 == 9 {
            println!("fed {} ms", session.duration_ms());
        }
    }
    let state = session.finish()?;
    println!("{:?}: {} ms", state.status, state.duration_ms);
    Ok(())
}

fn transcribe(job: &Path, exe: &str, model: &str, mode: &str, rest: &[&str]) -> CliResult {
    let mode = match mode {
        "quiet" => Mode::Quiet,
        "fast" => Mode::Fast,
        _ => return Err(USAGE.into()),
    };
    let engine = WhisperCli::new(Path::new(exe), Path::new(model), "auto")?;
    let control = std::sync::Arc::new(Control::new(mode));
    if let [kind, seconds] = rest {
        let stop = match *kind {
            "pause" => Stop::Pause,
            "cancel" => Stop::Cancel,
            _ => return Err(USAGE.into()),
        };
        let after = Duration::from_secs(seconds.parse()?);
        let control = control.clone();
        thread::spawn(move || {
            thread::sleep(after);
            println!("requesting {stop:?}");
            control.request(stop);
        });
    }
    let started = Instant::now();
    let outcome = transcribe_job(job, &engine, &control, |done, total| {
        println!(
            "chunk {done} of {total} done at {} s",
            started.elapsed().as_secs()
        );
    })?;
    let seconds = started.elapsed().as_secs_f32();
    match outcome {
        Outcome::Completed(transcript) => {
            println!(
                "completed: {} words in {seconds:.1} s",
                transcript.words.len()
            );
        }
        Outcome::Paused => println!("paused after {seconds:.1} s"),
        Outcome::Cancelled => println!("cancelled after {seconds:.1} s"),
    }
    Ok(())
}
