import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { sourceFindings } from "./dead-code.mjs";

// The generated AskMark discriminant made the gallery-only .state style look used by the app.
test("a quoted payload field is not a runtime class name", () => {
  const files = new Map(["apps/desktop/components.html", "apps/desktop/src/types.ts"].map(file =>
    [file, readFileSync(resolve(import.meta.dirname, "..", file), "utf8")]));
  assert.ok(sourceFindings(files, []).includes("class:desktop:state"));
});
