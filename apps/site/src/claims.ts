/**
 * What the home page says works. `checked` rows were read in the app's code and its tests;
 * `evidence` names where, and `targets` points at verifiable files and symbols so checks
 * fail if an implementation or docs destination disappears or reverses state.
 */
export type ClaimId =
  | "offline-after-setup"
  | "languages"
  | "crash-recovery"
  | "hear-before-lock"
  | "theme-export"
  | "wait-for-sound-end"
  | "second-listen"
  | "speaker-guess"
  | "lectures-and-meetings"
  | "chapter-note";

export type ClaimState = "checked" | "not-yet";

export interface EvidenceTarget {
  /** Path relative to the repository root. */
  path: string;
  /** Exact identifier or configuration token that must remain present in that file. */
  symbol: string;
}

export interface Claim {
  id: ClaimId;
  text: string;
  state: ClaimState;
  /** The docs page slug that explains it; null for work that has no page yet. */
  docs: string | null;
  evidence: string;
  /** Verifiable source or config locations backing a checked claim; empty for planned work. */
  targets: readonly EvidenceTarget[];
}

export const claims: readonly Claim[] = [
  {
    id: "offline-after-setup",
    text: "Works with no internet once set up",
    state: "checked",
    docs: "files",
    evidence: "tauri.conf.json sets connect-src 'none'; neither Cargo.toml has a web client; WebView2 browser process may still contact Microsoft when online",
    targets: [
      { path: "apps/desktop/src-tauri/tauri.conf.json", symbol: "connect-src 'none'" },
      { path: "apps/desktop/src-tauri/src/main.rs", symbol: "WEBVIEW2_BROWSER_ARGS" },
    ],
  },
  {
    id: "languages",
    text: "Hears Filipino, English and Taglish",
    state: "checked",
    docs: "listening",
    evidence: "whisper_language in crates/core/src/engine.rs",
    targets: [
      { path: "crates/core/src/engine.rs", symbol: "pub fn whisper_language" },
    ],
  },
  {
    id: "crash-recovery",
    text: "Keeps a recording when the PC turns off",
    state: "checked",
    docs: "record",
    evidence: "recover_unfinished in crates/core/src/recording.rs and its tests",
    targets: [
      { path: "crates/core/src/recording.rs", symbol: "pub fn recover_unfinished" },
    ],
  },
  {
    id: "hear-before-lock",
    text: "Asks you to hear a quote before you lock it",
    state: "checked",
    docs: "check",
    evidence: "soundsRight in apps/desktop/src/review-quotes.ts",
    targets: [
      { path: "apps/desktop/src/review-quotes.ts", symbol: "async function soundsRight" },
    ],
  },
  {
    id: "theme-export",
    text: "Saves your themes for Word and Excel",
    state: "checked",
    docs: "save",
    evidence: "crates/core/src/theme_export.rs and its tests",
    targets: [
      { path: "crates/core/src/theme_export.rs", symbol: "pub fn build_theme_export_table" },
      { path: "crates/core/src/theme_export.rs", symbol: "pub fn render_theme_csv" },
    ],
  },
  {
    id: "wait-for-sound-end",
    text: "Waits for the sound to end before you lock",
    state: "checked",
    docs: "check",
    evidence: "await_passage in apps/desktop/src-tauri/src/commands.rs marks a passage heard only when its sound reached the end",
    targets: [
      { path: "apps/desktop/src-tauri/src/commands.rs", symbol: "pub async fn await_passage" },
    ],
  },
  {
    id: "second-listen",
    text: "Listens to your key moments twice",
    state: "checked",
    docs: "second-listen",
    evidence: "step in apps/desktop/src-tauri/src/second_listen.rs and plan_moments in crates/core/src/second_listen.rs",
    targets: [
      { path: "apps/desktop/src-tauri/src/second_listen.rs", symbol: "fn step(" },
      { path: "crates/core/src/second_listen.rs", symbol: "pub fn plan_moments" },
    ],
  },
  {
    id: "speaker-guess",
    text: "Guesses who is speaking",
    state: "checked",
    docs: "speakers",
    evidence: "guess in apps/desktop/src-tauri/src/speaker_guess.rs; scripts/prepare-bundled-speech.ps1 puts the helper and its models in the installer",
    targets: [
      { path: "apps/desktop/src-tauri/src/speaker_guess.rs", symbol: "fn guess(" },
      { path: "scripts/prepare-bundled-speech.ps1", symbol: "talaris-speaker.exe" },
    ],
  },
  {
    id: "lectures-and-meetings",
    text: "Follows class lectures and group meetings",
    state: "not-yet",
    docs: null,
    evidence: "not built",
    targets: [],
  },
  {
    id: "chapter-note",
    text: "Writes a methods note for Chapter 3",
    state: "checked",
    docs: "save",
    evidence: "chapterNoteText in apps/desktop/src/chapter-note.ts and its tests",
    targets: [
      { path: "apps/desktop/src/chapter-note.ts", symbol: "export function chapterNoteText" },
    ],
  },
];

export function claimById(id: string, list: readonly Claim[] = claims): Claim | undefined {
  return list.find((claim) => claim.id === id);
}
