use serde::Serialize;
use talaris_core::plain;
use talaris_core::plain::Plain;

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct CopyResultDto {
    pub ok: bool,
    pub message: Plain,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrivacyOptions {
    pub allow_history: bool,
    pub roamable: bool,
}

impl PrivacyOptions {
    pub const PRIVATE: Self = Self {
        allow_history: false,
        roamable: false,
    };
}

/// Maps a WinRT `Clipboard::SetContentWithOptions` boolean result into a strict
/// error when Windows refuses the content (`Ok(false)`), before `Flush`.
pub fn check_set_content_result(accepted: bool) -> Result<(), String> {
    if accepted {
        Ok(())
    } else {
        Err("Windows refused to place the text on the clipboard".into())
    }
}

pub fn copy_privately_with<F>(text: &str, writer: F) -> CopyResultDto
where
    F: FnOnce(&str, PrivacyOptions) -> Result<bool, String>,
{
    match writer(text, PrivacyOptions::PRIVATE).and_then(check_set_content_result) {
        Ok(()) => CopyResultDto {
            ok: true,
            message: plain!(
                "Copied privately (excluded from clipboard history and cloud roaming)."
            ),
            text: text.to_string(),
        },
        Err(_) => CopyResultDto {
            ok: false,
            message: plain!("Windows did not place the text on the clipboard. Try again."),
            text: text.to_string(),
        },
    }
}

/// Copies text to the Windows clipboard via WinRT `ClipboardContentOptions`
/// with history and cloud roaming disabled, returning the original text so the
/// caller keeps it visible if copying fails.
pub fn copy_privately(text: &str) -> CopyResultDto {
    copy_privately_with(text, set_clipboard_private)
}

#[cfg(windows)]
fn set_clipboard_private(text: &str, opts: PrivacyOptions) -> Result<bool, String> {
    let owned = text.to_string();
    // WHY: Run on a dedicated STA thread so WinRT clipboard calls succeed from async Tauri workers.
    let handle = std::thread::spawn(move || -> Result<bool, String> {
        use windows::ApplicationModel::DataTransfer::{
            Clipboard, ClipboardContentOptions, DataPackage,
        };
        use windows::Win32::System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize};
        use windows::core::HSTRING;

        let init = unsafe { RoInitialize(RO_INIT_SINGLETHREADED) };
        let should_uninit = init.is_ok();
        let result = (|| -> Result<bool, String> {
            let package = DataPackage::new().map_err(|e| e.to_string())?;
            package
                .SetText(&HSTRING::from(&owned))
                .map_err(|e| e.to_string())?;
            let options = ClipboardContentOptions::new().map_err(|e| e.to_string())?;
            options
                .SetIsAllowedInHistory(opts.allow_history)
                .map_err(|e| e.to_string())?;
            options
                .SetIsRoamable(opts.roamable)
                .map_err(|e| e.to_string())?;
            let accepted =
                Clipboard::SetContentWithOptions(&package, &options).map_err(|e| e.to_string())?;
            if !accepted {
                return Ok(false);
            }
            Clipboard::Flush().map_err(|e| e.to_string())?;
            Ok(true)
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
fn set_clipboard_private(_text: &str, _opts: PrivacyOptions) -> Result<bool, String> {
    Err("private Windows clipboard options are only available on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: private copy disables history and roaming and preserves text on
    /// acceptance, WinRT `Ok(false)` refusal, and errors without touching the
    /// live Windows clipboard.
    #[test]
    fn private_copy_handles_acceptance_refusal_and_error_without_live_clipboard() {
        let sample = "â€œverified quoteâ€ â€” P01 Â· 0:04â€“0:09 Â· Interview 01";
        let mut seen_opts = None;

        let ok = copy_privately_with(sample, |text, opts| {
            assert_eq!(text, sample);
            seen_opts = Some(opts);
            Ok(true)
        });
        assert!(ok.ok);
        assert_eq!(ok.text, sample);
        assert_eq!(
            seen_opts,
            Some(PrivacyOptions {
                allow_history: false,
                roamable: false,
            })
        );

        let refused = copy_privately_with(sample, |_text, _opts| Ok(false));
        assert!(!refused.ok);
        assert_eq!(refused.text, sample);
        let words = plain!("Windows did not place the text on the clipboard. Try again.");
        assert_eq!(refused.message, words);

        let failed = copy_privately_with(sample, |_text, _opts| Err("clipboard locked".into()));
        assert!(!failed.ok);
        assert_eq!(failed.text, sample);
        assert_eq!(failed.message, words);
    }
}
