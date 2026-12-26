//! The recognizer process, played by a small stand-in program built for the test.
#![cfg(windows)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use talaris_core::engine::{Control, Mode, TranscriptionEngine, WhisperCli};

/// Cannot read the sound from its input, only from a path. It notes every
/// source it is started with beside itself.
const PATH_ONLY: &str = r#"
use std::io::Write;
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let source = &args[args.iter().position(|a| a == "-f").unwrap() + 1];
    let notes = std::env::current_exe().unwrap().with_file_name("sources.txt");
    let mut notes = std::fs::File::options().create(true).append(true).open(notes).unwrap();
    writeln!(notes, "{source}").unwrap();
    if source == "-" {
        std::process::exit(1);
    }
    std::fs::write("whisper.json", "{\"transcription\":[]}").unwrap();
}
"#;

fn stand_in(dir: &Path, source: &str) -> PathBuf {
    let code = dir.join("stand_in.rs");
    let exe = dir.join("stand_in.exe");
    fs::write(&code, source).unwrap();
    let built = Command::new("rustc")
        .args(["--edition", "2024", "-o"])
        .arg(&exe)
        .arg(&code)
        .status()
        .unwrap();
    assert!(built.success());
    exe
}

/// Intent: an engine that needs a file is refused, so none of the recording is
/// ever written for a force-close to leave behind.
#[test]
fn an_engine_that_cannot_read_its_input_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let model = dir.path().join("model.bin");
    fs::write(&model, b"model").unwrap();
    let engine = WhisperCli::new(&stand_in(dir.path(), PATH_ONLY), &model, "auto").unwrap();

    let refused = engine.transcribe(b"RIFF", &Control::new(Mode::Fast));

    assert!(refused.is_err());
    let sources = fs::read_to_string(dir.path().join("sources.txt")).unwrap();
    assert_eq!(sources.lines().collect::<Vec<_>>(), ["-"]);
}
