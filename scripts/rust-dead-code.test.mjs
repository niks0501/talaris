// Intent: the user asked to remove dead code and prevent it from coming back, with deterministic
// checks: an unused core or desktop item must be reported, and an exception must stay true and explained.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findings, judge } from "./rust-dead-code.mjs";

// WHY: Cargo's JSON line for one warning, cut to the fields read. Paths and columns are as Cargo
// printed them for the generated copy on Windows.
const warning = (kind, code, file_name, line_start, source, highlight_start, highlight_end) => JSON.stringify({
  reason: "compiler-message",
  target: { kind: [kind] },
  message: { code: { code }, spans: [{ is_primary: true, file_name, line_start,
    text: [{ text: source, highlight_start, highlight_end }] }] },
});
const inCore = (kind, file, line, name, code = "dead_code") => warning(kind, code,
  `${kind === "bin" ? "src" : "examples\\..\\src"}\\talaris_core\\${file}`, line, `pub fn ${name}() {}`, 8, 8 + name.length);

test("a core item is reported only when neither the app nor the example uses it", () => {
  assert.deepEqual(findings([
    inCore("bin", "marks.rs", 40, "unused_by_both"),
    inCore("example", "marks.rs", 40, "unused_by_both"),
    inCore("bin", "recording.rs", 645, "recover_unfinished"),
    inCore("example", "themes.rs", 90, "build_themes"),
    inCore("bin", "mod.rs", 12, "Result", "unused_imports"),
    inCore("example", "mod.rs", 12, "Result", "unused_imports"),
    '{"reason":"build-finished","success":true}',
  ].join("\n")), ["crates/core/src/lib.rs:Result", "crates/core/src/marks.rs:unused_by_both"]);
});

test("same-named core items in one file are told apart by line", () => {
  assert.deepEqual(findings([
    inCore("bin", "engine.rs", 20, "new"),
    inCore("example", "engine.rs", 75, "new"),
  ].join("\n")), []);
});

test("an unused desktop item is reported, and lints other checks own are left to them", () => {
  assert.deepEqual(findings([
    warning("bin", "dead_code", "src\\commands\\capture.rs", 125, "pub fn leftover() {}", 8, 16),
    warning("bin", "unused_imports", "src\\tray.rs", 3, "use std::fs;", 5, 12),
    warning("bin", "unused_variables", "src\\tray.rs", 9, "let spare = 1;", 5, 10),
  ].join("\n")), ["apps/desktop/src-tauri/src/commands/capture.rs:leftover"]);
});

test("an exception covers its finding only while it is true and has a reason", () => {
  const listed = [{ id: "crates/core/src/marks.rs:later", reason: "The planned screen calls it" }];
  assert.deepEqual(judge(["crates/core/src/marks.rs:later"], listed), []);
  assert.deepEqual(judge(["crates/core/src/marks.rs:other"], listed), [
    "Unused Rust crates/core/src/marks.rs:other. Remove it.",
    "Stale exception crates/core/src/marks.rs:later. Remove it from scripts/rust-dead-code.mjs.",
  ]);
  assert.deepEqual(judge(["a.rs:x"], [{ id: "a.rs:x", reason: " " }]), ["Exception a.rs:x needs a reason."]);
});
