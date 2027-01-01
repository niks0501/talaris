// Intent: Ubuntu verification skips only Windows-only Rust integrations, never an empty runnable target.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { select, testCount } from "./affected.mjs";
import { describe } from "./check-runner.mjs";
import { allCoreIntegrationTargets as integrations, planChecks } from "./check.mjs";

const owner = name => `crates/core/tests/${name}.rs`;
const owners = integrations.map(owner);

function report(changed, options = {}) {
  const inputs = { changed, files: owners, integrations, windows: false, ...options };
  const plan = select(planChecks(changed, inputs), inputs);
  return describe(plan, [], { ...inputs, owners });
}

test("affected, CI and full plans report only the selected Windows integrations as platform skips", () => {
  const tools = ["scripts/check.mjs"];
  const portable = owners.filter(path => path !== owner("sidecar") && path !== owner("vault"));
  for (const plan of [report(tools), report([], { full: true })]) {
    assert.deepEqual(plan.selected.map(test => test.id).filter(id => owners.includes(id)), portable);
    for (const name of ["sidecar", "vault"]) {
      assert.ok(plan.platformSkips.some(note => note.includes("Windows-only") && note.includes(owner(name))), name);
    }
  }
  const vault = report(["crates/core/src/vault.rs"], { ci: true });
  assert.ok(!vault.selected.some(test => owners.includes(test.id)));
  assert.ok(vault.platformSkips.some(note => note.includes(owner("vault"))));
  assert.ok(!vault.platformSkips.some(note => note.includes(owner("sidecar"))));
  const windows = report(tools, { windows: true });
  assert.deepEqual(windows.selected.map(test => test.id).filter(id => owners.includes(id)), owners);
});

test("a scheduled Rust integration must run tests even when Cargo exits successfully", () => {
  // WHY: Use the verifier's small Rust crate to get an empty libtest result without building the
  // app in edit hooks.
  const output = execFileSync("cargo", ["test", "--locked", "--manifest-path", "scripts/rust-test-guard/Cargo.toml",
    "--", "--exact", "no_matching_test"], { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", stdio: "pipe" });
  assert.match(output, /test result: ok\. 0 passed/);
  for (const target of ["checking", "sidecar", "vault"]) {
    const args = ["test", "--locked", "-p", "talaris-core", "--test", target];
    assert.throws(() => testCount(args, output), /No active Rust tests/);
  }
});
