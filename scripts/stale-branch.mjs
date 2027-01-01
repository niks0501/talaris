import { execFileSync, spawnSync } from "node:child_process";

const checkScripts = [":(glob)scripts/*.mjs", "scripts/rust-test-guard"];
const ruleConfiguration = [
  ".oxlintrc.json",
  "Cargo.toml",
  "clippy.toml",
  "rust-toolchain.toml",
  ":(glob)apps/*/knip.json",
  ":(glob)apps/*/oxlint-promises.json",
  ":(glob)apps/*/tsconfig*.json",
];

function missingFrom(cwd, ref) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  const fork = spawnSync("git", ["merge-base", "HEAD", ref], { cwd, encoding: "utf8" });
  if (fork.error) throw fork.error;
  if (fork.status !== 0) return { files: [], commits: 0 };
  const differs = from => git("diff", "--no-renames", "--name-only", "-z", from, ref, "--",
    ...checkScripts, ...ruleConfiguration).split("\0").filter(Boolean);
  const unlikeHead = new Set(differs("HEAD"));
  return { files: differs(fork.stdout.trim()).filter(file => unlikeHead.has(file)),
    commits: Number(git("rev-list", "--count", `HEAD..${ref}`)) };
}

/**
 * Rejects a branch whose check scripts or rule configuration are older than a local copy of main.
 * CI tests the branch merged with main, so such a branch can pass here and fail there.
 */
export function requireCurrentChecks(cwd) {
  const stale = [["origin/main", "refs/remotes/origin/main"], ["main", "refs/heads/main"]]
    .map(([name, ref]) => ({ name, ...missingFrom(cwd, ref) }))
    .filter(({ files }) => files.length);
  if (!stale.length) return;
  const { name, files } = stale.reduce((ahead, other) => other.commits > ahead.commits ? other : ahead);
  const fromScripts = files.some(file => file.startsWith("scripts/"));
  const fromRules = files.some(file => !file.startsWith("scripts/"));
  const kinds = [fromScripts && "check script", fromRules && "rule configuration"].filter(Boolean).join(" and ");
  throw new Error(`This branch lacks ${kinds} changes that are on ${name}: ${files.join(", ")}.\n` +
    "CI tests the branch merged with main, so it can fail on rules this copy does not have. " +
    `Rebase before pushing (git rebase ${name}), then run this check again.`);
}
