// Writes the notices for every Rust crate and npm package built into the app,
// and says where to get the source of the ones whose licence asks for that.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowed } from "./licences.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

// Versions published without a licence text. Each gets the standard text of the
// licence named, under the copyright line its repository carries. A new version is
// refused until someone has checked its repository again.
const NO_FILE = {
  "alloc-stdlib@0.3.0": ["BSD-3-Clause", "BSD-3-Clause", "Copyright (c) 2016 Dropbox, Inc. All rights reserved."],
  "dasp_sample@0.11.0": ["MIT OR Apache-2.0", "MIT", "Copyright (c) 2016 RustAudio Developers"],
  "docx-rs@0.4.22": ["MIT", "MIT", "Copyright (c) 2020 bokuweb"],
  "selectors@0.38.0": ["MPL-2.0", "MPL-2.0", "Copyright: The Servo Project Developers"],
  "webview2-com@0.39.1": ["MIT", "MIT", "Copyright (c) 2021 Bill Avery"],
  "webview2-com-macros@0.8.1": ["MIT", "MIT", "Copyright (c) 2021 Bill Avery"],
  "webview2-com-sys@0.39.1": ["MIT", "MIT", "Copyright (c) 2021 Bill Avery"],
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
      crate: true,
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
  const read = (existsSync(dependency.dir) ? licenceFiles(dependency.dir) : []).map((file) => ({
    file,
    text: readFileSync(join(dependency.dir, file), "utf8").trim(),
  }));
  // A NOTICE file adds to a licence and does not stand for one.
  if (read.some((r) => r.text && !/^notice/i.test(r.file))) return read.map((r) => r.text);
  const known = dependency.crate && NO_FILE[`${dependency.name}@${dependency.version}`];
  if (!known || known[0] !== dependency.license) {
    throw new Error(
      `${dependency.name} ${dependency.version} (${dependency.license}) ships no licence text and is not listed in notices.mjs.`,
    );
  }
  const [, standard, copyright] = known;
  const fallback = readFileSync(join(here, "license-texts", `${standard}.txt`), "utf8").trim();
  if (!fallback) throw new Error(`license-texts/${standard}.txt is empty.`);
  return [...read.map((r) => r.text), copyright, fallback];
}

// The notices promise these addresses, so each must give the very bytes built in.
// Not fetch: it marks each request as a browser's cross-origin one, which GitLab
// refuses for an archive it has not cached.
const download = (address, signal, redirects = 5) =>
  new Promise((resolve, reject) => {
    get(address, { signal, headers: { "user-agent": "talaris-release-build" } }, (response) => {
      const { statusCode: status, headers } = response;
      if (status >= 300 && status < 400 && headers.location) {
        response.resume();
        if (!redirects) return reject(new Error("too many redirects"));
        return resolve(download(new URL(headers.location, address).href, signal, redirects - 1));
      }
      const hash = createHash("sha256");
      response.on("error", reject);
      response.on("data", (chunk) => hash.update(chunk));
      response.on("end", () => resolve({ status, sha256: hash.digest("hex") }));
    }).on("error", reject);
  });

async function checkSource({ name, version, source, sha256 }) {
  // One deadline for the whole fetch, so a source that stalls stops the build.
  const signal = AbortSignal.timeout(120_000);
  const got = await download(source, signal).catch((error) => {
    const why = signal.aborted ? "no whole answer in two minutes" : error.message;
    throw new Error(`The source of ${name} ${version} could not be fetched from ${source}: ${why}`);
  });
  if (got.status !== 200) throw new Error(`The source of ${name} ${version} is not at ${source}: ${got.status}`);
  if (got.sha256 !== sha256) throw new Error(`The source at ${source} is not the ${name} ${version} that was built.`);
}

const dependencies = [...crates(), ...npmPackages()].sort((a, b) => a.name.localeCompare(b.name));
const refused = dependencies.filter((d) => !allowed(d.license));
if (refused.length) {
  throw new Error(`Not cleared to ship: ${refused.map((d) => `${d.name} ${d.version} (${d.license})`).join(", ")}`);
}

// Cargo.lock holds the SHA-256 of each crate as it was downloaded and built.
const locked = new Map(
  readFileSync(join(root, "Cargo.lock"), "utf8")
    .split("[[package]]")
    .map((block) => /name = "(.+)"\r?\nversion = "(.+)"[\s\S]*?checksum = "(.+)"/.exec(block))
    .filter(Boolean)
    .map(([, name, version, checksum]) => [`${name}@${version}`, checksum]),
);
const covered = dependencies
  .filter((d) => /MPL-2\.0/.test(d.license))
  .map((d) => ({ name: d.name, version: d.version, source: d.source, sha256: locked.get(`${d.name}@${d.version}`) }));
const inputs = JSON.parse(readFileSync(join(root, "scripts", "release-inputs.json"), "utf8"));
const linked = inputs.coveredSource.map((s) => ({ ...s, source: s.url }));
await Promise.all([...covered, ...linked].map(checkSource));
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
  ...linked.map((d) => `  ${d.name} ${d.version}, inside ${d.inside}  ${d.source}`),
  "",
  ...dependencies.flatMap((d) => ["=".repeat(72), `${d.name} ${d.version} (${d.license})`, "", ...texts(d), ""]),
];
writeFileSync(process.argv[2], lines.join("\n"));
console.log(`Notices for ${dependencies.length} packages, ${covered.length + linked.length} source addresses checked.`);
