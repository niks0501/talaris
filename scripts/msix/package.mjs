// Builds the Windows 11 x64 MSIX from the Tauri release build and the pinned
// speech files. Uploads nothing and needs no account.
//
//   node scripts/msix/package.mjs [--sign] [--skip-build] [--download-dir <dir>] [--out <dir>]
//     [--version <a.b.c.0>] [--identity-name <n>] [--publisher <CN=...>] [--publisher-display-name <n>]
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fillManifest, layoutProblems, listFiles, packageVersion, peImports, sha256 } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const app = join(root, "apps", "desktop");
const resources = join(app, "src-tauri", "resources");

const { values: options } = parseArgs({
  options: {
    sign: { type: "boolean", default: false },
    "skip-build": { type: "boolean", default: false },
    "download-dir": { type: "string" },
    out: { type: "string", default: join(root, "target", "msix") },
    version: { type: "string" },
    // A disposable identity: it belongs to no account and reserves no name.
    "identity-name": { type: "string", default: "Talaris.LocalTest" },
    publisher: { type: "string", default: "CN=Talaris Local Test" },
    "publisher-display-name": { type: "string", default: "Talaris Local Test" },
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
const releaseVersion = packageVersion(root);
const version = options.version ?? releaseVersion;
const manifest = fillManifest(readFileSync(join(here, "AppxManifest.xml"), "utf8"), {
  identityName: options["identity-name"],
  publisher: options.publisher,
  publisherDisplayName: options["publisher-display-name"],
  version,
});

if (!options["skip-build"]) {
  const prepare = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "prepare-bundled-speech.ps1")];
  if (options["download-dir"]) prepare.push("-DownloadDir", resolve(options["download-dir"]));
  run("powershell.exe", prepare);
  // Line tables give the Store crash reports names and lines, without growing the program.
  run(process.execPath, [join(app, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--no-bundle"], {
    cwd: app,
    env: { ...process.env, CARGO_PROFILE_RELEASE_DEBUG: "line-tables-only", CARGO_PROFILE_RELEASE_STRIP: "none" },
  });
}

const out = resolve(options.out);
const layout = join(out, "layout");
rmSync(layout, { recursive: true, force: true });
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

const icons = join(out, "icons");
rmSync(icons, { recursive: true, force: true });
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

const name = `Talaris_${version}_x64`;
const msix = join(out, `${name}.msix`);
run(sdkTool("makeappx.exe"), ["pack", "/o", "/h", "SHA256", "/d", layout, "/p", msix], { stdio: ["ignore", "ignore", "inherit"] });

const symbols = join(out, `${name}.appxsym`);
rmSync(symbols, { force: true });
run(join(process.env.SystemRoot, "System32", "tar.exe"), ["-a", "-cf", `${symbols}.zip`, "-C", target, "talaris_desktop.pdb"]);
cpSync(`${symbols}.zip`, symbols);
rmSync(`${symbols}.zip`);

const certificate = join(out, `${name}.cer`);
if (options.sign) {
  run("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "sign.ps1"),
    "-Package", msix, "-Publisher", options.publisher, "-SignTool", sdkTool("signtool.exe"), "-Certificate", certificate,
  ]);
}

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
  signed: options.sign ? "disposable test certificate" : "unsigned",
  inputsSha256: sha256(join(root, "scripts", "release-inputs.json")),
  package: { file: `${name}.msix`, bytes: statSync(msix).size, sha256: sha256(msix) },
  symbols: { file: `${name}.appxsym`, bytes: statSync(symbols).size, sha256: sha256(symbols) },
  installedBytes: files.reduce((sum, f) => sum + f.bytes, 0),
  files,
};
writeFileSync(join(out, `${name}.report.json`), `${JSON.stringify(report, null, 2)}\n`);

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
const summary = [
  `### ${name}`,
  "",
  "| | Size | SHA-256 |",
  "| --- | --- | --- |",
  `| Download | ${mb(report.package.bytes)} | \`${report.package.sha256}\` |`,
  `| Installed files | ${mb(report.installedBytes)} | |`,
  `| Symbols | ${mb(report.symbols.bytes)} | \`${report.symbols.sha256}\` |`,
  "",
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
