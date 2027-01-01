//! What a person reads when Windows or a file refuses.

#[cfg(windows)]
use std::path::PathBuf;

#[cfg(windows)]
use talaris_core::Error;
use talaris_core::models;
use talaris_core::plain::Plain;

#[cfg(windows)]
const PRIVATE: &str = r"C:\Users\someone\Interviews\job-1\run_manifest.json";

// Intent: no path or system code reaches the words for any Windows refusal.
#[cfg(windows)]
#[test]
fn windows_codes_keep_the_path_and_code_out_of_the_words() {
    for (code, expected) in [
        (2, "missing or cannot be read"),
        (3, "missing or cannot be read"),
        (5, "denied access"),
        (23, "read the file from disk"),
        (32, "Another app"),
        (39, "disk space"),
        (112, "disk space"),
    ] {
        let words = Plain::from(Error::Io {
            path: PathBuf::from(PRIVATE),
            source: std::io::Error::from_raw_os_error(code),
        });
        assert!(words.contains(expected), "{code}: {words}");
        for leak in [r"C:\", "run_manifest", "os error", &format!("{code}")] {
            assert!(!words.contains(leak), "{code}: {words}");
        }
    }
}

// Intent: a refused speech file is explained without the path of the file.
#[test]
fn a_file_that_is_no_speech_file_is_named_in_plain_words() -> std::io::Result<()> {
    let dir = std::env::temp_dir().join(format!("talaris-plain-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    let source = dir.join("ggml-small.bin");
    std::fs::write(&source, b"cut short")?;
    let refused = models::import_model(&source, &dir.join("models"));
    std::fs::remove_dir_all(&dir)?;
    let words = refused.map_or_else(Plain::from, |_| Plain::general());
    assert!(
        words.contains("did not finish downloading. Nothing changed."),
        "{words}"
    );
    assert!(!words.contains("ggml"), "{words}");
    Ok(())
}
