// WHY: Rust code no program reaches. rustc's dead_code lint trusts every `pub` item of a library,
// so this compiles a copy of the desktop app and of the CLI example with talaris-core as a private
// module of each.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const desktop = "apps/desktop/src-tauri";
const core = "crates/core";
const example = `${core}/examples/talaris-cli.rs`;
export const deadCodePackage = "talaris-dead-code";
const coreCopy = `${desktop}/src/talaris_core`;

export const exceptions = [];

function cargo(cwd, args) {
  const result = spawnSync("cargo", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  if (result.error) throw result.error;
  return result;
}

const list = directory => readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1).replaceAll("\\", "/"));

function manifest(cwd) {
  const metadata = cargo(cwd, ["metadata", "--no-deps", "--offline", "--locked", "--format-version", "1"]);
  if (metadata.status !== 0) throw new Error(metadata.stderr);
  const packages = JSON.parse(metadata.stdout).packages;
  const app = packages.find(pkg => pkg.name === "talaris-desktop");
  const tables = new Map();
  for (const pkg of packages) {
    for (const dependency of pkg.dependencies) {
      if (dependency.kind === "dev" || dependency.name === "talaris-core") continue;
      const prefix = dependency.target ? `target.'${dependency.target}'.` : "";
      const table = `${prefix}${dependency.kind === "build" ? "build-" : ""}dependencies`;
      if (!tables.has(table)) tables.set(table, new Map());
      const merged = tables.get(table).get(dependency.name)
        ?? { version: dependency.req, "default-features": false, features: new Set() };
      merged["default-features"] ||= dependency.uses_default_features;
      for (const feature of dependency.features) merged.features.add(feature);
      tables.get(table).set(dependency.name, merged);
    }
  }
  const lines = ["[workspace]", 'resolver = "3"', "", "[package]", `name = "${deadCodePackage}"`, `version = "${app.version}"`,
    `edition = "${app.edition}"`];
  for (const [table, dependencies] of tables) {
    lines.push("", `[${table}]`);
    for (const [dependency, spec] of dependencies) {
      lines.push(`${dependency} = { version = "${spec.version}", default-features = ${spec["default-features"]}, `
        + `features = ${JSON.stringify([...spec.features])} }`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function write(file, content) {
  const data = Buffer.from(content);
  if (existsSync(file) && readFileSync(file).equals(data)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function generate(cwd, copy) {
  const wanted = new Map();
  const add = (to, content) => wanted.set(to, content);
  const tree = (from, to, rewrite) => {
    for (const file of list(join(cwd, from))) {
      const data = readFileSync(join(cwd, from, file));
      add(`${to}/${file}`, rewrite && file.endsWith(".rs") ? rewrite(data.toString("utf8"), file) : data);
    }
  };
  tree(`${desktop}/src`, `${desktop}/src`, (source, file) =>
    source.replace(/\btalaris_core::/g, "crate::talaris_core::") + (file === "main.rs" ? "\nmod talaris_core;\n" : ""));
  tree(`${desktop}/icons`, `${desktop}/icons`);
  tree(`${desktop}/capabilities`, `${desktop}/capabilities`);
  for (const file of ["build.rs", "tauri.conf.json"]) add(`${desktop}/${file}`, readFileSync(join(cwd, desktop, file)));
  const inside = source => source.replace(/\bcrate::/g, "crate::talaris_core::");
  // WHY: An exported macro would sit at the copy's crate root, but callers name it through
  // talaris_core, so the copy imports it there instead.
  const macros = [];
  const local = (source, file) => source.replace(/#\[macro_export\](\s*macro_rules!\s*(\w+)[\s\S]*)$/, (_, rest, name) => {
    macros.push(`pub(crate) use self::${file.replace(/\.rs$/, "").replaceAll("/", "::")}::${name};\n`);
    return `${rest}\npub(crate) use ${name};\n`;
  });
  const coreFiles = list(join(cwd, core, "src"))
    .map(file => [file, local(inside(readFileSync(join(cwd, core, "src", file), "utf8")), file)]);
  for (const [file, source] of coreFiles) {
    if (file === "lib.rs") add(`${coreCopy}/mod.rs`, source + macros.join(""));
    else add(`${coreCopy}/${file}`, source);
  }
  tree(`${core}/assets`, `${desktop}/src/assets`);
  add(`${desktop}/examples/talaris-cli.rs`,
    `${readFileSync(join(cwd, example), "utf8")}\n#[path = "../src/talaris_core/mod.rs"]\nmod talaris_core;\n`);
  add(`${desktop}/Cargo.toml`, manifest(cwd));

  for (const folder of [`${desktop}/src`, `${desktop}/examples`]) {
    if (!existsSync(join(copy, folder))) continue;
    for (const file of list(join(copy, folder))) {
      if (!wanted.has(`${folder}/${file}`)) rmSync(join(copy, folder, file));
    }
  }
  for (const [file, content] of wanted) write(join(copy, file), content);
  // WHY: Cargo drops what the copy does not use from the real lock and keeps every version.
  if (!existsSync(join(copy, desktop, "Cargo.lock"))
    || readFileSync(join(cwd, "Cargo.lock")).compare(readFileSync(join(copy, "Cargo.lock.from"))) !== 0) {
    write(join(copy, "Cargo.lock.from"), readFileSync(join(cwd, "Cargo.lock")));
    write(join(copy, desktop, "Cargo.lock"), readFileSync(join(cwd, "Cargo.lock")));
  }
}

const real = file => file.startsWith(`${coreCopy}/`)
  ? `${core}/src/${file.slice(coreCopy.length + 1).replace(/^mod\.rs$/, "lib.rs")}` : file;

// WHY: `messages` are Cargo's JSON lines. A core item is dead when neither program uses it; a
// desktop item when the app does not. Only core needs unused_imports: a re-export there looks
// public to Clippy.
export function findings(messages) {
  const programs = { bin: new Map(), example: new Map() };
  for (const line of messages.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    const { reason, target, message } = JSON.parse(line);
    if (reason !== "compiler-message" || !["dead_code", "unused_imports"].includes(message.code?.code)) continue;
    for (const span of message.spans.filter(span => span.is_primary)) {
      const path = span.file_name.replaceAll("\\", "/");
      const file = real(`${desktop}/${path.replace(/^.*?(?=(?:src|examples)\/)/, "").replace(/^examples\/\.\.\//, "")}`);
      if (message.code.code === "unused_imports" && !file.startsWith(`${core}/`)) continue;
      const item = span.text[0].text.slice(span.text[0].highlight_start - 1, span.text[0].highlight_end - 1);
      programs[target.kind.includes("example") ? "example" : "bin"].set(`${file}:${span.line_start}:${item}`, `${file}:${item}`);
    }
  }
  const dead = [...programs.bin].filter(([at, id]) => !id.startsWith(`${core}/`) || programs.example.has(at));
  return [...new Set(dead.map(([, id]) => id))].sort();
}

export function judge(found, allowed = exceptions) {
  const listed = new Set(allowed.map(entry => entry.id));
  return [
    ...found.filter(id => !listed.has(id)).map(id => `Unused Rust ${id}. Remove it.`),
    ...allowed.filter(entry => !found.includes(entry.id))
      .map(entry => `Stale exception ${entry.id}. Remove it from scripts/rust-dead-code.mjs.`),
    ...allowed.filter(entry => !entry.reason?.trim()).map(entry => `Exception ${entry.id} needs a reason.`),
  ];
}

export function rustDeadCode(cwd = root) {
  const target = resolve(cwd, process.env.CARGO_TARGET_DIR || "target");
  const copy = join(target, "dead-code-rust");
  generate(cwd, copy);
  const result = cargo(cwd, ["check", "--offline", "--manifest-path", join(copy, desktop, "Cargo.toml"),
    "--target-dir", target, "--bins", "--examples", "--message-format=json"]);
  if (result.status !== 0) {
    const rendered = result.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(JSON.parse)
      .filter(entry => entry.message?.level === "error").map(entry => entry.message.rendered);
    throw new Error(`The dead-code copy under ${copy} did not compile:\n${rendered.join("")}${result.stderr}`);
  }
  return judge(findings(result.stdout));
}

if (import.meta.main) {
  if (process.platform !== "win32") {
    console.log("Skipping the Windows-only Rust dead-code check.");
  } else {
    const errors = rustDeadCode();
    if (errors.length) {
      console.error(errors.join("\n"));
      process.exitCode = 2;
    }
  }
}
