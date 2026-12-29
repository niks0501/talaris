// Node strips types, so the edit hook must catch stale Ask fixtures before the suite runs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");

test("a scoped desktop edit rejects a missing share stage and an incompatible host callback", t => {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris fixture types "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const desktop = join(cwd, "apps/desktop");
  mkdirSync(join(desktop, "tests"), { recursive: true });
  writeFileSync(join(cwd, ".gitignore"), "apps/desktop/node_modules\n");
  for (const path of [
    ".oxlintrc.json", "scripts/check.mjs", "apps/desktop/src", "apps/desktop/tests/appearance.test.ts",
    "apps/desktop/tsconfig.json", "apps/desktop/tsconfig.tests.json",
  ]) {
    cpSync(join(root, path), join(cwd, path), { recursive: true });
  }
  symlinkSync(join(root, "apps/desktop/node_modules"), join(desktop, "node_modules"), "junction");
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q");
  git("add", ".");
  const base = git("write-tree");
  writeFileSync(join(desktop, "tests/ask-fixture.ts"), `
    import type { AskStatusDto } from "../src/types.ts";
    import type { AskHost } from "../src/ask-ai-control.ts";
    export const active: AskStatusDto["active"] = { app: "ChatGPT", record_id: "one", job_id: "library" };
    export const showing: AskHost["showing"] = () => {};
  `);
  const result = spawnSync(process.execPath, ["scripts/check.mjs", "--hook", "codex"], {
    cwd, encoding: "utf8", input: JSON.stringify({ cwd }),
    env: { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "" },
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /ask-fixture\.ts[^\n]*Property 'stage' is missing/);
  assert.match(result.stderr, /ask-fixture\.ts[^\n]*void[^\n]*boolean/);
});
