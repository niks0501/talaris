import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat, statfs, utimes } from "node:fs/promises";
import { join } from "node:path";
import { acquire } from "./affected.mjs";

const guardDir = "scripts/rust-test-guard";
const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];
const spare = 2 * 1024 ** 3;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const gitDir = cwd => git(cwd, "rev-parse", "--absolute-git-dir").trim();

function buildInputs(root) {
  const read = file => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
  const profiles = read("Cargo.toml").split(/^(?=\[)/m).filter(table => table.startsWith("[profile"))
    .map(table => table.trim()).sort();
  return JSON.stringify([read("Cargo.lock"), read("rust-toolchain.toml"), profiles]);
}

function lastBuilt(root) {
  try {
    return statSync(join(root, "target/.rustc_info.json")).mtimeMs;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

function matches(root) {
  const inputs = buildInputs(root);
  return git(root, "worktree", "list", "--porcelain", "-z").split("\0")
    .filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length))
    .filter(path => existsSync(join(path, ".git")) && existsSync(join(path, "target"))
      && ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"].every(file => existsSync(join(path, file)))
      && buildInputs(path) === inputs)
    .sort((a, b) => lastBuilt(b) - lastBuilt(a));
}

// WHY: Cargo judges this repository's crates fresh by file times. A checkout can be older than the
// other copy's build while holding different code, so every file has to look newer than the build.
const checkoutFiles = root => git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0");

async function touch(root, files) {
  const now = new Date();
  for (const file of files) {
    const path = join(root, file);
    if (file && existsSync(path) && lstatSync(path).isFile()) await utimes(path, now, now);
  }
}

async function list(folder, below = "") {
  const files = [];
  for (const entry of await readdir(join(folder, below), { withFileTypes: true })) {
    const path = below ? `${below}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "incremental" || entry.name === "dead-code-rust") continue;
      files.push(...await list(folder, path));
    } else if (entry.isFile() && entry.name !== ".cargo-lock") {
      const { size, atime, mtime } = await stat(join(folder, path));
      files.push({ path, size, atime, mtime });
    }
  }
  return files;
}

// WHY: Cargo compares file times between build outputs. Windows copies keep them; others do not.
async function keepTimes(from, to, { atime, mtime }) {
  await copyFile(from, to);
  if (process.platform !== "win32") await utimes(to, atime, mtime);
}

async function copyTree(from, to, files, copy, stopped) {
  await mkdir(to, { recursive: true });
  for (const dir of new Set(files.map(file => join(to, file.path, "..")))) await mkdir(dir, { recursive: true });
  let next = 0;
  let failure;
  async function worker() {
    while (!failure && next < files.length) {
      const file = files[next++];
      try {
        stopped();
        await copy(join(from, file.path), join(to, file.path), file);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  if (failure) throw failure;
  stopped();
}

const remove = path => rm(path, { recursive: true, force: true, maxRetries: 3 });

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

// WHY: A killed process cannot clean up, so the next run removes what it left.
async function removeAbandoned(folder) {
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder)) {
    const pid = /^target\.warm-(\d+)$/.exec(name)?.[1];
    if (pid && !alive(Number(pid))) await remove(join(folder, name));
  }
}

async function freeSpace(path) {
  const { bavail, bsize } = await statfs(path);
  return bavail * bsize;
}

async function copyBuild(root, source, { copy, free, stopped }) {
  // The root folder goes last: while it is missing, the next run tries again.
  const folders = [`${guardDir}/target`, "target"]
    .filter(folder => existsSync(join(source, folder)) && !existsSync(join(root, folder)));
  const trees = [];
  let bytes = 0;
  for (const folder of folders) {
    const files = await list(join(source, folder));
    bytes += files.reduce((sum, file) => sum + file.size, 0);
    trees.push({ folder, files });
  }
  const gigabytes = size => `${(size / 1024 ** 3).toFixed(1)} GB`;
  const available = await free(root);
  if (available < bytes + spare) {
    throw new Error(`low disk space: ${gigabytes(available)} free, ${gigabytes(bytes + spare)} needed`);
  }
  // Listed before the temporary folders exist: re-dating the copied build would pass it off as fresh.
  const checkout = checkoutFiles(root);
  const temporary = folder => `${join(root, folder)}.warm-${process.pid}`;
  try {
    for (const { folder, files } of trees) {
      await copyTree(join(source, folder), temporary(folder), files, copy, stopped);
    }
    await touch(root, checkout);
    for (const { folder } of trees) await rename(temporary(folder), join(root, folder));
  } finally {
    for (const { folder } of trees) await remove(temporary(folder));
  }
  return gigabytes(bytes);
}

// Returns once `target` holds a copy of another working copy's build, or a cold build is due.
export async function warmStart(root, { copy = keepTimes, free = freeSpace, log = console.error } = {}) {
  if (existsSync(join(root, "target")) || process.env.CARGO_TARGET_DIR) return;
  const release = acquire(gitDir(root));
  // The check that follows reports the run already holding this working copy.
  if (!release) return;
  let interrupted;
  const interrupt = signal => { interrupted = signal; };
  for (const signal of signals) process.on(signal, interrupt);
  const stopped = () => {
    if (interrupted) throw new Error(`Warm start interrupted by ${interrupted}`);
  };
  const cold = why => log(`Warm start: ${why}. Building Rust from nothing.`);
  try {
    await removeAbandoned(root);
    await removeAbandoned(join(root, guardDir));
    const sources = matches(root);
    for (const source of sources) {
      const releaseSource = acquire(gitDir(source));
      if (!releaseSource) continue;
      try {
        const size = await copyBuild(root, source, { copy, free, stopped });
        log(`Warm start: copied ${size} of Rust build from ${source}.`);
      } finally {
        releaseSource();
      }
      return;
    }
    cold(sources.length ? "every matching working copy is running a check"
      : "no other working copy has a build with the same Cargo.lock, toolchain and profiles");
  } catch (error) {
    if (interrupted) throw error;
    cold(`could not copy an earlier build (${error.message})`);
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
    release();
  }
}
