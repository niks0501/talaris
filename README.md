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
- `apps/desktop` is the Windows tray app. It copies text privately and destroys
  the WebView2 instance when you close or hide its window.
- Talaris saves recordings encrypted on this PC about once a second and repairs
  interrupted recordings. Study cues stay on this PC, outside portable copies.
  Speaker edits never change the recognizer's `raw_transcript.json`.
- Talaris shares text with an AI app only when you ask. Claude, ChatGPT and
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

The Windows package brings `whisper-cli.exe` and the program and models that
guess who is speaking, but no speech model: after the microphone test, or later
under **Speech files** in Settings, you download the Fast and More accurate files
in your browser and add them. The offline installer brings both speech files too.
A build you make yourself has none of this until you run
`scripts/prepare-bundled-speech.ps1`, which downloads and verifies it. Without it
you can add your own engine and models in Settings, and speakers are not
guessed. Keep speech files and programs on a local drive, outside linked folders.
A model can be added from a USB drive. **Transcription engine** in Settings
shows **Found** for an available local choice or the bundled fallback.
An engine you add has to read the sound from its input,
as `whisper-cli -f -` does: Talaris never writes it a plain copy of a recording.
Talaris is not released yet. Technical testers can try an unsigned
[alpha pre-release](https://github.com/niks0501/talaris/releases), when one is listed;
read [how to install one](apps/site/src/content/docs/install.md#try-an-alpha-test-build)
first.

How to do each task in the app is written in the
[docs pages](apps/site/src/content/docs), which the website shows with search.

Redaction removes the words you list, email addresses and long numbers. It does
not find names by itself, so read the preview before pasting it anywhere.

## Design

See [DESIGN.md](DESIGN.md) and the [component gallery](apps/desktop/components.html)
at `/components.html` on the desktop development server.

## Website

The [site scripts](apps/site/package.json) use the desktop tokens, icons and logo.
Build inside this repository. Search works in the built preview, not the dev server.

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

Use Node.js 24 and stable Rust with rustfmt and Clippy. Install the locked dependencies
with `npm ci` (`npm.cmd ci` in PowerShell) in both `apps/desktop` and `apps/site`.
Run `node scripts/check.mjs` from the root for the fast checks, or add `--full` for
the desktop browser and release tests, Rust integration tests and Astro checks.
Both modes and scoped desktop checks type-check the app and its tests separately,
including browser and release tests even when they are not run. Only the test
project loads Node globals. Both modes also run the pinned Oxlint correctness
rules over tracked and unignored new JavaScript, TypeScript, JSX, TSX and Astro
files before compilation. Install it with the existing locked desktop dependencies
using `npm ci` in `apps/desktop`.

[CI](.github/workflows/ci.yml) builds the desktop app with MSVC on Windows and runs
the portable checks on Ubuntu with `libasound2-dev` and `pkg-config`. The desktop
crate and CLI example require Windows. Only run the ignored recording test on a
machine without a microphone.

Run `target/release/talaris-desktop.exe`, not plain `cargo run`, which expects
Vite on port 1420. For the engine alone, see the [CLI example](crates/core/examples/talaris-cli.rs).

See [Windows packaging](scripts/msix/README.md) for MSIX. For the offline installer,
run `scripts/prepare-bundled-speech.ps1`, then
`npx tauri build --config src-tauri/tauri.conf.bundle.json` in `apps/desktop`.
