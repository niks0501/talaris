use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use super::{Diarizer, SherpaOnnxDiarizer};
use crate::audio::import_audio;
use crate::manifest::Manifest;
use crate::recording::new_audio_path;
use crate::vault;

// The worker reports what it actually received, before either refusing the
// stream or waiting with the pipe open and the writer blocked.
const WORKER: &str = r#"
use std::{env, fs, io::{Read, Write}, path::Path};
fn main() {
    let input = env::args_os().next_back().unwrap();
    let exe = env::current_exe().unwrap();
    let mut attempts = fs::File::options().create(true).append(true)
        .open(exe.with_file_name("attempts")).unwrap();
    writeln!(attempts, "{}", input.to_string_lossy()).unwrap();
    let mut reader = fs::File::open(Path::new(&input)).unwrap();
    let mut header = [0; 12];
    reader.read_exact(&mut header).unwrap();
    assert_eq!(&header[..4], b"RIFF");
    assert_eq!(&header[8..], b"WAVE");
    fs::write(exe.with_file_name("reading"), []).unwrap();
    if exe.with_file_name("wait").exists() {
        std::thread::park();
    }
    std::process::exit(7);
}
"#;

fn files(dir: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            paths.extend(files(&path));
        } else {
            paths.push(path);
        }
    }
    paths.sort();
    paths
}

/// Intent from the sealed-speaker fix: refusal and forced termination cannot
/// leave a named plain recording or cause a retry with one.
#[test]
fn sealed_speaker_input_stays_on_the_pipe_when_refused_or_stopped() {
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path();
    let source = bin.join("worker.rs");
    let exe = bin.join("worker.exe");
    fs::write(&source, WORKER).unwrap();
    assert!(
        Command::new("rustc")
            .arg(&source)
            .arg("-o")
            .arg(&exe)
            .status()
            .unwrap()
            .success()
    );
    let segmentation = bin.join("segmentation.onnx");
    let embedding = bin.join("embedding.onnx");
    fs::write(&segmentation, []).unwrap();
    fs::write(&embedding, []).unwrap();
    let worker = SherpaOnnxDiarizer::new(exe, segmentation, embedding);
    let root = bin.join("app");
    assert_eq!(vault::open(&root).unwrap(), vault::Status::Ready);
    let job = root.join("jobs").join("one");
    fs::create_dir_all(&job).unwrap();
    Manifest::create(&job, "one").unwrap();
    let audio = new_audio_path(&job);
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/jfk.wav");
    import_audio(&fixture, &audio).unwrap();
    assert!(crate::audio::is_sealed_audio(&audio));
    let before = files(&root);
    let reading = bin.join("reading");
    let attempts = bin.join("attempts");
    for stop in [false, true] {
        if stop {
            fs::write(bin.join("wait"), []).unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        let error = worker
            .diarize(&audio, &|| {
                if stop && reading.exists() {
                    assert_eq!(files(&root), before);
                    return true;
                }
                assert!(Instant::now() < deadline, "worker did not read sound");
                false
            })
            .unwrap_err();
        let reason = if stop { "was stopped" } else { "exit code 7" };
        assert!(error.to_string().contains(reason), "{error}");
        assert!(reading.exists());
        let sources = fs::read_to_string(&attempts).unwrap();
        assert_eq!(sources.lines().count(), 1);
        assert!(sources.trim().starts_with(r"\\.\pipe\"));
        assert!(fs::File::open(sources.trim()).is_err());
        assert_eq!(files(&root), before);
        fs::remove_file(&attempts).unwrap();
        fs::remove_file(&reading).unwrap();
    }
}
