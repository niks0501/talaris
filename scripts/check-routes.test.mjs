// Intent: verify the change-to-suite map, negative controls, hook scope,
// CHECK_BASE committed diffs, authorization handling, and --full parity.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  allCoreIntegrationTargets,
  changes,
  planChecks,
  selectCoreIntegrationTargets,
  siteLabelsChanged,
  siteShortcutsChanged,
  slowDesktopSuites,
} from "./check.mjs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const repoFiles = [
  "apps/desktop/tests/alpha.test.ts",
  "apps/desktop/tests/components-page.test.ts",
  "apps/desktop/tests/design.test.ts",
  "apps/desktop/tests/msix.test.ts",
  "apps/desktop/tests/panel.test.ts",
  "apps/desktop/tests/rendered-layouts.test.ts",
  "apps/desktop/tests/review.test.ts",
  "apps/desktop/tests/stable.test.ts",
  "apps/desktop/tests/voice.test.ts",
  "crates/core/tests/checking.rs",
  "crates/core/tests/my_words_names.rs",
  "crates/core/tests/offline.rs",
  "crates/core/tests/pipeline.rs",
  "crates/core/tests/properties.rs",
  "crates/core/tests/sidecar.rs",
  "crates/core/tests/vault.rs",
  "apps/site/tests/app-source.test.ts",
  "apps/site/tests/pages.spec.ts",
  "scripts/check.mjs",
  "scripts/check.test.mjs",
  "scripts/check-routes.test.mjs",
  "scripts/oxlint.test.mjs",
];

function tempRepo(t) {
  const cwd = mkdtempSync(join(tmpdir(), "talaris-routes-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  git("init", "-q");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  write("scripts/check.mjs", read("scripts/check.mjs"));
  write("crates/core/src/checking.rs", "pub fn ok() {}\n");
  write("apps/desktop/tests/panel.test.ts", "// test\n");
  write("README.md", "# Talaris\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const run = (args, env = {}) => spawnSync(process.execPath, ["scripts/check.mjs", ...args], {
    cwd, encoding: "utf8",
    env: { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "", ...env },
  });
  return { cwd, base, git, write, run };
}

test("all seven Cargo integration targets route from direct, nested, config and shared inputs", () => {
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/checking.rs"]), ["checking"]);
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/my_words.rs"]), ["my_words_names", "quote_sequences"]);
  assert.deepEqual(selectCoreIntegrationTargets(["apps/desktop/src-tauri/Cargo.toml"]), ["offline"]);
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/job.rs"]), ["pipeline", "vault"]);
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/ask.rs"]), ["my_words_names", "pipeline", "properties", "quote_sequences"]);
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/framed.rs"]), ["sidecar"]);
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/study_cues/nested.rs"]), ["quote_sequences", "vault"]);
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/theme_export/docx.rs"]), ["my_words_names", "quote_sequences"]);
  assert.deepEqual(
    selectCoreIntegrationTargets(["crates/core/src/transcript/splice.rs"]),
    ["checking", "my_words_names", "pipeline", "properties", "quote_sequences", "vault"],
  );
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/src/lib.rs"]), [...allCoreIntegrationTargets].sort());
  assert.deepEqual(selectCoreIntegrationTargets(["Cargo.lock"]), [...allCoreIntegrationTargets].sort());
  assert.deepEqual(selectCoreIntegrationTargets(["crates/core/tests/fixtures/jfk.wav"]), [...allCoreIntegrationTargets].sort());
  // Negative control: unrelated files select no core integration target.
  assert.deepEqual(selectCoreIntegrationTargets(["README.md", "apps/site/src/pages/404.astro"]), []);
});

test("desktop Rust bins run for core contract and src-tauri changes on Windows and skip explicitly elsewhere", () => {
  const winCore = planChecks(["crates/core/src/checking.rs"], { windows: true, files: repoFiles });
  assert.equal(winCore.rustDesktopBins, true);
  assert.deepEqual(winCore.rustIntegrationTargets, ["checking"]);
  assert.deepEqual(winCore.skippedPlatforms, []);

  const winNative = planChecks(["apps/desktop/src-tauri/src/tray.rs"], { windows: true, files: repoFiles });
  assert.equal(winNative.rustDesktopBins, true);
  assert.equal(winNative.siteLabelBrowser, true);
  assert.equal(winNative.siteShortcutBrowser, true);

  const linuxCore = planChecks(["crates/core/src/checking.rs"], { windows: false, files: repoFiles });
  assert.equal(linuxCore.rustDesktopBins, false);
  assert.ok(linuxCore.skippedPlatforms.some(msg => /Skipping Windows-only talaris-desktop/.test(msg)));

  const linuxSite = planChecks(["apps/desktop/src/panel-view.ts"], { windows: false, files: repoFiles });
  assert.equal(linuxSite.siteLabelBrowser, false);
  assert.equal(linuxSite.siteShortcutBrowser, false);
  assert.ok(!linuxSite.desktopTests.includes("tests/panel.test.ts"));
  assert.ok(!linuxSite.desktopTests.includes("tests/rendered-layouts.test.ts"));
  assert.ok(linuxSite.skippedPlatforms.some(msg => /Skipping rendered desktop browser tests on non-Windows/.test(msg)));
  assert.ok(linuxSite.skippedPlatforms.some(msg => /Skipping website browser tests on non-Windows/.test(msg)));
});

test("rendered desktop suites, release suites and site checks deduplicate and respect negatives", () => {
  const cssPlan = planChecks(["apps/desktop/src/components.css"], { windows: true, files: repoFiles });
  assert.ok(cssPlan.desktopTests.includes("tests/panel.test.ts"));
  assert.ok(cssPlan.desktopTests.includes("tests/review.test.ts"));
  assert.ok(cssPlan.desktopTests.includes("tests/components-page.test.ts"));
  assert.ok(cssPlan.desktopTests.includes("tests/rendered-layouts.test.ts"));
  assert.equal(cssPlan.desktopTests.length, new Set(cssPlan.desktopTests).size);

  const askPlan = planChecks(["apps/desktop/src/ask-ai.ts"], { windows: true, files: repoFiles });
  assert.ok(askPlan.desktopTests.includes("tests/review.test.ts"));
  assert.ok(askPlan.desktopTests.includes("tests/rendered-layouts.test.ts"));
  assert.ok(!askPlan.desktopTests.includes("tests/panel.test.ts"));
  assert.ok(!askPlan.desktopTests.includes("tests/components-page.test.ts"));

  const alphaPlan = planChecks(["scripts/msix/alpha.mjs"], { windows: true, files: repoFiles });
  assert.ok(alphaPlan.desktopTests.includes("tests/alpha.test.ts"));
  assert.ok(!alphaPlan.desktopTests.includes("tests/stable.test.ts"));
  assert.ok(alphaPlan.desktopTests.includes("tests/msix.test.ts"));

  const stablePlan = planChecks(["scripts/msix/stable.mjs"], { windows: true, files: repoFiles });
  assert.ok(stablePlan.desktopTests.includes("tests/stable.test.ts"));
  assert.ok(!stablePlan.desktopTests.includes("tests/alpha.test.ts"));

  const sharedReleasePlan = planChecks(["scripts/msix/package.mjs"], { windows: true, files: repoFiles });
  assert.ok(sharedReleasePlan.desktopTests.includes("tests/alpha.test.ts"));
  assert.ok(sharedReleasePlan.desktopTests.includes("tests/stable.test.ts"));

  assert.equal(siteLabelsChanged(["apps/desktop/src/panel-view.ts"]), true);
  assert.equal(siteLabelsChanged(["apps/desktop/src/components-page.ts"]), false);
  assert.equal(siteShortcutsChanged(["apps/site/src/components/KeysTable.astro"]), true);
  assert.equal(siteShortcutsChanged(["apps/site/src/pages/404.astro"]), false);

  const docsPlan = planChecks(["README.md"], { windows: true, files: repoFiles });
  assert.deepEqual(docsPlan.rustIntegrationTargets, []);
  assert.equal(docsPlan.rustDesktopBins, false);
  assert.equal(docsPlan.siteLabelBrowser, false);
  assert.equal(docsPlan.siteShortcutBrowser, false);
  for (const suite of slowDesktopSuites) assert.ok(!docsPlan.desktopTests.includes(suite));
});

test("hook mode stays scoped and full mode has parity across all slow desktop and site suites", () => {
  const hookPlan = planChecks(
    ["crates/core/src/transcript/splice.rs", "apps/desktop/src/components.css", "scripts/msix/package.mjs"],
    { hook: "claude", windows: true, files: repoFiles },
  );
  assert.deepEqual(hookPlan.rustIntegrationTargets, []);
  assert.equal(hookPlan.rustDesktopBins, false);
  assert.equal(hookPlan.siteLabelBrowser, false);
  assert.equal(hookPlan.siteShortcutBrowser, false);
  for (const suite of slowDesktopSuites) assert.ok(!hookPlan.desktopTests.includes(suite));

  const fullPlan = planChecks(["README.md"], { full: true, windows: true, files: repoFiles });
  for (const suite of slowDesktopSuites) assert.ok(fullPlan.desktopTests.includes(suite));
  assert.equal(fullPlan.site, true);
  assert.equal(fullPlan.siteAppSourceTest, true);
  assert.equal(fullPlan.siteLabelBrowser, true);
  assert.equal(fullPlan.siteShortcutBrowser, true);
  assert.deepEqual(fullPlan.rustIntegrationTargets, []);
  assert.equal(fullPlan.rustDesktopBins, false);
});

test("CHECK_BASE tracks committed branches, renames, deletions, and ALLOW_TEST_EDITS authorization", (t) => {
  const { cwd, base, git, write, run } = tempRepo(t);
  write("apps/desktop/tests/panel.test.ts", "// edited\n");
  const denied = run([], { ALLOW_TEST_EDITS: "0" });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /existing test changed/);

  git("checkout", "-q", "-b", "feature");
  git("mv", "crates/core/src/checking.rs", "crates/core/src/moved.rs");
  git("add", "-A");
  git("commit", "-q", "-m", "move checking");
  const delta = changes(cwd, base);
  assert.ok(delta.touched.has("crates/core/src/checking.rs"));
  assert.ok(delta.touched.has("crates/core/src/moved.rs"));
  assert.deepEqual(selectCoreIntegrationTargets([...delta.touched]), ["checking"]);

  // Missing routed integration target fails explicitly instead of skipping silently.
  const missingTarget = run([], { ALLOW_TEST_EDITS: "1" });
  assert.equal(missingTarget.status, 2);
  assert.match(missingTarget.stderr, /Missing routed Cargo integration target|TypeScript is missing|Oxlint is missing/);
});

test("missing desktop tools fail loudly with exit 2", (t) => {
  const { write, run } = tempRepo(t);
  write("apps/desktop/src/panel-view.ts", "export const x = 1;\n");
  const result = run([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Oxlint is missing|TypeScript is missing/);
});
