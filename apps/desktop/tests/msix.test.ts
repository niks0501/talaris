// Intent: the release package must not be made with material that is missing,
// changed or unlicensed, or with a version Windows or the Store would refuse.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error The build scripts are plain JavaScript with no declarations.
import { inventoryProblems, missingDlls, packageVersion, pinProblems } from "../../../scripts/msix/checks.mjs";
// @ts-expect-error The build scripts are plain JavaScript with no declarations.
import { allowed } from "../../../scripts/msix/licences.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const inputs = JSON.parse(readFileSync(join(repo, "scripts", "release-inputs.json"), "utf8"));

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "talaris-msix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Part of a real staged package: the speaker helper and what must travel with it.
const SPEAKER = [
  "speaker/embedding.onnx",
  "licenses/CAMPPLUS-MODEL-LICENSE.txt",
];
const embeddingNotices = inputs.components.find((c: { files: string[] }) => c.files.includes("speaker/embedding.onnx"));
const only = [{ ...embeddingNotices }];

test("a file no component lists stops the package", () => {
  assert.deepEqual(inventoryProblems([...SPEAKER, "speech/SDL2.dll"], only), [
    "speech/SDL2.dll has no listed licence",
  ]);
});

test("a shipped file without its notice stops the package", () => {
  assert.deepEqual(inventoryProblems(["speaker/embedding.onnx"], only), [
    "licenses/CAMPPLUS-MODEL-LICENSE.txt is missing, needed by speaker/embedding.onnx",
  ]);
});

test("a required file that is absent stops the package", () => {
  assert.deepEqual(inventoryProblems([], only), ["speaker/embedding.onnx is missing"]);
});

test("a shipped file whose bytes differ from the pin stops the package", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "licenses"));
  const file = join(dir, "licenses", "VC-RUNTIME-NOTICE.txt");
  copyFileSync(join(repo, "apps", "desktop", "src-tauri", "licenses", "VC-RUNTIME-NOTICE.txt"), file);
  const pin = createHash("sha256").update(readFileSync(file)).digest("hex");
  const pinned = { models: [], embedding: { sha256: "" }, notices: [{ file: "VC-RUNTIME-NOTICE.txt", sha256: pin }] };
  const shipped = ["licenses/VC-RUNTIME-NOTICE.txt"];

  assert.deepEqual(pinProblems(dir, shipped, pinned), []);
  writeFileSync(file, "changed", { flag: "a" });
  assert.deepEqual(pinProblems(dir, shipped, pinned), [
    "licenses/VC-RUNTIME-NOTICE.txt does not match its pinned SHA-256",
  ]);
});

test("a program whose Visual C++ runtime is not beside it stops the package", { skip: process.platform !== "win32" }, (t) => {
  const dir = scratch(t);
  // Windows' own copy of the C++ runtime, which itself needs the C runtime.
  const system = join(process.env.SystemRoot!, "System32");
  copyFileSync(join(system, "msvcp140.dll"), join(dir, "msvcp140.dll"));

  const alone = missingDlls(dir, ["msvcp140.dll"]);
  assert.ok(alone.includes("msvcp140.dll needs vcruntime140.dll, which is not beside it"), alone.join("\n"));

  copyFileSync(join(system, "vcruntime140.dll"), join(dir, "vcruntime140.dll"));
  copyFileSync(join(system, "vcruntime140_1.dll"), join(dir, "vcruntime140_1.dll"));
  assert.deepEqual(missingDlls(dir, ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]), []);
});

/** A copy of the three files that carry the release version. */
function versioned(t: TestContext, change: (file: string, text: string) => string): string {
  const root = scratch(t);
  for (const file of ["src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "package.json"]) {
    const path = join(root, "apps", "desktop", file);
    mkdirSync(dirname(path), { recursive: true });
    const text = readFileSync(join(repo, "apps", "desktop", file), "utf8");
    writeFileSync(path, change(file, text));
  }
  return root;
}
const setVersion = (version: string) => (_: string, text: string) =>
  text.replace(/^(\s*"?version"?\s*[:=]\s*)"[^"]+"/m, `$1"${version}"`);

test("the package takes the release version with a zero fourth part", (t) => {
  assert.equal(packageVersion(versioned(t, setVersion("2.3.4"))), "2.3.4.0");
});

test("versions that differ stop the package", (t) => {
  const root = versioned(t, (file, text) => setVersion(file === "package.json" ? "2.3.5" : "2.3.4")(file, text));
  assert.throws(() => packageVersion(root), /Versions differ.*package\.json 2\.3\.5/);
});

test("a version the Store refuses stops the package", (t) => {
  assert.throws(() => packageVersion(versioned(t, setVersion("0.9.0"))), /cannot be a Store version/);
});

test("only licences Talaris can ship under are accepted", () => {
  assert.equal(allowed("MIT OR Apache-2.0"), true);
  assert.equal(allowed("(MIT OR GPL-3.0-only) AND Unicode-3.0"), true);
  assert.equal(allowed("GPL-3.0-only"), false);
  assert.equal(allowed("MIT AND GPL-3.0-only"), false);
  assert.equal(allowed(undefined), false);
});

test("a damaged program stops the package by name", { skip: process.platform !== "win32" }, (t) => {
  const dir = scratch(t);
  // A download that was cut off after its first bytes.
  const whole = readFileSync(join(process.env.SystemRoot!, "System32", "vcruntime140.dll"));
  writeFileSync(join(dir, "vcruntime140.dll"), whole.subarray(0, 512));
  assert.deepEqual(missingDlls(dir, ["vcruntime140.dll"]), [
    "vcruntime140.dll is not a whole Windows program or library",
  ]);
});
