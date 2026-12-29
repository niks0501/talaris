import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const windows = process.platform === "win32";
const source = /\.(?:rs|[cm]?[jt]sx?|astro|css|ps1|py|sh)$/i;
const testFile = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/|\.)(?:tests?|spec)\.[^.]+$/i;
const scripts = /\.(?:[cm]?[jt]sx?|astro)$/i;
const read = (file) => readFileSync(file, "utf8");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", maxBuffer: 32 << 20 });
}

export function changes(cwd, base = "HEAD") {
  if (!base.trim() || /^0+$/.test(base)) base = "HEAD";
  const paths = (...args) => git(cwd, ...args).split("\0").filter(Boolean);
  const touched = new Set(paths("ls-files", "-z", "--others", "--exclude-standard"));
  const staged = [];
  const edited = new Set();
  // Treat a rename as deletion + addition so both the old test and the new source are checked.
  for (const cached of [false, true]) {
    const entries = paths("diff", "--no-renames", "--name-status", "-z", ...(cached ? ["--cached"] : []),
      "--end-of-options", base, "--");
    for (let i = 0; i < entries.length; i += 2) {
      const status = entries[i];
      const file = entries[i + 1];
      touched.add(file);
      if (status !== "A" && testFile.test(file)) edited.add(file);
      if (cached && status !== "D") staged.push(file);
    }
  }
  return { touched, staged, edited };
}

export function guard(cwd, { touched, staged, edited }, allow) {
  const errors = [];
  if (allow !== "1") {
    for (const file of edited) errors.push(`${file}: existing test changed. Restore it or set ALLOW_TEST_EDITS=1 for an explicitly authorized edit.`);
  }
  function size(file, text) {
    const lines = text.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(text));
    if (lines > 1000) errors.push(`${file}: ${lines} lines (maximum 1,000). Split this source file.`);
  }
  const capped = file => source.test(file) && !testFile.test(file) && !/(^|\/)fixtures\//.test(file);
  for (const file of touched) {
    const path = join(cwd, file);
    if (capped(file) && existsSync(path) && lstatSync(path).isFile()) size(file, read(path));
  }
  // A smaller working copy must not hide an oversized version about to be committed.
  for (const file of staged.filter(capped)) size(`${file} (staged)`, git(cwd, "show", `:${file}`));
  if (errors.length) throw new Error(errors.join("\n"));
}

function commentProblem(comment) {
  const disable = /@ts-(?:ignore|nocheck)\b|\b(?:eslint-disable|biome-ignore|oxlint-disable)(?:-[\w-]+)?\b/i.exec(comment);
  if (disable) return disable[0];
  const reason = comment.split(/@ts-expect-error\b/i)[1];
  if (reason !== undefined && !/\p{L}/u.test(reason.split(/\r?\n/)[0])) return "@ts-expect-error needs a reason";
}

function scanProgram(ts, name, text, report) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
  const comments = new Set();
  function checkComment(start, end) {
    if (comments.has(start)) return;
    comments.add(start);
    const problem = commentProblem(text.slice(start, end));
    if (problem) report(start, problem);
  }
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node.getStart(file), "explicit any");
    if (ts.isCatchClause(node) && !node.block.statements.length) {
      report(node.getStart(file), "empty catch", node.block.getText(file).replace(/\s+/g, " "));
    }
    if (ts.isToken(node)) {
      // Only inspect trivia between parsed tokens, not strings, regexes or template text.
      ts.forEachLeadingCommentRange(text, node.pos, checkComment);
      ts.forEachTrailingCommentRange(text, node.pos, checkComment);
    } else {
      for (const child of node.getChildren(file)) visit(child);
    }
  }
  visit(file);
}

function scanAstro(ts, file, text, report) {
  const { convertToTsx } = require("../apps/site/node_modules/@astrojs/astro2tsx");
  const result = convertToTsx(text, { filename: file });
  // Only original source spans count. Astro adds declarations containing its own `any` types.
  scanProgram(ts, `${file}.tsx`, result.code, (at, problem) => {
    const span = result.mappings.find(([start, length, , , kind]) => kind === 0 && start <= at && at < start + length);
    if (span) report(span[2] + at - span[0], problem);
  });
  for (const { type, position, content } of result.scripts) {
    if (type !== "json") scanProgram(ts, "script.ts", content, (at, problem) => report(position.start + at, problem));
  }
}

function scanPython(text, report) {
  const tokens = /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*|^[\t ]*except\s*:/gm;
  for (const match of text.matchAll(tokens)) {
    if (/^#\s*type:\s*ignore\b/.test(match[0])) report(match.index, "type: ignore");
    if (/^\s*except/.test(match[0])) report(match.index, "bare except");
  }
}

function shortcuts(file, text) {
  const issues = [];
  const lines = text.split("\n");
  function report(at, problem, snippet) {
    const line = text.slice(0, at).split("\n").length;
    issues.push({ line, problem, code: snippet ?? lines[line - 1].trim() });
  }
  if (file.endsWith(".py")) scanPython(text, report);
  else if (scripts.test(file)) {
    if (!existsSync(join(root, "apps/desktop/node_modules/typescript"))) {
      // Offer preliminary diagnostics, but never report a clean AST scan without the parser.
      for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:\bas|:)\s+any\b|\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g)) {
        if (/^["']/.test(token[0])) continue;
        const issue = token[0].startsWith("/") ? commentProblem(token[0]) : token[0];
        if (issue) report(token.index, issue);
      }
      report(0, "TypeScript is missing; run npm ci in apps/desktop");
    } else {
      const ts = require("../apps/desktop/node_modules/typescript");
      if (file.endsWith(".astro")) scanAstro(ts, file, text, report);
      else scanProgram(ts, file, text, report);
    }
  }
  return issues;
}

// Match each pre-existing release declaration or intentional no-op once, never its whole file.
const legacy = new Map([
  ["apps/desktop/src/panel.ts", ["{ // Ignore transient poll errors while closing }"]],
  ["apps/desktop/src/review.ts", [
    "{ // Non-fatal: tip will simply reappear later. }",
    "{ // Sample playback failure is non-blocking; the student can still label speakers. }",
  ]],
  ["apps/site/src/lib/play.ts", ["{ // Without sound the words still light in time. }", "{ // It had not started. }"]],
  ["apps/desktop/tests/alpha.test.ts", [
    "function built(change: (report: any) => void = () => {}) {",
    "const wrong: [string, (report: any) => void][] = [",
  ]],
  ["apps/desktop/tests/stable.test.ts", [
    'function built(change: (report: any) => void = () => {}, bytes = Buffer.from("the package the Store was given")) {',
    "const wrong: [RegExp, (r: any) => void][] = [",
  ]],
]);

export function lint(file, text) {
  const remaining = new Set(legacy.get(file));
  const errors = [];
  for (const { line, problem, code } of shortcuts(file, text)) {
    if ((problem === "explicit any" || problem === "empty catch") && remaining.delete(code)) continue;
    errors.push(`${file}:${line}: ${problem}`);
  }
  if (remaining.size) errors.push(`${file}: remove stale exceptions from scripts/check.mjs`);
  return errors;
}

const slow = new Set(["alpha", "stable", "components-page", "panel", "review"].map(name => `tests/${name}.test.ts`));
const desktopProd = /^apps\/desktop\/(?:src|src-tauri\/src)\/.*\.(?:ts|rs)$/i;
const siteLabelTest = "every message and button these pages name is one the app shows";

export function siteLabelsChanged(changed) {
  return changed.some(file =>
    (desktopProd.test(file) && !testFile.test(file) && !/^apps\/desktop\/src\/components-page\.ts$/i.test(file)) ||
    /^apps\/site\/tests\/(?:app-source|pages\.spec)\.ts$/i.test(file));
}

export function shouldRunVerifierTests(hook, changed) {
  return !hook || changed.some(file => /^scripts\/(?:check(?:\.test)?|oxlint\.test|desktop-types\.test)\.mjs$/.test(file));
}

function verify({ full, hook }) {
  const delta = changes(root, process.env.CHECK_BASE);
  const changed = [...delta.touched];
  if (hook && !changed.length) return;
  guard(root, delta, process.env.ALLOW_TEST_EDITS);
  const files = git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0")
    .filter(file => file && existsSync(join(root, file)) && lstatSync(join(root, file)).isFile());
  const affected = pattern => changed.some(file => pattern.test(file));
  const lintInputs = file => scripts.test(file);
  const toolChanged = affected(/^(?:\.oxlintrc\.json|apps\/desktop\/package(?:-lock)?\.json|scripts\/check\.mjs)$/);
  const all = !hook || affected(/^scripts\/check(?:\.test)?\.mjs$/);
  const verifierTests = shouldRunVerifierTests(hook, changed);
  const rust = all || affected(/\.rs$|(?:^|\/)(?:Cargo\.(?:toml|lock)|clippy.toml)$|^apps\/desktop\/src-tauri\//);
  const desktop = all || affected(/^apps\/desktop\/|^scripts\/msix\/|^DESIGN.md$/);
  const site = full || affected(/^apps\/site\/|^DESIGN.md$|^apps\/desktop\/src\/(?:tokens\.css|glass\.ts|icons\.ts|practice\.ts)$/);
  const siteLabels = full || siteLabelsChanged(changed);
  const errors = [];
  const lintFiles = files.filter(file => lintInputs(file) && (!hook || toolChanged || delta.touched.has(file)));
  for (const file of files) {
    if (!(scripts.test(file) || file.endsWith(".py")) || (!all && !delta.touched.has(file))) continue;
    errors.push(...lint(file, read(join(root, file))));
  }
  if (all) {
    for (const file of legacy.keys()) {
      if (!files.includes(file)) errors.push(`${file}: remove stale exceptions for deleted files`);
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));

  function run(command, args, dir = ".") {
    const label = `${command === process.execPath ? "node" : command} ${args.join(" ")}`;
    if (!hook) console.log(`> ${label}`);
    try {
      const output = execFileSync(command, args, {
        cwd: join(root, dir), stdio: "pipe", encoding: "utf8", maxBuffer: 32 << 20,
        env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
      });
      if (!hook && output) process.stdout.write(output);
    } catch (error) {
      const detail = [error.stdout, error.stderr].filter(Boolean).join("\n") || error.message;
      throw new Error(`${label} failed\n${hook ? detail.slice(-6000) : detail}`);
    }
  }
  const cargo = (...args) => run("cargo", args);
  const node = (dir, ...args) => run(process.execPath, args, dir);
  if (lintFiles.length) {
    const oxlint = join(root, "apps/desktop/node_modules/oxlint/bin/oxlint");
    if (!existsSync(oxlint)) throw new Error("Oxlint is missing; run npm ci in apps/desktop");
    node(".", oxlint, "--config", join(root, ".oxlintrc.json"), "--deny-warnings", "--", ...lintFiles);
  }
  if (desktop) {
    node("apps/desktop", "node_modules/typescript/bin/tsc", "--noEmit");
    node("apps/desktop", "node_modules/typescript/bin/tsc", "--project", "tsconfig.tests.json", "--noEmit");
  }
  if (rust) {
    cargo("fmt", "--check");
    const scope = windows ? ["--workspace"] : ["-p", "talaris-core"];
    if (!windows && !hook) console.log("Skipping Windows-only talaris-desktop and talaris-cli example.");
    cargo("clippy", "--locked", ...scope, "--lib", ...(windows ? ["--bins", "--examples"] : []), "--", "-D", "warnings");
    // Integration helpers outside #[cfg(test)] do not inherit Clippy's test exceptions.
    cargo("clippy", "--locked", ...scope, "--tests", "--", "-D", "warnings",
      "-A", "clippy::unwrap_used", "-A", "clippy::expect_used", "-A", "clippy::panic");
  }
  if (site) node("apps/site", "node_modules/astro/bin/astro.mjs", "check");
  for (const file of files) {
    if (/^scripts\/.*\.mjs$/.test(file) && (all || delta.touched.has(file))) node(".", "--check", file);
  }
  if (verifierTests) node(".", "--test", "scripts/check.test.mjs", "scripts/oxlint.test.mjs", "scripts/desktop-types.test.mjs");
  if (full) {
    cargo("test", "--locked", ...(windows ? ["--workspace"] : ["-p", "talaris-core", "--lib", "--tests"]));
  } else if (rust) {
    cargo("test", "--locked", "-p", "talaris-core", "--lib");
    if (windows && affected(/^apps\/desktop\/src-tauri\//)) cargo("test", "--locked", "-p", "talaris-desktop", "--bins");
  }
  if (desktop) {
    const tests = files.filter(file => /^apps\/desktop\/tests\/[^/]+\.test\.ts$/.test(file))
      .map(file => file.slice("apps/desktop/".length)).filter(file => full || !slow.has(file));
    if (!tests.length) throw new Error("No desktop unit tests found");
    node("apps/desktop", "--test", ...tests);
  }
  if (!hook && siteLabels) {
    node("apps/site", "--test", "tests/app-source.test.ts");
    if (windows) {
      node("apps/site", "node_modules/astro/bin/astro.mjs", "build");
      node("apps/site", "node_modules/@playwright/test/cli.js", "test", "tests/pages.spec.ts", "--grep", siteLabelTest);
    } else {
      console.log("Skipping website label browser test on non-Windows; Website CI runs it in Edge.");
    }
  }
}

function skip(event) {
  if (event.hookEventName === "Stop") return event.terminationReason !== "NO_TOOL_CALL" || event.continuationActive;
  const tool = event.toolCall?.name ?? event.tool_name;
  // Antigravity must preserve shell output; its Stop hook checks any edits left by commands.
  if (tool === "run_command") return true;
  if (!["Bash", "PowerShell"].includes(tool)) return false;
  const command = event.tool_input?.command ?? "";
  return /^(?:(?:git (?:status|diff|log|show|ls-files)|ls|pwd|cat|Get-Content|Get-ChildItem)(?: [\w./: -]+)?|node scripts\/check\.mjs(?: --full)?)$/i.test(command.trim());
}

export function samePath(a, b) {
  const left = realpathSync.native(a);
  const right = realpathSync.native(b);
  return windows ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function main(args) {
  const hook = args[0] === "--hook" ? args[1] : undefined;
  const full = args[0] === "--full";
  let event = {};
  let failure;
  try {
    if (args.length && !(args.length === 1 && full) &&
        !(args.length === 2 && ["claude", "codex", "antigravity"].includes(hook))) {
      throw new Error("Usage: node scripts/check.mjs [--full | --hook claude|codex|antigravity]");
    }
    if (hook) {
      event = JSON.parse(readFileSync(0, "utf8")) ?? {};
      // Never let a tool payload redirect the verifier into an unrelated checkout.
      const cwd = git(event.cwd || root, "rev-parse", "--show-toplevel").trim();
      if (!samePath(cwd, root)) throw new Error("Hook cwd does not belong to this repository");
    }
    if (!hook || !skip(event)) verify({ full, hook });
  } catch (error) {
    failure = `Talaris verification failed: ${error.message}`;
  }
  if (hook === "antigravity") {
    const response = {};
    if (failure && event.hookEventName === "Stop" && !skip(event)) {
      response.decision = "continue";
      response.reason = failure;
    } else if (failure && ["edit_file", "write_file"].includes(event.toolCall?.name)) {
      response.overwriteResult = failure;
    }
    console.log(JSON.stringify(response));
  } else if (failure) {
    console.error(failure);
    process.exitCode = 2;
  }
}

if (import.meta.main ?? (process.argv[1] && samePath(process.argv[1], import.meta.filename))) {
  main(process.argv.slice(2));
}
