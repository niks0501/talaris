use std::path::{Path, PathBuf};
use talaris_core::plain;
use talaris_core::plain::Plain;

use serde::{Deserialize, Serialize};
use talaris_core::engine::Mode;
use talaris_core::export::ExportFormat;
use talaris_core::fsutil::{read_json, read_plain, write_json};
use talaris_core::my_words::{MyWordEntry, WordMatchMode, normalize_my_words};

pub const SETTINGS_FILE: &str = "settings.json";
pub const DEFAULT_WAKE_SHORTCUT: &str = "Ctrl+Shift+Space";
pub const DEFAULT_MARK_SHORTCUT: &str = "Ctrl+Shift+M";

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueMode {
    Quiet,
    Fast,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ListeningChoice {
    #[default]
    Fast,
    Accurate,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum FirstOpenListeningMode {
    #[default]
    Minutes,
    None,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum TableShape {
    #[default]
    Auto,
    Stack,
    Side,
}

impl From<QueueMode> for Mode {
    fn from(value: QueueMode) -> Self {
        match value {
            QueueMode::Quiet => Mode::Quiet,
            QueueMode::Fast => Mode::Fast,
        }
    }
}

fn default_desktop_glass() -> bool {
    true
}

fn default_second_listen_enabled() -> bool {
    true
}

#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "SettingsDto"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    pub wake_shortcut: String,
    pub mark_shortcut: String,
    pub mode: QueueMode,
    pub whisper_cli_path: String,
    pub model_name: String,
    pub language: String,
    pub notes_folder: String,
    pub last_export_format: ExportFormat,
    #[serde(default = "default_desktop_glass")]
    pub desktop_glass: bool,
    #[serde(default)]
    pub input_device: Option<String>,
    #[serde(default)]
    pub mic_setup_done: bool,
    #[serde(default)]
    pub tips_seen: Vec<String>,
    #[serde(default)]
    pub listening_choice: ListeningChoice,
    #[serde(default)]
    pub listening_setup_done: bool,
    #[serde(default)]
    pub first_open_listening: FirstOpenListeningMode,
    #[serde(default)]
    pub measured_fast_seconds_per_hour: Option<u32>,
    #[serde(default)]
    pub measured_accurate_seconds_per_hour: Option<u32>,
    #[serde(default)]
    pub my_words: Vec<MyWordEntry>,
    #[serde(default)]
    pub my_words_setup_done: bool,
    #[serde(default)]
    pub speech_files_setup_done: bool,
    #[serde(default)]
    pub word_match_mode: WordMatchMode,
    #[serde(default)]
    pub table_shape: TableShape,
    #[serde(default = "default_second_listen_enabled")]
    pub second_listen_enabled: bool,
    /// Apart from `tips_seen`, which "Show the tips again" empties: the recovery
    /// key reminder is said once.
    #[serde(default)]
    pub recovery_reminder_dismissed: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            wake_shortcut: DEFAULT_WAKE_SHORTCUT.to_string(),
            mark_shortcut: DEFAULT_MARK_SHORTCUT.to_string(),
            mode: QueueMode::Quiet,
            whisper_cli_path: String::new(),
            model_name: "Small".to_string(),
            language: "auto".to_string(),
            notes_folder: String::new(),
            last_export_format: ExportFormat::Docx,
            desktop_glass: true,
            input_device: None,
            mic_setup_done: false,
            tips_seen: Vec::new(),
            listening_choice: ListeningChoice::Fast,
            listening_setup_done: false,
            first_open_listening: FirstOpenListeningMode::Minutes,
            measured_fast_seconds_per_hour: None,
            measured_accurate_seconds_per_hour: None,
            my_words: Vec::new(),
            my_words_setup_done: false,
            speech_files_setup_done: false,
            word_match_mode: WordMatchMode::Auto,
            table_shape: TableShape::Auto,
            second_listen_enabled: true,
            recovery_reminder_dismissed: false,
        }
    }
}

use crate::storage::preflight_no_network;

impl Settings {
    pub fn path(app_root: &Path) -> PathBuf {
        app_root.join(SETTINGS_FILE)
    }

    pub fn load(app_root: &Path) -> Self {
        if preflight_no_network(app_root).is_err() {
            return Self::default();
        }
        let path = Self::path(app_root);
        if !path.exists() {
            return Self::default();
        }
        read_json(&path).unwrap_or_default()
    }

    /// The interface sends the settings it last read, which may be older than
    /// a time measured since.
    pub fn keep_measured(&mut self, current: &Settings) {
        self.measured_fast_seconds_per_hour = current.measured_fast_seconds_per_hour;
        self.measured_accurate_seconds_per_hour = current.measured_accurate_seconds_per_hour;
    }

    pub fn save(&self, app_root: &Path) -> Result<(), Plain> {
        self.validate()?;
        preflight_no_network(app_root)?;
        std::fs::create_dir_all(app_root)?;
        let path = Self::path(app_root);
        if path.exists() {
            read_plain(&path).map_err(Plain::from)?;
        }
        write_json(&path, self).map_err(Plain::from)
    }

    pub fn validate(&self) -> Result<(), Plain> {
        if self.wake_shortcut.trim().is_empty() {
            return Err(plain!("Choose a shortcut to open Talaris."));
        }
        if self.mark_shortcut.trim().is_empty() {
            return Err(plain!("Choose a shortcut to mark a moment."));
        }
        if self
            .wake_shortcut
            .eq_ignore_ascii_case(self.mark_shortcut.trim())
        {
            return Err(plain!("Choose two different shortcuts."));
        }
        if self.language.trim().is_empty() {
            return Err(plain!("Choose a language."));
        }
        if self.my_words.len() > talaris_core::my_words::MAX_MY_WORDS {
            return Err(plain!("Choose a language from the list."));
        }
        Ok(())
    }

    pub fn normalize(&mut self) {
        self.my_words = normalize_my_words(&self.my_words);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: configurable global shortcuts and persisted last export format.
    #[test]
    fn settings_round_trip_and_reject_duplicate_shortcuts() {
        let dir = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        assert_eq!(settings.wake_shortcut, "Ctrl+Shift+Space");
        assert_eq!(settings.mark_shortcut, "Ctrl+Shift+M");
        assert_eq!(settings.mode, QueueMode::Quiet);
        assert!(settings.desktop_glass);

        settings.last_export_format = ExportFormat::Markdown;
        settings.desktop_glass = false;
        settings.save(dir.path()).unwrap();
        let loaded = Settings::load(dir.path());
        assert_eq!(loaded, settings);

        settings.mark_shortcut = settings.wake_shortcut.to_lowercase();
        assert!(settings.validate().is_err());

        settings.mark_shortcut = DEFAULT_MARK_SHORTCUT.to_string();
        settings.language = "   ".to_string();
        assert!(settings.validate().is_err());
    }

    /// Intent, from the approved encryption plan: settings that cannot be
    /// decrypted are never replaced by the defaults.
    #[test]
    fn damaged_settings_are_not_overwritten_with_defaults() {
        let dir = tempfile::tempdir().unwrap();
        talaris_core::vault::open(dir.path()).unwrap();
        Settings::default().save(dir.path()).unwrap();
        let path = Settings::path(dir.path());
        let mut bytes = std::fs::read(&path).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        std::fs::write(&path, &bytes).unwrap();

        let loaded = Settings::load(dir.path());

        assert!(loaded.save(dir.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    /// Intent: older settings.json files without mic_setup_done or tips_seen open with defaults.
    #[test]
    fn old_settings_json_loads_with_first_open_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = r#"{
            "wake_shortcut": "Ctrl+Shift+Space",
            "mark_shortcut": "Ctrl+Shift+M",
            "mode": "quiet",
            "whisper_cli_path": "",
            "model_name": "Small",
            "language": "auto",
            "notes_folder": "",
            "last_export_format": "docx"
        }"#;
        std::fs::write(Settings::path(dir.path()), legacy).unwrap();
        let loaded = Settings::load(dir.path());
        assert!(!loaded.mic_setup_done);
        assert!(loaded.tips_seen.is_empty());
        assert!(loaded.desktop_glass);
        assert_eq!(loaded.listening_choice, ListeningChoice::Fast);
        assert!(!loaded.listening_setup_done);
        assert_eq!(loaded.first_open_listening, FirstOpenListeningMode::Minutes);
        assert_eq!(loaded.measured_fast_seconds_per_hour, None);
        assert_eq!(loaded.measured_accurate_seconds_per_hour, None);
        assert!(loaded.my_words.is_empty());
        assert!(!loaded.my_words_setup_done);
        assert!(!loaded.speech_files_setup_done);
        assert_eq!(loaded.word_match_mode, WordMatchMode::Auto);
        assert!(!loaded.recovery_reminder_dismissed);
    }

    /// Intent: the Listening choice page keeps showing this PC's measured time
    /// after the student changes a setting.
    #[test]
    fn a_save_from_an_older_screen_keeps_the_measured_times() {
        let current = Settings {
            measured_fast_seconds_per_hour: Some(1_081),
            measured_accurate_seconds_per_hour: Some(3_170),
            ..Settings::default()
        };
        let mut sent = Settings {
            language: "tl".into(),
            ..Settings::default()
        };
        sent.keep_measured(&current);
        assert_eq!(sent.measured_fast_seconds_per_hour, Some(1_081));
        assert_eq!(sent.measured_accurate_seconds_per_hour, Some(3_170));
        assert_eq!(sent.language, "tl");
    }
}
