// The parallel Windows build must save time without losing an existing CI failure signal.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { shouldRunVerifierTests } from "./check.mjs";
import { parseWorkflowYaml } from "./msix/workflow-checks.mjs";
import { test } from "node:test";

const workflow = parseWorkflowYaml(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const desktop = "apps/desktop";
const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"; // v7.0.1
const setupNode = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"; // v7.2.0
const setup = [
  { uses: checkout, with: { "fetch-depth": 0 } },
  { uses: setupNode, with: {
    "node-version": "24", cache: "npm",
    "cache-dependency-path": "apps/desktop/package-lock.json\napps/site/package-lock.json\n",
  } },
  { run: "npm ci", "working-directory": desktop },
  { run: "npm ci", "working-directory": "apps/site" },
];
const rust = { run: "rustup toolchain install --no-self-update && rustc --version" };
const windows = { "runs-on": "windows-latest", "timeout-minutes": 30 };
const microphone = "cargo test --locked -p talaris-desktop -- --ignored --exact commands::tests::starting_without_a_microphone_is_refused_and_leaves_no_job";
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
    },
    jobs: {
      windows: { name: "Windows (MSVC)", ...windows, steps: [
        ...setup, { run: "npm run build", "working-directory": desktop }, rust,
        { run: "node scripts/check.mjs --full" }, { run: microphone },
      ] },
      build: { name: "Windows executable", ...windows, steps: [
        { uses: checkout },
        { uses: setupNode, with: {
          "node-version": "24", cache: "npm", "cache-dependency-path": "apps/desktop/package-lock.json",
        } },
        { run: "npm ci", "working-directory": desktop },
        rust,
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

// Website shares CI's verified action commits, not its checkout depth or cache inputs.
test("Website uses the same pinned checkout and Node setup as CI", () => {
  const site = parseWorkflowYaml(readFileSync(new URL("../.github/workflows/site.yml", import.meta.url), "utf8"));
  const actions = site.jobs.website.steps.filter(step => step.uses).map(step => step.uses);
  assert.deepEqual(actions, [checkout, setupNode]);
});

// The compiler used by local checks and every build must follow the same release pin.
test("Rustup selects the exact repository version with rustfmt and Clippy", () => {
  const root = new URL("../", import.meta.url);
  const config = readFileSync(new URL("rust-toolchain.toml", root), "utf8");
  const version = config.match(/^channel\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m)?.[1];
  assert.ok(version, "Pin a full Rust release in rust-toolchain.toml");
  const output = execFileSync("rustc", ["--version"], { cwd: root, encoding: "utf8" });
  assert.equal(output.split(" ")[1], version);
  const components = execFileSync("rustup", ["component", "list", "--installed"], { cwd: root, encoding: "utf8" });
  assert.match(components, /^rustfmt-/m);
  assert.match(components, /^clippy-/m);
});

test("workflows install Rust from the checkout without selecting another toolchain", () => {
  const directory = new URL("../.github/workflows/", import.meta.url);
  const builds = { "alpha.yml": "build", "release.yml": "msix", "stable.yml": "candidate" };
  for (const file of readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
    const parsed = parseWorkflowYaml(readFileSync(new URL(file, directory), "utf8"));
    const content = JSON.stringify(parsed, (key, value) => key === "run" && value === rust.run ? undefined : value);
    assert.doesNotMatch(content, /RUSTUP_TOOLCHAIN|RUST_VERSION|\brustup\b|\b(?:cargo|rustc|rustfmt)\s+\+|rust-toolchain@|"toolchain":/i, file);
    if (Object.hasOwn(builds, file)) {
      const step = parsed.jobs[builds[file]].steps.find(item => item.run === rust.run);
      assert.ok(step, `${file} must install the pinned toolchain`);
      assert.equal(step["working-directory"], file === "stable.yml" ? "source" : undefined, file);
    }
  }
});
