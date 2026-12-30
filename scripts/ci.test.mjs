// The parallel Windows build must save time without losing an existing CI failure signal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shouldRunVerifierTests } from "./check.mjs";
import { parseWorkflowYaml } from "./msix/workflow-checks.mjs";
import { test } from "node:test";

const workflow = parseWorkflowYaml(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const desktop = "apps/desktop";
const setup = [
  { uses: "actions/checkout@v4", with: { "fetch-depth": 0 } },
  { uses: "actions/setup-node@v4", with: {
    "node-version": "24", cache: "npm",
    "cache-dependency-path": "apps/desktop/package-lock.json\napps/site/package-lock.json\n",
  } },
  { run: "npm ci", "working-directory": desktop },
  { run: "npm ci", "working-directory": "apps/site" },
];
const rust = { run: "rustup toolchain install stable --profile minimal -c clippy -c rustfmt" };
const windows = { "runs-on": "windows-latest", "timeout-minutes": 30 };
const microphone = "cargo +stable test --locked -p talaris-desktop -- --ignored --exact commands::tests::starting_without_a_microphone_is_refused_and_leaves_no_job";
const exe = '"target/release/talaris-desktop.exe"';
const dependencies = ["windows", "build", "ubuntu"];

function check(ci) {
  assert.deepEqual(ci, {
    name: "CI",
    on: {
      pull_request: { types: ["opened", "synchronize", "reopened", "labeled", "unlabeled"] },
      push: { branches: ["main"] },
    },
    permissions: { contents: "read" },
    env: {
      CHECK_BASE: "${{ github.event.pull_request.base.sha || github.event.before }}",
      ALLOW_TEST_EDITS: "${{ (github.event_name == 'push' || contains(github.event.pull_request.labels.*.name, 'allow-test-edits')) && '1' || '0' }}",
      RUSTUP_TOOLCHAIN: "stable",
    },
    jobs: {
      windows: { name: "Windows (MSVC)", ...windows, steps: [
        ...setup, { run: "npm run build", "working-directory": desktop }, rust,
        { run: "node scripts/check.mjs --full" }, { run: microphone },
      ] },
      build: { name: "Windows executable", ...windows, steps: [
        { uses: "actions/checkout@v4" },
        { uses: "actions/setup-node@v4", with: {
          "node-version": "24", cache: "npm", "cache-dependency-path": "apps/desktop/package-lock.json",
        } },
        { run: "npm ci", "working-directory": desktop },
        { run: "rustup toolchain install stable --profile minimal" },
        { name: "Require a clean build", shell: "pwsh", run:
          `if (Test-Path -LiteralPath ${exe}) {\n  throw "Unexpected executable before tauri build"\n}\n` },
        { run: "npx tauri build --no-bundle", "working-directory": desktop },
        { name: "Verify talaris-desktop.exe exists", shell: "pwsh", run:
          `if (-not (Test-Path -LiteralPath ${exe} -PathType Leaf)) {\n` +
          '  throw "Expected target/release/talaris-desktop.exe after tauri build"\n}\n' +
          `Get-Item -LiteralPath ${exe} | Select-Object FullName, Length\n` },
      ] },
      ubuntu: { name: "Ubuntu (core and frontend)", "runs-on": "ubuntu-latest", "timeout-minutes": 30, steps: [
        ...setup, { run: "sudo apt-get update && sudo apt-get install -y libasound2-dev pkg-config" },
        rust, { run: "node scripts/check.mjs" },
      ] },
      result: {
        name: "CI result", needs: dependencies, if: "always()", "runs-on": "ubuntu-latest",
        steps: [{
          env: Object.fromEntries(dependencies.map(id => [id.toUpperCase(), `\${{ needs.${id}.result }}`])),
          run: dependencies.map(id => `test "$${id.toUpperCase()}" = success\n`).join(""),
        }],
      },
    },
  });
}

test("CI preserves verification, independent clean build and explicit success for each job", () => {
  check(workflow);
  for (const [fault, mutate] of Object.entries({
    "missing build": jobs => jobs.build.steps.splice(-2, 1),
    "missing microphone test": jobs => jobs.windows.steps.pop(),
    "skipped Ubuntu": jobs => { jobs.ubuntu.if = false; },
    "short verification": jobs => { jobs.windows.steps.at(-2).run = "node scripts/check.mjs"; },
    "stale executable allowed": jobs => jobs.build.steps.splice(-3, 1),
    "ignored build failure": jobs => { jobs.build["continue-on-error"] = true; },
    "missing dependency": jobs => jobs.result.needs.pop(),
    "unchecked result": jobs => { jobs.result.steps[0].run = 'test "$WINDOWS" = success'; },
  })) {
    const broken = structuredClone(workflow);
    mutate(broken.jobs);
    assert.throws(() => check(broken), assert.AssertionError, fault);
  }
});

test("hooks run the workflow contract for CI and its test, not unrelated edits", () => {
  assert.equal(shouldRunVerifierTests("codex", [".github/workflows/ci.yml"]), true);
  assert.equal(shouldRunVerifierTests("codex", ["scripts/ci.test.mjs"]), true);
  assert.equal(shouldRunVerifierTests("codex", ["README.md"]), false);
});
