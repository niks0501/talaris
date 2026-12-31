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

function diagnosticCodes(output) {
  return [...new Set([...output.matchAll(/\bTS(\d{4,5})\b/g)].map(match => match[0]))].sort();
}

function runTsc(cli, cwd, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GOMAXPROCS: "2" },
  });
}

function makeDesktopCopy(t, { includeNative = true } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris native types "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const desktop = join(cwd, "apps/desktop");
  mkdirSync(join(desktop, "tests"), { recursive: true });
  writeFileSync(join(cwd, ".gitignore"), "apps/desktop/node_modules\n");
  for (const rel of [
    ".oxlintrc.json",
    "scripts/check.mjs",
    "apps/desktop/src",
    "apps/desktop/tests/appearance.test.ts",
    "apps/desktop/tsconfig.json",
    "apps/desktop/tsconfig.tests.json",
  ]) {
    cpSync(join(root, rel), join(cwd, rel), { recursive: true });
  }
  if (includeNative) {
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

test("legacy 5.9.3 and native 7.1.2 report identical diagnostic codes for Ask fixtures, Node globals and test typing", t => {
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

  const legacyApp = runTsc(legacyCli, desktop, ["--noEmit"]);
  const nativeApp = runTsc(nativeCli, desktop, ["--noEmit"]);
  assert.notEqual(legacyApp.status, 0);
  assert.notEqual(nativeApp.status, 0);
  assert.deepEqual(diagnosticCodes(nativeApp.stdout + nativeApp.stderr), diagnosticCodes(legacyApp.stdout + legacyApp.stderr));
  assert.ok(diagnosticCodes(nativeApp.stdout + nativeApp.stderr).length > 0);

  const legacyTests = runTsc(legacyCli, desktop, ["--project", "tsconfig.tests.json", "--noEmit"]);
  const nativeTests = runTsc(nativeCli, desktop, ["--project", "tsconfig.tests.json", "--noEmit"]);
  assert.notEqual(legacyTests.status, 0);
  assert.notEqual(nativeTests.status, 0);
  assert.deepEqual(diagnosticCodes(nativeTests.stdout + nativeTests.stderr), diagnosticCodes(legacyTests.stdout + legacyTests.stderr));
  assert.match(nativeTests.stdout + nativeTests.stderr, /ask-fixture\.ts[^\n]*stage/);
  assert.match(nativeTests.stdout + nativeTests.stderr, /ask-fixture\.ts[^\n]*boolean/);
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

test("check planner uses native tsc locally and keeps legacy tsc for CI and --full", () => {
  function plan(args, env = {}) {
    const res = spawnSync(process.execPath, ["scripts/check.mjs", ...args, "--plan", "--json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CI: "", GITHUB_ACTIONS: "", ...env },
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    return parsed.plan.commands.filter(cmd => cmd.dir === "apps/desktop" && cmd.args.includes("--noEmit"));
  }

  const localCmds = plan([]);
  assert.equal(localCmds.length, 2);
  assert.ok(localCmds.every(cmd => cmd.args[0] === "node_modules/typescript-native/bin/tsc"));

  const ciCmds = plan([], { CI: "true" });
  assert.equal(ciCmds.length, 2);
  assert.ok(ciCmds.every(cmd => cmd.args[0] === "node_modules/typescript/bin/tsc"));

  const fullCmds = plan(["--full"]);
  assert.equal(fullCmds.length, 2);
  assert.ok(fullCmds.every(cmd => cmd.args[0] === "node_modules/typescript/bin/tsc"));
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
