// Intent: the user asked that a new working copy start from an earlier Rust build, never from a
// torn, shared or mismatched one, and that CI and edit hooks never copy.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { warmStart } from "./warm-start.mjs";

delete process.env.CARGO_TARGET_DIR;
const root = resolve(import.meta.dirname, "..");
const manifests = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", ".gitignore", "crates/core/Cargo.toml",
  "apps/desktop/src-tauri/Cargo.toml"];
const guard = "scripts/rust-test-guard/target";
// Names as Cargo lays them out.
const kept = [
  "target/.rustc_info.json",
  "target/debug/build/serde/0123456789abcdef/fingerprint/lib-serde",
  "target/debug/build/serde/0123456789abcdef/out/libserde-0123456789abcdef.rlib",
  `${guard}/debug/build/syn/0123456789abcdef/fingerprint/lib-syn`,
];
const left = [
  "target/debug/.cargo-lock",
  "target/debug/incremental/talaris_core-1a2b/s-h1/dep-graph.bin",
  "target/dead-code-rust/Cargo.toml",
];
const built = new Date("2026-03-01T00:00:00Z");

function write(cwd, path, text = path) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

// A repository with one built working copy and one new one.
function copies(t) {
  const base = mkdtempSync(join(tmpdir(), "Talaris warm "));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "built");
  const fresh = join(base, "new");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  for (const path of [...manifests, "scripts/check.mjs", "scripts/affected.mjs", "scripts/warm-start.mjs"]) {
    mkdirSync(dirname(join(main, path)), { recursive: true });
    copyFileSync(join(root, path), join(main, path));
  }
  // A checkout from before the temporary folder was ignored.
  write(main, ".gitignore", "target/\n");
  write(main, "crates/core/src/lib.rs", "");
  write(main, "apps/desktop/src-tauri/src/main.rs", "fn main() {}\n");
  git(main, "init", "-q", "-b", "main");
  git(main, "add", ".");
  git(main, "commit", "-qm", "seed");
  git(main, "worktree", "add", "-q", "--detach", fresh);
  for (const path of [...kept, ...left]) {
    write(main, path);
    utimesSync(join(main, path), built, built);
  }
  const lock = join(git(main, "rev-parse", "--absolute-git-dir"), "talaris-check.lock");
  const notes = [];
  const log = note => notes.push(note);
  const untouched = () => {
    assert.ok(!existsSync(join(fresh, "target")));
    assert.ok(!existsSync(join(fresh, guard)));
    assert.deepEqual(readdirSync(fresh).filter(name => name.startsWith("target")), []);
  };
  return { main, fresh, lock, notes, log, untouched };
}

test("a new working copy gets a matching build, without incremental or dead-code results", async t => {
  const { main, fresh, lock, notes, log } = copies(t);
  let held = 0;
  const copy = async (from, to) => {
    assert.equal(readFileSync(lock, "utf8"), String(process.pid));
    held++;
    cpSync(from, to, { preserveTimestamps: true });
  };
  await warmStart(fresh, { copy, log });
  assert.equal(held, kept.length);
  for (const path of kept) assert.equal(readFileSync(join(fresh, path), "utf8"), path);
  for (const path of left) assert.ok(!existsSync(join(fresh, path)), path);
  assert.ok(!existsSync(lock));
  assert.match(notes.join(), /copied .* of Rust build from .*built/);
  write(fresh, "target/debug/own.rlib");
  assert.ok(!existsSync(join(main, "target/debug/own.rlib")));
});

test("copied files keep their times and the checkout's files turn newer than them", async t => {
  const { fresh, log } = copies(t);
  const source = join(fresh, "crates/core/src/lib.rs");
  const earlier = new Date("2026-01-01T00:00:00Z");
  utimesSync(source, earlier, earlier);
  await warmStart(fresh, { log });
  assert.equal(statSync(join(fresh, kept[2])).mtime.getTime(), built.getTime());
  assert.ok(statSync(source).mtime > built);
});

test("another lock file, toolchain or profile is no match", async t => {
  for (const [path, added] of [["Cargo.lock", "\n# other\n"], ["rust-toolchain.toml", "\n# other\n"],
    ["Cargo.toml", "\n[profile.dev]\nopt-level = 1\n"]]) {
    const { fresh, notes, log, untouched } = copies(t);
    write(fresh, path, readFileSync(join(fresh, path), "utf8") + added);
    await warmStart(fresh, { log });
    untouched();
    assert.match(notes.join(), /no other working copy .* Building Rust from nothing/, path);
  }
});

test("a working copy that is running a check is not read and keeps its lock", async t => {
  const { fresh, lock, notes, log, untouched } = copies(t);
  writeFileSync(lock, "4321");
  await warmStart(fresh, { log });
  untouched();
  assert.equal(readFileSync(lock, "utf8"), "4321");
  assert.match(notes.join(), /running a check\. Building Rust from nothing/);
});

test("an interrupted copy stops the run and leaves no folder or lock", async t => {
  const { fresh, lock, log, untouched } = copies(t);
  const listeners = process.listenerCount("SIGINT");
  const copy = async (from, to) => {
    cpSync(from, to);
    process.emit("SIGINT", "SIGINT");
  };
  await assert.rejects(warmStart(fresh, { copy, log }), /interrupted by SIGINT/);
  untouched();
  assert.ok(!existsSync(lock));
  assert.equal(process.listenerCount("SIGINT"), listeners);
});

test("a failed copy or a full disk falls back to a cold build and says so", async t => {
  const { fresh, lock, notes, log, untouched } = copies(t);
  const copy = async (from, to) => {
    if (from.endsWith(".rlib")) throw new Error("EIO: i/o error, copyfile");
    cpSync(from, to);
  };
  await warmStart(fresh, { copy, log });
  untouched();
  assert.match(notes.at(-1), /EIO: i\/o error.*Building Rust from nothing/);
  await warmStart(fresh, { free: async () => 1024 ** 3, log });
  untouched();
  assert.match(notes.at(-1), /low disk space: 1\.0 GB free.*Building Rust from nothing/);
  assert.ok(!existsSync(lock));
});

test("the next run removes what a killed copy left behind", async t => {
  const { fresh, log } = copies(t);
  // WHY: A finished child's process number stands for the killed run.
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  write(fresh, `target.warm-${pid}/debug/half`);
  await warmStart(fresh, { log });
  assert.ok(!existsSync(join(fresh, `target.warm-${pid}`)));
  assert.ok(existsSync(join(fresh, "target")));
});

test("only a local check copies: CI, edit hooks and previews do not", t => {
  const { fresh } = copies(t);
  const run = (args, env) => spawnSync(process.execPath, ["scripts/check.mjs", ...args], {
    cwd: fresh, input: JSON.stringify({ cwd: fresh, tool_name: "Edit" }), encoding: "utf8",
    env: { ...process.env, CI: "", GITHUB_ACTIONS: "", CHECK_BASE: "", ...env },
  });
  for (const [args, env] of [[[], { CI: "true" }], [[], { GITHUB_ACTIONS: "true" }], [["--hook", "claude"]], [["--plan"]]]) {
    run(args, env);
    assert.ok(!existsSync(join(fresh, "target")), `${args} ${JSON.stringify(env)}`);
  }
  // The small checkout fails its later checks; the copy comes first.
  assert.match(run([]).stderr, /Warm start: copied/);
  assert.ok(existsSync(join(fresh, "target/debug/build")));
});
