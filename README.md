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
  (`ClipboardContentOptions`), Ask AI in Review, and an optional
  expanded review view (marked-moments-first replay, boundary replay, word
  shifting, coded quote copy, local model manager, portable export, and
  explicit delete). Closing or hiding a window destroys its WebView2 instance so
  the tray process stays lightweight.

- Records the microphone to 16 kHz mono sound, saved encrypted on this PC about
  once a second, and repairs an unfinished recording when saving it fails or on
  the next start.
- Keeps bookmarks made during an interview in `marks.json`.
- Study cues: replay from ten seconds before a mark, list locked passages as
  Revisit or Exam hint, and copy a masked preview privately. The list stays on
  this PC and is left out of portable copies.
- Imports WAV, M4A, AAC, MP4, MP3, FLAC, OGG, Opus and OGA.
- Transcribes in five-minute chunks with a local `whisper-cli.exe`, and can
  pause, resume or cancel.
- Lets you label speakers and move words between them; the recognizer's
  `raw_transcript.json` is never edited.
- Writes Word, Markdown, TXT, JSON, SRT and VTT files and coded quotes.
- Shares text with an AI app only when you ask. Claude, ChatGPT and
  Antigravity answer inside Talaris, which starts each company's own program
  (`claude -p`, `codex app-server`, `agy acp`) for one question, refuses what it
  asks to do and stops it after the answer. Claude Code must be Anthropic's
  signed program; Talaris reads none of its credentials, and sends it nothing on
  a PC with an organisation's Claude Code settings. It bills the way it is set
  up, which may be API charges. Up to three interviews can wait at once,
  and Sign in starts the company's own sign-in. Any other AI works by copy and
  paste. A question asked without internet is kept and sent only when you press
  Send now. Talaris checks every quote that comes back, keeps each answer beside
  its interview, and opens no network connection of its own. On Windows,
  Microsoft's WebView2 runtime may still contact Microsoft while a window is
  open and you are online; Talaris turns off its update, configuration and
  proxy lookups.

The Windows package and the offline installer bring the speech files with them:
`whisper-cli.exe`, two models, one for Fast and one for More accurate, and the
program and models that guess who is speaking. A build you make yourself has none
of them until you run `scripts/prepare-bundled-speech.ps1`, which downloads and
verifies them. Without it you can add your own engine and models in Settings, and
speakers are not guessed. An engine you add has to read the sound from its input,
as `whisper-cli -f -` does: Talaris never writes it a plain copy of a recording.
There is no public download yet.

How to do each task in the app is written in the
[docs pages](apps/site/src/content/docs), which the website shows with search.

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

`npm test` there builds the site and its search index, then plays it in a browser
(Edge on Windows). Search works in the built site (`npm run preview`), not in
`npm run dev`.
The sample voice is made by `apps/site/voice/make-voice.py`.
The tab icons and the social picture are made by `npm run pictures`; run it after the
logo or the top of the home page changes.

### How a change reaches the live site

The site is at <https://talaris-app.vercel.app>. Its address is `siteUrl` in
`apps/site/src/settings.ts`.

1. Open a pull request. If it touches the site, the **Website** check builds and tests
   it, and Vercel makes a preview that only the project's owner can open.
2. Merge it. Vercel builds `main` and puts it live once the **Website** check passes on
   that commit. A failing check leaves the last good version up.

A release needs no separate step: change the site's words or settings for it (the
Get page follows `storeUrl`) in a pull request, and merge that when the release is out.

## Build

You need stable Rust on Windows with the MSVC build tools and Node.js 24+.

```
cd apps/desktop
npm ci
npm run build
npx tauri build --no-bundle
cd ../..
```

To make the Windows package (MSIX) instead, with the Windows SDK installed, run
this from the repository root after `npm ci`:

```
node scripts/msix/package.mjs
```

[scripts/msix/README.md](scripts/msix/README.md) says what goes in it and how it
is checked. To make the offline installer, run
`scripts/prepare-bundled-speech.ps1`, then
`npx tauri build --config src-tauri/tauri.conf.bundle.json` in `apps/desktop`.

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
