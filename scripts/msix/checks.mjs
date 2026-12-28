// What stops a release package from being made. Kept apart from the build so the
// tests can give each check a broken input.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";

// Hashed in pieces: the models are larger than one Buffer should hold twice.
export function sha256(file) {
  const hash = createHash("sha256");
  const piece = Buffer.alloc(8 * 1024 * 1024);
  const handle = openSync(file, "r");
  try {
    for (let n = readSync(handle, piece); n > 0; n = readSync(handle, piece)) hash.update(piece.subarray(0, n));
  } finally {
    closeSync(handle);
  }
  return hash.digest("hex");
}

export function listFiles(dir, under = "") {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((entry) => {
    const path = under ? posix.join(under, entry.name) : entry.name;
    return entry.isDirectory() ? listFiles(dir, path) : [path];
  });
}

/** The DLL names a Windows program or library loads, delay-loaded ones included. */
export function peImports(file) {
  const bytes = readFileSync(file);
  const pe = bytes.readUInt32LE(0x3c);
  const sectionCount = bytes.readUInt16LE(pe + 6);
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const optional = pe + 24;
  const directories = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96);
  const sections = Array.from({ length: sectionCount }, (_, i) => {
    const at = optional + optionalSize + i * 40;
    return {
      address: bytes.readUInt32LE(at + 12),
      size: Math.max(bytes.readUInt32LE(at + 8), bytes.readUInt32LE(at + 16)),
      offset: bytes.readUInt32LE(at + 20),
    };
  });
  const offsetOf = (address) => {
    const section = sections.find((s) => address >= s.address && address < s.address + s.size);
    if (!section) throw new Error(`${file}: an import points outside every section`);
    return address - section.address + section.offset;
  };
  const names = [];
  // Directory 1 holds the imports (20-byte entries, name at 12) and 13 the
  // delay-loaded ones (32-byte entries, name at 4).
  for (const [index, size, nameAt] of [[1, 20, 12], [13, 32, 4]]) {
    const table = bytes.readUInt32LE(directories + index * 8);
    if (!table) continue;
    for (let at = offsetOf(table); ; at += size) {
      const address = bytes.readUInt32LE(at + nameAt);
      if (!address) break;
      const start = offsetOf(address);
      names.push(bytes.toString("latin1", start, bytes.indexOf(0, start)).toLowerCase());
    }
  }
  return names;
}

// Part of every Windows 11. The Visual C++ runtime is left out on purpose: a PC
// without developer tools may not have it, so the package must carry it.
const WINDOWS_DLLS = new Set(
  [
    "advapi32", "avrt", "bcrypt", "bcryptprimitives", "combase", "comctl32", "comdlg32", "crypt32",
    "d3d11", "d3dcompiler_47", "dbghelp", "dcomp", "dwmapi", "dxgi", "gdi32", "imm32", "iphlpapi",
    "kernel32", "ksuser", "mmdevapi", "msimg32", "ncrypt", "ntdll", "ole32", "oleaut32", "powrprof",
    "propsys", "psapi", "rpcrt4", "secur32", "setupapi", "shcore", "shell32", "shlwapi", "user32",
    "userenv", "uxtheme", "version", "windowscodecs", "winmm", "wintrust", "ws2_32",
  ].map((name) => `${name}.dll`),
);
export const isWindowsDll = (name) => /^(api|ext)-ms-/.test(name) || WINDOWS_DLLS.has(name);

/** Each program's DLLs must be Windows' own or sit in the program's folder. */
export function missingDlls(dir, files) {
  const present = new Set(files.map((f) => f.toLowerCase()));
  return files
    .filter((f) => /\.(exe|dll)$/i.test(f))
    .flatMap((f) => {
      let imports;
      try {
        imports = peImports(join(dir, f));
      } catch {
        return [`${f} is not a whole Windows program or library`];
      }
      return imports
        .filter((name) => !isWindowsDll(name) && !present.has(posix.join(posix.dirname(f.toLowerCase()), name)))
        .map((name) => `${f} needs ${name}, which is not beside it`);
    });
}

const matches = (listed, file) => listed.toLowerCase() === file.toLowerCase();

/** Every file must be one the inputs list, with its licence notice in the package. */
export function inventoryProblems(files, components) {
  const problems = [];
  const have = new Set(files);
  const notices = new Set(components.flatMap((c) => c.notices.map((n) => `licenses/${n}`)));
  for (const file of files) {
    if (file === "AppxManifest.xml" || notices.has(file)) continue;
    if (!components.some((c) => c.files.some((p) => matches(p, file)))) {
      problems.push(`${file} has no listed licence`);
    }
  }
  for (const component of components) {
    const found = files.filter((f) => component.files.some((p) => matches(p, f)));
    if (!component.optional) {
      for (const pattern of component.files) {
        if (!files.some((f) => matches(pattern, f))) problems.push(`${pattern} is missing`);
      }
    }
    if (found.length === 0) continue;
    for (const notice of component.notices) {
      if (!have.has(`licenses/${notice}`)) problems.push(`licenses/${notice} is missing, needed by ${found[0]}`);
    }
  }
  return problems;
}

/** Files whose bytes are pinned as they are shipped: the models and the notices. */
export function pinProblems(dir, files, inputs) {
  const pins = [
    ...inputs.models.map((m) => [`speech/${m.file}`, m.sha256]),
    ["speaker/embedding.onnx", inputs.embedding.sha256],
    ...inputs.notices.map((n) => [`licenses/${n.file}`, n.sha256]),
  ];
  return pins
    .filter(([file]) => files.includes(file))
    .filter(([file, pin]) => sha256(join(dir, file)) !== pin)
    .map(([file]) => `${file} does not match its pinned SHA-256`);
}

export function layoutProblems(dir, inputs) {
  const files = listFiles(dir);
  const problems = [
    ...inventoryProblems(files, inputs.components),
    ...pinProblems(dir, files, inputs),
    ...missingDlls(dir, files),
  ];
  for (const file of files) {
    if (statSync(join(dir, file)).size === 0) problems.push(`${file} is empty`);
  }
  return problems;
}

const VERSIONED = [
  ["apps/desktop/src-tauri/tauri.conf.json", (text) => JSON.parse(text).version],
  ["apps/desktop/src-tauri/Cargo.toml", (text) => /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1]],
  ["apps/desktop/package.json", (text) => JSON.parse(text).version],
];

/**
 * The one release version as the four parts Windows wants. The Store refuses a
 * first part of zero and keeps the fourth for itself.
 */
export function packageVersion(repoRoot, textOf = (file) => readFileSync(join(repoRoot, file), "utf8")) {
  const found = VERSIONED.map(([file, read]) => [file, read(textOf(file))]);
  const version = found[0][1];
  const differing = found.filter(([, v]) => v !== version);
  if (differing.length) {
    throw new Error(`Versions differ: ${found.map(([file, v]) => `${file} ${v}`).join(", ")}`);
  }
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "");
  if (!parts || parts[1] === "0" || parts.slice(1).some((p) => Number(p) > 65535)) {
    throw new Error(`Version ${version} cannot be a Store version: use major.minor.patch with a major of 1 or more.`);
  }
  return `${version}.0`;
}

/**
 * A preview of the release in the source, numbered by hand. The fourth part is
 * what tells it apart, so it is never zero.
 */
export function previewVersion(release, requested) {
  const base = release.split(".").slice(0, 3).join(".");
  const number = requested.startsWith(`${base}.`) ? requested.slice(base.length + 1) : "";
  if (!/^[1-9]\d{0,4}$/.test(number) || Number(number) > 65535) {
    throw new Error(`Preview version ${requested} must be ${base}.N, with N from 1 to 65535.`);
  }
  return requested;
}

/** The same kind of package one build later, to try an upgrade with. */
export function upgradeVersion(version) {
  const parts = version.split(".").map(Number);
  parts[parts[3] && parts[3] < 65535 ? 3 : 2] += 1;
  return parts.join(".");
}

/** What the release notes say about this version; a release they pass over is not made. */
export function releaseNotes(markdown, version) {
  const release = version.split(".").slice(0, 3).join(".");
  const section = markdown.split(/^## /m).find((part) => part.split(/\r?\n/)[0].trim() === release);
  const notes = section?.split(/\r?\n/).slice(1).join("\n").trim();
  if (!notes) throw new Error(`release-notes.md says nothing about ${release}.`);
  return notes;
}

// The number after the name is the one Windows asks of an unsigned test package.
export const TEST_PUBLISHER = "CN=Talaris Local Test, OID.2.25.311729368913984317654407730594956997722=1";
const TEST_IDENTITY = "Talaris.LocalTest";

export function fillManifest(template, values) {
  if (!/^[A-Za-z0-9.-]{3,50}$/.test(values.identityName)) {
    throw new Error(`Identity name ${values.identityName} is not 3 to 50 letters, digits, dots or dashes.`);
  }
  if (!values.publisher.startsWith("CN=")) throw new Error(`Publisher ${values.publisher} must start with CN=.`);
  // The number Windows asks of an unsigned test package. Only under this name
  // does the app keep to a folder of its own.
  if (values.publisher.includes("OID.2.25.311729368913984317654407730594956997722=") && values.identityName !== TEST_IDENTITY) {
    throw new Error(`The unsigned test publisher goes only with the identity name ${TEST_IDENTITY}, not ${values.identityName}.`);
  }
  const preview = !values.version.endsWith(".0");
  if (preview && (values.identityName !== TEST_IDENTITY || values.publisher !== TEST_PUBLISHER)) {
    throw new Error(`A preview version goes only with the unsigned test identity and publisher, not ${values.identityName}.`);
  }
  const all = { ...values, displayName: preview ? "Talaris Preview" : "Talaris" };
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in all)) throw new Error(`The manifest asks for ${key}, which was not given.`);
    return escape(all[key]);
  });
}
