// Intent: CI tests a branch merged with main, so the finish check must reject a branch that lacks a
// rule configuration change on a local main, such as Oxlint, promise or Clippy rules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { requireCurrentChecks } from "./stale-branch.mjs";

const root = resolve(import.meta.dirname, "..");
const ruleEdits = [
  [".oxlintrc.json", '"correctness": "error"', '"correctness": "error", "suspicious": "error"'],
  ["Cargo.toml", 'dbg_macro = "deny"', 'dbg_macro = "deny"\nprint_stdout = "deny"'],
  ["apps/desktop/knip.json", '"ignoreExportsUsedInFile": true', '"ignoreExportsUsedInFile": false'],
  ["apps/desktop/oxlint-promises.json", '"correctness": "off"', '"correctness": "error"'],
  ["apps/desktop/tsconfig.json", '"strict": true', '"strict": true, "noPropertyAccessFromIndexSignature": true'],
  ["apps/desktop/tsconfig.tests.json", '"exactOptionalPropertyTypes": false', '"exactOptionalPropertyTypes": true'],
  ["apps/site/knip.json", '"ignoreExportsUsedInFile": true', '"ignoreExportsUsedInFile": false'],
  ["apps/site/tsconfig.json", '"noImplicitReturns": true', '"noImplicitReturns": true, "exactOptionalPropertyTypes": true'],
  ["clippy.toml", "allow-dbg-in-tests = true", "allow-dbg-in-tests = false"],
  ["rust-toolchain.toml", /channel = ".*"/, 'channel = "0.0.0"'],
];
const appPackage = ["apps/desktop/package.json", /\s*$/, "\n\n"];
const script = ["scripts/comments.mjs", /\s*$/, "\n\nexport {};\n"];

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris rules "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" });
  const changeMain = edits => {
    git("switch", "-q", "main");
    for (const [file, from, to] of edits) {
      const before = readFileSync(join(cwd, file), "utf8");
      const after = before.replace(from, to);
      assert.notEqual(after, before, `${file} no longer has the text this test edits`);
      writeFileSync(join(cwd, file), after);
    }
    git("commit", "-qam", "change main");
    git("switch", "-q", "feature");
  };
  git("init", "-q", "-b", "main");
  for (const [file] of [...ruleEdits, appPackage, script]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    copyFileSync(join(root, file), join(cwd, file));
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  git("switch", "-qc", "feature");
  writeFileSync(join(cwd, "README.md"), "# Talaris\n");
  git("add", "-A");
  git("commit", "-qm", "feature");
  return { git, changeMain, check: () => requireCurrentChecks(cwd) };
}

test("a branch fails until it is rebased onto the main that has the newer rule configuration", t => {
  const { git, changeMain, check } = checkout(t);
  changeMain([appPackage]);
  assert.doesNotThrow(check, "main moved, but its rules did not");

  changeMain(ruleEdits);
  assert.throws(check, ({ message }) => {
    assert.match(message, /^This branch lacks rule configuration changes that are on main: [\s\S]*git rebase main\)/);
    assert.deepEqual(/on main: (.*)\.\n/.exec(message)[1].split(", "), [
      ".oxlintrc.json", "Cargo.toml", "apps/desktop/knip.json", "apps/desktop/oxlint-promises.json",
      "apps/desktop/tsconfig.json", "apps/desktop/tsconfig.tests.json", "apps/site/knip.json",
      "apps/site/tsconfig.json", "clippy.toml", "rust-toolchain.toml",
    ]);
    return true;
  });

  git("rebase", "-q", "main");
  assert.doesNotThrow(check);
});

test("a main with both newer check scripts and newer rules names both", t => {
  const { changeMain, check } = checkout(t);
  changeMain([script, ruleEdits[0]]);
  assert.throws(check, /lacks check script and rule configuration changes that are on main: \.oxlintrc\.json, scripts\/comments\.mjs\./);
});
