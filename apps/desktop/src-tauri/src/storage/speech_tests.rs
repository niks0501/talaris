use super::*;
use talaris_core::models::{ModelSpec, SMALL, verified_file};

/// Intent from speech setup: a replacement or fallback with the right name and
/// size cannot inherit verification from the bytes previously read. Exercise the
/// digest and resolver with a small checked-in binary instead of a model download.
#[test]
fn an_import_verdict_belongs_to_one_copy() {
    let bytes = include_bytes!("../../../../../crates/core/tests/fixtures/jfk.flac");
    let spec = ModelSpec {
        file: SMALL.file,
        size: bytes.len() as u64,
        sha256: "c1a93a504dd4accfdf508e70e1a9b0832fdc92e4246f56b103378092ccc3c4d4",
        ..SMALL
    };
    let tmp = tempfile::tempdir().unwrap();
    let local = tmp.path().join("models");
    let bundled = tmp.path().join("speech");
    fs::create_dir(&local).unwrap();
    fs::create_dir(&bundled).unwrap();
    let installed = local.join(spec.file);
    fs::write(&installed, bytes).unwrap();
    let mut check = BundledModelCheck::default();
    check.imported(spec.file, verified_file(&installed, &spec).unwrap());
    let mut slot = Some(check);
    settle_check(&mut slot, BundledModelCheck::default());
    let usable = || usable_model_path(&local, Some(&bundled), &spec, slot.as_ref());
    assert_eq!(usable().as_ref(), Some(&installed));

    let mut other = bytes.to_vec();
    other[0] ^= 1;
    fs::write(&installed, &other).unwrap();
    fs::File::options()
        .write(true)
        .open(&installed)
        .unwrap()
        .set_modified(SystemTime::UNIX_EPOCH)
        .unwrap();
    assert!(verified_file(&installed, &spec).is_err());
    assert!(usable().is_none());
    let fallback = bundled.join(spec.file);
    fs::rename(installed, &fallback).unwrap();
    assert_eq!(
        resolve_model_path(&local, Some(&bundled), &spec),
        Some(fallback)
    );
    assert!(usable().is_none());
}
