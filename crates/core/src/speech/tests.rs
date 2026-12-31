use super::*;
use crate::models::{self, SMALL};
use crate::speaker::SherpaOnnxDiarizer;
use std::cell::Cell;

thread_local! {
    static PROBES: Cell<Option<usize>> = const { Cell::new(None) };
}

// Fail closed in the refusal cases even if validation regresses: never send
// a test name to the OS. A local positive control goes through the same seam.
pub(super) fn observe(_: &Path) -> Result<()> {
    if let Some(n) = PROBES.get() {
        PROBES.set(Some(n + 1));
        return Err(refused());
    }
    Ok(())
}

/// Intent from offline setup: not even a metadata lookup on a denied input,
/// including when the other input to the same operation is local.
#[test]
fn refusal_precedes_the_first_probe() {
    let tmp = tempfile::tempdir().unwrap();
    let local = std::env::current_exe().unwrap();
    #[cfg(windows)]
    let engine = {
        let model = tmp.path().join(SMALL.file);
        fs::write(&model, include_bytes!("../../tests/fixtures/jfk.flac")).unwrap();
        crate::engine::WhisperCli::new(&local, &model, "auto").unwrap()
    };
    PROBES.set(Some(0));
    assert!(resolve_engine_path(local.to_str().unwrap(), None).is_none());
    assert_eq!(PROBES.replace(Some(0)), Some(1));
    for name in [
        r"\\offline.invalid\private\engine.exe",
        r"\\?\UNC\offline.invalid\private",
        "//offline.invalid/private",
        r"\\.\pipe\private",
    ] {
        let denied = Path::new(name);
        assert!(bundled_directory([denied.to_owned()]).is_none());
        assert!(resolve_engine_path(name, Some(denied)).is_none());
        assert!(models::installed_path(denied, &SMALL).is_none());
        assert!(models::verified_file(denied, &SMALL).is_err());
        for (src, dest) in [(denied, tmp.path()), (local.as_path(), denied)] {
            let error = models::import_model(src, dest).unwrap_err();
            assert!(!error.to_string().contains("private"));
            #[cfg(windows)]
            assert!(crate::engine::WhisperCli::new(src, dest, "auto").is_err());
        }
        assert!(!SherpaOnnxDiarizer::new(&local, &local, denied).is_ready());
        #[cfg(windows)]
        {
            use crate::speaker::Diarizer;
            let control = crate::engine::Control::default();
            assert!(crate::timing::time_one_hour(&engine, denied, &control).is_err());
            assert!(
                engine
                    .time_clip(denied, &control, std::time::Duration::ZERO)
                    .is_err()
            );
            let worker = SherpaOnnxDiarizer::new(&local, &local, &local);
            assert!(worker.diarize(denied, &|| false).is_err());
        }
        assert_eq!(PROBES.get(), Some(0));
    }
    PROBES.set(None);
}

/// Intent from bundled discovery: an absent override must not mask the local
/// installation, including when Tauri supplies a verbatim Unicode directory.
#[test]
fn the_resolver_uses_only_available_local_engines() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("音声 Peña");
    fs::create_dir(&dir).unwrap();
    let dir = dir.canonicalize().unwrap();
    let missing = tmp.path().join("missing");
    let bundled = bundled_directory([missing.clone(), dir.clone()]);
    assert_eq!(bundled.as_deref(), Some(dir.as_path()));
    let resolve = |configured| resolve_engine_path(configured, bundled.as_deref());
    let stale = missing.to_str().unwrap();
    assert_eq!(resolve(stale), None);
    let path = dir.join("whisper-cli.exe");
    fs::copy(std::env::current_exe().unwrap(), &path).unwrap();
    assert_eq!(resolve(stale).as_ref(), Some(&path));
    assert_eq!(resolve("").as_ref(), Some(&path));
    fs::remove_file(&path).unwrap();
    assert_eq!(resolve(stale), None);
}

/// Intent from the local-only link policy: neither an input nor a write may
/// traverse a linked folder, including after a successful lookup.
#[test]
fn a_replaced_directory_cannot_redirect_speech() {
    let tmp = tempfile::tempdir().unwrap();
    let folder = tmp.path().join("speech");
    let moved = tmp.path().join("moved");
    fs::create_dir(&folder).unwrap();
    let engine = folder.join("whisper-cli.exe");
    fs::copy(std::env::current_exe().unwrap(), &engine).unwrap();
    let original = LocalFile::new(&engine).unwrap();
    fs::rename(&folder, &moved).unwrap();
    #[cfg(windows)]
    assert!(
        std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&folder)
            .arg(&moved)
            .output()
            .unwrap()
            .status
            .success()
    );
    #[cfg(unix)]
    std::os::unix::fs::symlink(&moved, &folder).unwrap();
    assert!(!original.current());
    assert!(bundled_engine_path(Some(&folder)).is_none());
    let fallback = bundled_directory([folder.clone(), moved.clone()]);
    assert_eq!(
        resolve_engine_path(engine.to_str().unwrap(), fallback.as_deref()),
        Some(moved.join("whisper-cli.exe"))
    );
    assert!(
        Candidate::new(&folder.join(SMALL.file))
            .unwrap()
            .destination()
            .is_err()
    );
}

/// Intent from the wrong-model fix: the bytes that passed verification cannot
/// be changed under a cached recognizer, but a later import can replace them.
#[cfg(windows)]
#[test]
fn a_running_engine_holds_its_hashed_model_read_only() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join(SMALL.file);
    fs::write(&path, include_bytes!("../../tests/fixtures/jfk.flac")).unwrap();
    let engine =
        crate::engine::WhisperCli::new(&std::env::current_exe().unwrap(), &path, "auto").unwrap();
    let replace = || fs::OpenOptions::new().write(true).open(&path);
    assert_eq!(
        replace().unwrap_err().raw_os_error(),
        Some(windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION as i32)
    );
    drop(engine);
    assert!(replace().is_ok());
}
