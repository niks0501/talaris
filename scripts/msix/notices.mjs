// Writes the notices for every Rust crate and npm package built into the app,
// and says where to get the source of the ones whose licence asks for that.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowed } from "./licences.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

// Published without a licence file; each gets the standard text of its licence.
// A new name here means someone checked that crate's repository.
const NO_FILE = {
  "alloc-stdlib": "BSD-3-Clause",
  dasp_sample: "MIT",
  "docx-rs": "MIT",
  selectors: "MPL-2.0",
  "webview2-com": "MIT",
  "webview2-com-macros": "MIT",
  "webview2-com-sys": "MIT",
};

const licenceFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => /^(licen[cs]e|copying|notice|unlicense)/i.test(f) && statSync(join(dir, f)).isFile())
    .sort();

function crates() {
  const meta = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", "--locked", "--format-version", "1", "--filter-platform", "x86_64-pc-windows-msvc"],
      { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    ),
  );
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const app = meta.packages.find((p) => p.name === "talaris-desktop").id;
  const seen = new Set([app]);
  const queue = [app];
  while (queue.length) {
    for (const dep of nodes.get(queue.pop()).deps) {
      // Development and build dependencies are not part of the shipped program.
      if (dep.dep_kinds.every((k) => k.kind) || seen.has(dep.pkg)) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  return [...seen]
    .map((id) => packages.get(id))
    .filter((p) => p.source)
    .map((p) => ({
      name: p.name,
      version: p.version,
      license: p.license,
      authors: p.authors,
      dir: dirname(p.manifest_path),
      source: `https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate`,
    }));
}

function npmPackages() {
  const app = join(root, "apps", "desktop");
  const lock = JSON.parse(readFileSync(join(app, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages)
    .filter(([path, entry]) => path && !entry.dev)
    .map(([path, entry]) => ({
      name: path.replace(/^.*node_modules\//, ""),
      version: entry.version,
      license: entry.license,
      authors: [],
      dir: join(app, path),
      source: entry.resolved,
    }));
}

function texts(dependency) {
  const files = existsSync(dependency.dir) ? licenceFiles(dependency.dir) : [];
  if (files.length) return files.map((f) => readFileSync(join(dependency.dir, f), "utf8").trim());
  const standard = NO_FILE[dependency.name];
  if (!standard) {
    throw new Error(`${dependency.name} ${dependency.version} ships no licence file and is not listed in notices.mjs.`);
  }
  const owners = dependency.authors.length ? dependency.authors.join(", ") : `the ${dependency.name} authors`;
  return [`Copyright: ${owners}`, readFileSync(join(here, "license-texts", `${standard}.txt`), "utf8").trim()];
}

const dependencies = [...crates(), ...npmPackages()].sort((a, b) => a.name.localeCompare(b.name));
const refused = dependencies.filter((d) => !allowed(d.license));
if (refused.length) {
  throw new Error(`Not cleared to ship: ${refused.map((d) => `${d.name} ${d.version} (${d.license})`).join(", ")}`);
}

const eigen = "https://gitlab.com/libeigen/eigen/-/archive/5.0.1/eigen-5.0.1.tar.gz";
const covered = dependencies.filter((d) => /MPL-2\.0/.test(d.license));
const lines = [
  "Third-party software in Talaris",
  "",
  "Source code of the parts under the Mozilla Public License 2.0",
  "",
  "These parts are used unmodified. The source of the exact version built into",
  "Talaris can be downloaded, free, from the address beside it (section 3.2 of the",
  "licence, https://www.mozilla.org/MPL/2.0/).",
  "",
  ...covered.map((d) => `  ${d.name} ${d.version}  ${d.source}`),
  `  Eigen 5.0.1, inside the speaker program  ${eigen}`,
  "",
  ...dependencies.flatMap((d) => ["=".repeat(72), `${d.name} ${d.version} (${d.license})`, "", ...texts(d), ""]),
];
writeFileSync(process.argv[2], lines.join("\n"));
console.log(`Notices for ${dependencies.length} packages, ${covered.length} with source addresses.`);
