// Intent: verify the diff-aware test-pattern guard catches unreliable new test patterns across
// Node tests, desktop Playwright Core and website specs while allowing valid patterns, aliases,
// shadowing and existing legacy code unchanged from base.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { changes, guard, shouldRunVerifierTests } from "./check.mjs";
import { checkTestPatterns, diffFindings, scanTestPatterns } from "./test-patterns.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

function makeRepo(t) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris patterns "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Pattern Test",
        GIT_AUTHOR_EMAIL: "pattern@example.invalid",
        GIT_COMMITTER_NAME: "Pattern Test",
        GIT_COMMITTER_EMAIL: "pattern@example.invalid",
      },
    }).trim();
  const write = (file, text) => {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { cwd, git, write, commit };
}

function rulesOf(file, code) {
  return scanTestPatterns(file, code).map((f) => f.rule);
}

test("blocks new domain double casts while allowing DOM and window adapters", () => {
  const file = "apps/desktop/tests/sample.test.ts";
  const bad = `import type { JobDetailDto } from "../src/types";
const detail = { id: "1" } as unknown as JobDetailDto;
const typed = {} as unknown as Parameters<typeof Object.keys>[0];`;
  assert.deepEqual(rulesOf(file, bad), ["test-domain-double-cast", "test-domain-double-cast"]);

  const ok = `const el = { dataset: {} } as unknown as HTMLInputElement;
const doc = {} as unknown as Document;
const win = (window as unknown as { seen: string[] }).seen;
const perf = [] as unknown as { value: number; hadRecentInput: boolean }[];`;
  assert.deepEqual(rulesOf(file, ok), []);
});

test("blocks direct writes to imported shared API including aliases, allows mock.method and shadowing", () => {
  const file = "apps/desktop/tests/api-usage.test.ts";
  const bad = `import { api as desktopApi } from "../src/api";
desktopApi.listJobs = async () => [];
Object.assign(desktopApi, { listJobs: async () => [] });
Object.defineProperty(desktopApi, "listJobs", { value: async () => [] });
delete (desktopApi as Record<string, unknown>).old;`;
  const findings = rulesOf(file, bad);
  assert.deepEqual(findings, [
    "test-shared-api-write",
    "test-shared-api-write",
    "test-shared-api-write",
  ]);

  const ok = `import { test } from "node:test";
import { api } from "../src/api";
test("mocks safely", (t) => {
  t.mock.method(api, "listJobs", async () => []);
});
function shadowed() {
  const api = { listJobs: () => 1 };
  api.listJobs = () => 2;
}`;
  assert.deepEqual(rulesOf(file, ok), []);
});

test("blocks test-only dependencies in production files", () => {
  const prod = "apps/desktop/src/helper.ts";
  assert.deepEqual(rulesOf(prod, 'import { test } from "node:test";'), ["test-dep-in-prod"]);
  assert.deepEqual(rulesOf(prod, 'import { chromium } from "playwright-core";'), ["test-dep-in-prod"]);
  assert.deepEqual(rulesOf(prod, 'import { helper } from "../tests/panel-fixtures";'), ["test-dep-in-prod"]);
  assert.deepEqual(rulesOf(prod, 'import type { Page } from "@playwright/test";'), []);
  assert.deepEqual(rulesOf(prod, 'import { api } from "./api";'), []);
});

test("blocks website fixture bypass while allowing type-only Playwright imports", () => {
  const spec = "apps/site/tests/new.spec.ts";
  assert.deepEqual(rulesOf(spec, 'import { test, expect } from "@playwright/test";'), [
    "site-fixture-bypass",
    "site-fixture-bypass",
  ]);
  assert.deepEqual(rulesOf(spec, 'import * as pw from "@playwright/test";'), ["site-fixture-bypass"]);
  const ok = `import type { Page } from "@playwright/test";
import { expect, test } from "./test";
test("uses shared fixture", async ({ page }: { page: Page }) => {
  await expect(page).toHaveURL("/");
});`;
  assert.deepEqual(rulesOf(spec, ok), []);
});

test("blocks focused and silently disabled tests including aliases and options, ignores comments/strings/shadowing", () => {
  const file = "scripts/sample.test.mjs";
  const bad = `import { test as t, describe as d } from "node:test";
import * as nt from "node:test";
t.only("focused", () => {});
t.skip("skipped", () => {});
t.todo("later");
d("group", { only: true }, () => {});
t("opt skip", { skip: true }, () => {});
t("opt todo", { todo: "finish" }, () => {});
nt.test.only("ns focused", () => {});`;
  assert.deepEqual(rulesOf(file, bad), [
    "test-focused",
    "test-disabled",
    "test-disabled",
    "test-focused",
    "test-disabled",
    "test-disabled",
    "test-focused",
  ]);

  const ok = `import { test } from "node:test";
// test.only("in comment")
const note = "test.skip('in string')";
test("shadowed", () => {
  const test = { only: () => {}, skip: () => {} };
  test.only();
  test.skip();
});`;
  assert.deepEqual(rulesOf(file, ok), []);
});

test("blocks unobserved async assertions and Playwright actions while allowing await, return, Promise.all and top-level test()", () => {
  const nodeFile = "apps/desktop/tests/async.test.ts";
  const badNode = `import assert from "node:assert/strict";
import { test } from "node:test";
test("forgot await", async () => {
  assert.rejects(Promise.resolve());
  void assert.doesNotReject(Promise.resolve());
});`;
  assert.deepEqual(rulesOf(nodeFile, badNode), ["test-unobserved-async", "test-unobserved-async"]);

  const okNode = `import assert from "node:assert/strict";
import { test } from "node:test";
test("awaited", async () => {
  await assert.rejects(Promise.reject(new Error("boom")));
});
test("returned", () => {
  return assert.doesNotReject(Promise.resolve());
});`;
  assert.deepEqual(rulesOf(nodeFile, okNode), []);

  const spec = "apps/site/tests/async.spec.ts";
  const badSpec = `import { expect, test } from "./test";
test("forgot await", async ({ page }) => {
  expect(page.getByRole("button")).toBeVisible();
  page.click("button");
  page.getByRole("link").click();
});`;
  assert.deepEqual(rulesOf(spec, badSpec), [
    "test-unobserved-async",
    "test-unobserved-async",
    "test-unobserved-async",
  ]);

  const okSpec = `import { expect, test } from "./test";
test("observed", async ({ page }) => {
  await expect(page.getByRole("button")).toBeVisible();
  const [res] = await Promise.all([page.waitForResponse("/api"), page.click("button")]);
  return page.goto("/");
});`;
  assert.deepEqual(rulesOf(spec, okSpec), []);
});

test("blocks blind browser waits, forced Playwright actions and retries, allows rmSync force cleanup", () => {
  const spec = "apps/desktop/tests/browser.test.ts";
  const bad = `import { chromium } from "playwright-core";
import { rmSync } from "node:fs";
async function run() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.waitForTimeout(500);
  await page.waitForSelector(".ready");
  await page.click("button", { force: true });
  rmSync("/tmp/x", { recursive: true, force: true });
}`;
  assert.deepEqual(rulesOf(spec, bad), ["test-blind-wait", "test-blind-wait", "test-forced-action"]);

  const cfg = "apps/site/playwright.config.ts";
  assert.deepEqual(rulesOf(cfg, "export default { forbidOnly: false, retries: 2 };"), [
    "test-retry-config",
    "test-retry-config",
  ]);
  assert.deepEqual(rulesOf(cfg, "export default { forbidOnly: true };"), []);
});

test("blocks obvious vacuous assertions on stable values, allows repeated function calls", () => {
  const file = "scripts/vacuous.test.mjs";
  const bad = `import assert from "node:assert/strict";
import { test } from "node:test";
test("vacuous", () => {
  const x = 1;
  assert.equal(x, x);
  assert.ok(true);
  assert.strictEqual("a", "a");
});`;
  assert.deepEqual(rulesOf(file, bad), [
    "test-vacuous-assertion",
    "test-vacuous-assertion",
    "test-vacuous-assertion",
  ]);

  const ok = `import assert from "node:assert/strict";
import { test } from "node:test";
function next() { return 1; }
test("calls allowed", () => {
  assert.equal(next(), next());
  assert.equal(next(), 1);
});`;
  assert.deepEqual(rulesOf(file, ok), []);

  const spec = "apps/site/tests/vacuous.spec.ts";
  const badSpec = `import { expect, test } from "./test";
test("vacuous", () => {
  const value = 1;
  expect(value).toBe(value);
  expect(true).toBe(true);
});`;
  assert.deepEqual(rulesOf(spec, badSpec), ["test-vacuous-assertion", "test-vacuous-assertion"]);
});

test("diff-aware guard ignores existing base violations and catches staged/new violations even with ALLOW_TEST_EDITS=1", (t) => {
  const { cwd, git, write, commit } = makeRepo(t);
  const file = "apps/desktop/tests/legacy.test.ts";
  const legacy = `import { test } from "node:test";
import { api } from "../src/api";
test("existing", () => {
  api.listJobs = async () => [];
});\n`;
  write(file, legacy);
  const base = commit("seed legacy test");

  // Shifting lines around an unchanged legacy violation produces zero new blocks.
  write(file, `// header note\n${legacy}`);
  assert.deepEqual(checkTestPatterns(cwd, base, changes(cwd, base)).errors, []);

  // A new violation staged and then reverted in the working tree is still blocked, even with ALLOW_TEST_EDITS=1.
  write(file, `${legacy}test.only("sneaky", () => {});\n`);
  git("add", file);
  write(file, legacy);
  assert.throws(
    () => guard(cwd, changes(cwd, base), "1", base),
    /legacy\.test\.ts \(staged\):.*\[test-focused\]/,
  );
});

test("Rust sleep-based coordination in test context is reported as advisory, not blocking", (t) => {
  const { cwd, write, commit } = makeRepo(t);
  const file = "crates/core/src/queue.rs";
  write(file, `#[cfg(test)]\nmod tests {\n    #[test]\n    fn old() { std::thread::sleep(std::time::Duration::from_millis(5)); }\n}\n`);
  const base = commit("seed rust");

  write(file, `#[cfg(test)]\nmod tests {\n    #[test]\n    fn old() { std::thread::sleep(std::time::Duration::from_millis(5)); }\n    #[test]\n    fn added() { std::thread::sleep(std::time::Duration::from_millis(10)); }\n}\n`);
  const result = checkTestPatterns(cwd, base, changes(cwd, base));
  assert.deepEqual(result.errors, []);
  assert.equal(result.advisories.length, 1);
  assert.match(result.advisories[0], /\[rust-test-sleep\]/);
});

test("diffFindings subtracts duplicate signatures one-for-one", () => {
  const a = { signature: "r::x" };
  assert.deepEqual(diffFindings([a], [a]), []);
  assert.deepEqual(diffFindings([a], [a, a]).length, 1);
});

test("apps/site/playwright.config.ts enables forbidOnly and verifier routes test-patterns changes", () => {
  const cfg = readFileSync(join(repoRoot, "apps/site/playwright.config.ts"), "utf8");
  assert.match(cfg, /\bforbidOnly:\s*true\b/);
  assert.equal(shouldRunVerifierTests("codex", ["scripts/test-patterns.mjs"]), true);
  assert.equal(shouldRunVerifierTests("claude", ["scripts/test-patterns.test.mjs"]), true);
});
