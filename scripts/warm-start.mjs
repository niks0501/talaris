import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat, statfs, utimes } from "node:fs/promises";
import { join } from "node:path";
import { acquire } from "./affected.mjs";
import { deadCodePackage } from "./rust-dead-code.mjs";

const guardDir = "scripts/rust-test-guard";
const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];
const spare = 2 * 1024 ** 3;
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const gitDir = cwd => git(cwd, "rev-parse", "--absolute-git-dir").trim();

const workspaces = [
  // WHY: The root folder goes last: while it is missing, the next run tries again.
  { folder: `${guardDir}/target`, dir: guardDir },
  { folder: "target", dir: "." },
];

function buildInputs(root, dir) {
  const read = file => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
  const tables = read(join(dir, "Cargo.toml")).split(/^(?=[ \t]*\[)/m);
  const profiles = [
    ...tables.filter(table => /^\s*\[\s*["']?profile\b/.test(table)),
    ...tables.flatMap(table => table.match(/^[ \t]*profile\s*\..*$/gm) ?? []),
  ].map(text => text.trim()).sort();
  return JSON.stringify([read(join(dir, "Cargo.lock")), read("rust-toolchain.toml"), profiles]);
}

function compatible(root, source, dir) {
  return ["rust-toolchain.toml", join(dir, "Cargo.toml"), join(dir, "Cargo.lock")]
    .every(file => existsSync(join(source, file))) && buildInputs(source, dir) === buildInputs(root, dir);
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
  return git(root, "worktree", "list", "--porcelain", "-z").split("\0")
    .filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length))
    .filter(path => existsSync(join(path, ".git")) && existsSync(join(path, "target")) && compatible(root, path, "."))
    .sort((a, b) => lastBuilt(b) - lastBuilt(a));
}

function localPackages(root, dir) {
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--no-deps", "--offline", "--format-version", "1",
    "--manifest-path", join(root, dir, "Cargo.toml")], { cwd: root, encoding: "utf8", stdio: "pipe" }));
  // WHY: The dead-code check builds its own package into the root target.
  return new Set([...metadata.packages.map(pkg => pkg.name), deadCodePackage]);
}

// WHY: Only what checks compile is taken: release programs and packages would stay stale and run
// as this checkout's own. This repository's crates stay behind because Cargo judges them fresh by
// file times, which cannot tell another checkout's code from this one's.
async function inventory(folder, local) {
  const files = [];
  let skipped = 0;
  async function walk(below) {
    for (const entry of await readdir(join(folder, below), { withFileTypes: true })) {
      const path = below ? `${below}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (below === "debug/build" && local.has(entry.name)) skipped++;
        else if (path === "debug" || path === "debug/build" || path.startsWith("debug/build/")) await walk(path);
      } else if (entry.isFile() && (path.startsWith("debug/build/") || path === ".rustc_info.json" || path === "CACHEDIR.TAG")) {
        const { size, atime, mtime } = await stat(join(folder, path));
        files.push({ path, size, atime, mtime });
      }
    }
  }
  await walk("");
  // WHY: A Cargo that files its results elsewhere would get them past the exclusion above.
  if (!skipped) throw new Error(`no results of this repository's crates where expected in ${folder}`);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

const snapshot = files => JSON.stringify(files.map(({ path, size, mtime }) => [path, size, mtime.getTime()]));

// WHY: Cargo compares file times between build outputs. Windows copies keep them; others do not.
async function keepTimes(from, to, { atime, mtime }) {
  await copyFile(from, to);
  if (process.platform !== "win32") await utimes(to, atime, mtime);
}

async function copyTree(from, to, files, copy, stopped) {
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

const recordFile = root => join(gitDir(root), "talaris-warm.json");

const stagingPath = (root, folder, id) => `${join(root, folder)}.warm-${id}`;

function recordedIds(record) {
  try {
    const ids = JSON.parse(readFileSync(record, "utf8"));
    return Array.isArray(ids) ? ids.filter(id => uuid.test(id)) : [];
  } catch (error) {
    // WHY: A run killed while writing the record leaves it unreadable.
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

// WHY: A killed process cannot clean up. The record holds identifiers, never paths, so nothing but
// this checkout's own staging folders can be removed. The caller holds the check lock, so the run
// that wrote it is over.
async function removeAbandoned(root) {
  const record = recordFile(root);
  if (!existsSync(record)) return;
  for (const id of recordedIds(record)) {
    for (const { folder } of workspaces) await remove(stagingPath(root, folder, id));
  }
  await remove(record);
}

async function freeSpace(path) {
  const { bavail, bsize } = await statfs(path);
  return bavail * bsize;
}

// WHY: Throws when the source's root build cannot be copied, so that another source is tried.
async function plan(root, source, log) {
  const trees = [];
  for (const { folder, dir } of workspaces) {
    const from = join(source, folder);
    const to = join(root, folder);
    if (!existsSync(from) || existsSync(to) || !compatible(root, source, dir)) continue;
    try {
      const local = localPackages(root, dir);
      const files = await inventory(from, local);
      const id = randomUUID();
      trees.push({ from, to, local, files, id, staging: stagingPath(root, folder, id) });
    } catch (error) {
      if (dir === ".") throw error;
      log(`Warm start: left the syntax reader's build behind (${error.message}).`);
    }
  }
  return trees;
}

async function copyBuild(root, trees, { copy, publish, free, stopped }) {
  const bytes = trees.flatMap(tree => tree.files).reduce((sum, file) => sum + file.size, 0);
  const gigabytes = size => `${(size / 1024 ** 3).toFixed(1)} GB`;
  const available = await free(root);
  if (available < bytes + spare) {
    throw new Error(`low disk space: ${gigabytes(available)} free, ${gigabytes(bytes + spare)} needed`);
  }
  const created = [];
  const published = [];
  try {
    for (const { staging } of trees) {
      await mkdir(staging);
      created.push(staging);
    }
    writeFileSync(recordFile(root), JSON.stringify(trees.map(tree => tree.id)));
    for (const { from, files, staging } of trees) {
      await copyTree(from, staging, files, copy, stopped);
    }
    // WHY: The check lock does not stop a Cargo run started by hand.
    for (const { from, local, files } of trees) {
      if (snapshot(await inventory(from, local)) !== snapshot(files)) {
        throw new Error("the other build changed while it was copied");
      }
    }
    for (const { staging, to } of trees) {
      stopped();
      await publish(staging, to);
      published.push(to);
    }
    // WHY: A signal that arrived during the last rename is only delivered on a later turn.
    await new Promise(setImmediate);
    stopped();
  } catch (error) {
    for (const path of published) await remove(path);
    throw error;
  } finally {
    // WHY: The record serves a killed run; this one knows its folders even if the record is lost.
    for (const path of created) await remove(path);
    await remove(recordFile(root));
  }
  return gigabytes(bytes);
}

export async function warmStart(root, { copy = keepTimes, publish = rename, free = freeSpace, log = console.error } = {}) {
  const wanted = !existsSync(join(root, "target")) && !process.env.CARGO_TARGET_DIR;
  if (!wanted && !existsSync(recordFile(root))) return;
  const release = acquire(gitDir(root));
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
    if (!wanted) return;
    const sources = matches(root);
    let unusable;
    for (const source of sources) {
      const releaseSource = acquire(gitDir(source));
      if (!releaseSource) continue;
      try {
        let trees;
        try {
          trees = await plan(root, source, log);
        } catch (error) {
          unusable = error;
          continue;
        }
        const size = await copyBuild(root, trees, { copy, publish, free, stopped });
        log(`Warm start: copied ${size} of Rust build from ${source}.`);
      } finally {
        releaseSource();
      }
      return;
    }
    if (unusable) throw unusable;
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
