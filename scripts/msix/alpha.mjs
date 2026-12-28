// Publishes a hand-picked, unsigned alpha of Talaris as a GitHub pre-release.
// The alpha workflow runs it; it needs only Node, git and a full clone.
//
//   node scripts/msix/alpha.mjs gate       checks what was asked for
//   node scripts/msix/alpha.mjs rehearse   picks a version for a pull request's trial run
//   node scripts/msix/alpha.mjs publish <folder with the built package and its report>
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { packageVersion, TEST_PUBLISHER } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// The commit that made packages small and let them be numbered as previews.
// Older sources would build a package of the wrong shape.
export const PREVIEW_BASE = "9145f24ea1ddb0ab1ef367f9b37c717ddf8cf708";

// The workflows that must have passed for a commit's own push to main.
export const REQUIRED_WORKFLOWS = ["ci.yml", "release.yml"];

const SIZE_LIMIT = 100_000_000;

export class Refused extends Error {}
const refuse = (message) => {
  throw new Refused(message);
};

export function parseRequest({ commit, version }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) refuse(`The commit must be all 40 characters of a commit on main, not "${commit}".`);
  const parts = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-alpha\.([1-9]\d{0,4})$/.exec(version ?? "");
  if (!parts || Number(parts[2]) > 65535) {
    refuse(`The version must be X.Y.Z-alpha.N with N from 1 to 65535, not "${version}".`);
  }
  const [, base, number] = parts;
  return { commit, version, base, number: Number(number), tag: `v${version}`, windows: `${base}.${number}` };
}

/** Only a first attempt of a dispatch from main decides what is published. */
export function assertTrustedRun(env) {
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") refuse(`Only a manual run publishes, not ${env.GITHUB_EVENT_NAME}.`);
  if (env.GITHUB_REF !== "refs/heads/main") refuse(`Run the workflow from main, not ${env.GITHUB_REF}.`);
  // A rerun replays an old choice after main and the releases have moved on.
  if (env.GITHUB_RUN_ATTEMPT !== "1") refuse("This is a rerun of an earlier request. Start a new run and choose again.");
}

/**
 * A checkout shows main as it was when the run was started, which a build or an
 * approval can outlast, so only GitHub knows whether main has moved since.
 */
export async function assertMainUnmoved(api, env) {
  const head = (await api.call("GET", "git/ref/heads/main")).object.sha;
  if (head !== env.GITHUB_SHA) refuse(`main moved to ${head} after this run started. Start a new run.`);
}

export function github({ repository, token, url = "https://api.github.com" }) {
  async function call(method, path, { body, headers = {}, raw = false, allow = [] } = {}) {
    const response = await fetch(path.startsWith("http") ? path : `${url}/repos/${repository}/${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "talaris-alpha",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body,
    });
    if (allow.includes(response.status)) return null;
    if (!response.ok) refuse(`GitHub answered ${response.status} to ${method} ${path}: ${(await response.text()).slice(0, 500)}`);
    return raw ? Buffer.from(await response.arrayBuffer()) : response.json();
  }
  async function all(path) {
    const found = [];
    for (let page = 1; ; page++) {
      const batch = await call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      found.push(...batch);
      if (batch.length < 100) return found;
    }
  }
  const json = (method, path, value, options) =>
    call(method, path, { ...options, body: JSON.stringify(value), headers: { "content-type": "application/json" } });
  return { call, all, json };
}

const VERSION_TAG = /^v?(\d+\.\d+\.\d+)(?:-alpha\.(\d+))?$/;

export const compare = (a, b) => {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  return left.map((part, i) => part - right[i]).find((difference) => difference !== 0) ?? 0;
};

// Drafts are listed only to a token that may write, so only the publish step
// sees them; tags are seen by all.
async function takenVersions(api) {
  const releases = await api.all("releases");
  const tags = (await api.call("GET", "git/matching-refs/tags/")).map((ref) => ref.ref.replace("refs/tags/", ""));
  const versions = [...releases.map((release) => release.tag_name), ...tags].flatMap((tag) => {
    const parts = VERSION_TAG.exec(tag);
    return parts ? [{ tag, base: parts[1], number: parts[2] === undefined ? null : Number(parts[2]) }] : [];
  });
  return { releases, versions };
}

/** The newest alpha anyone can have installed, to prove the upgrade from it. */
function newestAlpha(releases) {
  const newest = releases
    .flatMap((release) => {
      const parts = VERSION_TAG.exec(release.tag_name);
      const asset = release.assets.find((a) => a.name.endsWith(".msix"));
      if (release.draft || !parts?.[2] || !asset) return [];
      return [{ tag: release.tag_name, base: parts[1], number: Number(parts[2]), asset: asset.name, digest: asset.digest ?? "" }];
    })
    .sort((a, b) => compare(a.base, b.base) || a.number - b.number)
    .at(-1) ?? null;
  // The upgrade job compares the download with this, after a long build.
  if (newest && !/^sha256:[0-9a-f]{64}$/.test(newest.digest)) {
    refuse(`GitHub gives no SHA-256 for ${newest.asset} in ${newest.tag}, so the upgrade from it cannot be proven.`);
  }
  return newest;
}

export const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const gitSays = (root, ...args) => {
  try {
    git(root, ...args);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
};

export const fileAt = (root, commit, path) => git(root, "show", `${commit}:${path}`);

/** A commit either release may be cut from. */
export function checkCommit({ root, commit, mainRef, previewBase }) {
  if (!gitSays(root, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`) || !gitSays(root, "merge-base", "--is-ancestor", commit, mainRef)) {
    refuse(`${commit} is not a commit on main.`);
  }
  if (!gitSays(root, "merge-base", "--is-ancestor", previewBase, commit)) {
    refuse(`${commit} is older than preview packaging (${previewBase}).`);
  }
  // GitHub refuses the workflow's token a tag on a commit whose workflow files
  // differ from main's, which would only show after the build and tests.
  if (!gitSays(root, "diff", "--quiet", commit, mainRef, "--", ".github/workflows")) {
    refuse(`The workflow files changed on main after ${commit}, so GitHub would not let this run tag it. Choose a newer commit.`);
  }
}

function checkSource({ root, request, mainRef, previewBase }) {
  const { commit, base } = request;
  checkCommit({ root, commit, mainRef, previewBase });
  const source = packageVersion(root, (path) => fileAt(root, commit, path)).replace(/\.0$/, "");
  if (source !== base) refuse(`${commit} holds version ${source}, so its alpha is ${source}-alpha.N, not ${request.version}.`);
}

/** The newest push run of each required workflow, all of which must have passed. */
export async function checkPassed(api, commit) {
  const passed = [];
  for (const workflow of REQUIRED_WORKFLOWS) {
    const { workflow_runs: runs } = await api.call(
      "GET",
      `actions/workflows/${workflow}/runs?head_sha=${commit}&branch=main&event=push&per_page=100`,
    );
    const newest = runs.filter((run) => run.head_sha === commit).sort((a, b) => b.run_number - a.run_number)[0];
    if (newest?.conclusion !== "success") {
      refuse(`${workflow} has not passed for ${commit} on main (${newest ? `${newest.status}, ${newest.conclusion}` : "no run"}).`);
    }
    passed.push({ workflow, runId: newest.id, attempt: newest.run_attempt });
  }
  return passed;
}

async function checkNewer(api, request) {
  const { releases, versions } = await takenVersions(api);
  for (const taken of versions) {
    if (taken.tag === request.tag || taken.tag === request.version) {
      refuse(`${taken.tag} already exists. A tag or release is never replaced; choose a higher number.`);
    }
    if (taken.number === null) {
      if (compare(taken.base, request.base) >= 0) refuse(`${taken.base} is released as ${taken.tag}, so it takes no more alphas.`);
    } else if (compare(taken.base, request.base) > 0 || (taken.base === request.base && taken.number >= request.number)) {
      refuse(`${request.version} is not newer than ${taken.tag}.`);
    }
  }
  return newestAlpha(releases);
}

export async function gate({ api, root, asked, env, mainRef = "origin/main", previewBase = PREVIEW_BASE }) {
  assertTrustedRun(env);
  await assertMainUnmoved(api, env);
  const request = parseRequest(asked);
  checkSource({ root, request, mainRef, previewBase });
  await checkPassed(api, request.commit);
  const previous = await checkNewer(api, request);
  return { ...request, previous };
}

/** A pull request's trial: its own head, numbered above any published alpha. */
export async function rehearse({ api, root, commit }) {
  const base = packageVersion(root, (path) => fileAt(root, commit, path)).replace(/\.0$/, "");
  const previous = newestAlpha(await api.all("releases"));
  const number = previous?.base === base ? previous.number + 1 : 1;
  // A source behind the newest alpha has nothing to upgrade from.
  const usable = previous && compare(previous.base, base) <= 0 ? previous : null;
  return { ...parseRequest({ commit, version: `${base}-alpha.${number}` }), previous: usable };
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The built package must be the one asked for, unchanged since it was tested. */
export function checkBuild({ folder, request, builtSha256, inputs }) {
  const reports = readdirSync(folder).filter((name) => name.endsWith(".report.json"));
  if (reports.length !== 1) refuse(`Expected one package report, found ${reports.length}.`);
  const report = JSON.parse(readFileSync(join(folder, reports[0]), "utf8"));
  const name = `Talaris_${request.windows}_x64.msix`;
  const bytes = readFileSync(join(folder, name));
  const problems = [
    report.commit !== request.commit && `was built from ${report.commit}`,
    report.uncommittedChanges !== false && "was built with uncommitted changes",
    report.version !== request.windows && `is version ${report.version}`,
    (report.identity?.name !== "Talaris.LocalTest" || report.identity?.publisher !== TEST_PUBLISHER) && "has another identity",
    report.signed !== false && "claims to be signed",
    report.package.file !== name && `is named ${report.package.file}`,
    (digest(bytes) !== builtSha256 || report.package.sha256 !== builtSha256) && "is not the file that was tested",
    bytes.length >= SIZE_LIMIT && `is ${bytes.length} bytes, over the ${SIZE_LIMIT} limit`,
    report.files.some((file) => inputs.models.some((model) => file.path === `speech/${model.file}`)) && "carries a speech model",
  ].filter(Boolean);
  if (problems.length) refuse(`The package ${problems.join(", and ")}.`);
  return { name, bytes, sha256: builtSha256, releaseNotes: report.releaseNotes };
}

export function alphaNotes(template, { request, build, inputs }) {
  const models = inputs.models
    .map((model) => `- [${model.file}](${model.url}), ${(model.size / 1e6).toFixed(0)} MB, SHA-256 \`${model.sha256}\``)
    .join("\n");
  const values = {
    version: request.version,
    windows: request.windows,
    commit: request.commit,
    file: build.name,
    size: `${(build.bytes.length / 1e6).toFixed(1)} MB (${build.bytes.length} bytes)`,
    sha256: build.sha256,
    models,
    changes: build.releaseNotes,
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? refuse(`The notes ask for ${key}, which was not given.`));
}

/**
 * Draft, check what GitHub holds byte for byte, take the tag, then show it.
 * A failure deletes nothing: whatever is left is unpublished or named in the
 * message, for a person to look at.
 */
export async function publish({ api, root, asked, env, folder, builtSha256, mainRef, previewBase, log = console.log }) {
  // Asked again here: main and the releases may have moved while the package was tested.
  const request = await gate({ api, root, asked, env, mainRef, previewBase });
  const inputs = JSON.parse(fileAt(root, request.commit, "scripts/release-inputs.json"));
  const build = checkBuild({ folder, request, builtSha256, inputs });
  const body = alphaNotes(readFileSync(join(here, "alpha-notes.md"), "utf8"), { request, build, inputs });
  const files = [
    [build.name, build.bytes],
    [`${build.name}.sha256`, Buffer.from(`${build.sha256}  ${build.name}\n`)],
  ];
  const latest = async () => (await api.call("GET", "releases/latest", { allow: [404] }))?.id ?? null;
  const latestBefore = await latest();

  const draft = await api.json("POST", "releases", {
    tag_name: request.tag,
    target_commitish: request.commit,
    name: `Talaris ${request.version}`,
    body,
    draft: true,
    prerelease: true,
  });
  let left = `Draft release ${draft.id} is left unpublished.`;
  try {
    const upload = draft.upload_url.replace(/\{.*$/, "");
    for (const [name, bytes] of files) {
      await api.call("POST", `${upload}?name=${encodeURIComponent(name)}`, {
        body: bytes,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    const held = (await api.call("GET", `releases/${draft.id}`)).assets;
    if (held.length !== files.length) refuse(`The draft holds ${held.length} files, not ${files.length}.`);
    for (const [name, bytes] of files) {
      const asset = held.find((a) => a.name === name) ?? refuse(`The draft lacks ${name}.`);
      const back = await api.call("GET", `releases/assets/${asset.id}`, { raw: true, headers: { accept: "application/octet-stream" } });
      if (digest(back) !== digest(bytes)) refuse(`GitHub holds other bytes for ${name}.`);
    }
    // Creating the tag is what settles a race: it fails if anyone holds it.
    await api.json("POST", "git/refs", { ref: `refs/tags/${request.tag}`, sha: request.commit });
    left = `Tag ${request.tag} exists and draft release ${draft.id} may be unpublished.`;
    await api.json("PATCH", `releases/${draft.id}`, { draft: false, prerelease: true, make_latest: "false" });
    left = `Release ${draft.id} (${request.tag}) is PUBLIC and failed its check after publishing.`;
    const shown = await api.call("GET", `releases/${draft.id}`);
    const tag = await api.call("GET", `git/ref/tags/${request.tag}`);
    if (shown.draft || !shown.prerelease) refuse("The release is not shown as a pre-release.");
    if (tag.object.sha !== request.commit) refuse(`The tag points at ${tag.object.sha}.`);
    if ((await latest()) !== latestBefore) refuse("GitHub's Latest release changed.");
    log(`Published ${shown.html_url}\nSHA-256 ${build.sha256}`);
    return shown;
  } catch (error) {
    error.message = `${error.message}\n${left} Publish nothing further until someone has looked.`;
    throw error;
  }
}

function outputs(result) {
  const lines = {
    commit: result.commit,
    version: result.version,
    windows: result.windows,
    previous_tag: result.previous?.tag ?? "",
    previous_asset: result.previous?.asset ?? "",
    previous_digest: result.previous?.digest ?? "",
  };
  const text = Object.entries(lines).map(([key, value]) => `${key}=${value}\n`).join("");
  process.stdout.write(text);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const env = process.env;
  const [command, folder] = process.argv.slice(2);
  const root = resolve(here, "..", "..");
  const api = github({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, url: env.GITHUB_API_URL });
  const asked = { commit: env.COMMIT, version: env.VERSION };
  try {
    if (command === "gate") outputs(await gate({ api, root, asked, env }));
    else if (command === "rehearse") outputs(await rehearse({ api, root, commit: env.COMMIT }));
    else if (command === "publish") await publish({ api, root, asked, env, folder: resolve(folder), builtSha256: env.BUILT_SHA256 });
    else refuse(`Unknown command: ${command}`);
  } catch (error) {
    console.error(error instanceof Refused ? `Refused: ${error.message}` : error);
    process.exitCode = 1;
  }
}
