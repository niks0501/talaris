// Intent: verify that the pinned Oxlint is part of the shared verifier and rejects correctness defects.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";
import { changes, lint, shouldRunVerifierTests } from "./check.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const realOxlint = join(root, "apps/desktop/node_modules/oxlint/bin/oxlint");
const config = join(root, ".oxlintrc.json");
let fixture;
let base;

function write(file, contents) {
  const path = join(fixture, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function run(args, event = {}, compareBase = base) {
  return spawnSync(process.execPath, [join(fixture, "scripts/check.mjs"), ...args], {
    cwd: fixture,
    input: JSON.stringify({ cwd: fixture, ...event }),
    encoding: "utf8",
    env: { ...process.env, CHECK_BASE: compareBase, ALLOW_TEST_EDITS: "" },
  });
}

function hook(file, name = "write_file", extra = {}) {
  write(file, "const result = 7;\n");
  return run(["--hook", "antigravity"], {
    hookEventName: "BeforeTool",
    toolCall: { name, ...extra },
  });
}

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "Talaris lint verifier "));
  mkdirSync(join(fixture, "scripts"), { recursive: true });
  mkdirSync(join(fixture, "apps/desktop/node_modules/oxlint"), { recursive: true });
  mkdirSync(join(fixture, "apps/desktop/node_modules/@oxlint"), { recursive: true });
  mkdirSync(join(fixture, "apps/desktop/node_modules/typescript"), { recursive: true });
  mkdirSync(join(fixture, "apps/site/node_modules/@astrojs"), { recursive: true });
  cpSync(join(root, "scripts/check.mjs"), join(fixture, "scripts/check.mjs"));
  cpSync(config, join(fixture, ".oxlintrc.json"));
  cpSync(join(root, "apps/desktop/node_modules/oxlint"), join(fixture, "apps/desktop/node_modules/oxlint"), { recursive: true });
  const binding = process.platform === "win32"
    ? `binding-win32-${process.arch}-msvc`
    : process.platform === "linux"
      ? `binding-linux-${process.arch === "x64" ? "x64" : process.arch}-gnu`
      : `binding-${process.platform}-${process.arch}`;
  cpSync(join(root, "apps/desktop/node_modules/@oxlint", binding), join(fixture, "apps/desktop/node_modules/@oxlint", binding), { recursive: true });
  cpSync(join(root, "apps/desktop/node_modules/typescript"), join(fixture, "apps/desktop/node_modules/typescript"), { recursive: true });
  cpSync(join(root, "apps/site/node_modules/@astrojs/astro2tsx"), join(fixture, "apps/site/node_modules/@astrojs/astro2tsx"), { recursive: true });
  for (const dependency of ["@emnapi/core", "@emnapi/runtime", "@napi-rs/wasm-runtime"]) {
    const destination = join(fixture, "apps/site/node_modules", dependency);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, "apps/site/node_modules", dependency), destination, { recursive: true });
  }
  write("scripts/seed.mjs", "const seed = 1;\n");
  write("scripts/check.test.mjs", 'import { test } from "node:test"; test("baseline", () => {});\n');
  for (const file of [
    "apps/desktop/src/panel.ts",
    "apps/desktop/src/review.ts",
    "apps/site/src/lib/play.ts",
    "apps/desktop/tests/alpha.test.ts",
    "apps/desktop/tests/stable.test.ts",
  ]) {
    const destination = join(fixture, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, file), destination);
  }
  write(".gitignore", "apps/**/node_modules/\n");
  const git = (...args) => execFileSync("git", args, { cwd: fixture, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q");
  git("add", "--all");
  base = git("write-tree");
});

afterEach(() => {
  if (fixture) rmSync(fixture, { recursive: true, force: true });
  fixture = undefined;
  base = undefined;
});

test("real Oxlint rejects invalid and accepts corrected JS, TS and Astro sources", () => {
  const cases = [
    ["bad.js", "const value = NaN; if (value === NaN) console.log(value);\n"],
    ["bad.ts", "const value: number = NaN; if (value === NaN) console.log(value);\n"],
    ["frontmatter.astro", "---\nconst value = NaN;\nif (value === NaN) console.log(value);\n---\n<p />\n"],
    ["client.astro", "<script>\nconst value = NaN; if (value === NaN) console.log(value);\n</script>\n"],
  ];
  for (const [file, contents] of cases) {
    const path = join(fixture, "scripts", file);
    writeFileSync(path, contents);
    const output = spawnSync(process.execPath, [realOxlint, "--config", config, "--deny-warnings", "--", path], { encoding: "utf8" });
    assert.equal(output.status, 1, `${file}: ${output.stdout}${output.stderr}`);
    assert.match(`${output.stdout ?? ""}${output.stderr ?? ""}`, /use-isnan/);
    assert.match(`${output.stdout ?? ""}${output.stderr ?? ""}`, new RegExp(file.replaceAll(".", "\\.")));
    rmSync(path);
  }
  const corrected = [
    ["fixed.js", "const value = NaN; if (Number.isNaN(value)) console.log(value);\n"],
    ["fixed.ts", "const value: number = NaN; if (Number.isNaN(value)) console.log(value);\n"],
    ["fixed-frontmatter.astro", "---\nconst value = NaN;\nif (Number.isNaN(value)) console.log(value);\n---\n<p />\n"],
    ["fixed-client.astro", "<script>\nconst value = NaN; if (Number.isNaN(value)) console.log(value);\n</script>\n"],
  ].map(([name, contents]) => {
    const path = join(fixture, "scripts", name);
    writeFileSync(path, contents);
    return path;
  });
  const accepted = spawnSync(process.execPath, [realOxlint, "--config", config, "--deny-warnings", "--", ...corrected], { encoding: "utf8" });
  assert.equal(accepted.status, 0, `${accepted.stdout}${accepted.stderr}`);
  for (const path of corrected) rmSync(path);
  assert.deepEqual(lint("scripts/contrast.mjs", "const value = NaN; if (value === NaN) console.log(value);\n"), []);
});

test("scoped hooks lint untracked paths with spaces and leave unrelated edits alone", () => {
  const source = "scripts/new file.mjs";
  write(source, "const value = NaN; if (value === NaN) console.log(value);\n");
  let output = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit file" } });
  assert.equal(output.status, 2);
  assert.match(output.stderr, /new file\.mjs/);
  assert.match(output.stderr, /use-isnan/);
  write(source, "const value = NaN; if (Number.isNaN(value)) console.log(value);\n");
  output = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit file" } });
  assert.equal(output.status, 0, output.stderr);
  rmSync(join(fixture, source));
  write("-leading.mjs", "const value = NaN; if (value === NaN) console.log(value);\n");
  output = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit option-like path" } });
  assert.equal(output.status, 2);
  assert.match(output.stderr, /-leading\.mjs/);
  rmSync(join(fixture, "-leading.mjs"));

  write("scripts/baseline-bad.mjs",  "const value = NaN; if (value === NaN) console.log(value);\n");
  execFileSync("git", ["add", "scripts/baseline-bad.mjs"], { cwd: fixture });
  const badTree = execFileSync("git", ["write-tree"], { cwd: fixture, encoding: "utf8" }).trim();
  write("notes.txt", "unrelated\n");
  output = spawnSync(process.execPath, [join(fixture, "scripts/check.mjs"), "--hook", "codex"], {
    cwd: fixture, input: JSON.stringify({ cwd: fixture, hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit file" } }),
    encoding: "utf8", env: { ...process.env, CHECK_BASE: badTree },
  });
  assert.equal(output.status, 0, output.stderr);
  rmSync(join(fixture, "scripts/baseline-bad.mjs"));
  rmSync(join(fixture, "notes.txt"));
});

test("verifier test selection includes Oxlint tests for hooks and all tests otherwise", () => {
  assert.equal(shouldRunVerifierTests("codex", ["scripts/oxlint.test.mjs"]), true);
  assert.equal(shouldRunVerifierTests("codex", ["scripts/check.mjs"]), true);
  assert.equal(shouldRunVerifierTests("claude", ["scripts/check.test.mjs"]), true);
  assert.equal(shouldRunVerifierTests("antigravity", ["scripts/unrelated.mjs"]), false);
  assert.equal(shouldRunVerifierTests(undefined, []), true);
});

function baselineWithInvalidSource() {
  write("scripts/baseline-bad.mjs", "const value = NaN; if (value === NaN) console.log(value);\n");
  execFileSync("git", ["add", "scripts/baseline-bad.mjs"], { cwd: fixture });
  return execFileSync("git", ["write-tree"], { cwd: fixture, encoding: "utf8" }).trim();
}

test("a config edit lints sources unchanged from its Git base", () => {
  const badBase = baselineWithInvalidSource();
  write(".oxlintrc.json", JSON.stringify({ categories: { correctness: "error" } }));
  const output = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit config" } }, badBase);
  assert.equal(output.status, 2);
  assert.match(output.stderr, /baseline-bad\.mjs/);
});

test("a dependency edit lints sources unchanged from its Git base", () => {
  const badBase = baselineWithInvalidSource();
  write("apps/desktop/package.json", "{}\n");
  const output = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit dependency" } }, badBase);
  assert.equal(output.status, 2);
  assert.match(output.stderr, /baseline-bad\.mjs/);
});

test("missing Oxlint and lint errors fail with exit 2 and stderr", () => {
  const packagePath = join(fixture, "apps/desktop/node_modules/oxlint");
  const removed = join(tmpdir(), `oxlint-saved-${process.pid}`);
  cpSync(packagePath, removed, { recursive: true });
  rmSync(packagePath, { recursive: true, force: true });
  try {
    write("scripts/touched.mjs", "const value = 2;\n");
    const missing = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit" } });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Oxlint is missing/);
  } finally {
    rmSync(packagePath, { recursive: true, force: true });
    cpSync(removed, packagePath, { recursive: true });
    rmSync(removed, { recursive: true, force: true });
  }
  write("scripts/invalid.mjs", "const value = NaN; if (value === NaN) console.log(value);\n");
  const failed = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit" } });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /use-isnan/);
  const cliFailure = run([]);
  assert.equal(cliFailure.status, 2);
  assert.match(cliFailure.stderr, /use-isnan/);
  rmSync(join(fixture, "scripts/invalid.mjs"));
  rmSync(join(fixture, "scripts/touched.mjs"));
});

test("missing Oxlint configuration fails through the verifier with stderr", () => {
  rmSync(join(fixture, ".oxlintrc.json"));
  write("scripts/config-probe.mjs", "const value = 1;\n");
  const output = run(["--hook", "codex"], { hookEventName: "BeforeTool", toolCall: { name: "Bash", command: "edit without linter config" } });
  assert.equal(output.status, 2);
  assert.match(output.stderr, /oxlintrc\.json/i);
});

test("Antigravity keeps failures in its JSON response", () => {
  write("scripts/invalid.mjs", "const value = NaN; if (value === NaN) console.log(value);\n");
  const beforeTool = hook("scripts/another.mjs");
  assert.equal(beforeTool.status, 0);
  const response = JSON.parse(beforeTool.stdout);
  assert.equal(typeof response.overwriteResult, "string");
  assert.match(response.overwriteResult, /use-isnan/);
  const stopped = spawnSync(process.execPath, [join(fixture, "scripts/check.mjs"), "--hook", "antigravity"], {
    cwd: fixture,
    input: JSON.stringify({ cwd: fixture, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false }),
    encoding: "utf8", env: { ...process.env, CHECK_BASE: base },
  });
  assert.equal(stopped.status, 0);
  assert.equal(JSON.parse(stopped.stdout).decision, "continue");
  rmSync(join(fixture, "scripts/invalid.mjs"));
  rmSync(join(fixture, "scripts/another.mjs"));
});
