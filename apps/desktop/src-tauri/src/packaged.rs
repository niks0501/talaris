//! What changes when Talaris runs from its MSIX package.
//!
//! Windows keeps the files a packaged app makes under `%LOCALAPPDATA%` in that
//! package's own folder. Talaris and its helpers still see them at the usual
//! path; Explorer, which is not part of the package, does not.

use std::path::{Path, PathBuf};

/// Where the interviews are kept: `TALARIS_DATA_DIR`, or `Talaris` under
/// `%LOCALAPPDATA%`.
pub fn data_root() -> PathBuf {
    let set = |name| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
    root_for(
        family_name().as_deref(),
        set("TALARIS_DATA_DIR"),
        set("LOCALAPPDATA"),
    )
}

/// A test package takes a folder of its own and no other: Windows shows a
/// packaged app the files already there, and starting up repairs and encrypts
/// what it finds. `Talaris.LocalTest` is the identity
/// scripts/msix/package.mjs gives a package unless told otherwise.
fn root_for(family: Option<&str>, custom: Option<String>, local: Option<String>) -> PathBuf {
    let test = family.is_some_and(|family| family.starts_with("Talaris.LocalTest_"));
    if let Some(custom) = custom.filter(|_| !test) {
        return PathBuf::from(custom);
    }
    local
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(if test { "Talaris.LocalTest" } else { "Talaris" })
}

/// Where another program finds the folder Talaris knows as `dir`.
pub fn as_seen_outside(dir: &Path) -> PathBuf {
    match (family_name(), std::env::var_os("LOCALAPPDATA")) {
        (Some(family), Some(local)) => redirected(dir, Path::new(&local), &family),
        _ => dir.to_path_buf(),
    }
}

/// A folder that was there before the package keeps its real path, so the
/// package's copy is used only when Windows made one.
fn redirected(dir: &Path, local: &Path, family: &str) -> PathBuf {
    if let Ok(rest) = dir.strip_prefix(local) {
        let copy = local
            .join("Packages")
            .join(family)
            .join("LocalCache")
            .join("Local")
            .join(rest);
        if copy.is_dir() {
            return copy;
        }
    }
    dir.to_path_buf()
}

#[cfg(windows)]
fn family_name() -> Option<String> {
    use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFamilyName;
    let mut buffer = [0u16; 128];
    let mut length = buffer.len() as u32;
    let result = unsafe {
        GetCurrentPackageFamilyName(&mut length, Some(windows::core::PWSTR(buffer.as_mut_ptr())))
    };
    text(result.0, &buffer, length)
}

/// The name Windows files this app's notifications under, when it is packaged.
#[cfg(windows)]
pub fn app_user_model_id() -> Option<String> {
    use windows::Win32::Storage::Packaging::Appx::GetCurrentApplicationUserModelId;
    let mut buffer = [0u16; 256];
    let mut length = buffer.len() as u32;
    let result = unsafe {
        GetCurrentApplicationUserModelId(
            &mut length,
            Some(windows::core::PWSTR(buffer.as_mut_ptr())),
        )
    };
    text(result.0, &buffer, length)
}

/// `length` counts the closing zero.
#[cfg(windows)]
fn text(result: u32, buffer: &[u16], length: u32) -> Option<String> {
    (result == 0 && length > 1).then(|| String::from_utf16_lossy(&buffer[..length as usize - 1]))
}

#[cfg(not(windows))]
fn family_name() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Intent: trying a test package never touches the interviews on this PC.
    #[test]
    fn only_a_test_package_takes_its_own_data_folder() {
        let set = |v: &str| Some(v.to_string());
        let test = Some("Talaris.LocalTest_abc");
        for (local, parent) in [
            (set("local"), PathBuf::from("local")),
            (None, std::env::temp_dir()),
        ] {
            assert_eq!(
                root_for(test, set("elsewhere"), local.clone()),
                parent.join("Talaris.LocalTest")
            );
            for family in [None, Some("12345Name.Talaris_abc")] {
                assert_eq!(
                    root_for(family, None, local.clone()),
                    parent.join("Talaris")
                );
                assert_eq!(
                    root_for(family, set("elsewhere"), local.clone()),
                    PathBuf::from("elsewhere")
                );
            }
        }
    }

    // Intent: "Open interviews folder" in the installed package shows the
    // interviews, which Windows keeps under the package's folder.
    #[test]
    fn a_folder_the_package_holds_is_found_there() {
        let local = tempfile::tempdir().unwrap();
        let copy = local
            .path()
            .join("Packages/Talaris.LocalTest_abc/LocalCache/Local/Talaris/jobs");
        std::fs::create_dir_all(&copy).unwrap();
        let seen = redirected(
            &local.path().join("Talaris").join("jobs"),
            local.path(),
            "Talaris.LocalTest_abc",
        );
        assert_eq!(seen, copy);
    }

    #[test]
    fn a_folder_the_package_does_not_hold_keeps_its_path() {
        let local = tempfile::tempdir().unwrap();
        let existing = local.path().join("Talaris").join("jobs");
        std::fs::create_dir_all(&existing).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        for dir in [existing.as_path(), elsewhere.path()] {
            assert_eq!(redirected(dir, local.path(), "Talaris.LocalTest_abc"), dir);
        }
    }
}
