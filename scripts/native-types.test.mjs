// Intent: local desktop no-emit checks use pinned native TypeScript 7.1.2 with parity against legacy 5.9.3,
// without relying on npm bin-link order or altering parser, build, Astro, CI, or --full checks.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as module from "node:module";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { test } from "node:test";
import url, { pathToFileURL } from "node:url";
import * as fs from "node:fs";
import { lint } from "./check.mjs";

const root = resolve(import.meta.dirname, "..");
const desktopDir = join(root, "apps/desktop");
const legacyCli = join(desktopDir, "node_modules/typescript/bin/tsc");
const nativeCli = join(desktopDir, "node_modules/typescript-native/bin/tsc");
const require = module.createRequire(import.meta.url);

function diagnostics(output) {
  const found = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.+?)(?:\(\d+,\d+\)|:\d+:\d+)(?:\s*-\s*|: )error (TS\d{4,5}):/.exec(line.trim());
    if (match) {
      found.push(`${match[1].replaceAll("\\", "/")}:${match[2]}`);
    }
  }
  return found.sort();
}

function runTsc(cli, cwd, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GOMAXPROCS: "2" },
  });
}

function makeDesktopCopy(t, { includeNative = true, fullVerifier = false, nativeShim = null } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris native types "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const desktop = join(cwd, "apps/desktop");
  mkdirSync(join(desktop, "tests"), { recursive: true });
  writeFileSync(join(cwd, ".gitignore"), "apps/desktop/node_modules\napps/site/node_modules\n");
  const copyList = [
    ".oxlintrc.json",
    "scripts/check.mjs",
    "apps/desktop/src",
    "apps/desktop/tests/appearance.test.ts",
    "apps/desktop/tsconfig.json",
    "apps/desktop/tsconfig.tests.json",
  ];
  if (fullVerifier) {
    copyList.push("apps/site/src/lib/play.ts");
    const repoFiles = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    const keep = repoFiles.filter(file =>
      !copyList.includes(file) &&
      /^(?:Cargo\.(?:toml|lock)|clippy\.toml|scripts\/.*|(?:apps\/desktop\/src-tauri|crates\/core)\/(?:Cargo\.toml|build\.rs|src\/(?:main|lib)\.rs|tests\/[^/]+\.rs|examples\/[^/]+\.rs)|apps\/desktop\/tests\/[^/]+\.test\.ts|apps\/site\/tests\/[^/]+\.(?:test|spec)\.ts)$/.test(file)
    );
    copyList.push(...keep);
    mkdirSync(join(cwd, "apps/site"), { recursive: true });
    symlinkSync(join(root, "apps/site/node_modules"), join(cwd, "apps/site/node_modules"), "junction");
  }
  for (const rel of copyList) {
    cpSync(join(root, rel), join(cwd, rel), { recursive: true });
  }
  if (nativeShim) {
    mkdirSync(join(desktop, "node_modules/typescript-native/bin"), { recursive: true });
    mkdirSync(join(desktop, "node_modules/typescript-native/lib"), { recursive: true });
    writeFileSync(join(desktop, "node_modules/typescript-native/bin/tsc"), nativeShim);
    writeFileSync(join(desktop, "node_modules/typescript-native/lib/getExePath.js"), "export default () => '';\n");
    symlinkSync(join(desktopDir, "node_modules/typescript"), join(desktop, "node_modules/typescript"), "junction");
    symlinkSync(join(desktopDir, "node_modules/oxlint"), join(desktop, "node_modules/oxlint"), "junction");
  } else if (includeNative) {
    symlinkSync(join(desktopDir, "node_modules"), join(desktop, "node_modules"), "junction");
  } else {
    mkdirSync(join(desktop, "node_modules"), { recursive: true });
    symlinkSync(join(desktopDir, "node_modules/typescript"), join(desktop, "node_modules/typescript"), "junction");
    symlinkSync(join(desktopDir, "node_modules/oxlint"), join(desktop, "node_modules/oxlint"), "junction");
  }
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q");
  git("add", ".");
  const base = git("write-tree");
  return { cwd, desktop, base };
}

test("desktop pins legacy 5.9.3 and native 7.1.2 separately with an explicit legacy build CLI", async () => {
  const desktopPkg = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8"));
  const sitePkg = JSON.parse(readFileSync(join(root, "apps/site/package.json"), "utf8"));
  assert.equal(desktopPkg.devDependencies.typescript, "5.9.3");
  assert.equal(desktopPkg.devDependencies["typescript-native"], "npm:typescript@7.1.2");
  assert.equal(sitePkg.devDependencies.typescript, "5.9.3");
  assert.match(desktopPkg.scripts.build, /\bnode node_modules\/typescript\/bin\/tsc --noEmit\b/);

  const legacyVersion = runTsc(legacyCli, desktopDir, ["--version"]);
  const nativeVersion = runTsc(nativeCli, desktopDir, ["--version"]);
  assert.equal(legacyVersion.status, 0, legacyVersion.stderr);
  assert.equal(nativeVersion.status, 0, nativeVersion.stderr);
  assert.equal(legacyVersion.stdout.trim(), "Version 5.9.3");
  assert.equal(nativeVersion.stdout.trim(), "Version 7.1.2");

  const resolverUrl = pathToFileURL(join(desktopDir, "node_modules/typescript-native/lib/getExePath.js")).href;
  const { default: getExePath } = await import(resolverUrl);
  const exe = getExePath({ fs, module, path, url });
  assert.ok(existsSync(exe), `Expected native tsc binary at ${exe}`);
  assert.match(exe.replaceAll("\\", "/"), new RegExp(`/@typescript/typescript-${process.platform}-${process.arch}/lib/tsc(?:\\.exe)?$`));

  const legacyTs = require(join(desktopDir, "node_modules/typescript"));
  const nativeEntry = require(join(desktopDir, "node_modules/typescript-native/lib/version.cjs"));
  assert.equal(typeof legacyTs.createSourceFile, "function");
  assert.equal(nativeEntry.createSourceFile, undefined);
});

test("legacy 5.9.3 and native 7.1.2 report identical per-file diagnostics for Ask fixtures, Node globals and app typing", t => {
  const { desktop } = makeDesktopCopy(t);
  writeFileSync(join(desktop, "tests/ask-fixture.ts"), `
    import type { AskStatusDto } from "../src/types.ts";
    import type { AskHost } from "../src/ask-ai-control.ts";
    export const active: AskStatusDto["active"] = { app: "ChatGPT", record_id: "one", job_id: "library" };
    export const showing: AskHost["showing"] = () => {};
  `);
  writeFileSync(join(desktop, "src/node-leak.ts"), `
    export const leakedEnv = process.env.PATH;
  `);
  writeFileSync(join(desktop, "src/app-mismatch.ts"), `
    export const wrongCount: number = "not-a-number";
  `);

  const legacyApp = runTsc(legacyCli, desktop, ["--noEmit"]);
  const nativeApp = runTsc(nativeCli, desktop, ["--noEmit"]);
  assert.notEqual(legacyApp.status, 0);
  assert.notEqual(nativeApp.status, 0);
  const legacyAppDiags = diagnostics(legacyApp.stdout + legacyApp.stderr);
  const nativeAppDiags = diagnostics(nativeApp.stdout + nativeApp.stderr);
  assert.deepEqual(nativeAppDiags, legacyAppDiags);
  assert.ok(nativeAppDiags.some(d => d.startsWith("src/node-leak.ts:")), `Expected src/node-leak.ts diagnostic, got ${nativeAppDiags.join(", ")}`);
  assert.match(nativeApp.stdout + nativeApp.stderr, /src\/node-leak\.ts[^\n]*process/);
  assert.ok(nativeAppDiags.some(d => d.startsWith("src/app-mismatch.ts:")), `Expected src/app-mismatch.ts diagnostic, got ${nativeAppDiags.join(", ")}`);

  const legacyTests = runTsc(legacyCli, desktop, ["--project", "tsconfig.tests.json", "--noEmit"]);
  const nativeTests = runTsc(nativeCli, desktop, ["--project", "tsconfig.tests.json", "--noEmit"]);
  assert.notEqual(legacyTests.status, 0);
  assert.notEqual(nativeTests.status, 0);
  const legacyTestDiags = diagnostics(legacyTests.stdout + legacyTests.stderr);
  const nativeTestDiags = diagnostics(nativeTests.stdout + nativeTests.stderr);
  assert.deepEqual(nativeTestDiags, legacyTestDiags);
  assert.match(nativeTests.stdout + nativeTests.stderr, /ask-fixture\.ts[^\n]*stage/);
  assert.match(nativeTests.stdout + nativeTests.stderr, /ask-fixture\.ts[^\n]*boolean/);
  assert.ok(nativeTestDiags.some(d => d.startsWith("src/app-mismatch.ts:")), `Expected src/app-mismatch.ts diagnostic, got ${nativeTestDiags.join(", ")}`);
});

test("legacy parser still rejects all custom syntax red cases including Astro", () => {
  const file = "apps/desktop/src/sample.ts";
  const cases = [
    ["const x: any = 1;", /explicit any/],
    ["// @ts-ignore\nexport const x = 1;", /@ts-ignore/],
    ["// @ts-nocheck\nexport const x = 1;", /@ts-nocheck/],
    ["// @ts-expect-error\nexport const x = 1;", /@ts-expect-error needs a reason/],
    ["// eslint-disable-next-line\nexport const x = 1;", /eslint-disable-next-line/],
    ["/* oxlint-disable */\nexport const x = 1;", /oxlint-disable/],
    ["/* biome-ignore */\nexport const x = 1;", /biome-ignore/],
    ["try { work(); } catch {}", /empty catch/],
  ];
  for (const [snippet, expected] of cases) {
    const errors = lint(file, snippet);
    assert.ok(errors.some(line => expected.test(line)), `Expected ${expected} for ${snippet}, got ${errors.join("; ")}`);
  }
  const astro = `---
const items: any[] = [];
---
<p>{items as any}</p>
<script>try { run(); } catch {}</script>`;
  assert.deepEqual(lint("Sample.astro", astro), [
    "Sample.astro:2: explicit any",
    "Sample.astro:4: explicit any",
    "Sample.astro:5: empty catch",
  ]);
});

test("check planner uses native tsc locally and keeps legacy tsc for CI and --full on a deterministic desktop edit", t => {
  const { cwd, desktop, base } = makeDesktopCopy(t, { fullVerifier: true });
  writeFileSync(join(desktop, "src/panel-view.ts"), readFileSync(join(desktop, "src/panel-view.ts"), "utf8") + "\n");

  function plan(args, env = {}) {
    const res = spawnSync(process.execPath, ["scripts/check.mjs", ...args, "--plan", "--json"], {
      cwd,
      encoding: "utf8",
      // WHY: a limit inherited from the shell would replace the default that cases without an override expect.
      env: { ...process.env, GOMAXPROCS: undefined, CHECK_BASE: base, ALLOW_TEST_EDITS: "", CI: "", GITHUB_ACTIONS: "", ...env },
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    return {
      cmds: parsed.plan.commands.filter(cmd => cmd.dir === "apps/desktop" && cmd.args.includes("--noEmit")),
      limits: parsed.plan.limits,
    };
  }

  const localHook = plan(["--hook", "codex"]);
  assert.equal(localHook.cmds.length, 2);
  assert.ok(localHook.cmds.every(cmd => cmd.args[0] === "node_modules/typescript-native/bin/tsc"));
  assert.equal(localHook.limits.gomaxprocs, 2);

  const localOverride = plan(["--hook", "codex"], { GOMAXPROCS: "1" });
  assert.equal(localOverride.limits.gomaxprocs, 1);

  const localClamped = plan(["--hook", "codex"], { GOMAXPROCS: "8" });
  assert.equal(localClamped.limits.gomaxprocs, 2);

  const ciPlan = plan([], { CI: "true" });
  assert.equal(ciPlan.cmds.length, 2);
  assert.ok(ciPlan.cmds.every(cmd => cmd.args[0] === "node_modules/typescript/bin/tsc"));
  assert.equal(ciPlan.limits?.gomaxprocs, undefined);

  const fullPlan = plan(["--full"]);
  assert.equal(fullPlan.cmds.length, 2);
  assert.ok(fullPlan.cmds.every(cmd => cmd.args[0] === "node_modules/typescript/bin/tsc"));
  assert.equal(fullPlan.limits.gomaxprocs, 2);
});

test("native tsc child process receives clamped GOMAXPROCS (default 2, override 1, clamp 8 to 2)", t => {
  const seenFile = join(tmpdir(), `talaris-gomaxprocs-${process.pid}-${Date.now()}.txt`);
  t.after(() => rmSync(seenFile, { force: true }));
  const shim = `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(seenFile)}, String(process.env.GOMAXPROCS ?? "") + "\\n");
`;
  const { cwd, desktop, base } = makeDesktopCopy(t, { nativeShim: shim });
  writeFileSync(join(desktop, "src/panel-view.ts"), readFileSync(join(desktop, "src/panel-view.ts"), "utf8") + "\n");

  for (const [input, expected] of [[undefined, "2"], ["1", "1"], ["8", "2"]]) {
    writeFileSync(seenFile, "");
    const env = { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "", CI: "", GITHUB_ACTIONS: "" };
    if (input === undefined) delete env.GOMAXPROCS;
    else env.GOMAXPROCS = input;
    const result = spawnSync(process.execPath, ["scripts/check.mjs", "--hook", "codex"], {
      cwd,
      encoding: "utf8",
      input: JSON.stringify({ cwd }),
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    const values = readFileSync(seenFile, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(values, [expected, expected], `Expected GOMAXPROCS=${expected} for input=${input}`);
  }
});

test("missing native TypeScript fails loudly with exit 2 in local mode", t => {
  const { cwd, desktop, base } = makeDesktopCopy(t, { includeNative: false });
  writeFileSync(join(desktop, "src/panel-view.ts"), "export const value = 1;\n");
  const result = spawnSync(process.execPath, ["scripts/check.mjs", "--hook", "codex"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({ cwd }),
    env: { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "", CI: "", GITHUB_ACTIONS: "" },
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Native TypeScript is missing/);
});
