// Intent: CI tests a branch merged with main, so the finish check must reject a branch whose check
// scripts are older than a local main.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const stale = /lacks check script changes/;
const rule = "scripts/comments.mjs";
const rustRule = "scripts/rust-test-guard/src/main.rs";

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris stale "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  const commit = (branch, file, text = "export {};\n") => {
    git("switch", "-q", branch);
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git("add", "-A");
    git("commit", "-qm", `change ${file}`);
    git("switch", "-q", "feature");
  };
  const check = (args = [], extra = {}) => {
    const env = { ...process.env, ALLOW_TEST_EDITS: "" };
    for (const name of ["CHECK_BASE", "CI", "GITHUB_ACTIONS"]) delete env[name];
    return spawnSync(process.execPath, ["scripts/check.mjs", ...args], {
      cwd, env: { ...env, ...extra }, encoding: "utf8", input: JSON.stringify({ cwd, tool_name: "Edit" }),
    });
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(cwd, "scripts"));
  for (const name of ["check", "affected", "check-runner", "stale-branch"]) {
    copyFileSync(join(import.meta.dirname, `${name}.mjs`), join(cwd, `scripts/${name}.mjs`));
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  git("branch", "feature");
  commit("feature", "README.md", "# Talaris\n");
  return { git, commit, check };
}

test("a branch fails until it is rebased onto the main that has the newer check scripts", t => {
  const { git, commit, check } = checkout(t);
  assert.doesNotMatch(check().stderr, stale);
  commit("main", "DESIGN.md", "# Design\n");
  assert.doesNotMatch(check().stderr, stale, "main moved, but its check scripts did not");

  commit("main", rule);
  const behind = check();
  assert.equal(behind.status, 2);
  assert.match(behind.stderr, /lacks check script changes that are on main: scripts\/comments\.mjs\.[\s\S]*git rebase main\)/);
  assert.match(check(["--full"]).stderr, stale);

  git("rebase", "-q", "main");
  assert.doesNotMatch(check().stderr, stale);
});

test("the main that is further ahead is named, whether it is origin/main or the local one", t => {
  const { git, commit, check } = checkout(t);
  commit("main", rule);
  git("branch", "remote", "main");
  commit("remote", rustRule, "fn main() {}\n");
  git("update-ref", "refs/remotes/origin/main", "remote");
  assert.match(check().stderr, /on origin\/main: scripts\/comments\.mjs, scripts\/rust-test-guard\/src\/main\.rs\./);
  git("update-ref", "refs/remotes/origin/main", "main");
  git("update-ref", "refs/heads/main", "remote");
  assert.match(check().stderr, /on main: scripts\/comments\.mjs, scripts\/rust-test-guard\/src\/main\.rs\./);
});

test("the branch's own check scripts and a main change it already carries are not missing", t => {
  const { git, commit, check } = checkout(t);
  commit("feature", "scripts/dead-code.mjs");
  assert.doesNotMatch(check().stderr, stale);
  commit("main", rule);
  assert.match(check().stderr, stale);
  git("cherry-pick", "main");
  assert.doesNotMatch(check().stderr, stale);
});

test("edit hooks, previews, CI and a named base skip the comparison", t => {
  const { git, commit, check } = checkout(t);
  commit("main", rule);
  assert.match(check().stderr, stale);
  for (const host of ["claude", "codex", "antigravity"]) {
    const { stdout, stderr } = check(["--hook", host]);
    assert.doesNotMatch(stdout + stderr, stale, host);
  }
  assert.doesNotMatch(check(["--plan"]).stderr, stale);
  assert.doesNotMatch(check([], { GITHUB_ACTIONS: "true" }).stderr, stale);
  assert.doesNotMatch(check([], { CHECK_BASE: git("rev-parse", "HEAD~1") }).stderr, stale);
});
