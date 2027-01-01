//! Words a person can read on screen.
//!
//! A [`Plain`] is made only by [`plain!`](crate::plain!) from a string literal and
//! a few safe parts, or from an [`Error`] by its cause. Error text, paths and
//! codes have no way in.
//!
//! Error text cannot be turned into a message:
//! ```compile_fail,E0277
//! let error = std::io::Error::other("C:\\Users\\someone\\notes.json");
//! let words: talaris_core::plain::Plain = error.to_string().into();
//! ```
//! Nor put into one:
//! ```compile_fail,E0277
//! let error = std::io::Error::other("os error 3");
//! talaris_core::plain!("It stopped: {}.", error.to_string());
//! ```
//! Technical words do not compile:
//! ```compile_fail,E0080
//! talaris_core::plain!("Request failed with error 0x80070003.");
//! ```
//! A message cannot be built by hand:
//! ```compile_fail,E0451
//! let words = talaris_core::plain::Plain { plain: "os error 3".into() };
//! ```
//! A path is not a part:
//! ```compile_fail,E0277
//! let path = std::path::Path::new("C:\\Users\\someone");
//! talaris_core::plain!("{} is missing.", path.display());
//! ```
//!
//! A message may carry a [`Detail`] for a support report. It holds a fixed cause
//! and a number:
//! ```
//! use talaris_core::plain::{Detail, DetailCause};
//! Detail::new(DetailCause::FileMissing, Some(3));
//! ```
//! A path is not a cause:
//! ```compile_fail,E0308
//! use talaris_core::plain::Detail;
//! Detail::new("C:\\Users\\someone\\notes.json", Some(3));
//! ```
//! Nor a number:
//! ```compile_fail,E0308
//! use talaris_core::plain::{Detail, DetailCause};
//! let path = std::path::Path::new("C:\\Users\\someone");
//! Detail::new(DetailCause::FileMissing, Some(path));
//! ```

use std::borrow::Cow;
use std::io::ErrorKind;
use std::path::Path;

use serde::Serialize;

use crate::Error;
use crate::manifest::Manifest;

/// A message for a person, sent to the pages as `{ "plain": "..." }`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub struct Plain {
    plain: Cow<'static, str>,
    /// Present only when the person has no fix to make.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    detail: Option<Detail>,
}

/// Two messages are the same when a person reads the same words.
impl PartialEq for Plain {
    fn eq(&self, other: &Self) -> bool {
        self.plain == other.plain
    }
}

impl Eq for Plain {}

/// What a support report may say about a failure: a fixed cause and a number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub struct Detail {
    cause: DetailCause,
    /// The number Windows gave, when it gave one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    windows: Option<i32>,
}

impl Detail {
    pub const fn new(cause: DetailCause, windows: Option<i32>) -> Self {
        Self { cause, windows }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub enum DetailCause {
    #[serde(rename = "file missing")]
    FileMissing,
    #[serde(rename = "file damaged")]
    FileDamaged,
    #[serde(rename = "file unreadable")]
    FileUnreadable,
    #[serde(rename = "unknown cause")]
    Unknown,
}

/// Makes a [`Plain`] from a string literal, with `{}` for each part.
#[macro_export]
macro_rules! plain {
    ($words:literal $(,)?) => {{
        const WORDS: $crate::plain::Plain = $crate::plain::Plain::__fixed($words);
        WORDS
    }};
    ($words:literal, $($part:expr),+ $(,)?) => {{
        const _: () = $crate::plain::assert_words($words);
        $crate::plain::Plain::__from_parts($words, &[$(&$part),+])
    }};
}

impl Plain {
    /// For [`plain!`](crate::plain!) alone, which runs it at compile time.
    #[doc(hidden)]
    pub const fn __fixed(words: &'static str) -> Self {
        assert_words(words);
        Self {
            plain: Cow::Borrowed(words),
            detail: None,
        }
    }

    /// For [`plain!`](crate::plain!) alone.
    #[doc(hidden)]
    pub fn __from_parts(words: &'static str, parts: &[&dyn Part]) -> Self {
        let mut pieces = words.split("{}");
        let mut plain = pieces.next().unwrap_or_default().to_owned();
        for (index, piece) in pieces.enumerate() {
            if let Some(part) = parts.get(index) {
                plain.push_str(&part.words());
            }
            plain.push_str(piece);
        }
        Self {
            plain: Cow::Owned(plain),
            detail: None,
        }
    }

    pub fn as_str(&self) -> &str {
        &self.plain
    }

    pub const fn detail(&self) -> Option<Detail> {
        self.detail
    }

    fn with_detail(mut self, cause: DetailCause) -> Self {
        self.detail = Some(Detail::new(cause, None));
        self
    }

    /// What is said when there is no better cause to name.
    pub const fn general() -> Self {
        let mut words = crate::plain!(
            "Talaris could not finish that. Try again. If it keeps happening, restart Talaris."
        );
        words.detail = Some(Detail::new(DetailCause::Unknown, None));
        words
    }

    /// For an action that only reads, so it can say that nothing was changed.
    pub fn reading(error: impl Into<Error>) -> Self {
        let error = error.into();
        let mut words = Self::from(&error);
        if Cause::of(&error) == Some(Cause::Missing) {
            let detail = words.detail;
            words = crate::plain!(
                "One of its files is missing or cannot be read. Nothing was changed. Try again. If it keeps happening, restart Talaris."
            );
            words.detail = detail;
        }
        words
    }
}

/// Why an action on a file did not go through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    InUse,
    Denied,
    DiskFull,
    ReadFault,
    Missing,
    Memory,
    Other,
}

impl Cause {
    pub fn of_io(source: &std::io::Error) -> Self {
        match (source.raw_os_error(), source.kind()) {
            (Some(112 | 39), _) | (_, ErrorKind::StorageFull) => Self::DiskFull,
            (Some(32 | 33), _) => Self::InUse,
            (Some(5), _) | (_, ErrorKind::PermissionDenied) => Self::Denied,
            (Some(23 | 30), _) => Self::ReadFault,
            (_, ErrorKind::OutOfMemory) => Self::Memory,
            (Some(2 | 3), _)
            | (_, ErrorKind::NotFound | ErrorKind::InvalidData | ErrorKind::UnexpectedEof) => {
                Self::Missing
            }
            _ => Self::Other,
        }
    }

    /// The cause behind an error, for the errors that come from a file.
    pub fn of(error: &Error) -> Option<Self> {
        match error {
            Error::Io { source, .. } => Some(Self::of_io(source)),
            Error::Json { .. } | Error::Audio(_) => Some(Self::Missing),
            Error::Device(_)
            | Error::Microphone(_)
            | Error::Engine(_)
            | Error::Invalid(_)
            | Error::Refused(_)
            | Error::Locked => None,
        }
    }

    pub fn words(self) -> Plain {
        match self {
            Self::InUse => {
                crate::plain!("Another app is using the file. Close it there, then try again.")
            }
            Self::Denied => crate::plain!(
                "Windows denied access to the file. Check its permissions, then try again."
            ),
            Self::DiskFull => {
                crate::plain!("This PC ran out of disk space. Free some space, then try again.")
            }
            Self::ReadFault => crate::plain!(
                "Windows could not read the file from disk. Check the drive, then try again."
            ),
            Self::Missing => crate::plain!(
                "One of its files is missing or cannot be read. Try again. If it keeps happening, restart Talaris."
            )
            .with_detail(DetailCause::FileUnreadable),
            Self::Memory => {
                crate::plain!("This PC ran out of memory. Close other apps, then try again.")
            }
            Self::Other => Plain::general(),
        }
    }
}

impl From<&Error> for Plain {
    fn from(error: &Error) -> Self {
        match error {
            Error::Io { source, .. } => from_io(source),
            Error::Json { .. } | Error::Audio(_) => Cause::Missing
                .words()
                .with_detail(DetailCause::FileDamaged),
            Error::Device(_) | Error::Engine(_) | Error::Invalid(_) => Self::general(),
            Error::Microphone(words) | Error::Refused(words) => words.clone(),
            Error::Locked => crate::plain!(
                "Your saved interviews are locked on this PC. Talaris changes nothing until they are unlocked."
            ),
        }
    }
}

impl From<Error> for Plain {
    fn from(error: Error) -> Self {
        Self::from(&error)
    }
}

impl From<std::io::Error> for Plain {
    fn from(error: std::io::Error) -> Self {
        from_io(&error)
    }
}

/// The words for a Windows refusal, keeping its number where there is no fix.
fn from_io(source: &std::io::Error) -> Plain {
    let cause = Cause::of_io(source);
    let mut words = cause.words();
    if let Some(detail) = &mut words.detail {
        detail.windows = source.raw_os_error();
        if cause == Cause::Missing {
            detail.cause = match (detail.windows, source.kind()) {
                (Some(2 | 3), _) | (_, ErrorKind::NotFound) => DetailCause::FileMissing,
                (_, ErrorKind::InvalidData | ErrorKind::UnexpectedEof) => DetailCause::FileDamaged,
                _ => DetailCause::FileUnreadable,
            };
        }
    }
    words
}

impl std::ops::Deref for Plain {
    type Target = str;
    fn deref(&self) -> &str {
        &self.plain
    }
}

impl std::fmt::Display for Plain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.plain)
    }
}

impl PartialEq<str> for Plain {
    fn eq(&self, other: &str) -> bool {
        self.plain == other
    }
}

impl PartialEq<&str> for Plain {
    fn eq(&self, other: &&str) -> bool {
        self.plain == *other
    }
}

impl PartialEq<Plain> for String {
    fn eq(&self, other: &Plain) -> bool {
        *self == other.plain
    }
}

mod sealed {
    pub trait Sealed {}
}

/// What may fill a `{}`: numbers, clock times, file names and interview names.
pub trait Part: sealed::Sealed {
    fn words(&self) -> String;
}

macro_rules! number_parts {
    ($($number:ty),+) => {$(
        impl sealed::Sealed for $number {}
        impl Part for $number {
            fn words(&self) -> String {
                self.to_string()
            }
        }
    )+};
}
number_parts!(u8, u16, u32, u64, usize, i32, i64);

/// A position in a recording, shown as a clock time.
#[derive(Debug, Clone, Copy)]
pub struct ClockTime(pub u64);

/// The last component of a path, and nothing above it.
#[derive(Debug, Clone)]
pub struct FileName(String);

impl FileName {
    /// Several names, in order, separated by commas.
    pub fn all<'a>(paths: impl IntoIterator<Item = &'a Path>) -> Self {
        let names: Vec<String> = paths.into_iter().map(|path| Self::of(path).0).collect();
        Self(names.join(", "))
    }

    pub fn of(path: &Path) -> Self {
        let name = path
            .file_name()
            // WHY: A Windows path can reach the portable core on a host where backslash
            // is not a separator.
            .and_then(|n| n.to_string_lossy().rsplit('\\').next().map(str::to_owned))
            .filter(|name| !name.is_empty());
        Self(name.unwrap_or_else(|| "the file".to_owned()))
    }
}

/// What an interview is called on screen.
#[derive(Debug, Clone)]
pub struct InterviewName(String);

impl InterviewName {
    /// The name the rest of this interview's recording takes.
    pub fn next_part(manifest: &Manifest) -> Self {
        Self(crate::recording::next_part_name(&manifest.interview_id))
    }
}

impl sealed::Sealed for ClockTime {}
impl Part for ClockTime {
    fn words(&self) -> String {
        crate::export::clock(self.0)
    }
}

impl sealed::Sealed for FileName {}
impl Part for FileName {
    fn words(&self) -> String {
        self.0.clone()
    }
}

impl sealed::Sealed for InterviewName {}
impl Part for InterviewName {
    fn words(&self) -> String {
        self.0.clone()
    }
}

impl sealed::Sealed for Plain {}
impl Part for Plain {
    fn words(&self) -> String {
        self.plain.to_string()
    }
}

/// Holds the wording rule, at compile time: a sentence that starts with a capital
/// or a part, ends with a full stop or question mark and has no technical word.
#[doc(hidden)]
pub const fn assert_words(words: &str) {
    let bytes = words.as_bytes();
    assert!(!bytes.is_empty(), "a message needs words");
    assert!(
        bytes[0].is_ascii_uppercase() || bytes[0] == b'{',
        "a message starts with a capital or a part"
    );
    let last = bytes[bytes.len() - 1];
    assert!(
        last == b'.' || last == b'?',
        "a message ends with a full stop or question mark"
    );
    let mut at = 0;
    while at < bytes.len() {
        assert!(bytes[at] != b'\\', "a message has no backslash");
        if bytes[at] == b'{' {
            assert!(
                at + 1 < bytes.len() && bytes[at + 1] == b'}',
                "a part is written {{}}"
            );
            at += 1;
        } else {
            assert!(bytes[at] != b'}', "a part is written {{}}");
        }
        at += 1;
    }
    let technical: [&[u8]; 7] = [
        b"error", b"failed", b"invalid", b"index", b"job", b".json", b"0x",
    ];
    let mut word = 0;
    while word < technical.len() {
        assert!(
            !has(bytes, technical[word]),
            "a message has no technical words"
        );
        word += 1;
    }
}

const fn has(bytes: &[u8], word: &[u8]) -> bool {
    let mut start = 0;
    while start + word.len() <= bytes.len() {
        let mut at = 0;
        while at < word.len() && bytes[start + at].to_ascii_lowercase() == word[at] {
            at += 1;
        }
        if at == word.len() {
            return true;
        }
        start += 1;
    }
    false
}
