import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "../apps/desktop/node_modules/typescript/lib/typescript.js";

const registry = "apps/desktop/src-tauri/src/main.rs";
const desktop = /^apps\/desktop\/src\/.*\.[cm]?tsx?$/;
const production = /^(?:apps\/(?:desktop|site)\/src\/.*\.[cm]?tsx?|(?:crates\/core|apps\/desktop\/src-tauri)\/.*\.rs)$/;
const helper = "apps/desktop/src/best-effort.ts";

function scan(file, text) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const entries = [];
  const names = new Set(["invoke"]);
  const line = pos => tree.getLineAndCharacterOfPosition(pos).line + 1;
  for (const stmt of tree.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.moduleSpecifier.text !== "@tauri-apps/api/core") continue;
    for (const spec of stmt.importClause?.namedBindings?.elements ?? []) {
      if (spec.propertyName?.text === "invoke") names.add(spec.name.text);
    }
  }
  function visit(node, scope = "", allowed = false) {
    const start = line(node.getStart(tree));
    if (ts.isFunctionLike(node) && node.body) {
      const name = node.name ?? node.parent.name;
      scope += `/${name?.getText(tree) ?? node.parent.expression?.getText(tree) ?? node.kind}`;
      entries.push({ kind: "function", id: scope, line: start, lines: line(node.end) - start + 1 });
      allowed = file === helper && ts.isFunctionDeclaration(node) && scope === "/bestEffort"
        && node.parameters.length === 2 && node.parameters[1].name.getText(tree) === "reason"
        && !node.parameters[1].questionToken && !node.parameters[1].initializer;
    }
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      const member = ts.isPropertyAccessExpression(target) ? target.name.text
        : ts.isElementAccessExpression(target) ? target.argumentExpression.text : undefined;
      let arg = node.arguments[0];
      while (arg && ts.isParenthesizedExpression(arg)) arg = arg.expression;
      if (member === "catch" && !allowed && arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
          && ts.isBlock(arg.body) && arg.body.statements.every(ts.isEmptyStatement)) {
        entries.push({ kind: "catch", id: `${scope}:${node.getText(tree)}`, line: start });
      }
      if (desktop.test(file) && (names.has(target.text) || member === "invoke")) {
        const payload = node.arguments[1];
        const keys = !payload ? [] : ts.isObjectLiteralExpression(payload)
          ? payload.properties.map(prop => prop.name?.text ?? "<dynamic>") : ["<dynamic>"];
        entries.push({ kind: "invoke", id: arg && ts.isStringLiteralLike(arg) ? arg.text : "<dynamic>", line: start, keys });
      }
    }
    ts.forEachChild(node, child => visit(child, scope, allowed));
  }
  visit(tree);
  return entries;
}

const messages = {
  catch: "Empty promise catch. Handle the error or use bestEffort(promise, reason).",
  discard: "Ignored call. Handle the result or explain it on the preceding line with // reason: ...",
  blocking: "Main-thread Tauri command. Use async fn or #[tauri::command(async)].",
};

// WHY: An edit can come before the registration or Rust syntax it needs, so `edit` leaves those to the Stop hook.
function compare(label, before, after, registered, signatures, edit, complete) {
  const errors = [];
  const remaining = [...before];
  for (const entry of after) {
    const { kind, id, line, lines } = entry;
    const fail = message => errors.push(`${label}:${line}: ${message}`);
    if (kind === "registered" || kind === "signature") continue;
    if (kind === "invoke") {
      if (!edit && !registered.has(id)) fail(`Unregistered Tauri invoke: ${id}`);
      const expected = signatures.get(id);
      if (registered.has(id) && signatures.size && complete && !expected) fail(`Missing Tauri signature: ${id}`);
      const actual = entry.keys.toSorted();
      if (expected && (expected.length !== actual.length || expected.some((key, i) => key !== actual[i]))) {
        fail(`Arguments for ${id}: expected [${expected}], received [${actual}]`);
      }
      continue;
    }
    const index = remaining.findIndex(old => old.kind === kind && old.id === id
      && (kind !== "function" || old.lines >= lines));
    if (index >= 0) remaining.splice(index, 1);
    else if (kind !== "function") fail(messages[kind]);
    else if (lines > 150) fail(`${id} has ${lines} lines. Split new or growing functions over 150 lines.`);
  }
  return errors;
}

export function checkAppPatterns(cwd, base, { touched, staged }, { git, gitObjectExists, readRustTestItems, testFile, edit }) {
  const paths = [...touched].filter(file => production.test(file) && !testFile.test(file));
  if (!paths.length) return [];
  const requests = [];
  const parsed = new Map();
  function add(file, version) {
    const key = `${version}:${file}`;
    if (parsed.has(key)) return key;
    const path = join(cwd, file);
    const text = version === "work" ? (existsSync(path) ? readFileSync(path, "utf8") : "")
      : gitObjectExists(cwd, key) ? git(cwd, "show", key) : "";
    parsed.set(key, []);
    if (text && file.endsWith(".rs")) requests.push({ key, source: text, patterns: true });
    else if (text) parsed.set(key, scan(file, text));
    return key;
  }
  const checks = [];
  const native = /^apps\/desktop\/src-tauri\/src\/.*\.rs$/;
  const sources = git(cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "apps/desktop/src", "apps/desktop/src-tauri/src")
    .split("\0").filter(file => !testFile.test(file));
  const signatures = new Map();
  for (const version of ["work", ""]) {
    const files = new Set(paths.filter(file => version || staged.includes(file)));
    if ([...files].some(file => native.test(file))) {
      for (const file of sources) if (desktop.test(file)) files.add(file);
    }
    for (const file of files) {
      const changed = paths.includes(file);
      const current = add(file, changed ? version : "work");
      const previous = changed ? add(file, base) : current;
      const handlers = parsed.get(current).some(item => item.kind === "invoke") ? add(registry, version) : null;
      if (handlers && !signatures.has(version)) {
        signatures.set(version, sources.filter(file => native.test(file)).map(file => add(file, paths.includes(file) ? version : "work")));
      }
      checks.push({ label: version ? file : `${file} (staged)`, current, previous, handlers, version });
    }
  }
  const unparsed = edit ? new Set() : undefined;
  if (requests.length) for (const [key, entries] of readRustTestItems(requests, unparsed)) parsed.set(key, entries);
  const parameters = new Map();
  const incomplete = new Set();
  for (const [version, files] of signatures) {
    const byName = new Map();
    if (files.some(file => unparsed?.has(file))) incomplete.add(version);
    for (const { kind, id, keys, snake } of files.flatMap(file => parsed.get(file))) {
      if (kind === "signature") byName.set(id, keys.map(key => snake ? key : key.replace(/_+(\w)/g, (_, c) => c.toUpperCase())).sort());
    }
    parameters.set(version, byName);
  }
  return checks.flatMap(({ label, current, previous, handlers, version }) => {
    if (unparsed?.has(current) || unparsed?.has(previous)) return [];
    const registered = new Set(parsed.get(handlers)?.filter(item => item.kind === "registered").map(item => item.id));
    return compare(label, parsed.get(previous), parsed.get(current), registered, parameters.get(version) ?? new Map(), edit,
      !incomplete.has(version));
  });
}
