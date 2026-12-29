// Intent: the website label check discovers nested production modules while ignoring tests and comments.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  isProductionDesktopSource,
  isWordInAppSource,
  listProductionSources,
  readAppSource,
  stripComments,
  stripRustCfgTestItems,
} from "./app-source.ts";
import { siteLabelsChanged } from "../../../scripts/check.mjs";

function makeTemp(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "talaris-app-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (rel: string, content: string) => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    return full;
  };
  return { dir, write };
}

test("nested production files are discovered while tests and the sampler are excluded", (t) => {
  const { dir, write } = makeTemp(t);
  write("src/tray.ts", 'export const label = "Pause";\n');
  write("src/nested/panel.ts", 'export const nested = "Resume";\n');
  write("src/nested/panel.test.ts", 'const fake = "Phantom";\n');
  write("src/components-page.ts", 'const sample = "Sampler only";\n');
  write("src-tauri/src/commands/review.rs", 'pub fn a() { let _ = "Keep me"; }\n');
  write("src-tauri/src/commands/tests.rs", 'const t: &str = "Stop recording";\n');
  write("src-tauri/src/tests/helpers.rs", 'const t: &str = "Hidden helper";\n');

  const files = listProductionSources(dir).map((file) => file.slice(dir.length + 1).replaceAll("\\", "/"));
  assert.deepEqual(files, [
    "src-tauri/src/commands/review.rs",
    "src/nested/panel.ts",
    "src/tray.ts",
  ]);
  assert.equal(isProductionDesktopSource("apps/desktop/src/components-page.ts"), false);
  assert.equal(isProductionDesktopSource("apps/desktop/src-tauri/src/commands/tests.rs"), false);
  assert.equal(isProductionDesktopSource("apps/desktop/src-tauri/src/commands/tray/status.rs"), true);
});

test("line, trailing, and block comments are stripped without breaking strings", () => {
  const ts = `const url = "https://example.com"; // Stop recording\n/* Old label */ const ok = "Start recording";`;
  const cleanedTs = stripComments(ts, false);
  assert.ok(cleanedTs.includes("https://example.com"));
  assert.ok(cleanedTs.includes("Start recording"));
  assert.ok(!cleanedTs.includes("Stop recording"));
  assert.ok(!cleanedTs.includes("Old label"));

  const rs = `let raw = r#"// Not a comment"#; // Trailing label\n/* outer /* inner */ end */ let real = "Saved";`;
  const cleanedRs = stripComments(rs, true);
  assert.ok(cleanedRs.includes("// Not a comment"));
  assert.ok(cleanedRs.includes("Saved"));
  assert.ok(!cleanedRs.includes("Trailing label"));
  assert.ok(!cleanedRs.includes("inner"));
});

test("only Rust items annotated with cfg(test) are removed, preserving later production code", () => {
  const rust = `
pub fn before() { let _ = "Before label"; }

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(super) fn helper() -> &'static str {
    "Test only helper"
}

pub fn after() {
    let _ = "After label";
    let _ = "#[cfg(test)]";
    let _ = "Still here";
}
`;
  const stripped = stripRustCfgTestItems(rust);
  assert.ok(stripped.includes("Before label"));
  assert.ok(!stripped.includes("Test only helper"));
  assert.ok(!stripped.includes("mod tests;"));
  assert.ok(stripped.includes("After label"));
  assert.ok(stripped.includes("Still here"));
});

test("readAppSource keeps nested unicode escapes and enforces word boundaries", (t) => {
  const { dir, write } = makeTemp(t);
  write("tray/status.rs", 'pub fn title() -> &\'static str { "Stop recording" } // Ignore me\n#[cfg(test)]\nmod tests { fn f() { let _ = "Test label"; } }\npub fn next() -> &\'static str { "Open\\u2026" }\n');
  const source = readAppSource([dir]);
  assert.equal(isWordInAppSource(source, "Stop recording"), true);
  assert.equal(isWordInAppSource(source, "Open…"), true);
  assert.equal(isWordInAppSource(source, "Ignore me"), false);
  assert.equal(isWordInAppSource(source, "Test label"), false);
  assert.equal(isWordInAppSource(source, "Stop record"), false);
});

test("verifier routes only production desktop source and label-test changes to the site label check", () => {
  assert.equal(siteLabelsChanged(["apps/desktop/src-tauri/src/tray.rs"]), true);
  assert.equal(siteLabelsChanged(["apps/desktop/src-tauri/src/tray/status.rs"]), true);
  assert.equal(siteLabelsChanged(["apps/desktop/src/nested/panel.ts"]), true);
  assert.equal(siteLabelsChanged(["apps/site/tests/app-source.ts"]), true);
  assert.equal(siteLabelsChanged(["apps/site/tests/pages.spec.ts"]), true);
  assert.equal(siteLabelsChanged(["apps/desktop/src-tauri/src/commands/tests.rs"]), false);
  assert.equal(siteLabelsChanged(["apps/desktop/src/panel.test.ts"]), false);
  assert.equal(siteLabelsChanged(["apps/desktop/src/components-page.ts"]), false);
  assert.equal(siteLabelsChanged(["apps/desktop/src/tokens.css"]), false);
  assert.equal(siteLabelsChanged(["crates/core/src/lib.rs"]), false);
  assert.equal(siteLabelsChanged(["README.md"]), false);
});
