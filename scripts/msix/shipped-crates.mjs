import { execFileSync } from "node:child_process";
import { dirname } from "node:path";

export function shippedCrates(root) {
  const target = "x86_64-pc-windows-msvc";
  const cargo = (...args) => execFileSync("cargo", [...args, "--locked", "--color", "never"], {
    cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
  });
  // WHY: Metadata unifies features enabled by dev dependencies, even when walking only normal
  // edges. Let Cargo resolve the production tree, then use metadata only for licence and source
  // details.
  const tree = cargo("tree", "-p", "talaris-desktop", "--target", target, "--edges", "normal", "--prefix", "none", "--format", "{p}");
  const { packages } = JSON.parse(cargo("metadata", "--format-version", "1", "--filter-platform", target));
  const shipped = new Map();
  for (const line of tree.trim().split(/\r?\n/)) {
    const key = /^(\S+ v\S+)(?: |$)/.exec(line)?.[1];
    if (!key) throw new Error(`Cannot read Cargo package: ${line}`);
    if (shipped.has(key)) continue;
    const matches = packages.filter(p => `${p.name} v${p.version}` === key);
    if (matches.length !== 1) throw new Error(`Expected one Cargo package for ${key}, found ${matches.length}`);
    shipped.set(key, matches[0]);
  }
  return [...shipped.values()]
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
