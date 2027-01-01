import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

function load(app, module) {
  const path = join(import.meta.dirname, "..", app, "node_modules", module);
  if (!existsSync(join(path.split(/[\\/]lib[\\/]/)[0], "package.json"))) {
    throw new Error(`${module} is missing; run npm ci in ${app}`);
  }
  return require(path);
}

const fixes = {
  suppression: "This silences a check. Fix the code or API it points at, then delete it.",
  marker: "Do the work now or file a task, then delete the marker.",
  code: "Delete this code. Git keeps the old version.",
  banner: "Delete the banner. Split the file if it needs sections.",
  ordinary: "Delete this comment, or start it with WHY: if it states an outside constraint. For a warning, add a type, helper or test instead.",
  long: "Shorten this to the outside constraint alone.",
  doc: "Move this doc onto a declaration or delete it.",
};

const languages = [
  ["rust", /\.rs$/i],
  ["script", /\.[cm]?[jt]sx?$/i],
  ["astro", /\.astro$/i],
  ["css", /\.css$/i],
  ["markup", /\.(?:html?|xml|svg)$/i],
  ["yaml", /\.ya?ml$/i],
  ["toml", /\.toml$/i],
  ["powershell", /\.ps(?:1|m1|d1)$/i],
  ["python", /\.py$/i],
];

export function language(file) {
  if (/(?:^|\/)fixtures\/|(?:^|\/)(?:licen[cs]es?|notices)\/|(?:^|\/)package-lock\.json$|\.lock$|^apps\/desktop\/src\/types\.ts$/i.test(file)) return;
  return languages.find(([, pattern]) => pattern.test(file))?.[0];
}

export function suppression(comment) {
  const disable = /@ts-(?:ignore|nocheck)\b|\b(?:eslint-disable|biome-ignore|oxlint-disable|stylelint-disable)(?:-[\w-]+)?\b/i.exec(comment);
  if (disable) return disable[0];
  const reason = comment.split(/@ts-expect-error\b/i)[1];
  if (reason !== undefined && !/\p{L}/u.test(reason.split(/\r?\n/)[0])) return "@ts-expect-error needs a reason";
  return /^(?:\/\/+|\/\*+|#+|<!--)\s*(type:\s*ignore|noqa|(?:c8|v8|istanbul) ignore|prettier-ignore)\b/i.exec(comment)?.[1];
}

function lineIndex(text) {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return at => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= at) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

const blank = text => text.replace(/[^\n]/g, " ");

/** Comments as { at, raw }, and `code` with comments and strings blanked, so what surrounds a
 * comment can be read without being fooled by their text. */
function tokens(text, pattern, isComment) {
  const comments = [];
  let code = "";
  let done = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    let raw = match[0];
    // WHY: Rust block comments nest, which a regular expression cannot follow.
    if (raw === "/*") {
      const edge = /\/\*|\*\//g;
      edge.lastIndex = pattern.lastIndex;
      for (let depth = 1, next = edge.exec(text); depth; next = edge.exec(text)) {
        if (!next) {
          edge.lastIndex = text.length;
          break;
        }
        depth += next[0] === "/*" ? 1 : -1;
        if (!depth) break;
      }
      pattern.lastIndex = edge.lastIndex || text.length;
      raw = text.slice(match.index, pattern.lastIndex);
    }
    const comment = isComment(raw);
    if (comment) comments.push({ at: match.index, raw });
    code += text.slice(done, match.index) + (comment ? blank(raw) : blank(raw).replace(" ", "\""));
    done = pattern.lastIndex;
  }
  return { comments, code: code + text.slice(done) };
}

const rust = text => tokens(text,
  /(?<!\w)[bc]?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^'\n]+|\\'|[^'\\\n])'|\/\/[^\n]*|\/\*/gu,
  raw => raw.startsWith("//") || raw.startsWith("/*"));

const hashed = {
  python: /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g,
  toml: /"""(?:\\[\s\S]|[^\\])*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*/g,
  powershell: /@'\r?\n[\s\S]*?\n'@|@"\r?\n[\s\S]*?\n"@|'(?:''|[^'])*'|"(?:`[\s\S]|""|[^"`])*"|`[\s\S]|<#[\s\S]*?#>|(?<![^\s;(){}|,=])#[^\n]*/g,
};
const hash = (kind, text) => tokens(text, hashed[kind], raw => raw.startsWith("#") || raw.startsWith("<#"));

function css(text) {
  const tokenizer = load("apps/desktop", "postcss/lib/tokenize");
  const input = { css: text, error: message => { throw new Error(message); } };
  const reader = tokenizer(input, { ignoreErrors: true });
  const comments = [];
  while (!reader.endOfFile()) {
    const token = reader.nextToken();
    if (token?.[0] === "comment") comments.push({ at: token[2], raw: token[1] });
  }
  return comments;
}

const typescript = () => load("apps/desktop", "typescript");

const documented = ["FunctionDeclaration", "ClassDeclaration", "InterfaceDeclaration", "TypeAliasDeclaration", "EnumDeclaration",
  "EnumMember", "VariableStatement", "PropertyDeclaration", "PropertySignature", "MethodDeclaration", "MethodSignature",
  "Constructor", "GetAccessor", "SetAccessor", "PropertyAssignment", "ShorthandPropertyAssignment", "ModuleDeclaration",
  "Parameter", "CallSignature", "ConstructSignature", "IndexSignature", "ExportAssignment", "ExportDeclaration"];

function script(name, text) {
  const ts = typescript();
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
  const kinds = new Set(documented.map(kind => ts.SyntaxKind[kind]));
  const found = new Map();
  const declarations = new Set();
  // WHY: The range readers stop at the first callback that returns a truthy value.
  const add = (start, end) => {
    found.set(start, { at: start, raw: text.slice(start, end) });
  };
  function visit(node) {
    if (kinds.has(node.kind)) {
      for (const range of ts.getLeadingCommentRanges(text, node.pos) ?? []) declarations.add(range.pos);
    }
    // WHY: JSX text may open with // or /*, which the range readers would take for a comment.
    if (node.kind === ts.SyntaxKind.JsxText) return;
    if (ts.isToken(node)) {
      ts.forEachLeadingCommentRange(text, node.pos, add);
      ts.forEachTrailingCommentRange(text, node.pos, add);
    } else {
      for (const child of node.getChildren(file)) visit(child);
    }
  }
  visit(file);
  const head = file.statements[0]?.getStart(file) ?? text.length;
  return [...found.values()].sort((a, b) => a.at - b.at)
    .map(comment => ({ ...comment, attached: comment.at < head || declarations.has(comment.at) }));
}

function markup(text, { astro = false } = {}) {
  const comments = [];
  const within = (at, shapes, found) => comments.push(...found.map(comment => ({ ...comment, shapes, at: comment.at + at })));
  const pattern = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?(?:-->|$)|<(script|style)\b((?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^>"'{])*)>([\s\S]*?)<\/\1\s*>|<[A-Za-z!/?](?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^<>"'{])*>|(?<=[{([=,:?&|+]\s*)("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/gi;
  for (const match of text.matchAll(pattern)) {
    const [raw, tag, attributes, body, string] = match;
    if (string && !astro) {
      continue;
    }
    if (raw.startsWith("<!--")) comments.push({ at: match.index, raw });
    else if (tag && !astro) {
      const at = match.index + raw.indexOf(">", tag.length + attributes.length) + 1;
      if (tag.toLowerCase() === "style") within(at, "css", css(body));
      else if (!/type\s*=\s*["'](?:application\/(?:ld\+)?json|importmap)/i.test(attributes)) within(at, "script", script("inline.js", body));
    }
  }
  return comments;
}

function astro(file, text) {
  const { convertToTsx } = load("apps/site", "@astrojs/astro2tsx");
  const result = convertToTsx(text, { filename: file });
  const comments = markup(text, { astro: true }).map(comment => ({ ...comment, shapes: "markup" }));
  const within = (at, shapes, found) => comments.push(...found.map(comment => ({ ...comment, shapes, at: comment.at + at })));
  const front = /^\s*---\r?\n([\s\S]*?)^---/m.exec(text);
  const frontEnd = front ? front[0].length : 0;
  if (front) within(front[0].indexOf("\n", front[0].indexOf("---")) + 1, "script", script("front.ts", front[1]));
  for (const { at, raw } of script("template.tsx", result.code)) {
    const span = result.mappings.find(([start, length, , , kind]) => kind === 0 && start <= at && at < start + length);
    const original = span && span[2] + at - span[0];
    if (original >= frontEnd && text.startsWith(raw.slice(0, 2), original)) comments.push({ at: original, raw, shapes: "script" });
  }
  for (const { type, position, content } of result.scripts) {
    if (type !== "json") within(position.start, "script", script("client.ts", content));
  }
  for (const { position, content } of result.styles) within(position.start, "css", css(content));
  return [...new Map(comments.map(comment => [comment.at, comment])).values()].sort((a, b) => a.at - b.at);
}

function yaml(text) {
  const { Lexer, parseDocument, visit } = load("apps/desktop", "yaml");
  const comments = [];
  let at = 0;
  let block = false;
  for (const lexeme of new Lexer().lex(text)) {
    // WHY: The lexer marks scalars with control characters that are not in the source.
    if (lexeme === "\u0002" || lexeme === "\u0018") continue;
    if (lexeme === "\u001f") {
      block = true;
      continue;
    }
    if (!block && lexeme.startsWith("#")) comments.push({ at, raw: lexeme });
    block = false;
    at += lexeme.length;
  }
  const line = lineIndex(text);
  const starts = [0, ...[...text.matchAll(/\n/g)].map(match => match.index + 1)];
  visit(parseDocument(text), {
    Pair(_, { key, value }) {
      if (key?.value !== "run" || typeof value?.value !== "string") return;
      const folded = value.type === "BLOCK_LITERAL" || value.type === "BLOCK_FOLDED";
      const first = line(value.range[0]) + (folded ? 1 : 0);
      const inner = lineIndex(value.value);
      for (const comment of hash("powershell", value.value).comments) {
        comments.push({ at: starts[first + inner(comment.at) - 2] ?? value.range[0], raw: comment.raw, shapes: "powershell" });
      }
    },
  });
  return comments.sort((a, b) => a.at - b.at);
}

function scan(kind, file, text) {
  if (kind === "rust") return rust(text);
  if (hashed[kind]) return hash(kind, text);
  const comments = kind === "script" ? script(file, text) : kind === "astro" ? astro(file, text)
    : kind === "css" ? css(text) : kind === "yaml" ? yaml(text) : markup(text);
  return { comments, code: "" };
}

const docShapes = {
  rust: /^(?:\/\/\/(?!\/)|\/\/!|\/\*\*(?![*/])|\/\*!)/,
  script: /^\/\*\*(?![*/])/,
  astro: /^\/\*\*(?![*/])/,
  powershell: /^<#\s*\.[A-Z]+/,
};

/** Comments a tool reads, matched by their exact shape. */
const directives = [
  /^\/\/\/\s*<(?:reference|amd-)/,
  /^\/\/\s*@ts-(?:check|expect-error)\b/,
  /^\/\*\s*[@#]__(?:PURE|NO_SIDE_EFFECTS)__\s*\*\/$/,
  /^\/\*\s*@vite-ignore\s*\*\/$/,
  /^\/[/*][#@] sourceMappingURL=/,
  /^(?:\/\/|\/\*+|#|<!--)\s*(?:SPDX-License-Identifier:|Copyright\b)/,
  /^#requires\s+-/i,
  /^#\s*-\*-\s*coding[:=]/,
  /^(?:\/\/|\/\*+|#|<!--).*\((?:ISC|MIT|Apache-2\.0|BSD)\b.*\blicen[cs]e\b/,
];

function body(raw) {
  return raw.replace(/^(?:\/\/[/!]?|\/\*[*!]?|<!--|<#|#+!?)/, "").replace(/(?:\*\/|-->|#>)$/, "")
    .split("\n").map(line => line.replace(/^\s*(?:\*(?!\/)|\/\/[/!]?|#(?!>))?\s?/, "").trim());
}

const prefixes = /^(?:WHY|SAFETY|reason):/;
const intent = /^Intent:/;

/** Joins neighbouring line comments into one, so a prefix covers the lines that continue it. */
function blocks(comments, text, line) {
  const result = [];
  for (const comment of comments) {
    const ownLine = /(?:^|\n)[\t \r]*$/.test(text.slice(Math.max(0, comment.at - 500), comment.at));
    const marker = /^(?:\/\/[/!]?|#(?![>!]))/.exec(comment.raw)?.[0];
    const first = line(comment.at);
    const end = first + comment.raw.trimEnd().split("\n").length - 1;
    const previous = result.at(-1);
    const lead = body(comment.raw)[0];
    if (marker && ownLine && previous?.marker === marker && previous.end === first - 1
        && !prefixes.test(lead) && !intent.test(lead) && !suppression(comment.raw)
        && !directives.some(pattern => pattern.test(comment.raw))) {
      previous.end = end;
      previous.parts.push(comment);
    } else result.push({ ...comment, marker: ownLine ? marker : undefined, line: first, end, parts: [comment] });
  }
  return result;
}

const cLike = [
  /^(?:const|let|var)\s+(?:mut\s+)?(?:[\w$]+|\{[^}]*\}|\[[^\]]*\])(?:\s*:\s*[^=]+)?\s*=(?!=)/,
  /^(?:export\s+|default\s+|pub(?:\([\w:]+\))?\s+|async\s+|unsafe\s+)*(?:function|fn|class|struct|enum|impl|interface|mod|trait)\s+[\w<>]+\s*(?:[({<;]|(?:extends|for|implements)\s+\w+\s*\{)/,
  /^(?:import\s.*\sfrom\s+["']|import\s+["']|use\s+\w+(?:::[\w{*]))/,
  /^(?:if|for|while|switch|catch)\s*\(.*\)\s*(?:\{|[\w$.]+\(.*\);)$/,
  /^(?:if|for|while|match|else)\b.*\{$/,
  /^\}(?:\s*(?:else|catch|finally)\b.*\{|[)\];,]*)$/,
  /^#!?\[.*\]$/,
  /^(?:(?:return|await|break|continue)\b\s*)?[\w$]+(?:(?:\.|::|\?\.)[\w$]+)*(?:\(.*\)|\s*[-+*/]?=(?!=)\s*.+)\??;$/,
  /^(?:return|break|continue)(?:\s+[\w$.]+)?;$/,
];

const codeShapes = {
  rust: cLike,
  script: cLike,
  astro: [...cLike, /^<\/?[A-Za-z][^<]*>$/],
  css: [/^[\w-]+\s*:\s*[^.:]+;$/, /^[^:]*[.#&@:>\w\]-]\s*\{$/, /^\}$/],
  markup: [/^<\/?[A-Za-z][\w:-]*(?:\s[^<]*)?\/?>(?:.*<\/[\w:-]+>)?$/],
  yaml: [/^(?:- )?(?:run|uses|with|env|steps|needs|runs-on|timeout-minutes|shell|if|working-directory):(?:\s|$)/, /^- (?:name|id): /],
  toml: [/^[\w.-]+\s*=\s*(?:["'[{]|\d+$|true$|false$)/, /^\[\[?[\w."-]+\]\]?$/],
  powershell: [/^\$[\w:]+(?:\.\w+)*\s*[-+]?=/, /^(?:if|foreach|while|function)\b.*\{$/, /^\}$/,
    /^(?:Get|Set|New|Remove|Copy|Move|Write|Invoke|Start|Stop|Test|Add|Import|Join|Out|Select|ForEach|Where)-\w+\s+[-$'"(]/],
  python: [/^[A-Za-z_][\w.]*\s*[-+]?=\s*[\w"'[{(]/, /^(?:def|class)\s+\w+.*:$/, /^(?:import \w+|from [\w.]+ import )/,
    /^[A-Za-z_][\w.]*\(.*\)$/],
};

const banner = line => !line.startsWith("|") && (/(?<![\w#-])[-=*_~#─━═]{4,}(?!\w)/.test(line) || /^(-{2,}|={2,}|\*{3,}|#{3,})\s*\S.*\1$/.test(line));

const declaration = {
  rust: /^(?:(?:pub|unsafe|async|const|static|extern|fn|struct|enum|union|trait|impl|type|mod|use|default)\b|macro_rules!|[a-z_]\w*\s*:(?!:)|[A-Z]\w*\s*(?:[,({=}]|$)|[\w:]+!\s*[({[])/,
  powershell: /^(?:\[|param\b|function\b|filter\b)/i,
};

function onDeclaration(kind, comment, code) {
  const last = comment.parts.at(-1);
  if (kind === "script" || kind === "astro") return comment.parts[0].attached;
  const before = code.slice(0, comment.at);
  if (!/\S/.test(before)) return true;
  if (kind === "rust" && /^(?:\/\/!|\/\*!)/.test(comment.raw)) return true;
  if (kind === "powershell" && /\bfunction\b[^{}]*\{\s*$/i.test(before)) return true;
  let after = code.slice(last.at + last.raw.length).trimStart();
  while (kind === "rust" && after.startsWith("#")) {
    let depth = 0;
    let at = after.indexOf("[");
    do depth += after[at] === "[" ? 1 : after[at] === "]" ? -1 : 0;
    while (++at < after.length && depth);
    after = after.slice(at).trimStart();
  }
  return declaration[kind].test(after);
}

/** Returns { line, problem } for each comment rule the file breaks. */
export function comments(file, text, { test = false } = {}) {
  const kind = language(file);
  if (!kind) return [];
  const { comments: found, code } = scan(kind, file, text);
  const line = lineIndex(text);
  const issues = [];
  const report = (at, rule, what) => issues.push({ line: at, problem: `${what ? `${what}: ` : ""}${fixes[rule]}` });
  if (kind === "rust") {
    for (const match of code.matchAll(/#!?\[\s*(?:(rustfmt::skip)|cfg_attr\([^\]]*?\b(allow)\s*\()/g)) {
      report(line(match.index), "suppression", match[1] ?? "cfg_attr allow");
    }
  }
  for (const comment of blocks(found, text, line)) {
    const lines = comment.parts.flatMap(part => body(part.raw));
    const disabled = comment.parts.map(part => suppression(part.raw)).find(Boolean);
    if (disabled) {
      report(comment.line, "suppression", disabled);
      continue;
    }
    const marked = lines.findIndex(text => /\b(?:TODO|FIXME|HACK|XXX)\b/.test(text));
    if (marked !== -1) {
      report(comment.line + marked, "marker", "marker comment");
      continue;
    }
    if (lines.some(banner)) {
      report(comment.line, "banner", "section banner");
      continue;
    }
    if (docShapes[kind]?.test(comment.raw) && !(test && intent.test(lines.find(Boolean) ?? ""))) {
      const typed = /^\/\*\*\s*@(?:type|satisfies|import|typedef|param|returns)\b/.test(comment.raw);
      if (!typed && !onDeclaration(kind, comment, code)) report(comment.line, "doc", "doc comment");
      continue;
    }
    if (directives.some(pattern => pattern.test(comment.raw))) continue;
    // WHY: Dependency update tools read the release named beside an action pinned by commit.
    if (kind === "yaml" && /^#\s*v\d+(?:\.\d+)*$/.test(comment.raw.trim())
        && /@[0-9a-f]{40}[\t ]*$/.test(text.slice(0, comment.at).split("\n").at(-1))) continue;
    const [lead = "", ...rest] = lines.filter(Boolean);
    const prefixed = prefixes.test(lead) || (test && intent.test(lead));
    const said = [lead.replace(prefixes, "").replace(intent, "").trim(), ...rest];
    const coded = said.filter(text => codeShapes[comment.shapes ?? kind].some(shape => shape.test(text))).length;
    if (coded && (!prefixed || coded === said.length)) report(comment.line, "code", "commented-out code");
    else if (!prefixed) report(comment.line, "ordinary", "comment without an allowed prefix");
    else if (/^WHY:/.test(lead) && comment.end - comment.line >= 3) report(comment.line, "long", "WHY: over three lines");
  }
  return issues.sort((a, b) => a.line - b.line);
}
