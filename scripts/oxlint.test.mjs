// Intent: TALA-204 requires the real pinned linter to reject JS and TS errors and accept corrected source.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const oxlint = join(root, "apps/desktop/node_modules/oxlint/bin/oxlint");
const config = join(root, ".oxlintrc.json");

test("the real Oxlint rejects impossible comparisons in JavaScript and TypeScript and accepts fixes", t => {
  const dir = mkdtempSync(join(tmpdir(), "Talaris lint "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const js = join(dir, "browser script.mjs");
  const ts = join(dir, "typed source.ts");
  const astro = join(dir, "page.astro");
  const run = (...files) => spawnSync(process.execPath, [oxlint, "--config", config, "--deny-warnings", "--deny", "correctness", "--allow", "no-unused-vars", "--allow", "unicorn/no-useless-fallback-in-spread", "--allow", "unicorn/prefer-string-starts-ends-with", ...files], { encoding: "utf8" });
  writeFileSync(js, "const value = NaN; if (value === NaN) console.log(value);\n");
  writeFileSync(ts, "const value: number = NaN; if (value === NaN) console.log(value);\n");
  writeFileSync(astro, "---\nconst value = NaN;\nif (value === NaN) console.log(value);\n---\n<p>page</p>\n");
  const broken = run(js, ts, astro);
  assert.notEqual(broken.status, 0, "real Oxlint must reject invalid JS, TS and Astro frontmatter");
  assert.match(`${broken.stdout ?? ""}${broken.stderr ?? ""}`, /use-isnan/);
  writeFileSync(js, "const value = NaN; if (Number.isNaN(value)) console.log(value);\n");
  writeFileSync(ts, "const value: number = NaN; if (Number.isNaN(value)) console.log(value);\n");
  writeFileSync(astro, "---\nconst value = NaN;\nif (Number.isNaN(value)) console.log(value);\n---\n<p>page</p>\n");
  const corrected = run(js, ts, astro);
  assert.equal(corrected.status, 0, corrected.stdout + corrected.stderr);
});

test("Oxlint fails closed when configuration is missing", t => {
  const dir = mkdtempSync(join(tmpdir(), "Talaris config "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [oxlint, "--config", join(dir, "missing.json"), "--deny-warnings"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
});
