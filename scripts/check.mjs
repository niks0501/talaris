import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const rustGuardManifest = join(root, "scripts/rust-test-guard/Cargo.toml");
const require = createRequire(import.meta.url);
const windows = process.platform === "win32";
const source = /\.(?:rs|[cm]?[jt]sx?|astro|css|ps1|py|sh)$/i;
const testFile = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/|\.)(?:tests?|spec)\.[^.]+$/i;
const scripts = /\.(?:[cm]?[jt]sx?|astro)$/i;
const commentSource = /\.(?:rs|[cm]?[jt]sx?|astro|css|html?|ps1|py|sh|ya?ml|toml)$/i;
const read = (file) => readFileSync(file, "utf8");

function resolveBase(base = "HEAD") {
  if (!base || !base.trim() || /^0+$/.test(base)) return "HEAD";
  return base.trim();
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", maxBuffer: 32 << 20 });
}

function gitObjectExists(cwd, spec) {
  const result = spawnSync("git", ["cat-file", "-e", spec], { cwd, stdio: "ignore" });
  return result.status === 0;
}

function gitObjectType(cwd, ref) {
  const result = spawnSync("git", ["cat-file", "-t", ref], { cwd, encoding: "utf8", stdio: "pipe" });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function changes(cwd, base = "HEAD") {
  base = resolveBase(base);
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

const allowedProfileNames = new Set([
  "user", "username", "alice", "bob", "example", "sample", "student", "person",
  "test", "tester", "demo", "name", "you", "me", "public", "default",
  "runner", "runneradmin", "github", "actions", "container", "builder", "owner",
  "someone", "alex", "maya", "sam", "jordan", "dev", "admin", "nobody",
  "anonymous", "placeholder", "your-name", "your_name",
]);

function isAllowedProfileSegment(segment) {
  const cleaned = segment.trim();
  if (!cleaned) return true;
  if (allowedProfileNames.has(cleaned.toLowerCase())) return true;
  if (/^(?:<[^>]+>|\$\{[^}]+\}|\{[^}]+\}|%[^%]+%|\$[A-Za-z_]\w*|\[[^\]]+\]|\*+|\.{2,}|…)$/.test(cleaned)) {
    return true;
  }
  return false;
}

function hasPersonalProfilePath(text) {
  const patterns = [
    /[A-Za-z]:\\+Users\\+([^\\/"'\s<>:*?|]+)/gi,
    /[A-Za-z]:\/Users\/([^\\/"'\s<>:*?|]+)/gi,
    /(?<![\w/])\/home\/([a-zA-Z0-9._-]+)(?:\/|$|\s|["'`),;:])/g,
    /(?<![\w/])\/Users\/([a-zA-Z0-9._-]+)(?:\/|$|\s|["'`),;:])/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (!isAllowedProfileSegment(match[1])) return true;
    }
  }
  return false;
}

function extractCommentSegments(file, line) {
  const segments = [];
  if (/\.(?:py|sh|ps1|ya?ml|toml)$/i.test(file)) {
    const hashMatch = /(?:^|\s)(#.*)$/.exec(line);
    if (hashMatch) segments.push(hashMatch[1]);
    return segments;
  }
  const htmlMatch = /<!--([\s\S]*?)-->/.exec(line);
  if (htmlMatch) segments.push(htmlMatch[1]);
  const slashTokens = line.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*|\/\*.*?(?:\*\/|$)/g);
  for (const token of slashTokens) {
    const part = token[0];
    if (part.startsWith("//") && (token.index === 0 || line[token.index - 1] !== ":")) {
      segments.push(part);
    } else if (part.startsWith("/*")) {
      segments.push(part);
    }
  }
  if (/^\s*\*/.test(line)) segments.push(line);
  return segments;
}

function hasInternalTaskRef(file, line) {
  if (!commentSource.test(file)) return false;
  for (const segment of extractCommentSegments(file, line)) {
    if (/\b(?:TALA|ARBO|INF)-\d+\b/.test(segment)) return true;
  }
  return false;
}

function parseUnifiedDiff(diffText) {
  const added = [];
  const removedCounts = new Map();
  let currentFile = "";
  let newLine = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6);
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!currentFile) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added.push({ file: currentFile, line: newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      const key = line.slice(1).trim();
      if (key) removedCounts.set(key, (removedCounts.get(key) ?? 0) + 1);
    }
  }
  return { added, removedCounts };
}

function filterMovedLines(added, removedCounts) {
  const counts = new Map(removedCounts);
  const kept = [];
  for (const entry of added) {
    const key = entry.text.trim();
    const available = key ? (counts.get(key) ?? 0) : 0;
    if (available > 0) {
      counts.set(key, available - 1);
      continue;
    }
    kept.push(entry);
  }
  return kept;
}

function scanHygieneEntries(sourceLabel, entries, errors) {
  for (const { file, line, text } of entries) {
    if (hasPersonalProfilePath(text)) {
      errors.push(`${sourceLabel}: ${file}:${line}: personal profile path detected (redacted).`);
    }
    if (hasInternalTaskRef(file, text)) {
      errors.push(`${sourceLabel}: ${file}:${line}: internal task reference detected in comment (redacted).`);
    }
  }
}

export function checkMetadataHygiene(cwd, base = "HEAD") {
  const resolved = resolveBase(base);
  const errors = [];
  const baseIsCommit = gitObjectType(cwd, resolved) === "commit";
  if (baseIsCommit) {
    const commits = git(cwd, "rev-list", "--reverse", `${resolved}..HEAD`).split(/\r?\n/).filter(Boolean);
    for (const sha of commits) {
      const diff = git(cwd, "show", "--no-ext-diff", "-M", "--unified=0", "--format=", sha, "--");
      const { added, removedCounts } = parseUnifiedDiff(diff);
      const uniqueAdded = filterMovedLines(added, removedCounts);
      scanHygieneEntries(`commit ${sha.slice(0, 7)}`, uniqueAdded, errors);
    }
  }
  const pendingBase = baseIsCommit ? "HEAD" : resolved;
  const hasPendingBase = gitObjectType(cwd, pendingBase) !== null;
  const stagedDiff = hasPendingBase
    ? parseUnifiedDiff(git(cwd, "diff", "--cached", "--no-ext-diff", "-M", "--unified=0", pendingBase, "--"))
    : { added: [], removedCounts: new Map() };
  const worktreeDiff = hasPendingBase
    ? parseUnifiedDiff(git(cwd, "diff", "--no-ext-diff", "-M", "--unified=0", pendingBase, "--"))
    : { added: [], removedCounts: new Map() };
  const combinedRemoved = new Map(stagedDiff.removedCounts);
  for (const [key, count] of worktreeDiff.removedCounts) {
    combinedRemoved.set(key, (combinedRemoved.get(key) ?? 0) + count);
  }
  const untracked = git(cwd, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean);
  const untrackedAdded = [];
  for (const file of untracked) {
    const full = join(cwd, file);
    if (!existsSync(full) || !lstatSync(full).isFile()) continue;
    const raw = readFileSync(full);
    if (raw.subarray(0, 8192).includes(0)) continue;
    const lines = raw.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      untrackedAdded.push({ file, line: i + 1, text: lines[i] });
    }
  }
  scanHygieneEntries("staged", filterMovedLines(stagedDiff.added, stagedDiff.removedCounts), errors);
  scanHygieneEntries("worktree", filterMovedLines(worktreeDiff.added, combinedRemoved), errors);
  scanHygieneEntries("untracked", filterMovedLines(untrackedAdded, combinedRemoved), errors);
  return errors;
}

function kindLabel(kind) {
  if (kind === "test") return "test";
  if (kind === "test_mod") return "test module";
  if (kind === "test_mod_decl") return "test module declaration";
  return "test helper";
}

export function compareRustTestItems(label, baseEntries, currentEntries) {
  const errors = [];
  const currentById = new Map();
  for (const entry of currentEntries) {
    const bucket = currentById.get(entry.id) ?? [];
    bucket.push(entry);
    currentById.set(entry.id, bucket);
  }
  for (const baseEntry of baseEntries) {
    const bucket = currentById.get(baseEntry.id);
    if (!bucket || !bucket.length) {
      errors.push(`${label}: existing Rust ${kindLabel(baseEntry.kind)} '${baseEntry.id}' removed or renamed.`);
      continue;
    }
    const exactIndex = bucket.findIndex(
      (candidate) => candidate.kind === baseEntry.kind && candidate.attrs === baseEntry.attrs && candidate.syntax === baseEntry.syntax,
    );
    if (exactIndex !== -1) {
      bucket.splice(exactIndex, 1);
      continue;
    }
    const match = bucket.shift();
    if (match.kind !== baseEntry.kind) {
      errors.push(`${label}: existing Rust ${kindLabel(baseEntry.kind)} '${baseEntry.id}' changed kind (${baseEntry.kind} -> ${match.kind}).`);
    } else if (match.attrs !== baseEntry.attrs) {
      errors.push(`${label}: existing Rust ${kindLabel(baseEntry.kind)} '${baseEntry.id}' attributes changed.`);
    } else {
      errors.push(`${label}: existing Rust ${kindLabel(baseEntry.kind)} '${baseEntry.id}' syntax changed.`);
    }
  }
  return errors;
}

function readRustTestItems(requests) {
  if (!existsSync(rustGuardManifest)) {
    throw new Error(`Rust test syntax reader is missing: scripts/rust-test-guard/Cargo.toml`);
  }
  const result = spawnSync(
    "cargo",
    ["run", "--quiet", "--locked", "--manifest-path", rustGuardManifest],
    {
      cwd: root,
      input: JSON.stringify(requests),
      encoding: "utf8",
      maxBuffer: 32 << 20,
    },
  );
  if (result.error) {
    throw new Error(`Rust test syntax reader failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit code ${result.status}`).trim();
    throw new Error(`Rust test syntax reader failed: ${detail}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Rust test syntax reader returned invalid JSON: ${error.message}`);
  }
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error("Rust test syntax reader returned an unexpected payload");
  }
  const map = new Map();
  for (const item of parsed.items) {
    map.set(item.key, item.entries);
  }
  return map;
}

// Rust folds CRLF before tokenization, but the syntax reader preserves it inside literals.
function normalizeRustSource(source) {
  return source.replaceAll("\r\n", "\n");
}

function checkInlineRustTests(cwd, base, { touched, staged }, allow) {
  if (allow === "1") return [];
  const resolved = resolveBase(base);
  const stagedSet = new Set(staged);
  const candidates = [...new Set([...touched, ...staged])]
    .filter((file) => /\.rs$/i.test(file) && !testFile.test(file));
  if (!candidates.length) return [];

  const requests = [];
  const plan = [];
  for (const file of candidates) {
    if (!gitObjectExists(cwd, `${resolved}:${file}`)) continue;
    const baseSource = normalizeRustSource(git(cwd, "show", `${resolved}:${file}`));
    let indexSource = null;
    let indexDeleted = false;
    if (stagedSet.has(file)) {
      indexSource = normalizeRustSource(git(cwd, "show", `:${file}`));
    } else if (!gitObjectExists(cwd, `:${file}`)) {
      indexDeleted = true;
    }
    const fullPath = join(cwd, file);
    const worktreeExists = existsSync(fullPath) && lstatSync(fullPath).isFile();
    const worktreeSource = worktreeExists ? normalizeRustSource(read(fullPath)) : null;
    const worktreeDeleted = !worktreeExists;
    const indexChanged = indexDeleted || (indexSource !== null && indexSource !== baseSource);
    const worktreeChanged = worktreeDeleted || (worktreeSource !== null && worktreeSource !== baseSource);
    if (!indexChanged && !worktreeChanged) continue;

    const baseKey = `base:${file}`;
    requests.push({ key: baseKey, source: baseSource });
    const entry = { file, baseKey, indexKey: null, indexDeleted, worktreeKey: null, worktreeDeleted };
    if (indexChanged && !indexDeleted) {
      entry.indexKey = `index:${file}`;
      requests.push({ key: entry.indexKey, source: indexSource });
    }
    if (worktreeChanged && !worktreeDeleted) {
      entry.worktreeKey = `worktree:${file}`;
      requests.push({ key: entry.worktreeKey, source: worktreeSource });
    }
    plan.push(entry);
  }
  if (!plan.length) return [];

  const parsed = readRustTestItems(requests);
  const errors = [];
  for (const item of plan) {
    const baseEntries = parsed.get(item.baseKey) ?? [];
    if (!baseEntries.length) continue;
    if (item.indexDeleted) {
      errors.push(...compareRustTestItems(`${item.file} (staged)`, baseEntries, []));
    } else if (item.indexKey) {
      errors.push(...compareRustTestItems(`${item.file} (staged)`, baseEntries, parsed.get(item.indexKey) ?? []));
    }
    if (item.worktreeDeleted) {
      errors.push(...compareRustTestItems(item.file, baseEntries, []));
    } else if (item.worktreeKey) {
      errors.push(...compareRustTestItems(item.file, baseEntries, parsed.get(item.worktreeKey) ?? []));
    }
  }
  return errors;
}

export function guard(cwd, delta, allow, base = "HEAD") {
  const { touched, staged, edited } = delta;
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
  errors.push(...checkInlineRustTests(cwd, base, delta, allow));
  errors.push(...checkMetadataHygiene(cwd, base));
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

const verifierTestFiles = [
  "scripts/check.test.mjs",
  "scripts/oxlint.test.mjs",
  "scripts/desktop-types.test.mjs",
  "scripts/guard.test.mjs",
  "scripts/guard-crlf.test.mjs",
];

export function shouldRunVerifierTests(hook, changed) {
  return !hook || changed.some(file =>
    file === "scripts/check.mjs" || verifierTestFiles.includes(file) || file.startsWith("scripts/rust-test-guard/"));
}

function verify({ full, hook }) {
  const base = resolveBase(process.env.CHECK_BASE);
  const delta = changes(root, base);
  const changed = [...delta.touched];
  if (hook && !changed.length) return;
  guard(root, delta, process.env.ALLOW_TEST_EDITS, base);
  const files = git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0")
    .filter(file => file && existsSync(join(root, file)) && lstatSync(join(root, file)).isFile());
  const affected = pattern => changed.some(file => pattern.test(file));
  const lintInputs = file => scripts.test(file);
  const toolChanged = affected(/^(?:\.oxlintrc\.json|apps\/desktop\/package(?:-lock)?\.json|scripts\/check\.mjs)$/);
  const all = !hook || affected(/^scripts\/check(?:\.test)?\.mjs$/);
  const verifierTests = shouldRunVerifierTests(hook, changed);
  const rustGuardChanged = affected(/^scripts\/rust-test-guard\//);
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
  if (verifierTests) node(".", "--test", ...verifierTestFiles);
  if (all || rustGuardChanged) {
    cargo("fmt", "--manifest-path", rustGuardManifest, "--", "--check");
    cargo("clippy", "--locked", "--manifest-path", rustGuardManifest, "--", "-D", "warnings");
  }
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
