# Talaris

[DESIGN.md](DESIGN.md) is the only source of design truth. Every interface change follows it.

## Before finishing any task

From the repository root, run `node scripts/check.mjs` and fix failures (exit 2, details on stderr).
Use `node scripts/check.mjs --full` for all desktop tests, Rust tests and Astro checks.
Hooks are scoped feedback, not a substitute for the final command: edit hooks judge what one edit can answer, and the Stop hook runs the rest. Trust them only in a trusted checkout.

- Use Git, Node 24, the Rust toolchain in `rust-toolchain.toml`, and `npm ci` in both `apps/desktop` and `apps/site` (`npm.cmd ci` in PowerShell).
- Update the pinned Rust toolchain in its own pull request.
- Windows uses MSVC and Edge. Ubuntu needs `pkg-config` and `libasound2-dev`; it checks core without the Windows desktop crate or CLI example. Full browser tests need Playwright Chromium there.
- Keep each new or changed source file at 1,000 lines or fewer. Split oversized files when touching them.
- Never weaken or change existing tests or assertions without explicit instruction. Add new tests for new behavior.
- Only for an authorized test edit, set `ALLOW_TEST_EDITS=1` for the local check and use the `allow-test-edits` pull request label for CI.
- Adding or removing the label reruns CI. Pushes to `main` permit merged test edits. Neither exception waives other checks.
- Before a push, `node scripts/check.mjs` guards the branch's commits since `origin/main` (or local `main`) and uncommitted changes, including untracked sources. It fails when the local `origin/main` or `main` has check script or rule configuration changes the branch lacks: rebase, then rerun it. Edit hooks guard uncommitted changes only. CI compares against the pull request base or previous main revision.

## Architecture

- Keep offline processing in `crates/core`, Windows integration in `apps/desktop/src-tauri`, the Vite UI in `apps/desktop/src` and Astro in `apps/site`.
- No network crates in core. Preserve the desktop `connect-src 'none'` policy.
- Handle failures explicitly. No production `unwrap`, `expect`, `panic!`, `#[allow]`, `any`, `@ts-ignore`, blanket disables or empty catches.
