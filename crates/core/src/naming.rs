//! Pure offline filename normalization for single-file audio import suggestions.

use std::path::Path;

const MAX_NAME_CHARS: usize = 80;

const GENERIC_EXACT: &[&str] = &[
    "recording",
    "audio",
    "voice",
    "voice note",
    "voice recording",
    "voice memo",
    "new recording",
    "untitled",
    "untitled recording",
    "memo",
    "track",
    "sound",
    "clip",
    "file",
    "download",
    "note",
    "interview",
    "call",
    "call recording",
];

const GENERIC_PREFIXES: &[&str] = &[
    "new recording",
    "voice recording",
    "voice note",
    "voice memo",
    "call recording",
    "recording",
    "audioclip",
    "whatsapp audio",
    "whatsapp ptt",
    "audio",
    "voice",
    "memo",
    "track",
    "sound",
    "clip",
    "ptt",
    "aud",
    "rec",
    "img",
    "vid",
    "call",
    "file",
];

/// Suggests a readable recording name from an imported file name, or `None` for
/// generic phone, messenger, or recorder codes.
///
/// The result is always safe for `Manifest::display_name`: 1 to 80 Unicode
/// scalar values with no control characters.
pub fn suggest_name_from_filename(input: &str) -> Option<String> {
    let base = file_base_name(input).trim();
    if base.is_empty() || base.starts_with('.') || base.chars().any(char::is_control) {
        return None;
    }

    let stem = strip_extension(base);
    if stem.is_empty() {
        return None;
    }

    if is_generic_code(stem) {
        return None;
    }

    let cleaned = normalize_stem(stem);
    if cleaned.is_empty() || !cleaned.chars().any(char::is_alphanumeric) {
        return None;
    }

    let lower = cleaned.to_lowercase();
    if is_generic_normalized(&lower) {
        return None;
    }

    let clamped: String = cleaned.chars().take(MAX_NAME_CHARS).collect();
    let final_name = clamped.trim().trim_end_matches(['-', '_', '.']).trim();
    if final_name.is_empty() || !final_name.chars().any(char::is_alphanumeric) {
        return None;
    }
    Some(final_name.to_string())
}

fn file_base_name(input: &str) -> &str {
    let trimmed = input.trim();
    let after_slash = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    Path::new(after_slash)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(after_slash)
}

fn strip_extension(name: &str) -> &str {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return name;
    };
    let looks_like_ext = !stem.is_empty()
        && (1..=5).contains(&ext.len())
        && ext.chars().all(|c| c.is_ascii_alphanumeric());
    if looks_like_ext { stem } else { name }
}

fn normalize_stem(stem: &str) -> String {
    let mut out = String::with_capacity(stem.len());
    let mut pending_space = false;
    for ch in stem.chars() {
        if ch == '_' || ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out.trim().trim_matches(['-', '.']).trim().to_string()
}

fn is_generic_code(stem: &str) -> bool {
    let lower = stem.trim().to_ascii_lowercase();
    let no_copy = strip_copy_suffix(&lower);

    if is_uuid_like(no_copy) {
        return true;
    }
    if no_copy.starts_with("ptt-")
        || no_copy.starts_with("aud-")
        || no_copy.starts_with("audioclip-")
    {
        return true;
    }
    if no_copy.starts_with("whatsapp audio ") || no_copy.starts_with("whatsapp ptt ") {
        return true;
    }
    false
}

fn is_generic_normalized(lower: &str) -> bool {
    let no_copy = strip_copy_suffix(lower);
    if GENERIC_EXACT.contains(&no_copy) {
        return true;
    }
    if is_only_digits_and_separators(no_copy) {
        return true;
    }
    for prefix in GENERIC_PREFIXES {
        if let Some(rest) = no_copy.strip_prefix(prefix) {
            let trimmed = rest.trim_start_matches(|c: char| {
                c.is_whitespace() || c == '-' || c == '_' || c == '.'
            });
            if trimmed.is_empty() || is_only_digits_and_separators(trimmed) {
                return true;
            }
            if let Some(wa) = trimmed.strip_prefix("wa")
                && is_only_digits_and_separators(wa)
            {
                return true;
            }
        }
    }
    false
}

fn strip_copy_suffix(s: &str) -> &str {
    let mut cur = s.trim();
    loop {
        if let Some(without_copy) = cur.strip_suffix(" - copy") {
            cur = without_copy.trim();
            continue;
        }
        if let Some(without_copy) = cur.strip_suffix(" copy") {
            cur = without_copy.trim();
            continue;
        }
        if let Some(without_close) = cur.strip_suffix(')')
            && let Some((before, inside)) = without_close.rsplit_once('(')
            && !inside.is_empty()
            && inside.chars().all(|c| c.is_ascii_digit())
        {
            cur = before.trim();
            continue;
        }
        return cur;
    }
}

fn is_only_digits_and_separators(s: &str) -> bool {
    let mut saw_digit = false;
    for ch in s.chars() {
        if ch.is_ascii_digit() {
            saw_digit = true;
        } else if ch.is_whitespace() || matches!(ch, '-' | '_' | '.' | ':' | '(' | ')') {
            continue;
        } else {
            return false;
        }
    }
    saw_digit
}

fn is_uuid_like(s: &str) -> bool {
    let hex_count = s.chars().filter(|c| c.is_ascii_hexdigit()).count();
    let only_hex_dash = s.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    only_hex_dash && hex_count >= 16 && s.contains('-')
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: readable lecture and interview filenames normalize cleanly for the suggestion chip.
    #[test]
    fn suggests_clean_names_for_descriptive_files() {
        assert_eq!(
            suggest_name_from_filename("Biology_lecture_week_4.m4a").as_deref(),
            Some("Biology lecture week 4")
        );
        assert_eq!(
            suggest_name_from_filename(r"C:\Users\me\Clinic  follow-up_part_2.wav").as_deref(),
            Some("Clinic follow-up part 2")
        );
        assert_eq!(
            suggest_name_from_filename("/tmp/Taglish interview — market.opus").as_deref(),
            Some("Taglish interview — market")
        );
        assert_eq!(
            suggest_name_from_filename("   _My__Notes_.flac").as_deref(),
            Some("My Notes")
        );
        assert_eq!(
            suggest_name_from_filename("café_notes.mp3").as_deref(),
            Some("café notes")
        );
    }

    /// Intent: generic phone, messenger, and recorder filenames produce no chip.
    #[test]
    fn skips_generic_phone_and_recorder_codes() {
        for raw in [
            "PTT-20260412-WA0003.opus",
            "PTT-20260412-WA0003 (1).opus",
            "AUD-20260412-WA0007.m4a",
            "WhatsApp Audio 2026-04-12 at 10.30.00 AM.mp4",
            "WhatsApp Ptt 2026-04-12 at 10.30.00.ogg",
            "audioclip-1744444200000-42000.mp4",
            "New Recording 12.m4a",
            "Recording (3).wav",
            "recording_20260412_103000.wav",
            "Voice 001.m4a",
            "voice_2026-04-12.aac",
            "2026-04-12_10-30-00.wav",
            "123456789.mp3",
            "550e8400-e29b-41d4-a716-446655440000.wav",
            "untitled.wav",
            "audio.m4a",
            "clip - copy.ogg",
            "---.wav",
            ".hidden",
            "",
        ] {
            assert_eq!(suggest_name_from_filename(raw), None, "raw={raw}");
        }
    }

    /// Intent: control characters are rejected and long Unicode names clamp to 80 characters.
    #[test]
    fn rejects_control_chars_and_clamps_unicode_length() {
        assert_eq!(suggest_name_from_filename("bad\nname.wav"), None);
        assert_eq!(suggest_name_from_filename("bad\0name.wav"), None);
        let long = format!("{}.m4a", "é".repeat(120));
        let cleaned = suggest_name_from_filename(&long).unwrap();
        assert_eq!(cleaned.chars().count(), 80);
    }

    /// Intent: descriptive names that start with a generic word stay suggested.
    #[test]
    fn keeps_descriptive_names_starting_with_common_words() {
        assert_eq!(
            suggest_name_from_filename("Recording_with_Dean_Santos.m4a").as_deref(),
            Some("Recording with Dean Santos")
        );
        assert_eq!(
            suggest_name_from_filename("Audio_ethics_briefing.mp3").as_deref(),
            Some("Audio ethics briefing")
        );
        assert_eq!(
            suggest_name_from_filename("Interview_04_market_vendors.wav").as_deref(),
            Some("Interview 04 market vendors")
        );
    }
}
