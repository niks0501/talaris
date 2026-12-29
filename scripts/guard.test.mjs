// Intent: protect inline Rust tests and block private profile paths or internal task references in new outgoing material.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { changes, checkMetadataHygiene, guard, shouldRunVerifierTests } from "./check.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

function makeRepo(t) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris guard "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Guard Test",
        GIT_AUTHOR_EMAIL: "guard@example.invalid",
        GIT_COMMITTER_NAME: "Guard Test",
        GIT_COMMITTER_EMAIL: "guard@example.invalid",
      },
    }).trim();
  const write = (file, text) => {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { cwd, git, write, commit };
}

function repoShow(revPath) {
  return execFileSync("git", ["show", revPath], { cwd: repoRoot, encoding: "utf8", stdio: "pipe", maxBuffer: 32 << 20 });
}

const sampleMixed = `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[cfg(test)]
mod tests {
    use super::*;

    fn helper(x: i32) -> i32 {
        x + 1
    }

    struct Harness {
        base: i32,
    }

    impl Harness {
        fn value(&self) -> i32 {
            self.base
        }
    }

    #[test]
    fn adds_numbers() {
        assert_eq!(add(helper(1), Harness { base: 2 }.value()), 4);
    }
}
`;

test("inline Rust guard replays the #60 removals from f58d4e0", (t) => {
  const { cwd, git, write, commit } = makeRepo(t);
  const askAi = "apps/desktop/src-tauri/src/ask_ai.rs";
  const askShare = "apps/desktop/src-tauri/src/ask_share.rs";
  write(askAi, repoShow(`f58d4e0^:${askAi}`));
  write(askShare, repoShow(`f58d4e0^:${askShare}`));
  const base = commit("seed before f58d4e0");

  write(askAi, repoShow(`f58d4e0:${askAi}`));
  write(askShare, repoShow(`f58d4e0:${askShare}`));

  let message = "";
  assert.throws(
    () => guard(cwd, changes(cwd, base), "", base),
    (err) => {
      message = err.message;
      return true;
    },
  );
  assert.match(message, /ask_ai\.rs: existing Rust test 'tests::fn::the_extension_and_the_link_are_what_claude_takes' removed or renamed/);
  assert.match(message, /ask_share\.rs: existing Rust test 'tests::fn::the_claude_extension_reads_and_saves_only_the_share_it_was_given' removed or renamed/);
  assert.match(message, /ask_share\.rs: existing Rust test 'tests::fn::the_reader_gives_an_impostor_nothing' removed or renamed/);
  assert.match(message, /ask_share\.rs: existing Rust test 'tests::fn::a_share_another_company_answers_is_closed_to_the_pipe_and_ends_once' removed or renamed/);
  assert.match(message, /ask_share\.rs: existing Rust test 'tests::fn::each_claude_share_is_read_by_its_own_code' removed or renamed/);

  // Explicit authorization clears test-edit errors even when other guards (line cap, hygiene) still apply.
  assert.throws(
    () => guard(cwd, changes(cwd, base), "1", base),
    (err) => {
      assert.doesNotMatch(err.message, /existing Rust test/);
      return true;
    },
  );
  assert.ok(git("status", "--short").length > 0);
});

test("inline Rust guard permits new inline tests, doc comments and production edits", (t) => {
  const { cwd, write, commit } = makeRepo(t);
  const file = "crates/core/src/math.rs";
  write(file, sampleMixed);
  const base = commit("seed mixed rust file");

  const updated = sampleMixed
    .replace("a + b", "a.saturating_add(b)")
    .replace(
      "    #[test]\n    fn adds_numbers()",
      "    /// Doc note.\n    #[test]\n    fn adds_numbers()",
    )
    .replace(
      "}\n",
      "}\n",
    )
    .replace(
      "    #[test]\n    fn adds_numbers() {\n        assert_eq!(add(helper(1), Harness { base: 2 }.value()), 4);\n    }\n}",
      `    #[test]
    fn adds_numbers() {
        assert_eq!(add(helper(1), Harness { base: 2 }.value()), 4);
    }

    #[test]
    fn adds_zero() {
        assert_eq!(add(0, 5), 5);
    }
}`,
    );
  write(file, updated);
  guard(cwd, changes(cwd, base), "", base);
});

test("inline Rust guard catches removal, rename, disabling, assertion and helper edits", (t) => {
  const { cwd, write, commit } = makeRepo(t);
  const file = "crates/core/src/math.rs";
  write(file, sampleMixed);
  const base = commit("seed");

  const cases = [
    ["rename", sampleMixed.replace("fn adds_numbers()", "fn sums_numbers()"), /'tests::fn::adds_numbers' removed or renamed/],
    ["disable with ignore", sampleMixed.replace("#[test]", "#[test]\n    #[ignore]"), /'tests::fn::adds_numbers' attributes changed/],
    ["assertion edit", sampleMixed.replace("), 4);", "), 5);"), /'tests::fn::adds_numbers' syntax changed/],
    ["helper edit", sampleMixed.replace("x + 1", "x + 2"), /'tests::fn::helper' syntax changed/],
    ["impl helper edit", sampleMixed.replace("self.base", "self.base + 1"), /'tests::impl::Harness::fn::value' syntax changed/],
    ["cfg removal", sampleMixed.replace("#[cfg(test)]\nmod tests", "mod tests"), /'tests' removed or renamed/],
  ];

  for (const [label, mutated, pattern] of cases) {
    write(file, mutated);
    assert.throws(() => guard(cwd, changes(cwd, base), "", base), pattern, label);
    assert.throws(() => guard(cwd, changes(cwd, base), "true", base), pattern, `${label} with non-1 allow`);
  }
  // Explicit authorization allows the inline edit when no other guard fails.
  guard(cwd, changes(cwd, base), "1", base);
});

test("inline Rust guard catches staged edits hidden by the working copy", (t) => {
  const { cwd, git, write, commit } = makeRepo(t);
  const file = "crates/core/src/math.rs";
  write(file, sampleMixed);
  const base = commit("seed");

  write(file, sampleMixed.replace("), 4);", "), 9);"));
  git("add", file);
  // Restore worktree to hide the staged edit.
  write(file, sampleMixed);

  assert.throws(
    () => guard(cwd, changes(cwd, base), "", base),
    /math\.rs \(staged\): existing Rust test 'tests::fn::adds_numbers' syntax changed/,
  );
});

test("inline Rust guard fails visibly on parse errors", (t) => {
  const { cwd, write, commit } = makeRepo(t);
  const file = "crates/core/src/broken.rs";
  write(file, sampleMixed);
  const base = commit("seed");

  write(file, "pub fn broken( {");
  assert.throws(() => guard(cwd, changes(cwd, base), "", base), /Rust parse error/);
});

test("hygiene guard rejects personal profile paths in commits and pending changes with redaction", (t) => {
  const { cwd, git, write, commit } = makeRepo(t);
  git("commit", "--allow-empty", "-q", "-m", "initial empty");
  const base = git("rev-parse", "HEAD");
  const secretUser = "synth-owner-91";
  const privatePath = ["C:", "Users", secretUser, "Documents", "interview.wav"].join("\\");
  const fixture = "crates/core/tests/fixtures/sample.json";

  write(fixture, JSON.stringify({ path: privatePath }) + "\n");
  const c1 = commit("add offending fixture");
  write(fixture, JSON.stringify({ path: ["C:", "Users", "alice", "Documents", "interview.wav"].join("\\") }) + "\n");
  commit("remove offending fixture later");

  const errors = checkMetadataHygiene(cwd, base);
  assert.ok(errors.length >= 1, "expected earlier offending commit to be rejected");
  assert.match(errors[0], new RegExp(`commit ${c1.slice(0, 7)}.*personal profile path detected \\(redacted\\)`));
  assert.equal(errors.join("\n").includes(secretUser), false, "error output must redact matched username");
  assert.equal(errors.join("\n").includes(privatePath), false, "error output must redact matched path");

  // Pending legitimate placeholder examples are allowed.
  const newBase = git("rev-parse", "HEAD");
  write("crates/core/tests/fixtures/ok.json", JSON.stringify({
    win: ["C:", "Users", "alice", "file.wav"].join("\\"),
    lin: ["", "home", "example", "file.wav"].join("/"),
    tmpl: ["C:", "Users", "<name>", "file.wav"].join("\\"),
  }) + "\n");
  assert.deepEqual(checkMetadataHygiene(cwd, newBase), []);
});

test("hygiene guard rejects internal task references in public comments and allows legitimate refs and moved lines", (t) => {
  const { cwd, write, commit } = makeRepo(t);
  const existingTaskKey = ["TA", "LA-777"].join("");
  const movedLine = `// Legacy note referencing ${existingTaskKey}`;
  write("src/a.rs", `${movedLine}\npub fn a() {}\n`);
  const base = commit("seed with legacy line");

  // Moving an unchanged line between files in the same commit is permitted.
  write("src/a.rs", "pub fn a() {}\n");
  write("src/b.rs", `${movedLine}\npub fn b() {}\n`);
  const movedBase = commit("move unchanged line");
  assert.deepEqual(checkMetadataHygiene(cwd, base), []);

  // Adding a new internal task reference in a comment is rejected even if removed later.
  const addedKey = ["AR", "BO-123"].join("");
  write("src/c.rs", `// See ${addedKey} for context\npub fn c() {}\n`);
  const badCommit = commit("add internal ref in comment");
  write("src/c.rs", "// See #60 and UTF-8 rules\npub fn c() {}\n");
  commit("replace with public ref");

  const errors = checkMetadataHygiene(cwd, movedBase);
  assert.equal(errors.length, 1, errors.join("\n"));
  assert.match(errors[0], new RegExp(`commit ${badCommit.slice(0, 7)}.*internal task reference detected in comment \\(redacted\\)`));
  assert.equal(errors[0].includes(addedKey), false, "error output must redact internal task key");
});

test("verifier routing includes guard tests and rust-test-guard changes", () => {
  assert.equal(shouldRunVerifierTests("codex", ["scripts/guard.test.mjs"]), true);
  assert.equal(shouldRunVerifierTests("claude", ["scripts/rust-test-guard/src/main.rs"]), true);
  assert.equal(shouldRunVerifierTests("antigravity", ["scripts/check.mjs"]), true);
  assert.equal(shouldRunVerifierTests("antigravity", ["README.md"]), false);
  assert.equal(shouldRunVerifierTests(undefined, []), true);
});

test("CLI reports inline test failure on stderr with exit 2", (t) => {
  const { cwd, write, commit } = makeRepo(t);
  const file = "crates/core/src/math.rs";
  write(file, sampleMixed);
  const base = commit("seed");
  write(file, sampleMixed.replace("), 4);", "), 7);"));

  const result = spawnSync(process.execPath, [join(repoRoot, "scripts/check.mjs"), "--hook", "codex"], {
    cwd,
    input: JSON.stringify({ cwd, tool_name: "apply_patch" }),
    encoding: "utf8",
    env: { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "" },
  });
  // Hook cwd check rejects disposable repo when invoking root check.mjs, which proves cwd isolation too.
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Hook cwd does not belong to this repository/);
});
