// Intent: the shared verification contract protects existing tests and rejects shortcuts before an agent finishes.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { changes, guard, lint, samePath } from "./check.mjs";

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const existing = "crates/core/src/study_cues/tests.rs";
const large = "apps/desktop/src/review.ts";

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris checks "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  git("init", "-q");
  for (const file of [existing, large, "scripts/check.mjs"]) write(file, read(file));
  git("add", "-f", ".");
  // A real tree works as the CI base without configuring a user or signing a commit.
  const base = git("write-tree");
  const check = allow => guard(cwd, changes(cwd, base), allow);
  const run = (args, event) => spawnSync(process.execPath, ["scripts/check.mjs", ...args], {
    cwd, input: JSON.stringify({ cwd, ...event }), encoding: "utf8",
    env: { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "" },
  });
  return { git, write, check, run, cwd, base };
}

test("existing tests are protected across the index and working tree; only 1 permits edits", t => {
  const { git, write, check } = checkout(t);
  write("scripts/speech.test.mjs", 'import { test } from "node:test";\n');
  check();
  write(existing, `${read(existing)}\n`);
  assert.throws(() => check("true"), /tests.rs: existing test changed/);
  check("1");
  git("add", existing);
  write(existing, read(existing));
  assert.throws(() => check(), /existing test changed/);
  git("add", existing);
  git("mv", existing, "moved.rs");
  assert.throws(() => check(), /tests.rs: existing test changed/);
  git("rm", "-f", "moved.rs");
  assert.throws(() => check(), /tests.rs: existing test changed/);
});

test("the hard cap applies on touch, even to smaller revisions and staged files", t => {
  const { git, write, check } = checkout(t);
  // The sample must exceed the cap even when Review itself fits under it.
  const source = read(large).trimEnd().split(/\r?\n/);
  const lines = Array.from({ length: 1200 }, (_, index) => source[index % source.length]);
  const path = "apps/desktop/src/reading view.ts";
  write(path, lines.slice(0, 1000).join("\r\n") + "\r\n");
  check();
  write(path, lines.slice(0, 1001).join("\n") + "x");
  assert.throws(() => check("1"), /reading view.ts: 1001 lines/);
  git("add", path);
  write(path, lines[0]);
  assert.throws(() => check(), /staged.*1001 lines/);
  git("add", path);
  write(large, lines.slice(0, 1200).join("\n") + "\n");
  assert.throws(() => check(), /review.ts: 1200 lines/);
});

test("the compiler distinguishes shortcuts from strings, identifiers and explained type tests", () => {
  const file = "apps/desktop/src/review.tsx";
  const valid = `const any = "// @ts-ignore";
    // @ts-expect-error A label cannot take a number.
    setLabel(42);`;
  assert.deepEqual(lint(file, valid), []);
  const errors = lint(file, `// @ts-ignore
const read = (answer: any) => answer;
try { read(job); } catch (error) { /* ignore */ }`);
  assert.deepEqual(errors, [`${file}:1: @ts-ignore`, `${file}:2: explicit any`, `${file}:3: empty catch`]);
  for (const directive of ["@ts-nocheck", "@ts-expect-error", "eslint-disable-next-line", "oxlint-disable", "biome-ignore"]) {
    assert.match(lint("scripts/export.mjs", `/* ${directive} */\nexport {};`)[0], new RegExp(directive));
  }
});

test("Astro frontmatter, template expressions and client scripts are all checked", () => {
  const page = `---
const labels: any[] = [];
---
<p>{labels as any}</p>
<script>try { play(); } catch {}</script>`;
  assert.deepEqual(lint("Player.astro", page), ["Player.astro:2: explicit any", "Player.astro:4: explicit any", "Player.astro:5: empty catch"]);
});

test("release fixture exceptions cannot be duplicated or kept after removal", () => {
  const file = "apps/desktop/tests/alpha.test.ts";
  const contents = read(file);
  assert.deepEqual(lint(file, contents), []);
  assert.match(lint(file, contents.replaceAll(": any", ": unknown"))[0], /stale/);
  assert.match(lint(file, `${contents}\n${contents}`)[0], /explicit any/);
});

test("Python rejects a bare handler and type suppression, not example text", () => {
  const code = `"""Never use except: or # type: ignore here."""
try:
    make_voice()  # type: ignore[call-arg]
except :
    pass`;
  assert.deepEqual(lint("make-voice.py", code), ["make-voice.py:3: type: ignore", "make-voice.py:4: bare except"]);
});

test("the CLI, Claude and Codex expose failures on stderr with exit 2", t => {
  const { write, run } = checkout(t);
  write(existing, "");
  for (const args of [[], ["--hook", "claude"], ["--hook", "codex"]]) {
    const result = run(args, { tool_name: args[1] === "claude" ? "Edit" : "apply_patch" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /existing test changed/);
    assert.equal(result.stdout, "");
  }
  assert.equal(run(["--hook", "codex"], { tool_name: "Bash", tool_input: { command: "git status" } }).status, 0);
});

// GitHub sends an empty or all-zero base when there is no earlier push to compare.
test("missing push revisions use the same local changes as HEAD", () => {
  const cwd = join(import.meta.dirname, "..");
  const local = changes(cwd, "HEAD");
  for (const base of ["", "0".repeat(40)]) assert.deepEqual(changes(cwd, base), local);
  assert.throws(() => changes(cwd, "missing-check-base-revision"));
});

test("Windows hook paths can differ in case but cannot redirect to another directory", () => {
  const root = dirname(import.meta.dirname);
  const supplied = process.platform === "win32" ? root.toUpperCase() : root;
  assert.ok(samePath(root, supplied));
  assert.ok(!samePath(root, import.meta.dirname));
});

const antigravity = JSON.parse(read(".agents/hooks.json"))["talaris-verify"];

test("Antigravity routes only file edits to immediate verification", () => {
  const tools = ["write_file", "edit_file", "run_command"];
  const matched = tools.filter(tool => antigravity.PostToolUse.some(group => new RegExp(group.matcher).test(tool)));
  assert.deepEqual(matched, ["write_file", "edit_file"]);
});

test("Antigravity can execute the configured Stop handler from .agents", t => {
  const { cwd, base, write } = checkout(t);
  write(existing, "");
  const dir = join(cwd, ".agents");
  mkdirSync(dir);
  const [command, ...args] = antigravity.Stop[0].command.split(" ");
  const result = spawnSync(command, args, {
    cwd: dir, encoding: "utf8", env: { ...process.env, CHECK_BASE: base, ALLOW_TEST_EDITS: "" },
    input: JSON.stringify({ cwd, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).reason, /existing test changed/);
});

test("Antigravity keeps command output and asks to continue only once on a normal stop", t => {
  const { write, run } = checkout(t);
  function hook(event) {
    const result = run(["--hook", "antigravity"], event);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const edit = { hookEventName: "PostToolUse", toolCall: { name: "edit_file" } };
  assert.deepEqual(hook(edit), {});
  write(existing, "");
  assert.match(hook(edit).overwriteResult, /existing test changed/);
  assert.deepEqual(hook({ ...edit, toolCall: { name: "run_command" }, result: "Saved" }), {});
  const stop = { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false };
  const response = hook(stop);
  assert.equal(response.decision, "continue");
  assert.match(response.reason, /existing test changed/);
  assert.deepEqual(hook({ ...stop, continuationActive: true }), {});
  assert.deepEqual(hook({ ...stop, terminationReason: "ERROR" }), {});
});
