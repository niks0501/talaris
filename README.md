<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/talaris-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/talaris-logo.svg" />
    <img alt="Talaris logo" src="assets/brand/talaris-logo.svg" width="220" />
  </picture>
</p>

# Talaris

An offline-first Windows tray utility for interview transcription, verified quotes, and local documents.

Designed for local speech recognition.

## What is here

- `crates/core` (`talaris-core`) is the offline engine for recording, recovery,
  bookmarks, import, local transcription, speaker review, and exports. It opens
  no network connection.
- `apps/desktop` (`talaris-desktop`) is the Tauri 2 Windows system tray shell
  with a compact on-demand panel (`Ctrl+Shift+Space`), live moment marking
  (`Ctrl+Shift+M`), background queue controls, private Windows clipboard copy
  (`ClipboardContentOptions`), redacted AI chat excerpt preview, and an optional
  expanded review view (marked-moments-first replay, boundary replay, word
  shifting, coded quote copy, local model manager, portable export, and
  explicit delete). Closing or hiding a window destroys its WebView2 instance so
  the tray process stays lightweight.

- Records the microphone to 16 kHz mono WAV, saved to disk about once a second,
  and repairs an unfinished recording on the next start.
- Keeps bookmarks made during an interview in `marks.json`.
- Imports WAV, M4A, MP3, FLAC and OGG (Vorbis). Opus is not supported.
- Transcribes in five-minute chunks with a local `whisper-cli.exe`, and can
  pause, resume or cancel.
- Lets you label speakers and move words between them; the recognizer's
  `raw_transcript.json` is never edited.
- Writes Word, Markdown, TXT, JSON, SRT and VTT files, coded quotes, and
  redacted excerpts to paste into an AI chat yourself.

Recognition needs two files you provide: `whisper-cli.exe` from a
[whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases) and a
multilingual Tiny, Base, Small or Medium `ggml` model. Talaris checks a model's
SHA-256 when it is imported.

Redaction removes the words you list, email addresses and long numbers. It does
not find names by itself, so read the preview before pasting it anywhere.

## Design

[DESIGN.md](DESIGN.md) is the only source of design truth for the interface. To
see every component in every state, in both themes:

```
cd apps/desktop
npm run dev
```

Then open `http://localhost:1420/components.html`.

## Website

`apps/site` is the product website, built with Astro as static files. It takes
the app's `tokens.css`, icons and logo, so build it from inside this repository.

```
cd apps/site
npm ci
npm run dev
```

`npm test` there builds the site and plays it in a browser (Edge on Windows).
The sample voice is made by `apps/site/voice/make-voice.py`.

## Build

You need stable Rust on Windows with the MSVC build tools and Node.js 24+.

```
cd apps/desktop
npm ci
npm run build
npx tauri build --no-bundle
cd ../..
```

Then run `target/release/talaris-desktop.exe` (do not use plain `cargo run`,
which expects the Vite development server on port 1420). For tests:

```
npm test --prefix apps/desktop
cargo test --locked --workspace
```

One test is skipped by default because it needs a computer with no microphone.
CI runs it; to run it yourself on such a computer:

```
cargo test --locked -p talaris-desktop -- --ignored --exact commands::tests::starting_without_a_microphone_is_refused_and_leaves_no_job
```

To try the core engine directly without the tray app:

```
cargo run --locked -p talaris-core --example talaris-cli
```

The last command lists what the example program can do.
