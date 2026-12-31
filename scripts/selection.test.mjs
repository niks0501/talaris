// Intent: local branch selection must not re-authorize committed tests or lose Vite's HTML entry points.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { inventory, select } from "./affected.mjs";
import { allCoreIntegrationTargets, planChecks, selectionBase, selectionChanges, verifierTestFiles } from "./check.mjs";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
function checkout(t, paths) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris selection "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const path of paths) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    copyFileSync(join(root, path), join(cwd, path));
  }
  return cwd;
}

test("a cleared push base behaves like an absent base", () => {
  assert.deepEqual(selectionBase(root, ""), selectionBase(root, null));
});

test("a committed fixture rename selects both paths; edit hooks guard that commit only with an explicit base", t => {
  const fixture = "crates/core/tests/fixtures/review-before-checks.json";
  const renamed = "crates/core/tests/fixtures/review.json";
  const cwd = checkout(t, ["scripts/check.mjs", fixture]);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "seed");
  git("switch", "-qc", "feature");
  git("mv", fixture, renamed);
  git("commit", "-qm", "rename fixture");
  const { base } = selectionBase(cwd, null);
  assert.deepEqual(selectionChanges(cwd, base), [fixture, renamed].sort());
  const env = { ...process.env, ALLOW_TEST_EDITS: "" };
  delete env.CHECK_BASE;
  const hook = () => spawnSync(process.execPath, ["scripts/check.mjs", "--hook", "codex"], { cwd, env, input: "{}", encoding: "utf8" });
  const local = hook();
  assert.equal(local.status, 0, local.stderr);
  env.CHECK_BASE = base;
  assert.match(hook().stderr, /existing test changed/);
  delete env.CHECK_BASE;
  git("rm", renamed);
  assert.match(hook().stderr, /existing test changed/);
});

test("HTML entry points keep their browser owners without selecting unrelated units", () => {
  for (const entry of ["panel", "review", "components-page"]) {
    const changed = [`apps/desktop/src/${entry}.ts`];
    const options = { changed, files, windows: true, integrations: allCoreIntegrationTargets };
    const plan = select(planChecks(changed, options), options);
    assert.ok(plan.desktopTests.includes(`tests/${entry}.test.ts`), entry);
    assert.ok(!plan.desktopTests.includes("tests/engine.test.ts"), entry);
    assert.deepEqual(plan.fallback, []);
  }
});

test("Cargo target ownership is relative to the workspace reported by Cargo", t => {
  const cwd = checkout(t, files.filter(file => /^(?:Cargo\.(toml|lock)|(?:apps\/desktop\/src-tauri|crates\/core)\/(?:Cargo\.toml|build\.rs|src\/(?:main|lib)\.rs|tests\/[^/]+\.rs|examples\/[^/]+\.rs))$/.test(file)));
  const owned = inventory(files, allCoreIntegrationTargets, verifierTestFiles, cwd);
  assert.ok(owned.includes("crates/core/tests/quote_sequences.rs"));
});
