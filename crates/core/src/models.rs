//! The multilingual Whisper models Talaris accepts, installed from a local file.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::{Error, IoContext, Result};
use crate::fsutil::{hex, publish, sha256_file, temp_sibling};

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
    let size = fs::metadata(&path).ok()?.len();
    (size == model.size).then_some(path)
}

/// Reads the whole file, so a damaged model is caught before it is used.
pub fn verify(path: &Path, model: &ModelSpec) -> Result<()> {
    if sha256_file(path)? == model.sha256 {
        Ok(())
    } else {
        Err(Error::Invalid(format!(
            "{} is not the published {} model",
            path.display(),
            model.name
        )))
    }
}

/// Copies a model file from disk (a USB stick, a download folder) into
/// `models_dir` once its contents match a known model, whatever it is named.
pub fn import_model(src: &Path, models_dir: &Path) -> Result<&'static ModelSpec> {
    let size = fs::metadata(src).at(src)?.len();
    let model = MODELS
        .into_iter()
        .find(|m| m.size == size)
        .ok_or_else(|| unknown(src))?;
    copy_verified(src, models_dir, model)?;
    Ok(model)
}

fn unknown(src: &Path) -> Error {
    Error::Invalid(format!(
        "{} is not a multilingual Whisper Tiny, Base, Small, Large v3 Turbo or Medium model, or it is incomplete",
        src.display()
    ))
}

fn copy_verified(src: &Path, models_dir: &Path, model: &ModelSpec) -> Result<PathBuf> {
    fs::create_dir_all(models_dir).at(models_dir)?;
    let target = models_dir.join(model.file);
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
        return Err(unknown(src));
    }
    publish(output, &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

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
