// Intent: the user asked that a new working copy start from an earlier Rust build, never from a
// torn, shared or mismatched one, and that CI and edit hooks never copy.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { warmStart } from "./warm-start.mjs";

delete process.env.CARGO_TARGET_DIR;
const root = resolve(import.meta.dirname, "..");
const manifests = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", ".gitignore", "crates/core/Cargo.toml",
  "apps/desktop/src-tauri/Cargo.toml", "scripts/rust-test-guard/Cargo.toml", "scripts/rust-test-guard/Cargo.lock"];
const guard = "scripts/rust-test-guard/target";
// WHY: As Cargo 1.101 lays a build out.
const kept = [
  "target/.rustc_info.json",
  "target/debug/build/serde/0123456789abcdef/fingerprint/lib-serde",
  "target/debug/build/serde/0123456789abcdef/out/libserde-0123456789abcdef.rlib",
  `${guard}/debug/build/syn/0123456789abcdef/fingerprint/lib-syn`,
];
const local = "target/debug/build/talaris-core/0123456789abcdef/fingerprint/lib-talaris_core";
const left = [
  local,
  "target/debug/.cargo-lock",
  "target/debug/talaris-desktop.exe",
  "target/debug/incremental/talaris_core-1a2b/s-h1/dep-graph.bin",
  "target/release/talaris-desktop.exe",
  "target/msix/Talaris.msix",
  "target/dead-code-rust/Cargo.toml",
  "target/debug/build/talaris-dead-code/0123456789abcdef/fingerprint/lib-talaris_dead_code",
  "target/debug/build/talaris-desktop/fedcba9876543210/out/talaris-desktop.exe",
  `${guard}/debug/build/rust-test-guard/0123456789abcdef/fingerprint/bin-rust-test-guard`,
];
const built = new Date("2026-03-01T00:00:00Z");
const roomy = async () => 2 ** 40;

function write(cwd, path, text = path) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

function copies(t) {
  const base = mkdtempSync(join(tmpdir(), "Talaris warm "));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "built");
  const fresh = join(base, "new");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  for (const path of [...manifests, "scripts/check.mjs", "scripts/affected.mjs", "scripts/warm-start.mjs", "scripts/rust-dead-code.mjs",
    "scripts/stale-branch.mjs"]) {
    mkdirSync(dirname(join(main, path)), { recursive: true });
    copyFileSync(join(root, path), join(main, path));
  }
  write(main, "crates/core/src/lib.rs", "");
  write(main, "apps/desktop/src-tauri/src/main.rs", "fn main() {}\n");
  write(main, "scripts/rust-test-guard/src/main.rs", "fn main() {}\n");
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
    for (const dir of [fresh, join(fresh, "scripts/rust-test-guard")]) {
      assert.deepEqual(readdirSync(dir).filter(name => name.startsWith("target")), [], dir);
    }
  };
  return { main, fresh, git, lock, notes, log, untouched };
}

test("a new working copy gets compiled dependencies, not release programs or this repository's crates", async t => {
  const { main, fresh, lock, notes, log } = copies(t);
  let held = 0;
  const copy = async (from, to) => {
    assert.equal(readFileSync(lock, "utf8"), String(process.pid));
    held++;
    cpSync(from, to, { preserveTimestamps: true });
  };
  await warmStart(fresh, { copy, log, free: roomy });
  assert.equal(held, kept.length);
  for (const path of kept) assert.equal(readFileSync(join(fresh, path), "utf8"), path);
  for (const path of left) assert.ok(!existsSync(join(fresh, path)), path);
  assert.ok(!existsSync(lock));
  assert.match(notes.join(), /copied .* of Rust build from .*built/);
  write(fresh, "target/debug/own.rlib");
  assert.ok(!existsSync(join(main, "target/debug/own.rlib")));
});

test("copied files keep their times, and a local result dated in the future still stays behind", async t => {
  const { main, fresh, log } = copies(t);
  const future = new Date("2099-01-01T00:00:00Z");
  utimesSync(join(main, local), future, future);
  await warmStart(fresh, { log, free: roomy });
  assert.equal(statSync(join(fresh, kept[2])).mtime.getTime(), built.getTime());
  assert.ok(!existsSync(join(fresh, local)));
});

test("another lock file, toolchain or profile is no match", async t => {
  for (const [path, change] of [
    ["Cargo.lock", text => `${text}\n# other\n`],
    ["rust-toolchain.toml", text => `${text}\n# other\n`],
    ["Cargo.toml", text => `${text}\n  [profile.dev]\n  opt-level = 1\n`],
    ["Cargo.toml", text => `profile.dev.opt-level = 1\n${text}`],
  ]) {
    const { fresh, notes, log, untouched } = copies(t);
    write(fresh, path, change(readFileSync(join(fresh, path), "utf8")));
    await warmStart(fresh, { log, free: roomy });
    untouched();
    assert.match(notes.join(), /no other working copy .* Building Rust from nothing/, path);
  }
});

test("a syntax reader with another lock file or profile is compiled from nothing", async t => {
  for (const [path, added] of [["scripts/rust-test-guard/Cargo.lock", "\n# other\n"],
    ["scripts/rust-test-guard/Cargo.toml", "\n[profile.dev]\nopt-level = 1\n"]]) {
    const { fresh, log } = copies(t);
    write(fresh, path, readFileSync(join(fresh, path), "utf8") + added);
    await warmStart(fresh, { log, free: roomy });
    assert.ok(existsSync(join(fresh, "target")), path);
    assert.ok(!existsSync(join(fresh, guard)), path);
  }
});

test("a working copy that is running a check is not read and keeps its lock", async t => {
  const { fresh, lock, notes, log, untouched } = copies(t);
  writeFileSync(lock, "4321");
  await warmStart(fresh, { log, free: roomy });
  untouched();
  assert.equal(readFileSync(lock, "utf8"), "4321");
  assert.match(notes.join(), /running a check\. Building Rust from nothing/);
});

test("a source build replaced during the copy is not published", async t => {
  const { main, fresh, notes, log, untouched } = copies(t);
  const copy = async (from, to) => {
    cpSync(from, to);
    if (from.endsWith(".rlib")) write(main, kept[2], "rebuilt by hand");
  };
  await warmStart(fresh, { copy, log, free: roomy });
  untouched();
  assert.match(notes.at(-1), /changed while it was copied.*Building Rust from nothing/);
});

test("a build filed where this check does not look for local crates is not copied", async t => {
  const { main, fresh, notes, log, untouched } = copies(t);
  for (const name of ["talaris-core", "talaris-desktop", "talaris-dead-code"]) {
    rmSync(join(main, "target/debug/build", name), { recursive: true });
  }
  await warmStart(fresh, { log, free: roomy });
  untouched();
  assert.match(notes.at(-1), /where expected.*Building Rust from nothing/);
});

test("an interrupted copy stops the run and leaves no folder or lock", async t => {
  const { fresh, lock, log, untouched } = copies(t);
  const listeners = process.listenerCount("SIGINT");
  const copy = async (from, to) => {
    cpSync(from, to);
    process.emit("SIGINT", "SIGINT");
  };
  await assert.rejects(warmStart(fresh, { copy, log, free: roomy }), /interrupted by SIGINT/);
  untouched();
  assert.ok(!existsSync(lock));
  assert.equal(process.listenerCount("SIGINT"), listeners);
});

test("an interrupt or failure while publishing leaves neither folder nor lock", async t => {
  const { fresh, lock, notes, log, untouched } = copies(t);
  const interrupted = async (from, to) => {
    renameSync(from, to);
    if (to === join(fresh, "target")) process.emit("SIGINT", "SIGINT");
  };
  await assert.rejects(warmStart(fresh, { publish: interrupted, log, free: roomy }), /interrupted by SIGINT/);
  untouched();
  assert.ok(!existsSync(lock));
  const failing = async (from, to) => {
    if (to === join(fresh, "target")) throw new Error("EPERM: operation not permitted, rename");
    renameSync(from, to);
  };
  await warmStart(fresh, { publish: failing, log, free: roomy });
  untouched();
  assert.ok(!existsSync(lock));
  assert.match(notes.at(-1), /EPERM.*Building Rust from nothing/);
});

test("a failed copy or a full disk falls back to a cold build and says so", async t => {
  const { fresh, lock, notes, log, untouched } = copies(t);
  const copy = async (from, to) => {
    if (from.endsWith(".rlib")) throw new Error("EIO: i/o error, copyfile");
    cpSync(from, to);
  };
  await warmStart(fresh, { copy, log, free: roomy });
  untouched();
  assert.match(notes.at(-1), /EIO: i\/o error.*Building Rust from nothing/);
  await warmStart(fresh, { free: async () => 1024 ** 3, log });
  untouched();
  assert.match(notes.at(-1), /low disk space: 1\.0 GB free.*Building Rust from nothing/);
  assert.ok(!existsSync(lock));
});

test("a newer build that cannot be copied is passed over for a usable one", async t => {
  const { main, fresh, git, notes, log } = copies(t);
  const other = join(dirname(main), "release-only");
  git(main, "worktree", "add", "-q", "--detach", other);
  write(other, "target/.rustc_info.json");
  write(other, "target/release/talaris-desktop.exe");
  await warmStart(fresh, { log, free: roomy });
  assert.match(notes.at(-1), /copied .* of Rust build from .*built/);
});

test("an unusable syntax reader build is left behind and the rest is copied", async t => {
  const { main, fresh, notes, log } = copies(t);
  rmSync(join(main, guard, "debug/build/rust-test-guard"), { recursive: true });
  await warmStart(fresh, { log, free: roomy });
  assert.ok(existsSync(join(fresh, kept[2])));
  assert.ok(!existsSync(join(fresh, guard)));
  assert.match(notes.join(), /left the syntax reader's build behind/);
});

test("a failed copy leaves no folder even when its record is lost", async t => {
  for (const lose of [path => writeFileSync(path, "["), path => rmSync(path)]) {
    const { fresh, git, log, untouched } = copies(t);
    const record = join(git(fresh, "rev-parse", "--absolute-git-dir"), "talaris-warm.json");
    const copy = async (from, to) => {
      if (from.endsWith(".rlib")) {
        lose(record);
        throw new Error("ENOSPC: no space left on device, write");
      }
      cpSync(from, to);
    };
    await warmStart(fresh, { copy, log, free: roomy });
    untouched();
    assert.ok(!existsSync(record));
  }
});

test("the next run removes what a killed copy recorded, and nothing else", async t => {
  const { main, fresh, git, log } = copies(t);
  const id = "6f9619ff-8b86-4d01-b42d-00c04fc964ff";
  const staging = [join(fresh, `target.warm-${id}`), join(fresh, `${guard}.warm-${id}`)];
  for (const path of staging) write(path, "debug/half");
  const record = join(git(fresh, "rev-parse", "--absolute-git-dir"), "talaris-warm.json");
  writeFileSync(record, JSON.stringify([id, join(main, "crates"), "../built/crates"]));
  write(fresh, "target.warm-4321");
  await warmStart(fresh, { log, free: roomy });
  for (const path of staging) assert.ok(!existsSync(path), path);
  assert.ok(!existsSync(record));
  assert.ok(existsSync(join(main, "crates/core/src/lib.rs")));
  assert.equal(readFileSync(join(fresh, "target.warm-4321"), "utf8"), "target.warm-4321");
  assert.ok(existsSync(join(fresh, "target")));
});

const check = (cwd, args = [], env = {}) => spawnSync(process.execPath, ["scripts/check.mjs", ...args], {
  cwd, input: JSON.stringify({ cwd, tool_name: "Edit" }), encoding: "utf8",
  env: { ...process.env, CI: "", GITHUB_ACTIONS: "", CHECK_BASE: "", ALLOW_TEST_EDITS: "", ...env },
});

test("a branch behind main's check scripts is rejected before anything is copied", t => {
  const { main, fresh, git, untouched } = copies(t);
  write(main, "scripts/newer.mjs", "export {};\n");
  git(main, "add", "scripts/newer.mjs");
  git(main, "commit", "-qm", "newer check script");
  for (const args of [[], ["--full"]]) {
    const { status, stderr } = check(fresh, args);
    assert.equal(status, 2);
    assert.match(stderr, /lacks check script changes/);
    assert.doesNotMatch(stderr, /Warm start/);
    untouched();
  }
});

test("a test edited while the build is copied is still protected", t => {
  const { main, fresh, git } = copies(t);
  const guarded = "scripts/sample.test.mjs";
  write(main, guarded, "export const expected = 1;\n");
  git(main, "add", guarded);
  git(main, "commit", "-qm", "an existing test");
  git(fresh, "checkout", "-q", "--detach", "main");
  write(fresh, "scripts/warm-start.mjs", `import { writeFileSync } from "node:fs";
export async function warmStart() {
  writeFileSync("${guarded}", "export const expected = 2;");
}
`);
  for (const args of [[], ["--full"]]) {
    git(fresh, "checkout", "-q", "--", guarded);
    const { status, stderr } = check(fresh, args);
    assert.equal(status, 2);
    assert.match(stderr, /sample\.test\.mjs: existing test changed/);
  }
});

test("only a local check copies: CI, edit hooks and previews do not", t => {
  const { fresh } = copies(t);
  for (const [args, env] of [[[], { CI: "true" }], [[], { GITHUB_ACTIONS: "true" }], [["--hook", "claude"]], [["--plan"]]]) {
    check(fresh, args, env);
    assert.ok(!existsSync(join(fresh, "target")), `${args} ${JSON.stringify(env)}`);
  }
  // WHY: The small checkout fails its later checks; the copy comes first. A nearly full disk refuses it.
  const { stderr } = check(fresh);
  assert.match(stderr, /Warm start: (copied|could not copy an earlier build \(low disk space)/);
  assert.equal(existsSync(join(fresh, "target/debug/build")), stderr.includes("Warm start: copied"));
});
