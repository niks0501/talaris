// Intent: an edit hook judges only what one edit can answer. Checks that need the rest of a change run
// once in the Stop hook, and rules about one file stay on every edit.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { exclusive } from "./affected.mjs";

const root = resolve(import.meta.dirname, "..");
const typescript = "apps/desktop/src/check-quotes.ts";
const native = "apps/desktop/src-tauri/src/commands/capture.rs";
const modules = ["apps/desktop/node_modules", "apps/site/node_modules"];
let cwd;

const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const add = (file, text) => appendFileSync(join(cwd, file), text);
const change = (file, from, to) => {
  const text = readFileSync(join(cwd, file), "utf8");
  assert.ok(text.includes(from), `${file} no longer holds ${from}`);
  writeFileSync(join(cwd, file), text.replace(from, to));
};

function run(event, host = "claude") {
  return spawnSync(process.execPath, ["scripts/check.mjs", "--hook", host], {
    cwd, encoding: "utf8", input: JSON.stringify({ cwd, ...event }),
    // WHY: The fixture compiles the Rust syntax reader once; a shared real target would be relinked under other tests.
    env: { ...process.env, CARGO_TARGET_DIR: join(root, "target/edit-hook-test"), CI: "", GITHUB_ACTIONS: "",
      CHECK_BASE: "", ALLOW_TEST_EDITS: "" },
  });
}
const edited = file => run({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(cwd, file) } });
const stopped = () => run({ hook_event_name: "Stop", stop_hook_active: false });
const passes = result => assert.equal(result.status, 0, result.stderr);
function fails(result, message) {
  assert.equal(result.status, 2, `expected a failure matching ${message}\n${result.stderr}`);
  assert.match(result.stderr, message);
}

describe("edit and Stop hooks", () => {
  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "Talaris edit hook "));
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" });
    for (const file of files.split("\0").filter(Boolean)) {
      if (!existsSync(join(root, file)) || !lstatSync(join(root, file)).isFile()) continue;
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      copyFileSync(join(root, file), join(cwd, file));
    }
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, ".git/info/exclude"), "node_modules\n");
    for (const path of modules) symlinkSync(join(root, path), join(cwd, path), "junction");
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline");
  });
  after(() => {
    // WHY: Links go first, so removing the copy can never reach the real packages.
    for (const path of modules) rmSync(join(cwd, path), { force: true, recursive: false });
    rmSync(cwd, { recursive: true, force: true });
  });
  const reset = () => {
    git("checkout", "-q", "--", ".");
    git("clean", "-qfd");
  };
  const unfinished = [
    ["an import before its use", typescript, () => change(typescript, "", 'import { escapeHtml } from "./review-screen";\n'), /no-unused-vars|never read/],
    ["a call to a helper not yet written", typescript, () => add(typescript, "\nexport function early(): string { return notYet(); }\n"), /Cannot find name 'notYet'/],
    ["a button before its handler", "apps/desktop/src/review-quotes.ts",
      () => add("apps/desktop/src/review-quotes.ts", '\nexport const early = \'<button data-action="not-yet">Go</button>\';\n'), /"not-yet"/],
    ["an app call before its Rust command", "apps/desktop/src/api.ts",
      () => add("apps/desktop/src/api.ts", '\nexport const early = (): Promise<void> => invoke("not_yet");\n'), /Unregistered Tauri invoke: not_yet/],
    ["a test file not yet registered", "apps/desktop/tests/early.test.ts",
      () => writeFileSync(join(cwd, "apps/desktop/tests/early.test.ts"), 'import { test } from "node:test";\n\ntest("early", () => {});\n'),
      /Unowned test: apps\/desktop\/tests\/early\.test\.ts/],
    ["an unfinished Rust function", native, () => add(native, "\nfn half(value: u32 {\n"), /Rust parse error/],
    ["unformatted Rust", native, () => add(native, "\nfn  early( ){ }\n"), /cargo fmt --check failed/],
  ];
  for (const [name, file, write, message] of unfinished) {
    test(`${name} passes the edit and fails the stop`, t => {
      t.after(reset);
      write();
      passes(edited(file));
      fails(stopped(), message);
    });
  }

  test("rules about one file still fail the edit", t => {
    t.after(reset);
    add(typescript, "\nexport const early: any = 1;\n");
    fails(edited(typescript), /explicit any/);
    reset();
    change("crates/core/src/study_cues/tests.rs", "#[test]", "#[ignore]\n#[test]");
    fails(edited("crates/core/src/study_cues/tests.rs"), /existing test changed/);
  });

  test("an edit judges only the file it names and waits for no lock", t => {
    const lock = join(cwd, ".git/talaris-check.lock");
    t.after(() => { rmSync(lock, { force: true }); reset(); });
    change("crates/core/src/study_cues/tests.rs", "#[test]", "#[ignore]\n#[test]");
    add("apps/desktop/src/api.ts", "\nexport const early: any = 1;\n");
    writeFileSync(lock, String(process.pid));
    passes(edited(typescript));
  });

  test("rules that read more than the edited file wait for the stop", t => {
    t.after(reset);
    add(typescript, "\nexport function early(work: Promise<void>): void { void work.catch(() => {}); }\n");
    passes(edited(typescript));
    fails(stopped(), /Empty promise catch/);
    reset();
    change("crates/core/src/study_cues/tests.rs", "#[test]", "#[ignore]\n#[test]");
    passes(edited(native));
    fails(stopped(), /existing test changed/);
    reset();
    add(typescript, "\nexport function early(work: Promise<void>): void { work.then(() => 1); }\n");
    passes(edited(typescript));
    fails(stopped(), /no-floating-promises/);
    reset();
    change("apps/desktop/src-tauri/src/commands.rs", "job_id: String, start_ms: u64", "job_id: String, offset_ms: u64");
    passes(edited("apps/desktop/src-tauri/src/commands.rs"));
    fails(stopped(), /Arguments for play_from/);
  });

  test("a Stop hook sends the agent back once, and Codex gets JSON when it passes", t => {
    t.after(reset);
    const clean = run({ hook_event_name: "Stop", stop_hook_active: false }, "codex");
    passes(clean);
    assert.deepEqual(JSON.parse(clean.stdout), {});
    add(typescript, "\nexport const early: any = 1;\n");
    passes(run({ hook_event_name: "Stop", stop_hook_active: true }));
    fails(stopped(), /explicit any/);
  });

  test("a hook waits for another hook's run instead of failing", () => {
    const lock = join(cwd, ".git/talaris-check.lock");
    writeFileSync(lock, String(process.pid));
    assert.throws(() => exclusive(join(cwd, ".git"), () => {}), /Verification already running/);
    const release = spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').unlinkSync(process.argv[1]), 2000)", lock]);
    passes(stopped());
    release.kill();
    assert.ok(!existsSync(lock));
  });
});

test("Claude, Codex and Antigravity each run the checks when a turn ends", () => {
  const config = file => JSON.parse(readFileSync(join(root, file), "utf8"));
  const commands = [
    [config(".claude/settings.json").hooks.Stop[0].hooks[0].command, "claude"],
    [config(".codex/hooks.json").hooks.Stop[0].hooks[0].command, "codex"],
    [config(".agents/hooks.json")["talaris-verify"].Stop[0].command, "antigravity"],
  ];
  for (const [command, host] of commands) {
    assert.ok(command.includes("check.mjs") && command.includes(host), command);
  }
});
