// Intent: a desktop .rs edit starts no local suite that cannot see it, and a new reader of Rust
// sources cannot be skipped silently.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { checkRustMentions, rustMentions, select } from "./affected.mjs";
import { describe } from "./check-runner.mjs";
import { allCoreIntegrationTargets as integrations, planChecks, siteLabelTest, siteShortcutTest } from "./check.mjs";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const capture = "apps/desktop/src-tauri/src/commands/capture.rs";
const route = changed => {
  const inputs = { changed, files, integrations, windows: true };
  return select(planChecks(changed, inputs), inputs);
};
const packaging = ["alpha", "msix", "release-safeguards", "stable"].map(name => `tests/${name}.test.ts`);

test("a desktop Rust edit keeps the Rust checks and only the suites that can see it", () => {
  const plan = route([capture]);
  assert.ok(plan.rust && plan.rustDesktopBins && plan.claims);
  assert.deepEqual(plan.rustIntegrationTargets, ["offline"]);
  assert.deepEqual(plan.desktopTests, ["tests/connection-policy.test.ts", "tests/design.test.ts"]);
  assert.deepEqual(plan.siteSpecs, []);
  assert.ok(plan.siteAppSourceTest && plan.siteLabelBrowser && plan.siteShortcutBrowser);
  const selected = describe(plan, [], { owners: Object.keys(rustMentions), label: siteLabelTest, shortcut: siteShortcutTest })
    .selected.map(suite => suite.id.split("#")[0]);
  for (const [path, reads] of Object.entries(rustMentions)) if (reads === true) assert.ok(selected.includes(path), path);
});

test("native configuration, schema, unproven native files and mixed edits stay wide", () => {
  const wide = ["apps/desktop/src-tauri/Cargo.toml", "apps/desktop/src-tauri/tauri.conf.json",
    "apps/desktop/src-tauri/build.rs", "apps/desktop/src-tauri/capabilities/default.json",
    "apps/desktop/src-tauri/icons/icon.png", "apps/desktop/src/types.ts", "apps/desktop/src-tauri/stand-in/agent.mjs"];
  for (const path of wide) {
    for (const changed of [[path], [capture, path]]) {
      const plan = route(changed);
      for (const suite of [...packaging, "tests/panel.test.ts", "tests/engine.test.ts"]) {
        assert.ok(plan.desktopTests.includes(suite), `${changed}: ${suite}`);
      }
      assert.ok(plan.siteSpecs.includes("tests/docs.spec.ts"), path);
    }
  }
  const mixed = route([capture, "apps/desktop/src/ask-ai.ts"]);
  for (const name of ["ask-ai", "design", "review", "voice"]) assert.ok(mixed.desktopTests.includes(`tests/${name}.test.ts`), name);
  assert.ok(!mixed.desktopTests.includes("tests/stable.test.ts"));
});

test("a suite that starts mentioning Rust sources fails the inventory", t => {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris readers "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const put = (from, to) => {
    mkdirSync(dirname(join(cwd, to)), { recursive: true });
    copyFileSync(join(root, from), join(cwd, to));
  };
  const unlisted = "apps/desktop/tests/voice.test.ts";
  put("apps/desktop/tests/design.test.ts", unlisted);
  assert.throws(() => checkRustMentions([unlisted], cwd), /Unclassified Rust mention: apps\/desktop\/tests\/voice/);
  put("apps/site/tests/pages.spec.ts", "apps/site/tests/docs.spec.ts");
  put("apps/site/tests/app-source.ts", "apps/site/tests/app-source.ts");
  assert.throws(() => checkRustMentions(["apps/site/tests/docs.spec.ts"], cwd), /Unclassified Rust mention/);
  put("apps/desktop/tests/design.test.ts", "apps/desktop/tests/msix.test.ts");
  assert.throws(() => checkRustMentions(["apps/desktop/tests/msix.test.ts"], cwd), /named by a non-reader: apps\/desktop\/tests\/msix/);
});
