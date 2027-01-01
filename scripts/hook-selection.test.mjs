// Intent: edit hooks must finish inside their 60 second limit on a branch that changes check scripts,
// while the finish check keeps every verifier test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { select } from "./affected.mjs";
import { describe } from "./check-runner.mjs";
import { allCoreIntegrationTargets as integrations, planChecks, verifierTestFiles } from "./check.mjs";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0").filter(Boolean);
const checkScripts = files.filter(file => /^scripts\/[^/]+\.mjs$/.test(file));

function route(changed, hook) {
  const inputs = { changed, files, integrations, hook, windows: true };
  const plan = select(planChecks(changed, inputs), inputs);
  return { ...plan, ids: describe(plan, [], { ...inputs, owners: verifierTestFiles }).selected.map(({ id }) => id) };
}

test("a hook on a branch that changes every check script runs only quick verifier tests", () => {
  const changed = [...checkScripts, "apps/desktop/src/panel-view.ts"];
  for (const host of ["claude", "codex", "antigravity"]) {
    const plan = route(changed, host);
    assert.deepEqual(plan.ids, ["scripts/affected.test.mjs", "scripts/ci.test.mjs", "scripts/comments.test.mjs",
      "scripts/generated-styles.test.mjs", "scripts/hook-selection.test.mjs", "scripts/rust-dead-code.test.mjs",
      "scripts/site-config.test.mjs", "scripts/test-patterns.test.mjs"], host);
    assert.ok(plan.desktopTsc && !plan.site && !plan.rust && !plan.all, host);
    assert.ok(plan.lintFiles.includes("apps/desktop/src/api.ts"), "a tooling change still lints unchanged files");
    assert.ok(!plan.mjsSyntaxFiles.includes("scripts/msix/package.mjs"), host);
  }
  const finish = route(changed);
  for (const file of verifierTestFiles) assert.ok(finish.ids.includes(file), file);
  assert.ok(finish.site && finish.rust && finish.all);
});

test("a hook on a tooling branch still checks the website and Rust files that branch changes", () => {
  const plan = route(["scripts/check.mjs", "apps/site/src/settings.ts", "crates/core/src/export.rs"], "claude");
  assert.ok(plan.site && plan.rust);
});
