// Intent: the user asked that a check killed while copying an earlier build leave no lock to be
// removed by hand.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { exclusive } from "./affected.mjs";
import { warmStart } from "./warm-start.mjs";

delete process.env.CARGO_TARGET_DIR;
const root = resolve(import.meta.dirname, "..");
const dependency = "target/debug/build/serde/0123456789abcdef/out/libserde.rlib";

function write(cwd, path, text = path) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

test("a run killed while copying leaves no lock to remove by hand", async t => {
  const base = mkdtempSync(join(tmpdir(), "Talaris lock "));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "built");
  const fresh = join(base, "new");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  write(main, "Cargo.toml", '[package]\nname = "sample"\nversion = "0.0.0"\nedition = "2021"\n');
  write(main, "Cargo.lock", "# sample\n");
  write(main, "src/lib.rs", "");
  write(main, ".gitignore", "target/\n");
  copyFileSync(join(root, "rust-toolchain.toml"), join(main, "rust-toolchain.toml"));
  git(main, "init", "-q", "-b", "main");
  git(main, "add", ".");
  git(main, "commit", "-qm", "seed");
  git(main, "worktree", "add", "-q", "--detach", fresh);
  write(main, dependency);
  write(main, "target/debug/build/sample/0123456789abcdef/fingerprint/lib-sample");
  const locks = [main, fresh].map(cwd => join(git(cwd, "rev-parse", "--absolute-git-dir"), "talaris-check.lock"));
  const free = async () => 2 ** 40;
  const script = `import { warmStart } from ${JSON.stringify(String(pathToFileURL(join(root, "scripts/warm-start.mjs"))))};
await warmStart(process.argv[1], { free: async () => 2 ** 40, copy: () => process.kill(process.pid, "SIGKILL") });`;
  const kill = () => {
    spawnSync(process.execPath, ["--input-type=module", "-e", script, fresh]);
    for (const lock of locks) assert.ok(existsSync(lock), lock);
  };
  const log = () => {};

  kill();
  // WHY: The source's own next check frees it, and the new copy's next run frees itself.
  exclusive(dirname(locks[0]), () => {});
  await warmStart(fresh, { log, free });
  assert.ok(existsSync(join(fresh, dependency)));
  rmSync(join(fresh, "target"), { recursive: true });

  kill();
  // WHY: The new copy's next run also frees the source it was reading.
  await warmStart(fresh, { log, free });
  assert.ok(existsSync(join(fresh, dependency)));
  for (const lock of locks) assert.ok(!existsSync(lock), lock);

  // WHY: A killed check may have left programs running, so its lock still needs a person.
  writeFileSync(locks[0], String(spawnSync(process.execPath, ["-e", ""]).pid));
  assert.throws(() => exclusive(dirname(locks[0]), () => {}), /already running/);
});
