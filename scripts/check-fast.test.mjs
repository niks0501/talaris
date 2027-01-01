// Intent: the approved three check tiers. The plain local check may leave a check out only when a
/** workflow runs it, and CI and --full keep every check. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import * as routes from "./affected.mjs";
import { fast } from "./check-fast.mjs";
import { allCoreIntegrationTargets as integrations, planChecks, runPlan, verifierTestFiles } from "./check.mjs";

const root = resolve(import.meta.dirname, "..");
const read = path => readFileSync(join(root, path), "utf8");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0").filter(Boolean);
const windows = process.platform === "win32";

function run(changed, { ci = false, full = false } = {}) {
  const inputs = { changed, files, integrations, windows, full, ci };
  const plan = fast(routes.select(planChecks(changed, inputs), inputs), { ...inputs, routes });
  return runPlan({ ...plan, changed }, { ...inputs, routes, owners: verifierTestFiles, preview: true, planOnly: true });
}

/** The plan before the fast command narrows it, which is what the local check used to run. */
function affected(changed) {
  const inputs = { changed, files, integrations, windows };
  const plan = routes.select(planChecks(changed, inputs), inputs);
  return runPlan({ ...plan, changed }, { ...inputs, routes, owners: verifierTestFiles, preview: true, planOnly: true });
}

/** Test files by id; other commands without the parts that name files, threads or a compiler build. */
function checks(report) {
  const commands = report.commands.filter(({ args }) => !args.includes("--test") && args[0] !== "test" && args[0] !== "--check")
    .map(({ command, args, dir }) => {
      const kept = args.includes("--") && args[0].endsWith("oxlint") ? args.slice(0, args.indexOf("--")) : args;
      return `${dir}> ${command} ${kept.filter(arg => !arg.startsWith("--threads")).join(" ")}`
        .replace("typescript-native", "typescript").replace(/[^ ]*bin[\\/]oxlint\b/, "oxlint");
    });
  return new Set([...commands, ...report.selected.map(({ id }) => id)]);
}

function workflowChecks(changed) {
  const windowsJob = read(".github/workflows/ci.yml").split(/^  windows:$/m)[1].split(/^  [\w-]+:$/m)[0];
  const covered = new Set();
  for (const [, flag] of windowsJob.matchAll(/^ +- run: node scripts\/check\.mjs( --full)?$/gm)) {
    for (const check of checks(run(changed, { ci: true, full: Boolean(flag) }))) covered.add(check);
  }
  if (/^ +- run: npm test$/m.test(read(".github/workflows/site.yml"))) {
    const { test: script, build } = JSON.parse(read("apps/site/package.json")).scripts;
    // WHY: The Website job runs the whole suite after a build, which the local plan spells as commands.
    if (script.includes("npm run build") && script.includes("playwright test") && build.includes("pagefind")) {
      for (const check of [...checks(affected(changed)), ...checks(run(changed, { full: true }))]) {
        if (/^apps\/site> node node_modules\/(?:pagefind|@playwright\/test)\//.test(check)) covered.add(check);
      }
    }
    for (const file of files.filter(path => /^apps\/site\/tests\/[^/]+\.(?:spec|test)\.ts$/.test(path))) {
      const named = script.includes(file.slice("apps/site/".length));
      if (named || (file.endsWith(".spec.ts") && script.includes("playwright test"))) covered.add(file);
    }
  }
  return covered;
}

const everything = files;
const edits = ["apps/desktop/src/check-quotes.ts", "crates/core/src/transcript.rs", "apps/desktop/src-tauri/src/commands/capture.rs"];

for (const changed of [everything, ...edits.map(file => [file])]) {
  const name = changed === everything ? "every file" : changed[0];
  test(`a workflow runs whatever the fast command leaves out after a change to ${name}`, () => {
    const local = checks(run(changed));
    const covered = workflowChecks(changed);
    const planned = checks(affected(changed));
    const left = [...planned, ...checks(run(changed, { full: true }))].filter(check => !local.has(check));
    assert.ok(left.length, "the fast command leaves something to CI");
    assert.deepEqual([...new Set(left.filter(check => !covered.has(check)))], []);
  });
}

test("CI and --full keep the repository-wide checks", () => {
  const expected = [
    /scripts\/dead-code\.mjs$/, /scripts\/check-actions\.mjs$/, /oxlint-promises\.json/, /cargo fmt --check$/,
    /cargo clippy .*--lib.* -D warnings$/, /cargo clippy .*--tests /, /tsc --noEmit$/, /tsc --project tsconfig\.tests\.json --noEmit$/,
    /astro\.mjs check$/,
    ...(windows ? [/scripts\/rust-dead-code\.mjs$/] : []),
  ];
  for (const options of [{ full: true }, { ci: true, full: true }]) {
    const all = [...checks(run(everything, options))];
    for (const pattern of expected) assert.ok(all.some(check => pattern.test(check)), `${JSON.stringify(options)} ${pattern}`);
  }
});

test("the fast command leaves the heavy checks out and runs core tests in one call", () => {
  const report = run(["crates/core/src/transcript.rs"]);
  assert.deepEqual(report.commands.filter(({ args }) => args[0] === "test").map(({ args }) => args.join(" ")),
    ["test --locked -p talaris-core --lib --test properties"]);
  const commands = report.commands.map(({ args }) => args.join(" ")).join("\n");
  assert.doesNotMatch(commands, /dead-code|--tests|--examples|--workspace --test/);
});
