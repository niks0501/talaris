// Regression: a Windows checkout made the legacy settings JSON look like an inline test edit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changes, guard } from "./check.mjs";

test("the Rust guard ignores CRLF but protects the contents of a multiline test literal", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris CRLF "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  const file = join(cwd, "settings.rs");
  const source = `const DEFAULT_MODE: &str = "quiet";

#[test]
fn loads_legacy_settings() {
    let legacy = r#"{
        "mode": "quiet",
        "language": "auto"
    }"#;
    assert_eq!(Settings::from_json(legacy).language, "auto");
}
`;
  writeFileSync(file, source);
  git("add", "settings.rs");
  const base = git("write-tree");
  const check = () => guard(cwd, changes(cwd, base), "", base);

  const checkout = source.replace("const DEFAULT_MODE", "pub const DEFAULT_MODE").replaceAll("\n", "\r\n");
  writeFileSync(file, checkout);
  assert.doesNotThrow(check);

  writeFileSync(file, checkout.replace('"language": "auto"', '"language": "en"'));
  assert.throws(check, /settings\.rs: existing Rust test 'fn::loads_legacy_settings' syntax changed/);
});
