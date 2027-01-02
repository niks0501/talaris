import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, relative, resolve } from "node:path";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");
const desktop = "apps/desktop/";
const browser = ["delete-interview", "page-actions", "review-find", "review-highlights", "review-redraw", "search-recordings", "components-page", "mic-test", "plain-errors", "copy-details", "first-run-scale", "panel", "panel-controls", "panel-scale", "rendered-layouts", "review"];
const packaging = ["alpha", "stable", "msix", "msix-icons", "release-safeguards"];
const units = ["appearance", "ask-ai", "chapter-note", "check-quotes", "connection-policy", "design", "engine",
  "folders", "guide", "honest-failures", "my-words", "naming", "protection", "quote-sequences", "search-folder-scope", "second-listen", "study", "theme-table", "voice-notes", "voice"];
const specs = ["claims", "docs", "pages", "publish", "site", "store"].map(name => `tests/${name}.spec.ts`);
const desktopTest = name => `tests/${name}.test.ts`;
const desktopTests = [...browser, ...packaging, ...units].map(desktopTest);
// WHY: Hosts stop an edit hook after 60 seconds, so hooks run only verifier tests that take a few
// seconds and compile nothing. The finish check and CI run every verifier test.
export const hookVerifierTests = ["affected", "ci", "comments", "generated-styles", "hook-selection", "rust-dead-code", "site-config", "test-patterns"]
  .map(name => `scripts/${name}.test.mjs`);
export const browsers = new Set(browser.map(desktopTest));
const unique = paths => [...new Set(paths)].sort();
const rustSource = /^apps\/desktop\/src-tauri\/src\/.*\.rs$/;
const rustMention = /\.rs\b|src-tauri|crates[\\/"']/;
const rustPath = /\.rs\b|src-tauri[\\/"', ]+src\b/;

// WHY: A desktop .rs edit runs only the true suites and connection-policy. "names" holds paths to
// Rust sources without reading them; the inventory rejects a false suite that starts naming one, or
// an unlisted mention, so a new reader is not skipped.
export const rustMentions = {
  "apps/desktop/tests/alpha.test.ts": false,
  "apps/desktop/tests/connection-policy.test.ts": false,
  "apps/desktop/tests/design.test.ts": true,
  "apps/desktop/tests/msix-icons.test.ts": false,
  "apps/desktop/tests/msix.test.ts": false,
  "apps/desktop/tests/release-safeguards.test.ts": false,
  "apps/desktop/tests/stable.test.ts": false,
  "apps/site/tests/app-source.test.ts": "names",
  "apps/site/tests/claims.spec.ts": "names",
  "apps/site/tests/claims.test.ts": true,
  "apps/site/tests/pages.spec.ts": true,
  "apps/site/tests/publish.spec.ts": "names",
};

function mentions(pattern, entry, cwd) {
  const reached = new Set([entry]);
  for (const path of reached) {
    const text = readFileSync(join(cwd, path), "utf8");
    if (pattern.test(text)) return true;
    for (const [, name] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const raw = posix.join(posix.dirname(path), name);
      const target = [raw, `${raw}.ts`].find(file => /\.(?:ts|mjs)$/.test(file) && existsSync(join(cwd, file)));
      if (target) reached.add(target);
    }
  }
  return false;
}

export function checkRustMentions(suites, cwd = root) {
  const errors = [];
  for (const path of suites) {
    if (!Object.hasOwn(rustMentions, path)) {
      if (mentions(rustMention, path, cwd)) errors.push(`Unclassified Rust mention: ${path}`);
    } else if (rustMentions[path] === false && mentions(rustPath, path, cwd)) errors.push(`Rust source named by a non-reader: ${path}`);
  }
  if (errors.length) throw new Error(`${errors.join("\n")}\nUpdate rustMentions in scripts/affected.mjs; mark a suite true if it reads Rust sources.`);
}

function compare(actual, expected) {
  const errors = [];
  for (const path of actual) if (!expected.includes(path)) errors.push(`Unowned test: ${path}`);
  for (const path of expected) if (!actual.includes(path)) errors.push(`Missing test: ${path}`);
  if (errors.length) throw new Error(`${errors.sort().join("\n")}\nRestore missing files or update test ownership and routing.`);
}

export function inventory(files, integrations, verifier, cwd = root) {
  const rust = integrations.map(name => `crates/core/tests/${name}.rs`);
  const owned = [...verifier, ...rust, ...desktopTests.map(path => desktop + path),
    ...[...specs, "tests/app-source.test.ts", "tests/claims.test.ts", "tests/site-servers.test.ts"].map(path => `apps/site/${path}`)];
  compare(files.filter(path => /(?:^|[./-])(?:test|spec)\.[cm]?[jt]sx?$|^crates\/core\/tests\/[^/]+\.rs$/i.test(path)
    && path !== "apps/site/tests/test.ts"), owned);
  checkRustMentions(owned.filter(path => path.startsWith("apps/")));
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--no-deps", "--offline", "--locked", "--format-version", "1"],
    { cwd, encoding: "utf8" }));
  const targets = metadata.packages.flatMap(pkg => pkg.targets.filter(target => target.test)
    .map(target => `${pkg.name}:${target.kind.join()}:${target.name}:${relative(metadata.workspace_root, target.src_path).replaceAll("\\", "/")}`));
  compare(targets, ["talaris-core:lib:talaris_core:crates/core/src/lib.rs", "talaris-desktop:bin:talaris-desktop:apps/desktop/src-tauri/src/main.rs",
    ...integrations.map(name => `talaris-core:test:${name}:crates/core/tests/${name}.rs`)]);
  return owned.sort();
}

function dependents(files, changed, fallbacks) {
  const ts = require("../apps/desktop/node_modules/typescript");
  const reverse = new Map();
  for (const file of files.filter(path => /^apps\/desktop\/(src|tests)\/.*\.ts$/.test(path))) {
    const text = readFileSync(join(root, file), "utf8");
    const imports = ts.preProcessFile(text, true, true).importedFiles;
    if (/\b(?:import|require)\s*\(\s*[^\s"']/.test(text)) fallbacks.push(`Computed import: ${file}`);
    for (const { fileName } of imports) {
      if (/^(?:node:|@tauri-apps\/|playwright-core$|postcss$|typescript$|vite$)/.test(fileName)) continue;
      const raw = posix.join(posix.dirname(file), fileName);
      const target = files.includes(raw) ? raw : `${raw}.ts`;
      if (!fileName.startsWith(".") || !files.includes(target)) {
        fallbacks.push(`Unresolved dependency: ${file} → ${fileName}`);
        continue;
      }
      if (!reverse.has(target)) reverse.set(target, new Set());
      reverse.get(target).add(file);
    }
  }
  const entries = new Set(["panel", "review", "components-page"].map(name => `${desktop}src/${name}.ts`));
  const closure = new Map();
  for (const input of changed.filter(path => path.startsWith(desktop))) {
    const reached = new Set([input]);
    for (const path of reached) {
      if (!closure.has(path)) closure.set(path, input);
      for (const dependent of reverse.get(path) ?? []) reached.add(dependent);
    }
    if (!files.includes(input) || ![...reached].some(path => entries.has(path) || path.endsWith(".test.ts"))) {
      fallbacks.push(`Deleted or unclassified desktop input: ${input}`);
    }
  }
  return closure;
}

// WHY: A crate-level Windows guard compiles the whole target to zero tests elsewhere, which
// testCount rejects.
function skipWindowsOnly(plan) {
  const skipped = plan.rustIntegrationTargets.map(name => `crates/core/tests/${name}.rs`)
    .filter(path => /^#!\[cfg\(windows\)\]/m.test(readFileSync(join(root, path), "utf8")));
  return { ...plan,
    rustIntegrationTargets: plan.rustIntegrationTargets.filter(name => !skipped.includes(`crates/core/tests/${name}.rs`)),
    skippedPlatforms: [...plan.skippedPlatforms, ...skipped.map(path => `Skipping Windows-only ${path}.`)] };
}

export function select(plan, { files, changed, windows, hook, full, ci, uncertain, integrations }) {
  const hits = pattern => changed.some(path => pattern.test(path));
  const fallback = uncertain ? ["No unique local merge base with main"] : [];
  const tools = hits(/^(?:scripts\/(?!msix\/|release-inputs\.json)|\.github\/|\.(?:oxlint|claude|agents|codex)|apps\/(?:desktop|site)\/(?:package|tsconfig|vite\.config|astro\.config|playwright\.config))/);
  const unknown = changed.filter(path => !/^(?:README\.md$|DESIGN\.md$|Cargo\.(toml|lock)$|clippy\.toml$|crates\/core\/|apps\/(desktop|site)\/|assets\/|scripts\/|\.github\/)/.test(path));
  if (unknown.length) fallback.push(`Unknown inputs: ${unknown.join(", ")}`);
  if (tools) fallback.push("Verification, workflow or tooling inputs changed");
  const broad = fallback.length > 0;
  const local = !ci && !full;
  const mode = hook ? `hook:${hook}` : full ? "full" : ci ? "ci" : "affected";
  const result = { ...plan, mode, changed, reasons: {}, fallback: local ? fallback : [], siteSpecs: [], claims: false };
  if (full) Object.assign(result, { rustCoreLib: true, rustIntegrationTargets: unique(integrations) });
  if (!local && !hook) return windows ? result : skipWindowsOnly(result);

  const native = changed.includes("apps/desktop/src/types.ts") || hits(/^apps\/desktop\/src-tauri\//);
  const core = hits(/^(?:crates\/core\/|Cargo\.|clippy\.toml)/);
  const release = hits(/^(?:scripts\/(?:msix\/|release-inputs\.json)|\.github\/workflows\/(?:release|alpha|stable|stable-certify)\.yml)/);
  const ui = hits(/^(?:apps\/desktop\/|DESIGN\.md$|assets\/)/);
  // WHY: Only the suites in rustMentions can see a Rust source edit, so it widens nothing else.
  const others = changed.filter(path => !rustSource.test(path));
  const otherHits = pattern => others.some(path => pattern.test(path));
  const nativeConfig = others.includes("apps/desktop/src/types.ts") || otherHits(/^apps\/desktop\/src-tauri\//);
  const web = hits(/^(?:apps\/site\/|DESIGN\.md$|assets\/|apps\/desktop\/src\/(?:tokens\.css|glass|icons|practice))/);
  const widen = broad && !hook;
  result.all = widen;
  result.verifierTests = broad || (!hook && (changed.includes("scripts/msix/shipped-crates.mjs") || changed.includes("scripts/msix/notices.mjs")));
  if (hook) result.verifierFiles = hookVerifierTests;
  result.rust = widen || core || native;
  result.desktopTsc = widen || ui || release || changed.includes("scripts/check-actions.mjs");
  result.site = widen || web;
  result.lintFiles = files.filter(path => /\.(?:[cm]?[jt]sx?|astro)$/i.test(path) && (broad || changed.includes(path)));
  result.mjsSyntaxFiles = files.filter(path => /^scripts\/.*\.mjs$/.test(path) && (widen || changed.includes(path)));
  result.skippedPlatforms = [];
  if (hook) return { ...result, desktop: false, desktopTests: [], rustCoreLib: false, rustIntegrationTargets: [],
    rustDesktopBins: false, siteAppSourceTest: false, siteLabelBrowser: false, siteShortcutBrowser: false };

  result.rustCoreLib = broad || core;
  result.rustDesktopBins = windows && (broad || native || core);
  if (broad || hits(/^(?:clippy\.toml|crates\/core\/(?!tests\/[^/]+\.rs$))/)) {
    result.rustIntegrationTargets = unique(integrations);
    if (!broad) fallback.push("Shared core implementation or fixture");
  } else if (native) result.rustIntegrationTargets = unique([...plan.rustIntegrationTargets, "offline"]);
  if (result.rust && !windows) result.skippedPlatforms.push("Skipping Windows-only talaris-desktop and talaris-cli example.");

  const selected = new Set();
  const add = (...names) => names.forEach(name => selected.add(desktopTest(name)));
  const site = broad || web || nativeConfig || hits(/^apps\/desktop\/public\//);
  result.claims = site || core || ui || release;
  result.siteAppSourceTest = site || plan.siteAppSourceTest;
  result.siteSpecs = windows && site ? specs : [];
  result.siteServers = result.siteSpecs.length > 0 && (broad || hits(/^apps\/site\/(?:scripts\/site-(?:servers|worker)\.|tests\/site-servers\.)/));
  result.siteLabelBrowser = windows && (site || plan.siteLabelBrowser);
  result.siteShortcutBrowser = windows && (site || plan.siteShortcutBrowser);
  if (!windows && (site || plan.siteAppSourceTest)) result.skippedPlatforms.push("Skipping website browser tests on non-Windows; Website CI runs them in Edge.");
  if (web) add("voice", "design");
  if (release || nativeConfig || hits(/^apps\/desktop\/(?:tests\/(?:alpha|stable|msix|msix-icons|release-safeguards)\.test|package)/)) add(...packaging);
  if (broad) add(...units, ...browser, ...packaging);
  else if (otherHits(/^(?:apps\/desktop\/|DESIGN\.md$|assets\/)/)) {
    add("voice", "design", "connection-policy");
    const before = fallback.length;
    const closure = dependents(files, others, fallback);
    for (const [path, input] of closure) {
      const file = path.slice(desktop.length);
      if (desktopTests.includes(file)) {
        selected.add(file);
        result.reasons[file] = input === path ? "Changed test" : `Imports ${input} directly or transitively`;
      }
      if (/^apps\/desktop\/src\/(?:panel|protection-|review|components-page)/.test(path)) {
        if (path.includes("/panel") || path.includes("/protection-")) add("panel", "first-run-scale", "panel-scale");
        if (path.includes("/review") || path.includes("/protection-")) add("review", "review-find", "review-highlights");
        if (!path.includes("/components-page")) add("page-actions", "review-redraw");
        if (path.includes("/components-page")) add("components-page");
        add("rendered-layouts");
      }
    }
    for (const file of plan.desktopTests) if (browsers.has(file) && !file.includes("scale")) selected.add(file);
    if (nativeConfig || otherHits(/^(?:assets\/|DESIGN\.md|apps\/desktop\/(?!src\/[^/]+\.ts$|tests\/[^/]+\.ts$)|apps\/desktop\/src\/(?:types|vite-env\.d|api)\.ts)/)) {
      fallback.push("Shared desktop styles, schema, native code or configuration");
    }
    if (fallback.length > before) add(...units, ...browser);
  }
  if (others.length < changed.length) {
    const readers = Object.keys(rustMentions).filter(path => rustMentions[path] === true && path.startsWith(desktop));
    for (const file of [...readers.map(path => path.slice(desktop.length)), desktopTest("connection-policy")]) {
      selected.add(file);
      result.reasons[file] ??= "Kept for a desktop Rust edit";
    }
  }
  if (selected.has(desktopTest("panel"))) add("first-run-scale", "panel-scale");
  if ([...selected].some(path => browsers.has(path))) {
    add("rendered-layouts");
    if (!windows) {
      for (const path of browsers) selected.delete(path);
      result.skippedPlatforms.push("Skipping rendered desktop browser tests on non-Windows; Windows CI runs them in Edge.");
    }
  }
  result.desktopTests = unique(selected);
  result.desktop = selected.size > 0;
  return windows ? result : skipWindowsOnly(result);
}

export function limits(env) {
  const cap = value => Number(value) === 1 ? 1 : 2;
  return { cargo: cap(env.CARGO_BUILD_JOBS), rust: cap(env.RUST_TEST_THREADS), node: cap(env.CHECK_WORKERS),
    oxlint: cap(env.RAYON_NUM_THREADS), browser: 1 };
}

const checkLock = gitDir => join(gitDir, "talaris-check.lock");

const copyMark = (lock, pid) => `${lock}.copy-${pid}`;

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

// WHY: A killed copy only held the folder still, so its lock is safe to take back. A killed check's
// is not: programs it started may still be running. Removing the mark lets only one run do this.
function reclaim(lock) {
  try {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!(pid > 0) || running(pid)) return;
    unlinkSync(copyMark(lock, pid));
    unlinkSync(lock);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function acquire(gitDir) {
  const lock = checkLock(gitDir);
  reclaim(lock);
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return null;
  }
  return () => unlinkSync(lock);
}

// WHY: The mark is written before the lock, so a run killed at any point never leaves one unmarked.
export function borrow(gitDir) {
  const mark = copyMark(checkLock(gitDir), process.pid);
  writeFileSync(mark, "");
  const release = acquire(gitDir);
  if (!release) {
    unlinkSync(mark);
    return null;
  }
  return () => {
    release();
    unlinkSync(mark);
  };
}

export function exclusive(gitDir, work, wait = 0) {
  const deadline = Date.now() + wait;
  let release = acquire(gitDir);
  while (!release) {
    if (Date.now() >= deadline) {
      throw new Error(`Verification already running. Retry after it exits; remove ${checkLock(gitDir)} only if its recorded process has stopped.`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    release = acquire(gitDir);
  }
  try {
    return work();
  } finally {
    release();
  }
}

export function testCount(args, output, integrationCount) {
  if (args[0] === "--test") {
    const count = Number(/^# pass (\d+)/m.exec(output)?.[1]);
    // WHY: Node counts a test file with no registrations as one passing test named after its path.
    const empty = output.split(/\r?\n/).find(line => /^ok \d+ - .*\.test\.[mt]?[js]+$/.test(line));
    if (!count || empty) throw new Error(`No active Node tests: ${empty ?? args.join(" ")}`);
    return count;
  }
  if (args[0] === "test") {
    const counts = [...output.matchAll(/^test result: ok\. (\d+) passed/gm)].map(match => Number(match[1]));
    const required = args.includes("--workspace") ? integrationCount + 2 : args.includes("--tests") ? integrationCount + 1 : Math.max(1, args.filter(arg => arg === "--test").length);
    if (counts.slice(0, required).filter(Boolean).length !== required) throw new Error(`No active Rust tests: ${args.join(" ")}`);
    return counts.reduce((sum, n) => sum + n, 0);
  }
  if (args[0].endsWith("playwright/test/cli.js")) {
    const tests = [];
    function collect(suite) {
      for (const spec of suite.specs ?? []) {
        if (spec.tests.some(test => test.results.some(run => run.status === "passed"))) tests.push(spec);
      }
      for (const child of suite.suites ?? []) collect(child);
    }
    collect(JSON.parse(output));
    for (const file of args.filter(arg => arg.endsWith(".spec.ts"))) {
      if (!tests.some(test => test.file.replaceAll("\\", "/").endsWith(posix.basename(file)))) {
        throw new Error(`No active Playwright tests: ${file}`);
      }
    }
    if (args.includes("--grep")) {
      for (const title of args[args.indexOf("--grep") + 1].split("|")) {
        if (!tests.some(test => test.title === title)) throw new Error(`Missing Playwright test: ${title}`);
      }
    }
    return tests.length;
  }
  return 0;
}
