// Builds the Windows 11 x64 MSIX from the Tauri release build and the pinned
// files. Uploads nothing and needs no account.
//
//   node scripts/msix/package.mjs [--upgrade-fixture] [--download-dir <dir>] [--out <dir>]
//     [--identity-name <n>] [--publisher <CN=...>] [--publisher-display-name <n>]
//     [--preview-version <X.Y.Z.N>]
//
// The package carries no speech model.
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fillManifest, layoutProblems, listFiles, packageVersion, peImports, previewVersion, releaseNotes, sha256, TEST_PUBLISHER, upgradeVersion } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const app = join(root, "apps", "desktop");
const resources = join(app, "src-tauri", "resources");

const { values: options } = parseArgs({
  options: {
    // A second package of the same files, one version up, to try an upgrade with.
    "upgrade-fixture": { type: "boolean", default: false },
    "download-dir": { type: "string" },
    out: { type: "string", default: join(root, "target", "msix") },
    // A disposable identity: it belongs to no account and reserves no name.
    "identity-name": { type: "string", default: "Talaris.LocalTest" },
    // Nothing here signs a package: the Store signs what is submitted to it.
    publisher: { type: "string", default: TEST_PUBLISHER },
    "publisher-display-name": { type: "string", default: "Talaris Local Test" },
    // A numbered preview of the version in the source, for the test identity only.
    "preview-version": { type: "string" },
  },
});

const run = (program, args, extra = {}) => execFileSync(program, args, { cwd: root, stdio: "inherit", ...extra });

function sdkTool(name) {
  const bin = join(process.env["ProgramFiles(x86)"], "Windows Kits", "10", "bin");
  const found = readdirSync(bin)
    .filter((v) => /^10\./.test(v) && existsSync(join(bin, v, "x64", name)))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!found.length) throw new Error(`${name} was not found. Install the Windows SDK.`);
  return join(bin, found.at(-1), "x64", name);
}

const inputs = JSON.parse(readFileSync(join(root, "scripts", "release-inputs.json"), "utf8"));
const version = options["preview-version"] === undefined
  ? packageVersion(root)
  : previewVersion(packageVersion(root), options["preview-version"]);
const notes = releaseNotes(readFileSync(join(here, "release-notes.md"), "utf8"), version);
const manifestFor = (packaged) =>
  fillManifest(readFileSync(join(here, "AppxManifest.xml"), "utf8"), {
    identityName: options["identity-name"],
    publisher: options.publisher,
    publisherDisplayName: options["publisher-display-name"],
    version: packaged,
  });
const manifest = manifestFor(version);
if (options["upgrade-fixture"] && options["identity-name"] !== "Talaris.LocalTest") {
  throw new Error("--upgrade-fixture is only for the test identity.");
}

const prepare = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "prepare-bundled-speech.ps1"), "-SkipModels"];
if (options["download-dir"]) prepare.push("-DownloadDir", resolve(options["download-dir"]));
// Windows PowerShell started under PowerShell 7 inherits its module path and then
// lacks Get-FileHash; without the variable it builds its own.
const windowsPowerShell = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
run("powershell.exe", prepare, { env: windowsPowerShell });
// Line tables give the Store crash reports names and lines, without growing the program.
run(process.execPath, [join(app, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--no-bundle"], {
  cwd: app,
  env: { ...process.env, CARGO_PROFILE_RELEASE_DEBUG: "line-tables-only", CARGO_PROFILE_RELEASE_STRIP: "none" },
});

const out = resolve(options.out);
mkdirSync(out, { recursive: true });
// Folders of this run's own: --out may hold other things.
const stage = mkdtempSync(join(out, "stage-"));
const layout = join(stage, "layout");
mkdirSync(join(layout, "Assets"), { recursive: true });

const target = join(root, "target", "release");
cpSync(join(target, "talaris-desktop.exe"), join(layout, "talaris-desktop.exe"));
for (const folder of ["speech", "speaker", "licenses"]) {
  cpSync(join(resources, folder), join(layout, folder), { recursive: true });
}
// The app loads the Visual C++ runtime from its own folder, as the engine does from its.
for (const name of peImports(join(layout, "talaris-desktop.exe"))) {
  if (inputs.vcRuntime.files.includes(name)) cpSync(join(resources, "speech", name), join(layout, name));
}

const icons = join(stage, "icons");
run(process.execPath, [
  join(app, "node_modules", "@tauri-apps", "cli", "tauri.js"),
  "icon", join(app, "src-tauri", "icons", "icon.png"), "-o", icons,
], { cwd: app, stdio: "ignore" });
for (const icon of ["StoreLogo.png", "Square150x150Logo.png", "Square44x44Logo.png"]) {
  cpSync(join(icons, icon), join(layout, "Assets", icon));
}
writeFileSync(join(layout, "AppxManifest.xml"), manifest);

const problems = layoutProblems(layout, inputs);
if (problems.length) throw new Error(`The package was not made:\n  ${problems.join("\n  ")}`);

const pack = (folder, packaged) => {
  const msix = join(folder, `Talaris_${packaged}_x64.msix`);
  run(sdkTool("makeappx.exe"), ["pack", "/o", "/h", "SHA256", "/d", layout, "/p", msix], { stdio: ["ignore", "ignore", "inherit"] });
  return msix;
};
const name = `Talaris_${version}_x64`;
const msix = pack(out, version);

const symbols = join(out, `${name}.appxsym`);
rmSync(symbols, { force: true });
run(join(process.env.SystemRoot, "System32", "tar.exe"), ["-a", "-cf", `${symbols}.zip`, "-C", target, "talaris_desktop.pdb"]);
cpSync(`${symbols}.zip`, symbols);
rmSync(`${symbols}.zip`);

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const files = listFiles(layout).map((path) => ({
  path,
  bytes: statSync(join(layout, path)).size,
  sha256: sha256(join(layout, path)),
}));
const report = {
  commit: git("rev-parse", "HEAD"),
  uncommittedChanges: git("status", "--porcelain") !== "",
  version,
  identity: { name: options["identity-name"], publisher: options.publisher },
  signed: false,
  inputsSha256: sha256(join(root, "scripts", "release-inputs.json")),
  package: { file: `${name}.msix`, bytes: statSync(msix).size, sha256: sha256(msix) },
  symbols: { file: `${name}.appxsym`, bytes: statSync(symbols).size, sha256: sha256(symbols) },
  // The files' own sizes. What Windows takes on disk is measured by verify-install.ps1.
  unpackedBytes: files.reduce((sum, f) => sum + f.bytes, 0),
  releaseNotes: notes,
  files,
};
if (options["upgrade-fixture"]) {
  const next = upgradeVersion(version);
  writeFileSync(join(layout, "AppxManifest.xml"), manifestFor(next));
  mkdirSync(join(out, "upgrade"), { recursive: true });
  pack(join(out, "upgrade"), next);
}
rmSync(stage, { recursive: true, force: true });
writeFileSync(join(out, `${name}.report.json`), `${JSON.stringify(report, null, 2)}\n`);

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
const summary = [
  `### ${name}`,
  "",
  "| | Size | SHA-256 |",
  "| --- | --- | --- |",
  `| Download | ${mb(report.package.bytes)} | \`${report.package.sha256}\` |`,
  `| Files unpacked | ${mb(report.unpackedBytes)} | |`,
  `| Symbols | ${mb(report.symbols.bytes)} | \`${report.symbols.sha256}\` |`,
  "",
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
