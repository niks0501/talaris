/**
 * What the home page says works. `checked` rows were read in the app's code and its tests;
 * `evidence` names where, so the next release can look again.
 */
export interface Claim {
  text: string;
  state: "checked" | "not-yet";
  /** The docs page that explains it; null for work that has no page yet. */
  docs: string | null;
  evidence: string;
}

export const claims: Claim[] = [
  { text: "Works with no internet after the download", state: "checked", docs: "files", evidence: "tauri.conf.json sets connect-src 'none'; neither Cargo.toml has a web client; WebView2 browser process may still contact Microsoft when online" },
  { text: "Hears Filipino, English and Taglish", state: "checked", docs: "listening", evidence: "whisper_language in crates/core/src/engine.rs" },
  { text: "Keeps a recording when the PC turns off", state: "checked", docs: "record", evidence: "recover_unfinished in crates/core/src/recording.rs and its tests" },
  { text: "Asks you to hear a quote before you lock it", state: "checked", docs: "check", evidence: "soundsRight in apps/desktop/src/review.ts" },
  { text: "Saves your themes for Word and Excel", state: "checked", docs: "save", evidence: "crates/core/src/theme_export.rs and its tests" },
  { text: "Waits for the sound to end before you lock", state: "checked", docs: "check", evidence: "await_passage in apps/desktop/src-tauri/src/commands.rs marks a passage heard only when its sound reached the end" },
  { text: "Listens to your key moments twice", state: "checked", docs: "second-listen", evidence: "step in apps/desktop/src-tauri/src/second_listen.rs and plan_moments in crates/core/src/second_listen.rs" },
  { text: "Guesses who is speaking", state: "checked", docs: "speakers", evidence: "guess in apps/desktop/src-tauri/src/speaker_guess.rs; scripts/prepare-bundled-speech.ps1 puts the helper and its models in the installer" },
  { text: "Follows class lectures and group meetings", state: "not-yet", docs: null, evidence: "not built" },
  { text: "Writes a methods note for Chapter 3", state: "checked", docs: "save", evidence: "chapterNoteText in apps/desktop/src/chapter-note.ts and its tests" },
];
