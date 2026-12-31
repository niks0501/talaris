// Whole-project leftovers that neither the compiler nor lint sees from inside one file.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import { readRustTestItems } from "./check.mjs";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");
const desktopSrc = "apps/desktop/src/";
const siteSrc = "apps/site/src/";
const commandRegistry = "apps/desktop/src-tauri/src/main.rs";
const iconFile = `${desktopSrc}icons.ts`;
const apiFile = `${desktopSrc}api.ts`;
// The gallery shows every component and icon, so what only it mentions is not in use.
const gallery = new Set([`${desktopSrc}components-page.ts`, "apps/desktop/components.html"]);

// Classes the component gallery uses and no app screen does.
const galleryOnly = (reason, ...names) => names.map(name => ({ id: `class:desktop:${name}`, reason }));

export const exceptions = [
  ...galleryOnly("The component gallery's own layout and preview controls",
    "bar", "clearest", "column", "columns", "group", "island-long-demo", "island-wrap-demo", "logo",
    "menu-long-demo", "narrow-demo", "page", "sheet-demo", "state", "states", "wall-art", "wall-worst"),
  ...galleryOnly("A component style only the gallery draws; no app screen uses it yet",
    "badge-danger", "badge-ok", "banner-ok", "banner-warn", "btn-danger-ghost", "job-sub", "job-title",
    "note-break", "round-lg"),
  { id: "package:desktop:@tauri-apps/cli", reason: "npx tauri runs it from the build workflows" },
  { id: "package:desktop:oxlint", reason: "check.mjs runs its binary by path" },
  { id: "package:desktop:oxlint-tsgolint", reason: "Oxlint loads it for the type-aware promise rules" },
  { id: "package:desktop:typescript-native", reason: "check.mjs runs its binary by path" },
  { id: "export:apps/desktop/src/review-view.ts:renderReviewHtml",
    reason: "Tests read the whole Review page through it, from the same parts the app draws" },
  { id: "export:apps/site/src/policy.ts:capabilities", reason: "The claims test holds the privacy page to it" },
  { id: "token:--ease-sweep", reason: "DESIGN.md states the sweep's easing and the design test holds tokens.css to it" },
];

const HOLE = "\0";
// An HTML class list, as written whole or as one piece of a built one.
const classList = /^\s*[a-z0-9_\0-]+(?:\s+[a-z0-9_\0-]+)*\s*$/;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Names written in full, and shapes of names built from parts such as `c${column}`.
function names() {
  const exact = new Set();
  const built = new Map();
  return {
    add(token) {
      if (!token.includes(HOLE)) return void exact.add(token);
      const stem = token.replaceAll(HOLE, "");
      if (!stem) return;
      exact.add(stem);
      // After a dash the built part is a word; glued to letters it is a number, so `c${n}` does not cover `card`.
      const pattern = token.split(HOLE).reduce((left, right) => left + (/[-_]$/.test(left) ? "[\\w-]+" : "\\d+") + escape(right));
      built.set(pattern, new RegExp(`^${pattern}$`));
    },
    has: name => exact.has(name) || [...built.values()].some(pattern => pattern.test(name)),
  };
}

function typescript() {
  return require("../apps/desktop/node_modules/typescript");
}

// The TypeScript in a file, with each piece's offset left out: only its syntax matters here.
function programs(file, text) {
  if (/\.[cm]?tsx?$/.test(file)) return [{ name: file, code: text }];
  if (!file.endsWith(".astro")) return [];
  const { convertToTsx } = require("../apps/site/node_modules/@astrojs/astro2tsx");
  const result = convertToTsx(text, { filename: file });
  return [{ name: `${file}.tsx`, code: result.code },
    ...result.scripts.filter(script => script.type !== "json").map(script => ({ name: `${file}.ts`, code: script.content }))];
}

function walk(ts, name, code, visit) {
  const tree = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
  const each = node => {
    visit(node, tree);
    ts.forEachChild(node, each);
  };
  each(tree);
}

// Comments never reach these: each string and template literal, with a hole where a value goes in.
function literals(ts, file, text) {
  const found = [];
  for (const { name, code } of programs(file, text)) {
    walk(ts, name, code, node => {
      // A quoted property signature in a generated payload is not a runtime string.
      if (ts.isStringLiteral(node) && ts.isPropertySignature(node.parent)) return;
      // Astro's class:list names a class in an object key.
      if (ts.isJsxAttribute(node) && node.name.getText() === "class:list") {
        const keys = inner => {
          if (ts.isPropertyAssignment(inner)) found.push(inner.name.text);
          ts.forEachChild(inner, keys);
        };
        keys(node);
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) found.push(node.text);
      else if (ts.isTemplateExpression(node)) {
        found.push(node.head.text + node.templateSpans.map(span => HOLE + span.literal.text).join(""));
      }
    });
  }
  if (/\.(?:html|md)$/.test(file)) {
    for (const match of text.replace(/<!--[\s\S]*?-->/g, "").matchAll(/\bclass="[^"]*"/g)) found.push(match[0]);
  }
  return found;
}

function usedClasses(ts, sources) {
  const used = names();
  for (const [file, text] of sources) {
    for (const literal of literals(ts, file, text)) {
      for (const match of literal.matchAll(/\bclass(?:Name)?\s*=\s*(["'])(.*?)\1/g)) match[2].split(/\s+/).forEach(used.add);
      if (classList.test(literal)) literal.trim().split(/\s+/).forEach(used.add);
      for (const match of literal.matchAll(/\.([a-zA-Z_\0][\w\0-]*)/g)) used.add(match[1]);
    }
  }
  return used;
}

function stylesheets(files) {
  const sheets = [];
  for (const [file, text] of files) {
    if (file.endsWith(".css")) sheets.push([file, text]);
    else if (/\.(?:astro|html)$/.test(file)) {
      for (const match of text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) sheets.push([file, match[1]]);
    }
  }
  return sheets;
}

function unusedClasses(ts, files) {
  const postcss = require("../apps/desktop/node_modules/postcss");
  const sources = [...files].filter(([file]) => !gallery.has(file) && !file.endsWith(".css"));
  const desktop = sources.filter(([file]) => file.startsWith("apps/desktop/"));
  // The site borrows some of the app's modules, and what they draw uses the site's styles too.
  const borrowed = new Set();
  for (const [file, text] of files) {
    if (!file.startsWith(siteSrc)) continue;
    for (const match of text.matchAll(/["'](?:\.\.\/)+desktop\/src\/([\w-]+)["']/g)) borrowed.add(`${desktopSrc}${match[1]}.ts`);
  }
  const site = sources.filter(([file]) => file.startsWith(siteSrc) || borrowed.has(file));
  const used = { desktop: usedClasses(ts, desktop), site: usedClasses(ts, site) };
  const findings = new Set();
  for (const [file, css] of stylesheets(files)) {
    const scope = file.startsWith("apps/site/") ? "site" : "desktop";
    postcss.parse(css, { from: file }).walkRules(rule => {
      const selector = rule.selector.replace(/\[[^\]]*\]|"[^"]*"|'[^']*'/g, "");
      for (const match of selector.matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)) {
        if (!used[scope].has(match[1])) findings.add(`class:${scope}:${match[1]}`);
      }
    });
  }
  return [...findings];
}

function unusedTokens(ts, files) {
  const postcss = require("../apps/desktop/node_modules/postcss");
  const defined = new Set();
  const used = names();
  const reads = value => {
    for (const match of value.matchAll(/var\(\s*(--[\w-]+)/g)) used.add(match[1]);
  };
  for (const [file, css] of stylesheets(files)) {
    postcss.parse(css, { from: file }).walkDecls(decl => {
      if (decl.prop.startsWith("--")) defined.add(decl.prop);
      reads(decl.value);
    });
  }
  for (const [file, text] of files) {
    if (file.endsWith(".css") || gallery.has(file)) continue;
    for (const literal of literals(ts, file, text)) {
      if (literal.startsWith("--")) used.add(literal);
      // A declaration inside a style attribute, or var() written from code.
      for (const match of literal.matchAll(/var\(\s*(--[\w\0-]+)/g)) used.add(match[1]);
    }
  }
  return [...defined].filter(name => !used.has(name)).map(name => `token:${name}`);
}

// An icon is used where a string is typed as an icon name, so a view that happens to be called "list" does not count.
function unusedIcons(ts, files) {
  if (!files.has(iconFile)) return [];
  const declared = [];
  walk(ts, iconFile, files.get(iconFile), node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "paths") {
      const object = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
      for (const property of object.properties) declared.push(property.name.text);
    }
  });
  const used = new Set();
  const virtual = new Map();
  for (const [file, text] of files) {
    if (gallery.has(file) || file === iconFile) continue;
    for (const { name, code } of programs(file, text)) virtual.set(resolve(root, name).replaceAll("\\", "/"), code);
  }
  virtual.set(resolve(root, iconFile).replaceAll("\\", "/"), files.get(iconFile));
  const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, noEmit: true, strict: true, types: [],
    moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile } = host;
  host.fileExists = path => virtual.has(path.replaceAll("\\", "/")) || fileExists(path);
  host.readFile = path => virtual.get(path.replaceAll("\\", "/")) ?? readFile(path);
  const program = ts.createProgram([...virtual.keys()], options, host);
  const checker = program.getTypeChecker();
  const known = new Set(declared);
  // `keyof typeof` loses its alias name, so an icon name is recognised by being a union of exactly the icons.
  const isIconName = type => {
    const members = type?.types ?? [];
    const literals = members.filter(member => member.isStringLiteral());
    return literals.length === known.size && literals.every(member => known.has(member.value));
  };
  for (const path of virtual.keys()) {
    const visit = node => {
      if (ts.isStringLiteralLike(node) && known.has(node.text) && isIconName(checker.getContextualType(node))) used.add(node.text);
      // Astro markup passes the name as an attribute of <Icon>, whose props this program does not type.
      if (ts.isJsxAttribute(node) && node.parent.parent.tagName?.getText() === "Icon" && node.initializer?.text) {
        used.add(node.initializer.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(program.getSourceFile(path));
  }
  return declared.filter(name => !used.has(name)).map(name => `icon:${name}`);
}

function unusedLinks(ts, files) {
  if (!files.has(apiFile)) return [];
  const declared = [];
  walk(ts, apiFile, files.get(apiFile), node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "api") {
      for (const property of node.initializer.properties) declared.push(property.name.getText());
    }
  });
  const used = new Set();
  for (const [file, text] of files) {
    if (!file.startsWith(desktopSrc) || !file.endsWith(".ts")) continue;
    walk(ts, file, text, node => {
      if (ts.isPropertyAccessExpression(node) && node.expression.getText() === "api") used.add(node.name.text);
    });
  }
  return declared.filter(name => !used.has(name)).map(name => `link:${name}`);
}

// The reverse of the app-pattern guard: it rejects a call with no command, this a command with no call.
function unusedCommands(ts, files, registered) {
  const invoked = new Set();
  for (const [file, text] of files) {
    if (!file.startsWith(desktopSrc) || !file.endsWith(".ts")) continue;
    walk(ts, file, text, node => {
      if (ts.isCallExpression(node) && node.expression.getText() === "invoke" && ts.isStringLiteralLike(node.arguments[0])) {
        invoked.add(node.arguments[0].text);
      }
    });
  }
  return registered.filter(name => !invoked.has(name)).map(name => `command:${name}`);
}

export function sourceFindings(files, registered) {
  const ts = typescript();
  return [...unusedClasses(ts, files), ...unusedTokens(ts, files), ...unusedIcons(ts, files), ...unusedLinks(ts, files),
    ...unusedCommands(ts, files, registered)];
}

export function knipFindings(app, report) {
  const findings = [];
  for (const { file, ...kinds } of report.issues) {
    const path = posix.join("apps", app, file);
    for (const [kind, issues] of Object.entries(kinds)) {
      for (const issue of issues) {
        if (kind === "files") findings.push(`file:${path}`);
        else if (/ependencies$/.test(kind)) findings.push(`package:${app}:${issue.name}`);
        else findings.push(`${kind.replace(/s$/, "")}:${path}:${issue.name}`);
      }
    }
  }
  return findings;
}

// Knip twice: the whole project, then what ships, where an export that only tests use has no user.
function knip(cwd, app) {
  const bin = join(cwd, "apps", app, "node_modules/knip/bin/knip.js");
  if (!existsSync(bin)) throw new Error(`Knip is missing; run npm ci in apps/${app}`);
  return [[], ["--production"]].flatMap(mode => knipFindings(app, JSON.parse(execFileSync(process.execPath,
    [bin, "--no-exit-code", "--no-progress", "--reporter", "json", ...mode],
    { cwd: join(cwd, "apps", app), encoding: "utf8", maxBuffer: 32 << 20 }))));
}

export function judge(findings, allowed = exceptions) {
  const found = new Set(findings);
  const listed = new Set(allowed.map(entry => entry.id));
  return [
    ...[...found].filter(id => !listed.has(id)).sort().map(id => `Unused ${id}. Remove it.`),
    ...allowed.filter(entry => !found.has(entry.id)).map(entry => `Stale exception ${entry.id}. Remove it from scripts/dead-code.mjs.`),
    ...allowed.filter(entry => !entry.reason?.trim()).map(entry => `Exception ${entry.id} needs a reason.`),
  ];
}

export function readSources(cwd) {
  const files = new Map();
  for (const directory of [desktopSrc, siteSrc]) {
    for (const entry of readdirSync(join(cwd, directory), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:ts|astro|css|html|md)$/.test(entry.name)) continue;
      const path = posix.join(directory, join(entry.parentPath, entry.name).slice(join(cwd, directory).length).replaceAll("\\", "/"));
      files.set(path, readFileSync(join(cwd, path), "utf8"));
    }
  }
  for (const name of readdirSync(join(cwd, "apps/desktop")).filter(name => name.endsWith(".html"))) {
    files.set(`apps/desktop/${name}`, readFileSync(join(cwd, "apps/desktop", name), "utf8"));
  }
  return files;
}

export function deadCode(cwd = root) {
  const source = readFileSync(join(cwd, commandRegistry), "utf8");
  const registered = readRustTestItems([{ key: commandRegistry, source, patterns: true }]).get(commandRegistry)
    .filter(item => item.kind === "registered").map(item => item.id);
  if (!registered.length) throw new Error(`No registered commands found in ${commandRegistry}`);
  return judge([...knip(cwd, "desktop"), ...knip(cwd, "site"), ...sourceFindings(readSources(cwd), registered)]);
}

if (import.meta.main) {
  const errors = deadCode();
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 2;
  }
}
