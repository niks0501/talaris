// The shared-types audit requires Rust-only argument changes to reject unchanged invokes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changes, guardApp } from "./check.mjs";

test("play_from checks camelCase keys in both directions and excludes Tauri state", t => {
  const cwd = mkdtempSync(join(tmpdir(), "talaris-invoke-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const desktop = join(cwd, "apps/desktop");
  const rust = join(desktop, "src-tauri/src");
  mkdirSync(rust, { recursive: true });
  mkdirSync(join(desktop, "src"));
  git("init", "-q");
  writeFileSync(join(rust, "main.rs"), "fn main() { tauri::generate_handler![commands::play_from]; }");
  const command = "#[tauri::command] async fn play_from(state: State<'_, AppState>, job_id: String, start_ms: u64) {}";
  const source = join(rust, "commands.rs");
  const api = join(desktop, "src/api.ts");
  writeFileSync(source, command);
  writeFileSync(api, 'invoke<void>("play_from", { startMs: position, jobId });');
  git("add", ".");
  const base = git("write-tree");
  const check = () => guardApp(cwd, base, changes(cwd, base));
  writeFileSync(source, command.replace("start_ms", "offset_ms"));
  git("add", ".");
  writeFileSync(source, command);
  assert.throws(check, /staged.*play_from.*offsetMs.*startMs/);
  git("add", ".");
  writeFileSync(api, 'invoke("play_from", { jobId, startMs, state });');
  assert.throws(check, /play_from.*state/);
  writeFileSync(api, 'invoke("play_from", { jobId });');
  assert.throws(check, /play_from.*startMs/);
  writeFileSync(api, 'invoke("play_from", { startMs, jobId });');
  check();
});
