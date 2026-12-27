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
import { fillManifest, inventoryProblems, missingDlls, packageVersion, pinProblems, previewVersion, releaseNotes, upgradeVersion } from "../../../scripts/msix/checks.mjs";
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

/**
 * A Windows program that holds nothing but its import table, so these tests do
 * not depend on what is installed where they run. The staged package's own
 * programs are checked by every build.
 */
function program(imports: string[]): Buffer {
  const bytes = Buffer.alloc(0x600);
  const pe = 0x40;
  const optional = pe + 24;
  const section = optional + 240;
  const address = 0x1000;
  const raw = 0x400;
  bytes.writeUInt32LE(pe, 0x3c);
  bytes.write("PE", pe);
  bytes.writeUInt16LE(1, pe + 6); // sections
  bytes.writeUInt16LE(240, pe + 20); // optional header size
  bytes.writeUInt16LE(0x20b, optional); // 64-bit
  bytes.writeUInt32LE(address, optional + 112 + 8); // directory 1: imports
  bytes.writeUInt32LE(0x200, section + 8);
  bytes.writeUInt32LE(address, section + 12);
  bytes.writeUInt32LE(0x200, section + 16);
  bytes.writeUInt32LE(raw, section + 20);
  let name = (imports.length + 1) * 20;
  imports.forEach((dll, i) => {
    bytes.writeUInt32LE(address + name, raw + i * 20 + 12);
    bytes.write(dll, raw + name);
    name += dll.length + 1;
  });
  return bytes;
}

test("a program whose Visual C++ runtime is not beside it stops the package", (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, "whisper.dll"), program(["KERNEL32.dll", "VCRUNTIME140.dll"]));
  assert.deepEqual(missingDlls(dir, ["whisper.dll"]), ["whisper.dll needs vcruntime140.dll, which is not beside it"]);

  writeFileSync(join(dir, "vcruntime140.dll"), program(["api-ms-win-crt-runtime-l1-1-0.dll"]));
  assert.deepEqual(missingDlls(dir, ["whisper.dll", "vcruntime140.dll"]), []);
});

test("a damaged program stops the package by name", (t) => {
  const dir = scratch(t);
  // A download that was cut off after its first bytes.
  writeFileSync(join(dir, "whisper.dll"), program(["KERNEL32.dll"]).subarray(0, 100));
  assert.deepEqual(missingDlls(dir, ["whisper.dll"]), ["whisper.dll is not a whole Windows program or library"]);
});

test("the notice manifest covers exactly the notices prepared for the package", () => {
  const required = inputs.components.flatMap((component: { notices: string[] }) => component.notices);
  // These come from the segmentation archive, local licences and the dependency
  // report rather than individual downloads in prepare-bundled-speech.ps1.
  const prepared = [
    "PYANNOTE-SEGMENTATION-LICENSE.txt", "TALARIS-LICENSE.txt", "LUCIDE-LICENSE.txt",
    "VC-RUNTIME-NOTICE.txt", "THIRD-PARTY-NOTICES.txt",
    ...inputs.notices.map((notice: { file: string }) => notice.file),
  ];
  assert.deepEqual(prepared.sort(), [...new Set(required)].sort(),
    "Match release-inputs.json component notices to the files prepared by prepare-bundled-speech.ps1");
});

test("an asset, a notice or a backend that is not named stops the package or is missed", () => {
  const files: string[] = inputs.components.flatMap((c: { files: string[]; notices: string[] }) => [
    ...c.files,
    ...c.notices.map((n) => `licenses/${n}`),
  ]);
  const shipped = [...new Set(files)];
  assert.deepEqual(inventoryProblems(shipped, inputs.components), []);
  assert.deepEqual(inventoryProblems([...shipped, "Assets/extra.png", "licenses/extra.txt"], inputs.components), [
    "Assets/extra.png has no listed licence",
    "licenses/extra.txt has no listed licence",
  ]);
  const withoutBaseline = shipped.filter((f) => f !== "speech/ggml-cpu-x64.dll");
  assert.deepEqual(inventoryProblems(withoutBaseline, inputs.components), ["speech/ggml-cpu-x64.dll is missing"]);
});

// Intent: neither speech model ships in the package, so one that slips into the
// staged files stops it, and its licence still travels with the engine.
test("a speech model in the package stops it", () => {
  const shipped: string[] = [...new Set<string>(inputs.components.flatMap((c: { files: string[]; notices: string[] }) => [
    ...c.files,
    ...c.notices.map((n) => `licenses/${n}`),
  ]))];
  assert.ok(shipped.includes("licenses/WHISPER-MODEL-LICENSE.txt"));
  for (const model of ["speech/ggml-small.bin", "speech/ggml-large-v3-turbo-q5_0.bin"]) {
    assert.deepEqual(inventoryProblems([...shipped, model], inputs.components), [`${model} has no listed licence`]);
  }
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

// Intent: an unsigned test package never opens the interviews already on a PC.
test("the unsigned test publisher goes only with the test identity name", () => {
  const values = {
    publisher: "CN=Talaris Local Test, OID.2.25.311729368913984317654407730594956997722=1",
    publisherDisplayName: "Talaris Local Test",
    version: "1.0.0.0",
  };
  const template = readFileSync(join(repo, "scripts", "msix", "AppxManifest.xml"), "utf8");
  assert.match(fillManifest(template, { ...values, identityName: "Talaris.LocalTest" }), /Name="Talaris\.LocalTest"/);
  assert.throws(() => fillManifest(template, { ...values, identityName: "Talaris.Other" }), /only with the identity name/);
});

// Intent: a hand-numbered preview is X.Y.Z.N of the version in the source, reads
// Talaris Preview in Windows, and exists only for the unsigned test identity.
test("a preview version goes only with the unsigned test identity and publisher", () => {
  assert.equal(previewVersion("2.3.4.0", "2.3.4.7"), "2.3.4.7");
  for (const wrong of ["2.3.4.0", "2.3.5.1", "2.3.4", "2.3.4.01", "2.3.4.65536", "2.3.4.1.2", "2.3.4.x"]) {
    assert.throws(() => previewVersion("2.3.4.0", wrong), /must be 2\.3\.4\.N/, wrong);
  }
  const template = readFileSync(join(repo, "scripts", "msix", "AppxManifest.xml"), "utf8");
  const test = {
    identityName: "Talaris.LocalTest",
    publisher: "CN=Talaris Local Test, OID.2.25.311729368913984317654407730594956997722=1",
    publisherDisplayName: "Talaris Local Test",
  };
  const preview = fillManifest(template, { ...test, version: "2.3.4.7" });
  assert.match(preview, /Version="2\.3\.4\.7"/);
  assert.equal(preview.match(/DisplayName>Talaris Preview<|DisplayName="Talaris Preview"/g)?.length, 2);
  assert.doesNotMatch(fillManifest(template, { ...test, version: "2.3.4.0" }), /Talaris Preview/);
  for (const other of [
    { identityName: "Talaris.Store", publisher: "CN=Someone" },
    { identityName: "Talaris.LocalTest", publisher: "CN=Someone" },
  ]) {
    assert.throws(() => fillManifest(template, { ...test, ...other, version: "2.3.4.7" }), /preview version goes only with/);
  }
});

test("only licences Talaris can ship under are accepted", () => {
  assert.equal(allowed("MIT OR Apache-2.0"), true);
  assert.equal(allowed("(MIT OR GPL-3.0-only) AND Unicode-3.0"), true);
  assert.equal(allowed("GPL-3.0-only"), false);
  assert.equal(allowed("MIT AND GPL-3.0-only"), false);
  assert.equal(allowed(undefined), false);
});

test("a release the notes pass over is not made", () => {
  const notes = "# Release notes\n\n## 1.0.1\n\nA later fix.\n\n## 1.0.0\n\nThe first one.\n\n## 0.9.0";
  assert.equal(releaseNotes(notes, "1.0.0.0"), "The first one.");
  for (const version of ["1.0.2.0", "0.9.0.0"]) {
    assert.throws(() => releaseNotes(notes, version), /says nothing about/);
  }
});

test("the upgrade to try is one build later, in the fourth part only for a preview", () => {
  assert.equal(upgradeVersion("2.3.9.0"), "2.3.10.0");
  assert.equal(upgradeVersion("2.3.9.4"), "2.3.9.5");
  // A part stops at 65535, so the highest preview's upgrade is the next build.
  assert.equal(upgradeVersion("1.0.0.65535"), "1.0.1.65535");
});
