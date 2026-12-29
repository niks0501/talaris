import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const testPath = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/|\.)(?:tests?|spec)\.[^.]+$/i;
const samplerFile = "components-page.ts";

/** Returns true when a repo-relative or root-relative path belongs to production desktop source. */
export function isProductionDesktopSource(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  if (!/\.(?:ts|rs)$/i.test(normalized)) return false;
  if (normalized === samplerFile || normalized.endsWith(`/${samplerFile}`)) return false;
  return !testPath.test(normalized);
}

/** Recursively lists production `.ts` and `.rs` files under a source directory in stable order. */
export function listProductionSources(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(folder, full).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        if (!testPath.test(`${rel}/`)) walk(full);
      } else if (entry.isFile() && isProductionDesktopSource(rel)) {
        found.push(full);
      }
    }
  };
  walk(folder);
  return found.sort();
}

function skipRustRawString(text: string, start: number): number {
  let pos = start;
  if (text[pos] === "b") pos++;
  if (text[pos] !== "r") return -1;
  pos++;
  let hashes = 0;
  while (text[pos] === "#") {
    hashes++;
    pos++;
  }
  if (text[pos] !== '"') return -1;
  pos++;
  const closing = `"${"#".repeat(hashes)}`;
  const end = text.indexOf(closing, pos);
  return end === -1 ? text.length : end + closing.length;
}

function skipQuoted(text: string, start: number, quote: string): number {
  let pos = start + 1;
  while (pos < text.length) {
    if (text[pos] === "\\") {
      pos += 2;
      continue;
    }
    if (text[pos] === quote) return pos + 1;
    pos++;
  }
  return text.length;
}

function skipRustChar(text: string, start: number): number {
  if (text[start + 1] === "\\") {
    let pos = start + 2;
    while (pos < text.length && text[pos] !== "'" && text[pos] !== "\n" && pos - start <= 12) pos++;
    return text[pos] === "'" ? pos + 1 : -1;
  }
  return text[start + 2] === "'" ? start + 3 : -1;
}

function skipBlockComment(text: string, start: number, nested: boolean): number {
  let pos = start + 2;
  let depth = 1;
  while (pos < text.length && depth > 0) {
    if (nested && text[pos] === "/" && text[pos + 1] === "*") {
      depth++;
      pos += 2;
    } else if (text[pos] === "*" && text[pos + 1] === "/") {
      depth--;
      pos += 2;
    } else {
      pos++;
    }
  }
  return pos;
}

function skipLineComment(text: string, start: number): number {
  const end = text.indexOf("\n", start + 2);
  return end === -1 ? text.length : end;
}

/** Strips line and block comments (including trailing comments) while preserving string contents. */
export function stripComments(text: string, rust: boolean): string {
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (rust && (ch === "r" || (ch === "b" && text[pos + 1] === "r"))) {
      const end = skipRustRawString(text, pos);
      if (end !== -1) {
        out.push(text.slice(pos, end));
        pos = end;
        continue;
      }
    }
    if (ch === '"' || (!rust && (ch === "'" || ch === "`"))) {
      const end = skipQuoted(text, pos, ch);
      out.push(text.slice(pos, end));
      pos = end;
      continue;
    }
    if (rust && ch === "'") {
      const end = skipRustChar(text, pos);
      if (end !== -1) {
        out.push(text.slice(pos, end));
        pos = end;
        continue;
      }
    }
    if (ch === "/" && text[pos + 1] === "/") {
      pos = skipLineComment(text, pos);
      continue;
    }
    if (ch === "/" && text[pos + 1] === "*") {
      pos = skipBlockComment(text, pos, rust);
      out.push(" ");
      continue;
    }
    out.push(ch);
    pos++;
  }
  return out.join("");
}

function skipRustAttribute(text: string, start: number): number {
  let pos = start + 2;
  let brackets = 1;
  while (pos < text.length && brackets > 0) {
    const ch = text[pos];
    if (ch === "r" || (ch === "b" && text[pos + 1] === "r")) {
      const end = skipRustRawString(text, pos);
      if (end !== -1) {
        pos = end;
        continue;
      }
    }
    if (ch === '"') {
      pos = skipQuoted(text, pos, ch);
      continue;
    }
    if (ch === "'") {
      const end = skipRustChar(text, pos);
      if (end !== -1) {
        pos = end;
        continue;
      }
    }
    if (ch === "[") brackets++;
    else if (ch === "]") brackets--;
    pos++;
  }
  return pos;
}

function skipRustItem(text: string, start: number): number {
  let pos = start;
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (text[pos] === "#" && text[pos + 1] === "[") {
      pos = skipRustAttribute(text, pos);
      continue;
    }
    break;
  }
  let braces = 0;
  let sawBrace = false;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "r" || (ch === "b" && text[pos + 1] === "r")) {
      const end = skipRustRawString(text, pos);
      if (end !== -1) {
        pos = end;
        continue;
      }
    }
    if (ch === '"') {
      pos = skipQuoted(text, pos, ch);
      continue;
    }
    if (ch === "'") {
      const end = skipRustChar(text, pos);
      if (end !== -1) {
        pos = end;
        continue;
      }
    }
    if (ch === "{") {
      braces++;
      sawBrace = true;
    } else if (ch === "}") {
      braces--;
      if (sawBrace && braces === 0) return pos + 1;
    } else if (ch === ";" && braces === 0) {
      return pos + 1;
    }
    pos++;
  }
  return text.length;
}

const cfgTestAttr = /^#\[\s*cfg\s*\(\s*test\s*\)\s*\]/;

/** Removes only Rust items annotated with `#[cfg(test)]`, keeping later production code. */
export function stripRustCfgTestItems(text: string): string {
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "r" || (ch === "b" && text[pos + 1] === "r")) {
      const end = skipRustRawString(text, pos);
      if (end !== -1) {
        out.push(text.slice(pos, end));
        pos = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipQuoted(text, pos, ch);
      out.push(text.slice(pos, end));
      pos = end;
      continue;
    }
    if (ch === "'") {
      const end = skipRustChar(text, pos);
      if (end !== -1) {
        out.push(text.slice(pos, end));
        pos = end;
        continue;
      }
    }
    if (ch === "#" && text[pos + 1] === "[" && cfgTestAttr.test(text.slice(pos))) {
      pos = skipRustItem(text, pos);
      out.push("\n");
      continue;
    }
    out.push(ch);
    pos++;
  }
  return out.join("");
}

/** Reads production desktop source text without comments, Rust test items, or unicode escapes. */
export function readAppSource(folders: string[]): string {
  return folders
    .flatMap((folder) =>
      listProductionSources(folder).map((file) => {
        const rust = file.endsWith(".rs");
        const noComments = stripComments(readFileSync(file, "utf8"), rust);
        return rust ? stripRustCfgTestItems(noComments) : noComments;
      }),
    )
    .join("\n")
    // The app writes some of its quotes and arrows as escapes.
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

/** Checks whether the given message or button text appears in production source on word boundaries. */
export function isWordInAppSource(source: string, words: string): boolean {
  return new RegExp(`(?<![A-Za-z])${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z])`).test(source);
}
