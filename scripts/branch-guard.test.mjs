// Intent: the finish check must flag an existing test edited in a branch commit, as CI does, without a named base.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const review = "apps/desktop/tests/review.test.ts";
const voice = "apps/desktop/tests/voice.test.ts";

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris branch "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  const commit = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git("add", "-A");
    git("commit", "-qm", `change ${file}`);
  };
  const check = (allow = "") => {
    const env = { ...process.env, ALLOW_TEST_EDITS: allow };
    delete env.CHECK_BASE;
    return spawnSync(process.execPath, ["scripts/check.mjs"], { cwd, env, encoding: "utf8" });
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(cwd, "scripts"));
  copyFileSync(join(root, "scripts/check.mjs"), join(cwd, "scripts/check.mjs"));
  commit(review, "// review\n");
  commit(voice, "// voice\n");
  return { git, commit, check };
}

test("a committed edit to an existing test fails the finish check until it is authorized", t => {
  const { git, commit, check } = checkout(t);
  git("switch", "-qc", "feature");
  commit("apps/desktop/tests/new.test.ts", "// new\n");
  assert.doesNotMatch(check().stderr, /existing test changed/);
  commit(review, "// review, edited\n");
  assert.equal(git("status", "--porcelain"), "");
  const denied = check();
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /review\.test\.ts: existing test changed/);
  assert.doesNotMatch(denied.stderr, /(?:new|voice)\.test\.ts: existing/);
  assert.doesNotMatch(check("1").stderr, /existing test changed/);
});

test("a stale local main neither hides the branch's edit nor blames it for merged ones", t => {
  const { git, commit, check } = checkout(t);
  git("switch", "-qc", "feature");
  commit(voice, "// voice, merged\n");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.doesNotMatch(check().stderr, /existing test changed/);
  commit(review, "// review, edited\n");
  const { stderr } = check();
  assert.match(stderr, /review\.test\.ts: existing test changed/);
  assert.doesNotMatch(stderr, /voice\.test\.ts/);
});

test("a branch without a main to compare says that its commits are not guarded", t => {
  const { git, check } = checkout(t);
  assert.doesNotMatch(check().stderr, /only uncommitted changes are guarded/);
  git("branch", "-m", "feature");
  assert.match(check().stderr, /only uncommitted changes are guarded/);
});
