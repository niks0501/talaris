use talaris_core::plain::{Cause as IoCause, Plain};
use talaris_core::{Error, plain};

#[derive(Debug)]
pub struct Failure {
    pub raw: String,
    kind: Cause,
}

#[derive(Debug)]
enum Cause {
    EngineMissing,
    Model(&'static str),
    AccurateMemory,
    Audio,
    DiskFull,
    InUse,
    Denied,
    ReadFault,
    Memory,
    Locked,
    Other,
}

impl Failure {
    pub fn missing_engine() -> Self {
        Self {
            raw: "Set the path to local whisper-cli.exe in Settings before transcribing.".into(),
            kind: Cause::EngineMissing,
        }
    }

    pub fn model(raw: String, name: &'static str, short_of_memory: bool) -> Self {
        if short_of_memory {
            Self {
                raw: format!("Not enough free memory for More accurate. {raw}"),
                kind: Cause::AccurateMemory,
            }
        } else {
            Self {
                raw,
                kind: Cause::Model(name),
            }
        }
    }

    pub fn other(raw: String) -> Self {
        Self {
            raw,
            kind: Cause::Other,
        }
    }

    pub fn message(&self) -> Plain {
        self.kind.message()
    }
}

impl Cause {
    fn message(&self) -> Plain {
        match self {
            Cause::EngineMissing => plain!(
                "The speech engine is missing. The recording is safe. Pick whisper-cli.exe in Settings, then go on."
            ),
            Cause::Model(name) => model_advice(name),
            Cause::AccurateMemory => plain!(
                "Not enough free memory for More accurate, and the Fast speech file is not added or is damaged. The recording is safe. Close other apps and go on, or add Fast under Speech files in Settings."
            ),
            Cause::Audio => plain!(
                "The audio file could not be read. The recording is safe on this PC. Try again, or import another copy."
            ),
            Cause::DiskFull => plain!(
                "This PC ran out of disk space. The recording is safe. Free some space, then go on."
            ),
            Cause::InUse => plain!(
                "Another app is using the file. The recording is safe. Close the file, then go on."
            ),
            Cause::Denied => plain!(
                "Windows denied access to the file. The recording is safe. Check the file permissions, then go on."
            ),
            Cause::ReadFault => plain!(
                "Windows could not read the file from disk. Check the drive, then try again."
            ),
            Cause::Memory => plain!(
                "This PC ran out of memory. The recording is safe. Close other apps, then go on."
            ),
            Cause::Locked => Plain::from(Error::Locked),
            Cause::Other => plain!(
                "Turning this interview into text stopped. The recording is safe on this PC. Try again to go on."
            ),
        }
    }
}

fn io_cause(source: &std::io::Error) -> Cause {
    match IoCause::of_io(source) {
        IoCause::DiskFull => Cause::DiskFull,
        IoCause::InUse => Cause::InUse,
        IoCause::Denied => Cause::Denied,
        IoCause::ReadFault => Cause::ReadFault,
        IoCause::Memory => Cause::Memory,
        IoCause::Missing | IoCause::Other => Cause::Other,
    }
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        let kind = match &error {
            Error::Io { source, .. } => io_cause(source),
            Error::Locked => Cause::Locked,
            Error::Audio(_) => Cause::Audio,
            _ => Cause::Other,
        };
        Self {
            raw: error.to_string(),
            kind,
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.raw)
    }
}

impl From<&str> for Failure {
    fn from(raw: &str) -> Self {
        Self {
            raw: raw.to_owned(),
            kind: legacy_cause(raw),
        }
    }
}

#[cfg(test)]
impl PartialEq<&str> for Failure {
    fn eq(&self, other: &&str) -> bool {
        self.raw == *other
    }
}

impl std::ops::Deref for Failure {
    type Target = str;
    fn deref(&self) -> &str {
        &self.raw
    }
}

fn model_advice(name: &str) -> Plain {
    match name {
        "Large v3 Turbo" => plain!(
            "The More accurate speech file is missing or damaged. The recording is safe. Add it under Speech files in Settings, then go on."
        ),
        "Small" => plain!(
            "The Fast speech file is missing or damaged. The recording is safe. Add it under Speech files in Settings, then go on."
        ),
        "Tiny" => plain!(
            "The Tiny speech model is missing or damaged. The recording is safe. Add it under Speech model in Settings, then go on."
        ),
        "Base" => plain!(
            "The Base speech model is missing or damaged. The recording is safe. Add it under Speech model in Settings, then go on."
        ),
        "Medium" => plain!(
            "The Medium speech model is missing or damaged. The recording is safe. Add it under Speech model in Settings, then go on."
        ),
        _ => plain!(
            "The speech model is missing or damaged. The recording is safe. Add it under Speech files in Settings, then go on."
        ),
    }
}

/// Only for saved failures that predate typed causes.
#[cfg(test)]
pub fn describe_transcription_error(raw: &str) -> Plain {
    legacy_cause(raw).message()
}

fn legacy_cause(raw: &str) -> Cause {
    let lower = raw.to_lowercase();
    if let Some(code) = lower.split_once("os error ").and_then(|(_, rest)| {
        rest.split(|c: char| !c.is_ascii_digit())
            .next()?
            .parse::<i32>()
            .ok()
    }) {
        if matches!(code, 2 | 3) {
            return Cause::EngineMissing;
        }
        let error = std::io::Error::from_raw_os_error(code);
        let cause = io_cause(&error);
        if !matches!(cause, Cause::Other) {
            return cause;
        }
    }
    if lower.contains("whisper-cli")
        || lower.contains("engine")
        || (lower.contains("executable") && lower.contains("not found"))
    {
        Cause::EngineMissing
    } else if lower.contains("audio")
        || lower.contains("wav")
        || lower.contains("header")
        || lower.contains("unreadable")
        || lower.contains("hound")
        || lower.contains("cannot decode")
    {
        Cause::Audio
    } else if lower.contains("model")
        || lower.contains("checksum")
        || lower.contains("sha256")
        || lower.contains("ggml")
        || lower.contains("corrupt")
    {
        if lower.contains("free memory for more accurate") {
            return Cause::AccurateMemory;
        }
        let name = ["Large v3 Turbo", "Small", "Tiny", "Base", "Medium"]
            .into_iter()
            .find(|name| lower.contains(&format!("model {}", name.to_lowercase())))
            .unwrap_or_default();
        Cause::Model(name)
    } else if lower.contains("out of memory")
        || lower.contains("cannot allocate")
        || lower.contains("not enough memory")
        || lower.contains("enomem")
        || lower.contains("0xc0000017")
    {
        Cause::Memory
    } else if lower.contains("disk full")
        || lower.contains("no space")
        || lower.contains("not enough space")
        || lower.contains("enospc")
    {
        Cause::DiskFull
    } else {
        Cause::Other
    }
}

/// Intent: the audit requires Windows I/O advice to follow the cause, not the filename.
#[test]
fn honest_windows_advice() {
    for path in ["audio.wav", talaris_core::manifest::MANIFEST_FILE] {
        for (code, expected) in [
            (112, "disk space"),
            (32, "Another app"),
            (5, "denied access"),
            (23, "read the file from disk"),
        ] {
            let error = Error::Io {
                path: path.into(),
                source: std::io::Error::from_raw_os_error(code),
            };
            let queue = super::TranscriptionQueue::new(super::QueueMode::Quiet);
            queue.inner.lock().unwrap().last_error = Some(Failure::from(error));
            let message = queue.snapshot().last_error_message.unwrap();
            assert!(message.contains(expected), "{path} {code}: {message}");
        }
    }
}
