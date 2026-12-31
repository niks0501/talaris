// Intent: the user asked to remove dead code and prevent it from coming back, with deterministic
// checks: one leftover of each kind must be reported, and an exception must stay true and explained.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { judge, knipFindings, readSources, sourceFindings } from "./dead-code.mjs";

const repository = readSources(resolve(import.meta.dirname, ".."));

// The repository's own sources with text added, so every name already there keeps its real users.
const present = new Set(sourceFindings(repository, []));

function reported(additions) {
  const files = new Map(repository);
  for (const [file, text] of Object.entries(additions)) files.set(file, `${files.get(file) ?? ""}\n${text}`);
  return sourceFindings(files, []).filter(id => !present.has(id)).sort();
}

test("a style class and a token nothing uses are reported in the app and on the website", () => {
  assert.deepEqual(reported({
    "apps/desktop/src/components.css": ".meter-old { width: var(--space-old); }\n:root { --ink-old: #000; }",
    "apps/site/src/leftover.astro": "<style>\n  .hero-old { color: inherit; }\n</style>",
  }), ["class:desktop:meter-old", "class:site:hero-old", "token:--ink-old"]);
});

test("a class only the component gallery or a comment mentions is reported", () => {
  assert.deepEqual(reported({
    "apps/desktop/src/components.css": ".specimen-old, .noted-old { margin: 0; }",
    "apps/desktop/src/components-page.ts": 'export const specimen = `<div class="specimen-old"></div>`;',
    "apps/desktop/src/panel-view.ts": '// The row once had class="noted-old".',
  }), ["class:desktop:noted-old", "class:desktop:specimen-old"]);
});

test("a class or token name built from parts counts as used, and only for names of that shape", () => {
  assert.deepEqual(reported({
    "apps/desktop/src/components.css": ".step2, .stepper, .tone-loud { margin: 0; }\n:root { --lift-1: 0; --lifted: 0; }",
    "apps/desktop/src/panel-view.ts": "export const built = (n: number, tone: string) => `<i class=\"step${n} tone-${tone}\" style=\"top: var(--lift-${n})\"></i>`;",
  }), ["class:desktop:stepper", "token:--lifted"]);
});

test("an icon no screen draws is reported even when a string elsewhere has its name", () => {
  const icons = repository.get("apps/desktop/src/icons.ts").replace('"mic":', '"anchor": "",\n  "mic":');
  const files = new Map(repository).set("apps/desktop/src/icons.ts", icons)
    .set("apps/desktop/src/panel-view.ts", `${repository.get("apps/desktop/src/panel-view.ts")}\nexport const view: string = "anchor";`);
  assert.deepEqual(sourceFindings(files, []).filter(id => id.startsWith("icon:")), ["icon:anchor"]);
});

test("an app link no screen calls and a registered command nothing invokes are reported", () => {
  const api = repository.get("apps/desktop/src/api.ts")
    .replace("export const api = {", 'export const api = {\n  forgotten: () => invoke("forgotten_link"),');
  const files = new Map(repository).set("apps/desktop/src/api.ts", api);
  assert.deepEqual(sourceFindings(files, ["forgotten_link", "forgotten_command"])
    .filter(id => /^(?:link|command):/.test(id)), ["link:forgotten", "command:forgotten_command"]);
});

test("Knip's report names unused files, packages and exports by app", () => {
  // The shape Knip 6.56.2 printed for one unused file, package and export.
  const report = { issues: [
    { file: "src/leftover.ts", files: [{ name: "src/leftover.ts" }] },
    { file: "package.json", devDependencies: [{ name: "left-pad", line: 3, col: 5 }] },
    { file: "src/api.ts", exports: [{ name: "forgotten", line: 1, col: 14 }], types: [] },
  ] };
  assert.deepEqual(knipFindings("desktop", report), [
    "file:apps/desktop/src/leftover.ts",
    "package:desktop:left-pad",
    "export:apps/desktop/src/api.ts:forgotten",
  ]);
});

test("an exception covers its finding only while it is true and has a reason", () => {
  const listed = [{ id: "token:--ease", reason: "The design states it" }];
  assert.deepEqual(judge(["token:--ease"], listed), []);
  assert.deepEqual(judge(["icon:anchor"], listed), [
    "Unused icon:anchor. Remove it.",
    "Stale exception token:--ease. Remove it from scripts/dead-code.mjs.",
  ]);
  assert.deepEqual(judge(["token:--ease"], [{ id: "token:--ease", reason: " " }]), ["Exception token:--ease needs a reason."]);
});
