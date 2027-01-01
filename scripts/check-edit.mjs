/**
 * The edit hook for an event that names its files: rules one file can answer, and nothing else. It
 * takes no lock and compares no branch; the Stop hook and CI do.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export function editCheck(cwd, paths, { root, testFile, source, scripts, gitObjectExists, comments, lint }) {
  const real = path => existsSync(path) ? realpathSync.native(path) : path;
  const named = paths.map(path => relative(real(root), real(resolve(cwd, path))).replaceAll("\\", "/"))
    .filter(file => !/^(?:\.\.\/|[A-Za-z]:|\/)/.test(file));
  const present = named.filter(file => existsSync(join(root, file)) && lstatSync(join(root, file)).isFile());
  const errors = process.env.ALLOW_TEST_EDITS === "1" ? [] : named
    .filter(file => testFile.test(file) && gitObjectExists(root, `HEAD:${file}`)
      && spawnSync("git", ["diff", "--quiet", "HEAD", "--", file], { cwd: root }).status !== 0)
    .map(file => `${file}: existing test changed. Restore it or set ALLOW_TEST_EDITS=1 for an explicitly authorized edit.`);
  errors.push(...comments({ all: false, changed: present }, present));
  for (const file of present) {
    const text = readFileSync(join(root, file), "utf8");
    const lines = text.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(text));
    if (lines > 1000 && source.test(file) && !testFile.test(file) && !/(^|\/)fixtures\//.test(file)) {
      errors.push(`${file}: ${lines} lines (maximum 1,000). Split this source file.`);
    }
    if (scripts.test(file) || file.endsWith(".py")) errors.push(...lint(file, text));
  }
  const lintable = present.filter(file => scripts.test(file));
  if (lintable.length) {
    const oxlint = join(root, "apps/desktop/node_modules/oxlint/bin/oxlint");
    if (!existsSync(oxlint)) throw new Error("Oxlint is missing; run npm ci in apps/desktop");
    const result = spawnSync(process.execPath, [oxlint, "--config", join(root, ".oxlintrc.json"), "--deny-warnings",
      "--allow=no-unused-vars", "--threads=2", "--", ...lintable], { cwd: root, encoding: "utf8" });
    if (result.status !== 0) errors.push(result.stdout + result.stderr || `Oxlint failed: ${result.error?.message}`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
}
