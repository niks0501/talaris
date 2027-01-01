// Intent: the approved port isolation must survive staged, unstaged and committed config overrides.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { changes } from "./check.mjs";
import { checkTestPatterns, siteOwnerError } from "./test-patterns.mjs";

const file = "apps/site/playwright.config.ts";
const config = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("only the shared owner may supply Playwright endpoints", t => {
  const cwd = mkdtempSync(join(tmpdir(), "site guard "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const write = text => writeFileSync(join(cwd, file), text);
  const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "site");
  const errors = () => checkTestPatterns(cwd, "main", changes(cwd, "main")).errors;
  git("init", "-qb", "main");
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  write(config);
  git("add", file);
  commit();
  git("switch", "-qc", "change");
  const example = `const example = { url: "http://localhost:4329", port: 4330 };\n${config}`;
  write(example);
  assert.deepEqual(errors(), []);
  for (const broken of [
    config.replace("./scripts/site-servers.ts", "./other.ts"),
    config.replace("process.env.TALARIS_PREVIEW", '"http://localhost:8123"'),
    config.replace("process.env.TALARIS_UNAVAILABLE", "`http://localhost:${port}`"),
    config.replace("globalSetup:", "webServer: { command: 'serve', reuseExistingServer: true }, globalSetup:"),
    config.replace("globalSetup:", "...overrides, globalSetup:"),
    `process.env.TALARIS_PREVIEW = "http://localhost:3456";\n${config}`,
    "export default { use: { baseURL: endpoint } };",
  ]) {
    assert.match(siteOwnerError(file, broken), /playwright\.config\.ts:\d+: \[site-server-owner\].*site-servers/);
  }
  write(config.replace("./scripts/site-servers.ts", "./other.ts"));
  assert.match(errors().join("\n"), /site-server-owner/);
  git("add", file);
  write(example);
  assert.match(errors().join("\n"), /\(staged\).*site-server-owner/);
  commit();
  git("restore", file);
  assert.match(errors().join("\n"), /site-server-owner/);
  git("rm", "-q", file);
  assert.match(errors().join("\n"), /site-server-owner/);
});
