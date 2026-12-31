import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { describeTranscriptionError } from "../src/panel-common.ts";

// Voice and content strategy: check what authors put in copy, not identifiers,
// operators, markup attributes or the interview words supplied at runtime.
function desktopStrings(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const strings: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isTemplateExpression(node)) {
      strings.push([node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(" "));
    } else if (ts.isStringLiteralLike(node)) {
      const parent = node.parent;
      if (ts.isLiteralTypeNode(parent) || ts.isCaseClause(parent)) return;
      if (ts.isBinaryExpression(parent) && ["===", "!==", "==", "!="].includes(parent.operatorToken.getText(file))) return;
      if (ts.isCallExpression(parent) && parent.expression.getText(file) === "params.get") return;
      strings.push(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return strings;
}

const plain = (s: string) => s.replace(/<[^>]+>/g, " ");
const root = new URL("../../", import.meta.url);
const copy: { path: string; text: string; button: boolean }[] = [];
for (const pattern of ["desktop/src/*.ts", "site/src/pages/privacy.astro", "site/src/pages/docs/*.astro", "site/src/content/docs/**/*.md"]) {
  const paths = globSync(pattern, { cwd: root });
  assert.ok(paths.length, `No copy found for ${pattern}`);
  for (const path of paths) {
    const source = readFileSync(new URL(path.replaceAll("\\", "/"), root), "utf8");
    const page = path.endsWith(".astro") ? source.replace(/^---[\s\S]*?^---/m, "") : source;
    const fragments = path.endsWith(".ts") ? desktopStrings(path, source) :
      [page.replace(/<!--[\s\S]*?-->|\[!warn\]/g, "")];
    for (const fragment of fragments) {
      if (/^(?:talaris:|\.[\w-]+(?:\[|$)|\[?data-|[a-z]+-[a-z-]+$)/.test(fragment.trim())) continue;
      for (const [, attrs, label] of fragment.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
        copy.push({ path, text: plain(label).trim(), button: true });
        const name = attrs.match(/aria-label="([^"]+)"/);
        if (name) copy.push({ path, text: name[1], button: true });
      }
      for (const [, label] of fragment.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)) {
        copy.push({ path, text: label, button: false });
      }
      // A label supplied by a helper or conditional can be a separate literal.
      const standalone = path.endsWith(".ts") && !fragment.includes("<");
      for (const line of plain(fragment).split("\n")) {
        copy.push({ path, text: line.trim(), button: standalone });
      }
    }
  }
}

function check(rule: string, violation: (text: string, button: boolean) => boolean) {
  test(`Voice: ${rule}`, () => {
    const failures = copy.filter(({ text, button }) => violation(text, button));
    assert.equal(failures.length, 0, failures.map(({ path, text }) => `${path}: ${text}`).join("\n"));
  });
}

check("use calm punctuation instead of an exclamation point", text => text.includes("!"));
check("name the button action, such as Save or Mark", (text, button) => button && /^(ok|submit|yes)$/i.test(text));
check("use interview, quote, moment or speech model instead of internal terms", text => {
  // Recovery directions must name the actual jobs directory. Turn is also a verb.
  const words = text.replace(/\bturns? (?:it |(?:the )?sound |speech )?(?:into|off|on|up)\b/gi, "")
    .replace(/\\jobs\b|folder named jobs|folder that jobs is in|jobs folder|places and jobs/gi, "");
  return /\b(jobs?|queues?|chunks?|turns?)\b/i.test(words);
});
check("describe protection and recovery rather than algorithms", text =>
  /\b(?:DPAPI|AES|X?ChaCha|PBKDF|Argon|HKDF|HMAC)(?:\d\w*)?\b/i.test(text));

test("Voice: explain transcription failures without the file path or system code", () => {
  const message = describeTranscriptionError(String.raw`C:\Interviews\transcript.json: os error 112`);
  assert.doesNotMatch(message, /C:|Interviews|transcript\.json|112/i);
  assert.match(message, /Free some space/);
});
