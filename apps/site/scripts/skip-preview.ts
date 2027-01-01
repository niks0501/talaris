// WHY: Vercel's "ignored build step": exit 0 skips a deployment and exit 1 builds it. Releases from
// main are always built. A preview is built only when the branch changes something the site's
// workflow watches, and whenever that cannot be told.
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";

/** The paths the Website workflow runs on for a pull request. */
export const sitePaths = (): string[] => {
  const workflow = readFileSync(new URL("../../../.github/workflows/site.yml", import.meta.url), "utf8");
  const list = workflow.match(/pull_request:\s+paths:\r?\n((?:\s+- .*\r?\n)+)/)![1];
  return [...list.matchAll(/- "([^"]+)"/g)].map((match) => match[1]);
};

export const touchesSite = (files: string[]): boolean => {
  const watched = sitePaths();
  return files.some((file) => watched.some((pattern) => matchesGlob(file, pattern)));
};

const needed = async (env: NodeJS.ProcessEnv): Promise<boolean> => {
  const { VERCEL_ENV, VERCEL_GIT_REPO_OWNER: owner, VERCEL_GIT_REPO_SLUG: repo, VERCEL_GIT_COMMIT_SHA: sha } = env;
  if (VERCEL_ENV === "production" || !owner || !repo || !sha) return true;
  // WHY: Vercel's clone is shallow, so GitHub is asked what the branch changed since it left main.
  const answer = await fetch(`https://api.github.com/repos/${owner}/${repo}/compare/main...${sha}`);
  if (!answer.ok) return true;
  const { files } = (await answer.json()) as { files: { filename: string }[] };
  return touchesSite(files.map((file) => file.filename));
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit((await needed(process.env).catch(() => true)) ? 1 : 0);
}
