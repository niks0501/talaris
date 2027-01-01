# Contributing to Talaris

Thank you for helping improve Talaris. This guide collects the repository layout, design system, website deploy workflow, and local build commands.

## Architecture

- `crates/core` (`talaris-core`) is the offline engine for recording, recovery, bookmarks, import, local transcription, speaker review, and exports. It opens no network connection.
- `apps/desktop` is the Windows tray app (`apps/desktop/src-tauri` for Windows integration and `apps/desktop/src` for the Vite UI). It copies text privately and destroys the WebView2 instance when you close or hide its window.
- `apps/site` is the Astro documentation and launch website.
- Recordings are saved encrypted on this PC about once a second, with recovery for interrupted recordings. Study cues stay on this PC, outside portable copies. Speaker edits never change the recognizer's `raw_transcript.json`.
- Ask AI runs only when the user asks: Claude, ChatGPT, and Antigravity use each company's own local program (`claude -p`, `codex app-server`, `agy acp`) for one question, refuse tool requests, and stop after the answer. On Windows, Microsoft's WebView2 runtime may still contact Microsoft while a window is open and online; Talaris turns off its update, configuration, and proxy lookups.

## Design

See [DESIGN.md](DESIGN.md) and the [component gallery](apps/desktop/components.html) at `/components.html` on the desktop development server.

## Website

The [site scripts](apps/site/package.json) use the desktop tokens, icons, and logo. Build inside this repository. Search works in the built preview, not the dev server.

### How a change reaches the live site

The site is at <https://talaris-app.vercel.app>. Its address is `siteUrl` in `apps/site/src/settings.ts`.

1. Open a pull request. If it touches the site, the **Website** check builds and tests it, and Vercel makes a preview that only the project's owner can open.
2. Merge it. Vercel builds `main` and puts it live once the **Website** check passes on that commit. A failing check leaves the last good version up.

A release needs no separate step: change the site's words or settings for it (the Get page follows `storeUrl`) in a pull request, and merge that when the release is out.

## Build

Use Node.js 24 and Rustup. Run `rustup toolchain install` from the repository root to install the pinned Rust version, rustfmt and Clippy. Install the locked dependencies with `npm ci` (`npm.cmd ci` in PowerShell) in both `apps/desktop` and `apps/site`.

Run `node scripts/check.mjs` from the root before finishing. It guards uncommitted changes and every commit since the branch left `origin/main` (local `main` without it, or a valid `CHECK_BASE`), so an edited existing test fails before the push as it would in CI. An authorized test edit needs `ALLOW_TEST_EDITS=1` on each run until it is merged. Work is selected from the uncommitted changes plus the committed difference from the local merge base with `main` (or `CHECK_BASE`). It never fetches, and it says so when there is no `main` to compare with. It fails before running any suite when the local `origin/main` or `main` has changes the branch lacks to the check scripts (`scripts/*.mjs` or `scripts/rust-test-guard`) or to the configuration their rules come from (`.oxlintrc.json`, `clippy.toml`, `rust-toolchain.toml`, the root `Cargo.toml`, and each app's `knip.json`, `oxlint-promises.json` and `tsconfig*.json`), because CI tests the branch merged with `main`: rebase, then run it again. Edit hooks, `--plan`, CI and runs with a valid `CHECK_BASE` skip that comparison. Missing or ambiguous history widens selection. An empty change or ordinary README edit still runs protections and checks the test inventory. Register new suites in `scripts/affected.mjs` or the verifier and Cargo lists in `scripts/check.mjs`. Unknown tests and missing owners fail the check.

Use `--plan` to inspect the commands, reasons and skips without running them. Add `--json` to preview or run for machine-readable output. A preview is not a pass. Hooks run in two steps and never run app suites. After each edit they run what that edit alone can answer: protected tests, file length, comments, ignored errors, test patterns, public metadata, invoke arguments, Oxlint without unused names, and the promise rules. A Rust-only edit skips the TypeScript linters. When the agent ends its turn, the Stop hook adds what needs the rest of a change: type checks, unused names, the page action map, unregistered invokes, test registration, formatting and unfinished Rust syntax. A Stop hook sends the agent back once, then lets it stop. Codex skips a new hook until you trust it in `/hooks`. A hook waits 20 seconds for another hook's run before it fails. On a branch that changes check scripts or other tooling they add repository-wide Oxlint and only the quick verifier tests listed in `hookVerifierTests` in `scripts/affected.mjs`, to stay inside their 60 second limit. The finish check runs every verifier test, so run the slow test of a check script yourself while you edit it. For desktop changes the Stop hook checks both TypeScript projects, including browser and release tests; only the test project loads Node globals. Finish runs affected tests, widening for shared inputs and unresolved dependencies. An edit to a desktop Rust source under `src-tauri/src` runs only the desktop and website suites that read Rust sources, plus the connection-policy and label checks. A suite that mentions Rust sources must be listed in `rustMentions` in `scripts/affected.mjs`. CI and `--full` keep broad checks including repository-wide Oxlint. Use `--full` for desktop browser and release tests, Rust integration tests and Astro checks.

Production changes are compared with the base and the index is checked separately. Split new or growing Rust and TypeScript functions over 150 lines. Use `async fn` or `#[tauri::command(async)]` for new commands: only synchronous names already present in the same base module are allowed. Desktop `invoke` calls must name a command in `generate_handler!` and pass its named arguments as a literal object. The guard compares the keys with the Rust signature, excluding Tauri-injected arguments. Handle errors rather than adding empty promise catches or discarding Rust calls. For intentionally best-effort operations, use `bestEffort(promise, reason)` in the desktop UI or put `// reason: ...` immediately above the Rust statement. Desktop type checks also run type-aware Oxlint for floating and misused promises. The TypeScript action check compares Review and panel HTML actions with their handler maps in both directions. Use literal action names in the views and register each in the corresponding map.

Desktop payloads come from Rust. Derive `ts_rs::TS` under `cfg(test)` in the desktop crate or the optional `typescript` feature in core. Register new top-level payloads in `commands/bindings.rs`; the generator follows nested types. Mark fields optional only when serialization can omit them. On Windows, run `UPDATE_DESKTOP_TYPES=1 cargo test --locked -p talaris-desktop --bins desktop_bindings_match_rust` in Git Bash and commit the resulting `apps/desktop/src/types.ts`. The Windows check compares the file without writing it. Large integers use TypeScript numbers for Tauri JSON. The source project checks indexed access and exact optional properties; the test project retains its separate fixture settings.

Dead code blocks from zero. Oxlint rejects unused variables and useless assignments (edit hooks check only the assignments; the Stop hook checks both), and both TypeScript projects reject unreachable code and unused labels. The finish and `--full` checks run `node scripts/dead-code.mjs` for code changes. It runs Knip over both apps, including exports that only tests use, and reads the sources for style classes, design tokens, icons, `api.ts` links and registered Tauri commands that nothing uses. The component gallery does not count as a use. Remove what it reports. If something has to stay, add it with its reason to the `exceptions` list in that script; an exception that no longer matches anything fails the check.

Comments block from zero too: docs go on a declaration or file header; any other comment starts with `WHY:` (at most three lines), `SAFETY:`, `reason:` or, in tests, `Intent:`, and `scripts/comments.mjs` says how to fix the rest.

On Windows, a finish or `--full` check that covers Rust also runs `node scripts/rust-dead-code.mjs`. Rust's own `dead_code` lint trusts every `pub` item of a library, so the script copies the desktop crate and the CLI example under `target/dead-code-rust` with `talaris-core` as a private module of each, and runs `cargo check` on the copies. It fails on a core item that neither program uses and on any unused desktop item; a use from tests alone does not count. It never edits the sources. Exceptions work as above, in the script's own `exceptions` list. A first run that has to compile the dependencies takes a few minutes; later runs take seconds.

Local checks run phases in sequence with at most two Cargo jobs, Rust test threads, Node file workers, Oxlint threads and `GOMAXPROCS=2` (limiting both native TypeScript and the type-aware Oxlint step), and one browser worker. Local desktop no-emit checks use the pinned `typescript-native` (7.1.2) CLI while the syntax parser, Astro check, app build, CI and `--full` keep the pinned legacy `typescript` (5.9.3) CLI explicitly. Set `CARGO_BUILD_JOBS`, `RUST_TEST_THREADS`, `CHECK_WORKERS`, `RAYON_NUM_THREADS` or `GOMAXPROCS` to `1` to lower the respective limit. A second check in the same worktree fails rather than running alongside the first. If a process is interrupted, verify that the PID recorded in the reported lock file is no longer running before removing the lock.

[CI](.github/workflows/ci.yml) builds the desktop app with MSVC on Windows and runs the portable checks on Ubuntu with `libasound2-dev` and `pkg-config`. The desktop crate and CLI example require Windows. Elsewhere, a Rust integration test file marked `#![cfg(windows)]` is reported as a platform skip instead of being run. Only run the ignored recording test on a machine without a microphone.

Run `target/release/talaris-desktop.exe`, not plain `cargo run`, which expects Vite on port 1420. For the engine alone, see the [CLI example](crates/core/examples/talaris-cli.rs).

### Speech files and local builds

The Windows package brings `whisper-cli.exe` and the program and models that guess who is speaking, but no speech model: after the microphone test, or later under **Speech files** in Settings, users download the Fast and More accurate files in their browser and add them. The offline installer brings both speech files too.

A build you make yourself has none of this until you run `scripts/prepare-bundled-speech.ps1`, which downloads and verifies it. Without it you can add your own engine and models in Settings, and speakers are not guessed. Keep speech files and programs on a local drive, outside linked folders. A model can be added from a USB drive. **Transcription engine** in Settings shows **Found** for an available local choice or the bundled fallback. An engine you add has to read the sound from its input, as `whisper-cli -f -` does: Talaris never writes it a plain copy of a recording.

### Windows packaging and offline installer

See [Windows packaging](scripts/msix/README.md) for MSIX. For the offline installer, run `scripts/prepare-bundled-speech.ps1`, then `npx tauri build --config src-tauri/tauri.conf.bundle.json` in `apps/desktop`.
