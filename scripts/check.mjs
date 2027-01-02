import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const rustGuardManifest = join(root, "scripts/rust-test-guard/Cargo.toml");
const require = createRequire(import.meta.url);
const windows = process.platform === "win32";
const source = /\.(?:rs|[cm]?[jt]sx?|astro|css|ps1|py|sh)$/i;
export const testFile = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/|\.)(?:tests?|spec)\.[^.]+$/i;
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

export function readRustTestItems(requests, unparsed) {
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
    if (item.error === undefined) map.set(item.key, item.entries);
    else if (unparsed) unparsed.add(item.key);
    else throw new Error(`Rust test syntax reader failed: ${item.error}`);
  }
  return map;
}

// WHY: Rust folds CRLF before tokenization, but the syntax reader preserves it inside literals.
function normalizeRustSource(source) {
  return source.replaceAll("\r\n", "\n");
}

function checkInlineRustTests(cwd, base, { touched, staged }, allow, unparsed) {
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

  const parsed = readRustTestItems(requests, unparsed);
  const errors = [];
  const unfinished = key => unparsed?.has(key);
  for (const item of plan) {
    const baseEntries = parsed.get(item.baseKey) ?? [];
    if (!baseEntries.length) continue;
    if (item.indexDeleted) {
      errors.push(...compareRustTestItems(`${item.file} (staged)`, baseEntries, []));
    } else if (item.indexKey && !unfinished(item.indexKey)) {
      errors.push(...compareRustTestItems(`${item.file} (staged)`, baseEntries, parsed.get(item.indexKey) ?? []));
    }
    if (item.worktreeDeleted) {
      errors.push(...compareRustTestItems(item.file, baseEntries, []));
    } else if (item.worktreeKey && !unfinished(item.worktreeKey)) {
      errors.push(...compareRustTestItems(item.file, baseEntries, parsed.get(item.worktreeKey) ?? []));
    }
  }
  return errors;
}

export function guard(cwd, delta, allow, base = "HEAD", onAdvisory, unparsed) {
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
  for (const file of staged.filter(capped)) size(`${file} (staged)`, git(cwd, "show", `:${file}`));
  errors.push(...checkInlineRustTests(cwd, base, delta, allow, unparsed));
  const testPatternsPath = join(import.meta.dirname, "test-patterns.mjs");
  if (existsSync(testPatternsPath)) {
    const { checkTestPatterns } = require("./test-patterns.mjs");
    const { errors: patternErrors, advisories } = checkTestPatterns(cwd, resolveBase(base), delta);
    errors.push(...patternErrors);
    if (advisories.length && onAdvisory) onAdvisory(advisories);
  }
  errors.push(...checkMetadataHygiene(cwd, base));
  if (errors.length) throw new Error(errors.join("\n"));
}

const commentRules = join(import.meta.dirname, "comments.mjs");
// WHY: Tests run a copy of this file without its neighbours; the real checkout fails without the rules.
const suppression = comment => existsSync(commentRules) ? require(commentRules).suppression(comment) : undefined;

function scanProgram(ts, name, text, report) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
  const comments = new Set();
  function checkComment(start, end) {
    if (comments.has(start)) return;
    comments.add(start);
    const problem = suppression(text.slice(start, end));
    if (problem) report(start, problem);
  }
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node.getStart(file), "explicit any");
    if (ts.isCatchClause(node) && !node.block.statements.length) {
      report(node.getStart(file), "empty catch", node.block.getText(file).replace(/\s+/g, " "));
    }
    if (ts.isToken(node)) {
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
  // WHY: Only original source spans count. Astro adds declarations containing its own `any` types.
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
    const problem = match[0].startsWith("#") && suppression(match[0]);
    if (problem) report(match.index, problem);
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
      for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:\bas|:)\s+any\b|\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g)) {
        if (/^["']/.test(token[0])) continue;
        const issue = token[0].startsWith("/") ? suppression(token[0]) : token[0];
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

export function lint(file, text) {
  return shortcuts(file, text).map(({ line, problem }) => `${file}:${line}: ${problem}`);
}

export const siteLabelTest = "every message and button these pages name is one the app shows";
export const siteShortcutTest = "every key the docs show is one the app takes";

export const slowDesktopSuites = new Set([
  "tests/alpha.test.ts",
  "tests/stable.test.ts",
  "tests/components-page.test.ts",
  "tests/panel.test.ts",
  "tests/review.test.ts",
  "tests/rendered-layouts.test.ts",
]);

const desktopProd = /^apps\/desktop\/(?:src|src-tauri\/src)\/.*\.(?:ts|rs)$/i;
const coreShared = /^(?:Cargo\.(?:toml|lock)|crates\/core\/Cargo\.toml|crates\/core\/src\/lib\.rs|crates\/core\/tests\/fixtures\/)/;
const releaseShared = /^(?:scripts\/release-inputs\.json|scripts\/msix\/(?:AppxManifest\.xml|(?:checks|drive|fetch-models|licences|notices|package)\.mjs)|\.github\/workflows\/release\.yml)$/;
const alphaInputs = /^scripts\/msix\/alpha|^\.github\/workflows\/alpha\.yml$|^apps\/desktop\/tests\/alpha\.test\.ts$/;
const stableInputs = /^scripts\/msix\/(?:stable|STABLE\.md|store-proof\.ps1|verify-install\.ps1)|^\.github\/workflows\/stable(?:-certify)?\.yml$|^apps\/desktop\/tests\/stable\.test\.ts$/;
const panelInputs = /^(?:apps\/desktop\/(?:panel|index)\.html|apps\/desktop\/src\/(?:panel(?:-view|-geometry|-common|-settings)?|appearance|glass|icons|my-words|practice|protection-actions|protection-view|types|api|voice-notes)\.ts|apps\/desktop\/src\/(?:components|tokens|panel-welcome|styles\/[\w-]+)\.css|apps\/desktop\/tests\/(?:panel(?:-scale)?\.test|first-run-scale\.test|panel-fixtures|rendered-page|stylesheet)\.ts|DESIGN\.md)$/;
const reviewInputs = /^(?:apps\/desktop\/review\.html|apps\/desktop\/src\/(?:review(?:-view)?|ask-ai(?:-control)?|chapter-note|check-quotes|guide|study-view|theme-table(?:-view)?|appearance|glass|icons|my-words|practice|types|api)\.ts|apps\/desktop\/src\/(?:components|tokens|styles\/[\w-]+)\.css|apps\/desktop\/tests\/(?:review\.test|rendered-page|stylesheet)\.ts|DESIGN\.md)$/;
const galleryInputs = /^(?:apps\/desktop\/components\.html|apps\/desktop\/src\/(?:components-page|glass|icons|appearance|panel-geometry)\.ts|apps\/desktop\/src\/(?:components|tokens|styles\/[\w-]+)\.css|apps\/desktop\/tests\/(?:components-page\.test|design-controls|rendered-page|stylesheet)\.ts|DESIGN\.md)$/;
const renderedLayoutInputs = /^apps\/desktop\/tests\/rendered-layouts\.test\.ts$/;
const siteShortcutInputs = /^(?:apps\/desktop\/src\/(?:panel(?:-view|-common|-settings)?|review(?:-view)?|guide|types)\.ts|apps\/desktop\/src-tauri\/src\/.*\.rs|apps\/site\/src\/(?:docs\.ts|components\/KeysTable\.astro|pages\/docs\/)|apps\/site\/tests\/(?:pages\.spec|app-source)\.ts|\.github\/workflows\/site\.yml)$/;

export const coreIntegrationMap = [
  ["checking", /^crates\/core\/(?:tests\/checking\.rs|src\/(?:checking|export|manifest|marks|themes|transcript)\.rs|src\/transcript\/)/],
  ["partial_text", /^crates\/core\/(?:tests\/partial_text\.rs|src\/(?:job|manifest|merge|transcript|vault)\.rs|src\/(?:job|transcript)\/)/],
  ["copy_details", /^crates\/core\/(?:tests\/copy_details\.rs|src\/(?:error|models|plain)\.rs)$/],
  ["my_words_names", /^crates\/core\/(?:tests\/my_words_names\.rs|src\/(?:ask|audio|export|manifest|my_words|names|recording|theme_export|themes|transcript)\.rs|src\/(?:theme_export|transcript)\/)/],
  ["offline", /^(?:Cargo\.(?:toml|lock)|crates\/core\/Cargo\.toml|apps\/desktop\/src-tauri\/Cargo\.toml|crates\/core\/tests\/offline\.rs)$/],
  ["pipeline", /^crates\/core\/(?:tests\/pipeline\.rs|src\/(?:ask|audio|engine|export|fsutil|job|manifest|marks|recording|scratch|soundpipe|transcript)\.rs|src\/transcript\/)/],
  ["plain_errors", /^crates\/core\/(?:tests\/plain_errors\.rs|src\/(?:error|models|plain)\.rs)$/],
  ["properties", /^crates\/core\/(?:tests\/properties\.rs|src\/(?:ask|manifest|transcript)\.rs|src\/transcript\/)/],
  ["quote_sequences", /^crates\/core\/(?:tests\/quote_sequences\.rs|src\/(?:ask|audio|engine|export|manifest|my_words|recording|study_cues|theme_export|themes|transcript)(?:\.rs|\/))/],
  ["sidecar", /^crates\/core\/(?:tests\/sidecar\.rs|src\/(?:engine|framed|scratch|soundpipe|winjob)\.rs)$/],
  ["vault", /^crates\/core\/(?:tests\/vault\.rs|src\/(?:audio|engine|error|fsutil|job|manifest|marks|migrate|recording|scratch|soundpipe|study_cues|themes|transcript|vault)\.rs|src\/(?:study_cues|transcript)\/)/],
];

export const allCoreIntegrationTargets = coreIntegrationMap.map(([name]) => name);

export function siteLabelsChanged(changed) {
  return changed.some(file =>
    (desktopProd.test(file) && !testFile.test(file) && !/^apps\/desktop\/src\/components-page\.ts$/i.test(file)) ||
    /^apps\/site\/tests\/(?:app-source|pages\.spec)\.ts$/i.test(file));
}

export const verifierTestFiles = [
  "scripts/app-patterns.test.mjs",
  "scripts/invoke-arguments.test.mjs",
  "scripts/shipped-crates.test.mjs",
  "scripts/selection.test.mjs",
  "scripts/affected.test.mjs",
  "scripts/rust-platform.test.mjs",
  "scripts/ci.test.mjs",
  "scripts/check.test.mjs",
  "scripts/branch-guard.test.mjs",
  "scripts/stale-branch.test.mjs",
  "scripts/stale-rules.test.mjs",
  "scripts/check-routes.test.mjs",
  "scripts/oxlint.test.mjs",
  "scripts/desktop-types.test.mjs",
  "scripts/native-types.test.mjs",
  "scripts/guard.test.mjs",
  "scripts/guard-crlf.test.mjs",
  "scripts/test-patterns.test.mjs",
  "scripts/site-config.test.mjs",
  "scripts/dead-code.test.mjs",
  "scripts/generated-styles.test.mjs",
  "scripts/rust-dead-code.test.mjs",
  "scripts/comments.test.mjs",
  "scripts/hook-selection.test.mjs",
  "scripts/rust-readers.test.mjs",
  "scripts/edit-hook.test.mjs",
  "scripts/check-fast.test.mjs",
  "scripts/warm-start.test.mjs",
  "scripts/warm-start-lock.test.mjs",
];

export function siteShortcutsChanged(changed) {
  return changed.some(file => (siteShortcutInputs.test(file) && !testFile.test(file)) ||
    /^apps\/site\/tests\/(?:pages\.spec|app-source)\.ts$/i.test(file));
}

export function shouldRunVerifierTests(hook, changed) {
  return !hook || changed.some(file =>
    file === ".github/workflows/ci.yml" || file === "scripts/check.mjs" || file === "scripts/app-patterns.mjs" || file === "scripts/test-patterns.mjs" || file === "scripts/dead-code.mjs" || file === "scripts/rust-dead-code.mjs" || file === "scripts/comments.mjs" || file === "scripts/check-edit.mjs" || file === "scripts/check-fast.mjs" || file === "scripts/warm-start.mjs" || verifierTestFiles.includes(file) || file.startsWith("scripts/rust-test-guard/"));
}

export function selectCoreIntegrationTargets(changed) {
  const selected = new Set();
  if (changed.some(file => coreShared.test(file))) {
    for (const target of allCoreIntegrationTargets) selected.add(target);
  } else {
    for (const [target, pattern] of coreIntegrationMap) {
      if (changed.some(file => pattern.test(file))) selected.add(target);
    }
  }
  return [...selected].sort();
}

export function planChecks(changed, { full = false, hook = undefined, windows = process.platform === "win32", files = [] } = {}) {
  const affected = pattern => changed.some(file => pattern.test(file));
  const toolChanged = affected(/^(?:\.oxlintrc\.json|apps\/desktop\/package(?:-lock)?\.json|scripts\/check\.mjs)$/);
  const all = !hook || affected(/^scripts\/check(?:\.test|-routes\.test)?\.mjs$/);
  const verifierTests = shouldRunVerifierTests(hook, changed);
  const rustGuardChanged = affected(/^scripts\/rust-test-guard\//);
  const rust = all || affected(/\.rs$|(?:^|\/)(?:Cargo\.(?:toml|lock)|clippy\.toml)$|^apps\/desktop\/src-tauri\//);
  const coreContract = changed.includes("apps/desktop/src/types.ts") || affected(/^(?:crates\/core\/(?:src\/|Cargo\.toml)|Cargo\.(?:toml|lock))/);
  const releaseConfig = affected(/^(?:scripts\/msix\/|scripts\/release-inputs\.json|\.github\/workflows\/(?:alpha|stable|stable-certify|release)\.yml$)/);
  const desktop = all || releaseConfig || affected(/^apps\/desktop\/|^DESIGN\.md$/);
  const site = full || affected(/^apps\/site\/|^DESIGN\.md$|^apps\/desktop\/src\/(?:tokens\.css|glass\.ts|icons\.ts|practice\.ts)$/);
  const labels = full || siteLabelsChanged(changed);
  const shortcuts = full || siteShortcutsChanged(changed);

  const rustIntegrationTargets = !hook && !full ? selectCoreIntegrationTargets(changed) : [];
  const rustDesktopBins = !hook && !full && windows && (affected(/^apps\/desktop\/src-tauri\//) || coreContract);
  const rustCoreLib = !hook && !full && rust;

  const skippedPlatforms = [];
  if (!windows && !hook) {
    if (rust) skippedPlatforms.push("Skipping Windows-only talaris-desktop and talaris-cli example.");
    if (labels || shortcuts) skippedPlatforms.push("Skipping website browser tests on non-Windows; Website CI runs them in Edge.");
  }

  const lintFiles = files.filter(file => scripts.test(file) && (!hook || toolChanged || changed.includes(file)));
  const mjsSyntaxFiles = files.filter(file => /^scripts\/.*\.mjs$/.test(file) && (all || changed.includes(file)));

  const desktopSelected = new Set();
  if (desktop) {
    const unitFiles = files
      .filter(file => /^apps\/desktop\/tests\/[^/]+\.test\.ts$/.test(file))
      .map(file => file.slice("apps/desktop/".length));
    for (const file of unitFiles) {
      if (!windows && (file === "tests/panel-scale.test.ts" || file === "tests/panel-controls.test.ts" || file === "tests/first-run-scale.test.ts" || file === "tests/page-actions.test.ts" || file === "tests/review-find.test.ts" || file === "tests/review-highlights.test.ts" || file === "tests/review-redraw.test.ts" || file === "tests/delete-interview.test.ts" || file === "tests/mic-test.test.ts" || file === "tests/plain-errors.test.ts" || file === "tests/copy-details.test.ts" || file === "tests/early-text.test.ts")) {
        skippedPlatforms.push(`Skipping ${file} browser test on non-Windows; Windows CI runs it in Edge.`);
        continue;
      }
      if (full || !slowDesktopSuites.has(file)) desktopSelected.add(file);
    }
    if (!full && !hook) {
      const wantPanel = affected(panelInputs);
      const wantReview = affected(reviewInputs);
      const wantGallery = affected(galleryInputs);
      const wantLayouts = wantPanel || wantReview || wantGallery || affected(renderedLayoutInputs);
      const wantAlpha = affected(releaseShared) || affected(alphaInputs);
      const wantStable = affected(releaseShared) || affected(stableInputs);
      if (windows) {
        if (wantPanel) {
          desktopSelected.add("tests/panel.test.ts");
          desktopSelected.add("tests/panel-scale.test.ts");
          desktopSelected.add("tests/first-run-scale.test.ts");
        }
        if (wantReview) desktopSelected.add("tests/review.test.ts");
        if (wantGallery) desktopSelected.add("tests/components-page.test.ts");
        if (wantLayouts) desktopSelected.add("tests/rendered-layouts.test.ts");
      } else if (wantLayouts) {
        skippedPlatforms.push("Skipping rendered desktop browser tests on non-Windows; Windows CI runs them in Edge.");
      }
      if (wantAlpha) desktopSelected.add("tests/alpha.test.ts");
      if (wantStable) desktopSelected.add("tests/stable.test.ts");
    }
  }

  return {
    all,
    toolChanged,
    verifierTests,
    rustGuardChanged,
    lintFiles,
    mjsSyntaxFiles,
    rust,
    rustCoreLib,
    rustIntegrationTargets,
    rustDesktopBins,
    desktop,
    desktopTsc: desktop,
    desktopTests: [...desktopSelected].sort(),
    site,
    siteAppSourceTest: !hook && labels,
    siteLabelBrowser: !hook && windows && labels,
    siteShortcutBrowser: !hook && windows && shortcuts,
    skippedPlatforms,
  };
}

export function selectionBase(cwd, explicit = process.env.CHECK_BASE) {
  explicit = explicit?.trim();
  if (explicit && !/^0{40}$/.test(explicit)) {
    if (explicit.startsWith("-") || !["tree", "commit"].includes(gitObjectType(cwd, explicit))) {
      throw new Error("Invalid CHECK_BASE: expected a local Git commit or tree");
    }
    return { base: git(cwd, "rev-parse", "--verify", "--end-of-options", explicit).trim(), explicitBase: true };
  }
  const refs = ["refs/heads/main", "refs/remotes/origin/main"].filter(ref => gitObjectExists(cwd, ref));
  const commits = new Set(refs.flatMap(ref => {
    const result = spawnSync("git", ["merge-base", "--all", "HEAD", ref], { cwd, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim().split(/\r?\n/) : [null];
  }));
  if (!explicit && commits.size === 1 && !commits.has(null)) return { base: [...commits][0] };
  return { base: "HEAD", uncertain: true };
}

function branchBase(cwd) {
  for (const ref of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const result = spawnSync("git", ["merge-base", "HEAD", ref], { cwd, encoding: "utf8" });
    if (result.status === 0) return result.stdout.trim();
  }
  return null;
}

function headDelta(cwd, base) {
  if (base === "HEAD" || !gitObjectExists(cwd, "HEAD") || git(cwd, "rev-parse", "HEAD").trim() === base) return null;
  return changes(cwd);
}

export function selectionChanges(cwd, base, delta = changes(cwd, base), pending = headDelta(cwd, base)) {
  const touched = new Set(delta.touched);
  if (pending) {
    for (const path of pending.touched) touched.add(path);
    for (const path of git(cwd, "diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--").split("\0")) {
      if (path) touched.add(path);
    }
  }
  return [...touched].sort();
}

export function guardApp(cwd, base, delta, edit = false) {
  if (![...delta.touched].some(file => /\.(?:rs|[cm]?tsx?)$/.test(file))) return;
  const { checkAppPatterns } = require("./app-patterns.mjs");
  const errors = checkAppPatterns(cwd, base, delta, { git, gitObjectExists, readRustTestItems, testFile, edit });
  if (errors.length) throw new Error(errors.join("\n"));
}

async function verify(options) {
  const { full, hook, preview, edit } = options;
  const ci = Boolean(process.env.GITHUB_ACTIONS || (process.env.CI && process.env.CI !== "false"));
  const { base, uncertain, explicitBase } = selectionBase(root);
  const standalone = !existsSync(join(root, "Cargo.toml")) && !existsSync(join(root, "scripts/affected.mjs"))
    && !gitObjectExists(root, "HEAD:scripts/affected.mjs") && !gitObjectExists(root, `${base}:scripts/affected.mjs`);
  const routes = standalone ? null : require("./affected.mjs");
  if (standalone && preview) throw new Error("Missing verifier modules; restore scripts/affected.mjs and scripts/check-runner.mjs");
  if (routes && !hook && !preview && !ci && !explicitBase) require("./stale-branch.mjs").requireCurrentChecks(root);
  // WHY: After the guard, so a rejected run copies nothing, and before this run takes its own lock.
  // Loaded on demand: a checkout without Cargo has no build to copy and may lack the module.
  if (!hook && !preview && !ci && existsSync(join(root, "Cargo.toml"))) await require("./warm-start.mjs").warmStart(root);
  const limits = ci || !routes ? null : routes.limits(process.env);
  if (limits) Object.assign(process.env, { CARGO_BUILD_JOBS: String(limits.cargo), RUST_TEST_THREADS: String(limits.rust),
    RAYON_NUM_THREADS: String(limits.oxlint) });
  const work = () => {
    // WHY: Read after the warm start, which takes long enough for a file to be edited meanwhile.
    const delta = changes(root, base);
    const since = hook || explicitBase ? base : branchBase(root) ?? base;
    const branch = since === base ? delta : changes(root, since);
    const pending = headDelta(root, since);
    const shown = new Set();
    const onAdvisory = !hook && !options.json ? (notes) => {
      for (const note of notes) {
        if (!shown.has(note)) console.error(`Advisory: ${note}`);
        shown.add(note);
      }
    } : undefined;
    if (!preview) {
      if (since === "HEAD") onAdvisory?.(["No history shared with main, so only uncommitted changes are guarded. Fetch main or set CHECK_BASE."]);
      const unparsed = edit ? new Set() : undefined;
      if (!hook || explicitBase || !pending) guard(root, branch, process.env.ALLOW_TEST_EDITS, since, onAdvisory, unparsed);
      if (pending) guard(root, pending, process.env.ALLOW_TEST_EDITS, "HEAD", onAdvisory, unparsed);
    }
    if (!preview && routes) {
      guardApp(root, since, branch, edit);
      if (pending) guardApp(root, "HEAD", pending, edit);
    }
    const changed = selectionChanges(root, base, delta, pending);
    if (standalone && hook && !changed.length) return;
    const files = git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0")
      .filter(file => file && existsSync(join(root, file)) && lstatSync(join(root, file)).isFile()).sort();
    // WHY: A new test file is registered by a second edit, so only a whole turn can be judged.
    const owners = edit ? verifierTestFiles : routes?.inventory(files, allCoreIntegrationTargets, verifierTestFiles);
    const baseline = planChecks(changed, { full, hook, windows, files });
    const plan = routes ? routes.select(baseline, { files, changed, windows, hook, full, ci, uncertain,
      integrations: allCoreIntegrationTargets }) : baseline;
    const chosen = routes ? require("./check-fast.mjs").fast(plan, { ci, full, hook, changed, routes }) : plan;
    runPlan({ ...chosen, changed }, { ...options, ci, files, base, owners, limits, routes, standalone });
  };
  if (!routes || preview || ci) return work();
  return routes.exclusive(git(root, "rev-parse", "--absolute-git-dir").trim(), work, hook ? hookLockWait : 0);
}

function commentErrors(plan, files) {
  const { comments, language } = require("./comments.mjs");
  return files.filter(file => language(file) && (plan.all || plan.changed.includes(file)))
    .flatMap(file => comments(file, read(join(root, file)), { test: testFile.test(file) })
      .map(({ line, problem }) => `${file}:${line}: ${problem}`));
}

export function runPlan(plan, options) {
  const { ci, full, hook, preview, files, limits, routes, standalone, edit } = options;
  // WHY: An edit event that names no file keeps this route, without what needs the rest of a change.
  const typeScript = !edit || plan.changed.some(file => !/\.rs$/i.test(file));
  // WHY: A checkout without Cargo or the routing module is a test's stand-in with no rules to load.
  const errors = preview || standalone ? [] : commentErrors(plan, files);
  if (errors.length) throw new Error(errors.join("\n"));
  if (!preview) for (const file of files) {
    if (!(scripts.test(file) || file.endsWith(".py")) || (!plan.all && !plan.changed.includes(file))) continue;
    errors.push(...lint(file, read(join(root, file))));
  }
  if (errors.length) throw new Error(errors.join("\n"));

  const commands = [];
  function run(command, args, dir = ".") {
    if (routes) {
      commands.push({ command: command === process.execPath ? "node" : command, args, dir });
      return;
    }
    try {
      execFileSync(command, args, { cwd: join(root, dir), stdio: "pipe", encoding: "utf8" });
    } catch (error) {
      throw new Error([error.stdout, error.stderr].filter(Boolean).join("\n") || error.message);
    }
  }
  const cargo = (...args) => run("cargo", args);
  const node = (dir, ...args) => run(process.execPath, args, dir);
  const test = (dir, paths, workers = limits?.node) => {
    if (paths.length) node(dir, "--test", "--test-reporter=tap", ...(workers ? [`--test-concurrency=${workers}`] : []), ...paths);
  };
  if (typeScript && plan.lintFiles.length) {
    const oxlint = join(root, "apps/desktop/node_modules/oxlint/bin/oxlint");
    if (!existsSync(oxlint)) throw new Error("Oxlint is missing; run npm ci in apps/desktop");
    node(".", oxlint, "--config", join(root, ".oxlintrc.json"), "--deny-warnings", ...(edit ? ["--allow=no-unused-vars"] : []), ...(limits ? [`--threads=${limits.oxlint}`] : []), "--", ...plan.lintFiles);
  }
  if (routes && plan.desktopTsc && typeScript) {
    if (!edit) node(".", "scripts/check-actions.mjs");
    node("apps/desktop", "node_modules/oxlint/bin/oxlint", "--config", "oxlint-promises.json", "--type-aware",
      ...(limits ? [`--threads=${limits.oxlint}`] : []), "src");
  }
  if (routes && !hook && !plan.fast && (plan.desktopTsc || plan.site || plan.rust)) node(".", "scripts/dead-code.mjs");
  if (plan.rust && !edit) {
    cargo("fmt", "--check");
    const scope = windows ? ["--workspace"] : ["-p", "talaris-core"];
    if (!hook) cargo("clippy", "--locked", ...scope, "--lib", ...(windows ? ["--bins", ...(plan.fast ? [] : ["--examples"])] : []), "--", "-D", "warnings");
    // WHY: Integration helpers outside #[cfg(test)] do not inherit Clippy's test exceptions.
    if (!hook && !plan.fast) cargo("clippy", "--locked", ...scope, "--tests", "--", "-D", "warnings",
      "-D", "clippy::ignore_without_reason", "-D", "clippy::should_panic_without_expect",
      "-A", "clippy::unwrap_used", "-A", "clippy::expect_used", "-A", "clippy::panic");
    if (routes && !hook && !plan.fast && windows) node(".", "scripts/rust-dead-code.mjs");
  }
  let reportedLimits = limits;
  if (plan.desktopTsc && !edit) {
    const native = !ci && !full;
    const tscRel = native ? "node_modules/typescript-native/bin/tsc" : "node_modules/typescript/bin/tsc";
    const tsc = join(root, "apps/desktop", tscRel);
    if (!existsSync(tsc)) {
      throw new Error(`${native ? "Native TypeScript" : "TypeScript"} is missing; run npm ci in apps/desktop`);
    }
    if (native) {
      const resolver = join(root, "apps/desktop/node_modules/typescript-native/lib/getExePath.js");
      if (!existsSync(resolver)) throw new Error("Native TypeScript resolver is missing; run npm ci in apps/desktop");
    }
    if (!ci) {
      const gomaxprocs = Number(process.env.GOMAXPROCS) === 1 ? 1 : 2;
      process.env.GOMAXPROCS = String(gomaxprocs);
      reportedLimits = limits ? { ...limits, gomaxprocs } : { gomaxprocs };
    }
    node("apps/desktop", tscRel, "--noEmit");
    node("apps/desktop", tscRel, "--project", "tsconfig.tests.json", "--noEmit");
  }
  if (plan.site && !edit && !plan.fast) {
    const astro = join(root, "apps/site/node_modules/astro/bin/astro.mjs");
    if (!existsSync(astro)) throw new Error("Astro is missing; run npm ci in apps/site");
    node("apps/site", "node_modules/astro/bin/astro.mjs", "check");
  }
  for (const file of plan.mjsSyntaxFiles) node(".", "--check", file);
  if (plan.verifierTests) {
    const present = (plan.verifierFiles ?? verifierTestFiles).filter(file => files.includes(file));
    if (!present.length) throw new Error("No verifier tests found");
    test(".", present);
  }
  if ((plan.all || plan.rustGuardChanged) && !edit) {
    cargo("fmt", "--manifest-path", rustGuardManifest, "--", "--check");
    cargo("clippy", "--locked", "--manifest-path", rustGuardManifest, "--", "-D", "warnings");
  }
  if (!windows && (full || plan.rustIntegrationTargets.includes("offline"))) {
    // WHY: Core-only builds leave the desktop graph uncached for the offline dependency audit.
    cargo("tree", "--locked", "-p", "talaris-desktop", "--edges", "normal,build", "--depth", "1");
  }
  process.env.TS_RS_LARGE_INT = "number";
  if (plan.fast) {
    // WHY: One call with fixed packages; another package selection rebuilds the dependencies.
    if (plan.rustCoreLib) cargo("test", "--locked", "-p", "talaris-core", "--lib", "--test", "properties");
  } else if (full && windows) {
    cargo("test", "--locked", "--workspace");
  } else {
    if (plan.rustCoreLib) cargo("test", "--locked", "-p", "talaris-core", "--lib");
    if (plan.rustIntegrationTargets.length) {
      const missingTargets = plan.rustIntegrationTargets.filter(name => !files.includes(`crates/core/tests/${name}.rs`));
      if (missingTargets.length) throw new Error(`Missing routed Cargo integration target(s): ${missingTargets.join(", ")}`);
      cargo("test", "--locked", "-p", "talaris-core", ...plan.rustIntegrationTargets.flatMap(name => ["--test", name]));
    }
    if (plan.rustDesktopBins) cargo("test", "--locked", "-p", "talaris-desktop", "--bins");
  }
  if (plan.desktop) {
    if (!plan.desktopTests.length) throw new Error("No desktop unit tests found");
    const missingDesktop = plan.desktopTests.filter(file => !files.includes(`apps/desktop/${file}`));
    if (missingDesktop.length) throw new Error(`Missing routed desktop test(s): ${missingDesktop.join(", ")}`);
    if (limits) {
      test("apps/desktop", plan.desktopTests.filter(path => !routes.browsers.has(path)));
      test("apps/desktop", plan.desktopTests.filter(path => routes.browsers.has(path)), limits.browser);
    } else test("apps/desktop", plan.desktopTests);
  }
  if (plan.claims) test("apps/site", ["tests/claims.test.ts"]);
  if (plan.siteAppSourceTest) {
    if (!files.includes("apps/site/tests/app-source.test.ts")) throw new Error("Missing apps/site/tests/app-source.test.ts");
    test("apps/site", ["tests/app-source.test.ts"]);
  }
  if (plan.siteLabelBrowser || plan.siteShortcutBrowser) {
    const astro = join(root, "apps/site/node_modules/astro/bin/astro.mjs");
    const playwright = join(root, "apps/site/node_modules/@playwright/test/cli.js");
    if (!existsSync(astro)) throw new Error("Astro is missing; run npm ci in apps/site");
    if (!existsSync(playwright)) throw new Error("Playwright is missing; run npm ci in apps/site");
    if (!files.includes("apps/site/tests/pages.spec.ts")) throw new Error("Missing apps/site/tests/pages.spec.ts");
    const patterns = [];
    if (plan.siteLabelBrowser) patterns.push(siteLabelTest);
    if (plan.siteShortcutBrowser) patterns.push(siteShortcutTest);
    node("apps/site", "node_modules/astro/bin/astro.mjs", "build");
    if (plan.siteSpecs?.length) {
      if (plan.siteServers) test("apps/site", ["tests/site-servers.test.ts"]);
      const pagefind = "node_modules/pagefind/lib/runner/bin.cjs";
      if (!existsSync(join(root, "apps/site", pagefind))) throw new Error("Pagefind is missing; run npm ci in apps/site");
      node("apps/site", pagefind, "--site", "dist");
    }
    const tests = plan.siteSpecs?.length ? plan.siteSpecs : ["tests/pages.spec.ts", "--grep", patterns.join("|")];
    node("apps/site", "node_modules/@playwright/test/cli.js", "test", "--reporter=json", ...tests, ...(limits ? ["--workers=1"] : []));
  }
  if (routes) {
    const runner = require("./check-runner.mjs");
    const report = runner.describe(plan, commands, { ...options, limits: reportedLimits, label: siteLabelTest, shortcut: siteShortcutTest });
    if (options.planOnly) return report;
    runner.execute(root, report, options);
  }
}

function skip(event) {
  if (event.hookEventName === "Stop") return event.terminationReason !== "NO_TOOL_CALL" || event.continuationActive;
  // WHY: A Stop hook that already sent the agent back lets the next stop through, or it could loop.
  if (event.hook_event_name === "Stop") return Boolean(event.stop_hook_active);
  const tool = event.toolCall?.name ?? event.tool_name;
  // WHY: Antigravity must preserve shell output; its Stop hook checks any edits left by commands.
  if (tool === "run_command") return true;
  if (!["Bash", "PowerShell"].includes(tool)) return false;
  const command = event.tool_input?.command ?? "";
  return /^(?:(?:git (?:status|diff|log|show|ls-files)|ls|pwd|cat|Get-Content|Get-ChildItem)(?: [\w./: -]+)?|node scripts\/check\.mjs(?: --full)?)$/i.test(command.trim());
}

// WHY: Hosts stop an edit hook after 60 seconds, so the wait leaves room for the check that follows.
const hookLockWait = 20_000;

function editedFiles(event) {
  const input = event.tool_input ?? {};
  if (input.file_path) return [input.file_path];
  if (event.tool_name !== "apply_patch") return [];
  return [...String(input.command ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)]
    .map(match => match[1].trim());
}

export function samePath(a, b) {
  const left = realpathSync.native(a);
  const right = realpathSync.native(b);
  return windows ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export async function main(args) {
  const preview = args.includes("--plan");
  const json = args.includes("--json");
  args = args.filter(arg => arg !== "--plan" && arg !== "--json");
  const hook = args[0] === "--hook" ? args[1] : undefined;
  const full = args[0] === "--full";
  let event = {};
  let failure;
  try {
    if (args.length && !(args.length === 1 && full) &&
        !(args.length === 2 && ["claude", "codex", "antigravity"].includes(hook))) {
      throw new Error("Usage: node scripts/check.mjs [--full | --hook claude|codex|antigravity] [--plan] [--json]");
    }
    if (hook && json && !preview) throw new Error("Hook JSON is reserved for host responses");
    if (hook && !preview) {
      event = JSON.parse(readFileSync(0, "utf8")) ?? {};
      const cwd = git(event.cwd || root, "rev-parse", "--show-toplevel").trim();
      if (!samePath(cwd, root)) throw new Error("Hook cwd does not belong to this repository");
    }
    const edit = (event.hook_event_name ?? event.hookEventName) === "PostToolUse";
    const named = edit ? editedFiles(event) : [];
    if (named.length) require("./check-edit.mjs").editCheck(event.cwd || root, named,
      { root, testFile, source, scripts, gitObjectExists, comments: commentErrors, lint });
    else if (!hook || !skip(event)) await verify({ full, hook, preview, json, edit });
  } catch (error) {
    failure = `Talaris verification failed: ${error.message}`;
    if (json && (!hook || preview)) {
      console.log(JSON.stringify({ plan: error.report, result: { ...error.result, status: "failed", failure } }));
      process.exitCode = 2;
      return;
    }
  }
  if (!preview && hook === "antigravity") {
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
  } else if (!preview && hook === "codex" && event.hook_event_name === "Stop") {
    // WHY: Codex rejects a Stop hook that exits 0 without JSON on stdout.
    console.log("{}");
  }
}

if (import.meta.main ?? (process.argv[1] && samePath(process.argv[1], import.meta.filename))) {
  main(process.argv.slice(2));
}
