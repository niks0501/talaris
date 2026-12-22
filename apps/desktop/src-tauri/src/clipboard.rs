use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct CopyResultDto {
    pub ok: bool,
    pub message: String,
    pub text: String,
}

/// Copies text to the Windows clipboard using WinRT `ClipboardContentOptions`
/// so clipboard history and cloud roaming are explicitly disabled.
/// Never auto-pastes, and always returns the original text so the caller can
/// keep it visible if copying fails.
pub fn copy_privately(text: &str) -> CopyResultDto {
    match set_clipboard_private(text) {
        Ok(()) => CopyResultDto {
            ok: true,
            message: "Copied privately (excluded from clipboard history and cloud roaming).".into(),
            text: text.to_string(),
        },
        Err(err) => CopyResultDto {
            ok: false,
            message: err,
            text: text.to_string(),
        },
    }
}

#[cfg(windows)]
fn set_clipboard_private(text: &str) -> Result<(), String> {
    let owned = text.to_string();
    // Run on a dedicated STA thread so WinRT clipboard calls succeed even when
    // invoked from an async Tauri worker thread.
    let handle = std::thread::spawn(move || -> Result<(), String> {
        use windows::ApplicationModel::DataTransfer::{
            Clipboard, ClipboardContentOptions, DataPackage,
        };
        use windows::Win32::System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize};
        use windows::core::HSTRING;

        let init = unsafe { RoInitialize(RO_INIT_SINGLETHREADED) };
        let should_uninit = init.is_ok();
        let result = (|| -> Result<(), String> {
            let package = DataPackage::new().map_err(|e| e.to_string())?;
            package
                .SetText(&HSTRING::from(&owned))
                .map_err(|e| e.to_string())?;
            let options = ClipboardContentOptions::new().map_err(|e| e.to_string())?;
            options
                .SetIsAllowedInHistory(false)
                .map_err(|e| e.to_string())?;
            options.SetIsRoamable(false).map_err(|e| e.to_string())?;
            Clipboard::SetContentWithOptions(&package, &options).map_err(|e| e.to_string())?;
            Clipboard::Flush().map_err(|e| e.to_string())?;
            Ok(())
        })();
        if should_uninit {
            unsafe { RoUninitialize() };
        }
        result
    });
    handle
        .join()
        .map_err(|_| "clipboard thread panicked".to_string())?
}

#[cfg(not(windows))]
fn set_clipboard_private(_text: &str) -> Result<(), String> {
    Err("private Windows clipboard options are only available on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: copy failure always returns the original text so the UI keeps it visible.
    #[test]
    fn copy_result_preserves_text_on_failure_and_success() {
        let sample = "“verified quote” — P01 · 0:04–0:09 · Interview 01";
        let res = copy_privately(sample);
        assert_eq!(res.text, sample);
        assert!(!res.message.is_empty());
    }
}
