import assert from "node:assert/strict";
import { test } from "node:test";
import desktop from "../src-tauri/tauri.conf.json" with { type: "json" };
import bundle from "../src-tauri/tauri.conf.bundle.json" with { type: "json" };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Tauri applies --config as JSON Merge Patch: omitted keys inherit, explicit null deletes.
function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const result = isObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}

function connectionDirectives(config: unknown) {
  let csp = config;
  for (const key of ["app", "security", "csp"]) csp = isObject(csp) ? csp[key] : undefined;
  if (isObject(csp)) {
    csp = Object.entries(csp).map(([name, sources]) =>
      `${name} ${Array.isArray(sources) ? sources.join(" ") : sources}`
    ).join(";");
  }
  if (typeof csp !== "string") return [];
  return csp.split(";")
    .map(directive => directive.trim().toLowerCase().split(/\s+/))
    .filter(([name]) => name === "connect-src");
}

// The offline claim in apps/site/src/claims.ts depends on this policy as well as Rust dependencies.
test("desktop and installer production policies each require exactly one connect-src 'none'", () => {
  const expected = [["connect-src", "'none'"]];
  assert.deepEqual(connectionDirectives(desktop), expected, "desktop connection policy");
  assert.deepEqual(connectionDirectives(mergePatch(desktop, bundle)), expected, "installer connection policy");
});
