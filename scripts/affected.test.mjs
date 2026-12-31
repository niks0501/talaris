// Intent: affected verification must save local work without leaving an owner unreachable or narrowing CI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { exclusive, inventory, limits, select, testCount } from "./affected.mjs";
import { allCoreIntegrationTargets as integrations, guard, changes, planChecks, selectionBase, selectionChanges, verifierTestFiles } from "./check.mjs";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const route = (changed, options = {}) => {
  const inputs = { changed, windows: true, files, integrations, ...options };
  return select(planChecks(changed, inputs), inputs);
};
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "Talaris routes "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ordinary prose and hooks defer app tests while keeping both desktop type projects enabled", () => {
  for (const paths of [[], ["README.md"]]) {
    const docs = route(paths);
    assert.deepEqual(docs.desktopTests, []);
    assert.ok(!docs.verifierTests && !docs.site && !docs.rust && !docs.desktopTsc);
  }
  const edit = route(["apps/desktop/src/panel-view.ts"], { hook: "codex" });
  assert.ok(edit.desktopTsc);
  assert.deepEqual(edit.desktopTests, []);
  assert.ok(!edit.siteLabelBrowser && !edit.siteShortcutBrowser && !edit.verifierTests);
  const tools = route(["scripts/check.mjs"], { hook: "claude" });
  assert.ok(tools.verifierTests && !tools.desktop && !tools.siteLabelBrowser);
  assert.deepEqual(limits({}), { cargo: 2, rust: 2, node: 2, oxlint: 2, browser: 1 });
  assert.deepEqual(Object.values(limits({ CHECK_WORKERS: "1", CARGO_BUILD_JOBS: "1", RUST_TEST_THREADS: "1", RAYON_NUM_THREADS: "1" })), [1, 1, 1, 1, 1]);
});

test("reverse imports reach the Ask owner and widen on a missing shared module", () => {
  const path = "apps/desktop/tests/ask-fixtures.ts";
  const edit = route([path]);
  assert.ok(edit.desktopTests.includes("tests/ask-ai.test.ts"));
  assert.ok(!edit.desktopTests.includes("tests/panel-scale.test.ts"));
  const broken = route([path], { files: files.filter(file => file !== path) });
  assert.ok(broken.fallback.some(reason => reason.includes(path)));
  assert.ok(broken.desktopTests.includes("tests/first-run-scale.test.ts"));
});

test("non-imported design, policy, packaging and documentation inputs reach their readers", () => {
  const views = route(["apps/desktop/src/protection-view.ts"]);
  for (const name of ["panel", "review", "panel-scale", "first-run-scale", "rendered-layouts"]) {
    assert.ok(views.desktopTests.includes(`tests/${name}.test.ts`), name);
  }
  const web = route(["apps/site/src/content/docs/mark.md"]);
  assert.ok(web.claims && web.site && web.siteSpecs.includes("tests/docs.spec.ts") && web.desktopTests.includes("tests/voice.test.ts"));
  const release = route(["scripts/release-inputs.json"]);
  for (const name of ["alpha", "stable", "msix", "release-safeguards"]) assert.ok(release.desktopTests.includes(`tests/${name}.test.ts`));
  assert.ok(route(["crates/core/tests/quote_sequences.rs"]).rustIntegrationTargets.includes("quote_sequences"));
  assert.ok(route(["crates/core/src/export.rs"]).rustIntegrationTargets.includes("quote_sequences"));
});

test("uncertain history, unclassified inputs, Ubuntu CI and full keep broad coverage", () => {
  for (const plan of [route([], { uncertain: true }), route(["AGENTS.md"]), route([".github/workflows/ci.yml"])]) {
    assert.ok(plan.fallback.length && plan.verifierTests && plan.rust && plan.site && plan.desktopTsc);
    assert.ok(plan.desktopTests.includes("tests/first-run-scale.test.ts"));
  }
  const ubuntu = route(["README.md"], { ci: true, windows: false });
  assert.ok(ubuntu.rustCoreLib && ubuntu.desktopTsc && ubuntu.verifierTests && ubuntu.desktopTests.includes("tests/voice.test.ts"));
  assert.ok(!ubuntu.desktopTests.includes("tests/panel-scale.test.ts"));
  const full = route([], { full: true });
  assert.ok(full.siteLabelBrowser && full.siteShortcutBrowser && full.desktopTests.includes("tests/stable.test.ts"));
});

test("inventory rejects an unmapped owner or dangling selection even for a docs check", () => {
  const check = paths => inventory(paths, integrations, verifierTestFiles);
  assert.ok(check(files).includes("crates/core/tests/quote_sequences.rs"));
  for (const path of ["apps/desktop/tests/panel-scale.test.ts", "apps/site/tests/docs.spec.ts", "crates/core/tests/quote_sequences.rs"]) {
    assert.throws(() => check(files.filter(file => file !== path)), error => error.message.includes(path));
    const moved = path.replace("tests/", "tests/renamed-");
    assert.throws(() => check([...files, moved]), error => error.message.includes(moved));
  }
});

test("an empty Node test file cannot borrow the pass count of another", t => {
  const cwd = scratch(t);
  copyFileSync(join(root, "apps/site/tests/app-source.ts"), join(cwd, "empty.test.ts"));
  const args = ["--test", "--test-reporter=tap", "empty.test.ts", join(root, "apps/site/tests/app-source.test.ts")];
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, args, { cwd, env, encoding: "utf8" });
  assert.throws(() => testCount(args, output), /empty\.test\.ts/);
});

test("an overlapping verifier fails closed and the lock is released on errors", t => {
  const dir = scratch(t);
  assert.throws(() => exclusive(dir, () => exclusive(dir, () => assert.fail("duplicate started"))), /already running/);
  assert.equal(exclusive(dir, () => readFileSync(join(dir, "talaris-check.lock"), "utf8")), String(process.pid));
});

test("merge base, both rename paths, hidden index edits and untracked files survive a clean-looking worktree", t => {
  const cwd = scratch(t);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const helper = "apps/desktop/tests/ask-fixtures.ts";
  const moved = "apps/desktop/tests/renamed.ts";
  const owner = "apps/desktop/tests/ask-ai.test.ts";
  mkdirSync(dirname(join(cwd, helper)), { recursive: true });
  for (const file of [helper, owner]) copyFileSync(join(root, file), join(cwd, file));
  git("add", ".");
  git("commit", "-qm", "seed");
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "edit");
  git("mv", helper, moved);
  git("commit", "-qm", "rename");
  assert.equal(selectionBase(cwd, null).base, base);
  assert.throws(() => selectionBase(cwd, "missing-revision"), /Invalid CHECK_BASE/);
  assert.deepEqual(selectionChanges(cwd, base), [helper, moved]);
  writeFileSync(join(cwd, owner), "");
  git("add", owner);
  copyFileSync(join(root, owner), join(cwd, owner));
  copyFileSync(join(root, "README.md"), join(cwd, "README.md"));
  assert.deepEqual(selectionChanges(cwd, base), ["README.md", helper, moved, owner].sort());
  assert.throws(() => guard(cwd, changes(cwd), ""), /existing test changed/);
});
