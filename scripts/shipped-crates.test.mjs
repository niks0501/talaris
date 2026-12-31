import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { shippedCrates } from "./msix/shipped-crates.mjs";

// The Windows package refused to build when a core test feature pulled ts-rs into notices.
test("desktop notices include the runtime but not the test-only type generator", () => {
  const crates = shippedCrates(resolve(import.meta.dirname, ".."));
  const names = new Set(crates.map(crate => crate.name));
  assert.ok(names.has("tauri"));
  assert.ok(names.has("cpal"));
  assert.equal(names.has("ts-rs"), false);
});
