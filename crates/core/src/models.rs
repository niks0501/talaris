//! The multilingual Whisper models Talaris accepts, installed from a local file.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::{Error, IoContext, Result};
use crate::fsutil::{hex, publish, sha256_file, temp_sibling};
use crate::speech::{Candidate, LocalFile};

#[derive(Debug, PartialEq, Eq)]
pub struct ModelSpec {
    pub name: &'static str,
    pub file: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

/// Published `ggml` conversions from the `ggerganov/whisper.cpp` model
/// repository; size and digest are what that repository records for each file.
pub const SMALL: ModelSpec = ModelSpec {
    name: "Small",
    file: "ggml-small.bin",
    size: 487_601_967,
    sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
};
pub const LARGE_V3_TURBO_Q5_0: ModelSpec = ModelSpec {
    name: "Large v3 Turbo",
    file: "ggml-large-v3-turbo-q5_0.bin",
    size: 574_041_195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
};
pub const TINY: ModelSpec = ModelSpec {
    name: "Tiny",
    file: "ggml-tiny.bin",
    size: 77_691_713,
    sha256: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
};
pub const BASE: ModelSpec = ModelSpec {
    name: "Base",
    file: "ggml-base.bin",
    size: 147_951_465,
    sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
};
pub const MEDIUM: ModelSpec = ModelSpec {
    name: "Medium",
    file: "ggml-medium.bin",
    size: 1_533_763_059,
    sha256: "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208",
};

/// The default comes first. Compressed Small (q5_1) is intentionally excluded
/// because it was slower and less accurate than full Small in Taglish testing.
pub const MODELS: [&ModelSpec; 5] = [&SMALL, &LARGE_V3_TURBO_Q5_0, &TINY, &BASE, &MEDIUM];

/// The installed file, if one of the right size is there.
pub fn installed_path(models_dir: &Path, model: &ModelSpec) -> Option<PathBuf> {
    let path = models_dir.join(model.file);
    let file = LocalFile::new(&path).ok()?;
    (file.bytes == model.size).then(|| file.path().to_owned())
}

/// Reads the whole file, so a damaged model is caught before it is used.
pub fn verified_file(path: &Path, model: &ModelSpec) -> Result<LocalFile> {
    let file = LocalFile::new(path)?;
    if file.bytes == model.size
        && sha256_file(file.path()).map_err(import_error)? == model.sha256
        && file.current()
    {
        Ok(file)
    } else {
        Err(Error::Invalid(format!(
            "Not the published {} model",
            model.name
        )))
    }
}

fn import_error(error: Error) -> Error {
    match error {
        Error::Io { source, .. } if source.kind() == std::io::ErrorKind::StorageFull => {
            Error::Refused(crate::plain!(
                "There is not enough free space for this file. Nothing changed. Free some space, then add it again."
            ))
        }
        Error::Io { .. } => Error::Refused(crate::plain!(
            "Talaris could not add that file. Nothing changed. Try again."
        )),
        other => other,
    }
}

/// Copies a model file from disk (a USB stick, a download folder) into
/// `models_dir` once its contents match a known model, whatever it is named.
pub fn import_model(src: &Path, models_dir: &Path) -> Result<&'static ModelSpec> {
    install(src, models_dir).map(|(spec, _)| spec)
}

/// Keeps the verdict bound to the installed copy rather than to a file name.
pub fn install(src: &Path, models_dir: &Path) -> Result<(&'static ModelSpec, LocalFile)> {
    let src = Candidate::new(src)?;
    let dest = Candidate::new(models_dir)?;
    let input = src.file()?;
    let model = MODELS
        .into_iter()
        .find(|m| m.size == input.bytes)
        .ok_or_else(unknown)?;
    let installed =
        copy_verified(input.path(), &dest.destination()?, model).map_err(import_error)?;
    Ok((model, installed))
}

fn unknown() -> Error {
    Error::Refused(crate::plain!(
        "That is not a speech file Talaris knows, or it did not finish downloading. Nothing changed. Download it again, then add it."
    ))
}

fn copy_verified(src: &Path, models_dir: &Path, model: &ModelSpec) -> Result<LocalFile> {
    let source = Candidate::new(src)?;
    let target = Candidate::new(&models_dir.join(model.file))?.destination()?;
    let source = source.file()?;
    let src = source.path();
    let folder = target.parent().ok_or_else(unknown)?;
    fs::create_dir_all(folder).at(folder)?;
    let mut input = File::open(src).at(src)?;
    let mut output = temp_sibling(&target)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = input.read(&mut buffer).at(src)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        output.write_all(&buffer[..read]).at(&target)?;
    }
    if hex(&hasher.finalize()) != model.sha256 {
        return Err(unknown());
    }
    let target = Candidate::new(&target)?.destination()?;
    publish(output, &target)?;
    let installed = LocalFile::new(&target)?;
    if installed.bytes != model.size {
        return Err(unknown());
    }
    Ok(installed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn a_full_disk_while_adding_a_speech_file_is_said_plainly() {
        let full = Error::Io {
            path: PathBuf::from(r"C:\x\ggml-small.bin"),
            source: std::io::Error::from_raw_os_error(112),
        };
        let words = crate::plain::Plain::from(import_error(full));
        assert!(words.contains("not enough free space"), "{words}");
        assert!(!words.contains("ggml"), "{words}");
    }

    /// Intent: SHA-256 verification on offline import. A file of the right size
    /// but wrong content must not be installed. The digest of `abc` is the
    /// FIPS 180-2 example.
    #[test]
    fn a_file_with_the_wrong_digest_is_not_installed() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("model.bin");
        fs::write(&src, b"abc").unwrap();
        let abc = ModelSpec {
            name: "abc",
            file: "abc.bin",
            size: 3,
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        let models = dir.path().join("models");
        copy_verified(&src, &models, &abc).unwrap();
        assert_eq!(fs::read(models.join("abc.bin")).unwrap(), b"abc");

        fs::write(&src, b"abd").unwrap();
        let other = dir.path().join("other");
        assert!(copy_verified(&src, &other, &abc).is_err());
        assert_eq!(fs::read_dir(&other).unwrap().count(), 0);
    }

    /// Intent: only registry models are imported.
    #[test]
    fn a_file_of_unknown_size_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("ggml-small.bin");
        fs::write(&src, b"truncated").unwrap();
        assert!(import_model(&src, &dir.path().join("models")).is_err());
        assert!(!dir.path().join("models").exists());
    }

    /// Intent: TALA-28 part 2 registers both Small and Large v3 Turbo q5_0 with
    /// published sizes and SHA-256 digests, and excludes compressed Small q5_1.
    #[test]
    fn registry_includes_both_bundled_models_and_excludes_compressed_small() {
        assert_eq!(SMALL.file, "ggml-small.bin");
        assert_eq!(SMALL.size, 487_601_967);
        assert_eq!(
            SMALL.sha256,
            "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"
        );
        assert_eq!(LARGE_V3_TURBO_Q5_0.file, "ggml-large-v3-turbo-q5_0.bin");
        assert_eq!(LARGE_V3_TURBO_Q5_0.size, 574_041_195);
        assert_eq!(
            LARGE_V3_TURBO_Q5_0.sha256,
            "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"
        );
        assert!(MODELS.contains(&&SMALL));
        assert!(MODELS.contains(&&LARGE_V3_TURBO_Q5_0));
        assert!(!MODELS.iter().any(|m| m.file.contains("small-q5_1")));
    }
}
