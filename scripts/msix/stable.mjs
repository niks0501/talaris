// Prepares a stable Talaris for the Microsoft Store, and announces it on GitHub
// only once the Store's own install of it is on record. STABLE.md says how to run
// it. It needs only Node, git and a full clone.
//
// In the Stable release workflow:
//   gate                  checks a manual request
//   rehearse              checks a pull request's trial and shows what a release would say
//   seal <msix> <out>     encrypts the built candidate
//   seal-trial <msix>     the same with a key made and thrown away
//   publish               makes or finishes the GitHub release
// On the publisher's computer:
//   keygen <folder>
//   open <sealed> <private key> <out>
//   record <opened> <store proof> --product-id --submission-id --run-id
//          --market --audience --price --availability
// stable-submit.mjs sends a chosen candidate to the Store and follows it.
import { execFileSync } from "node:child_process";
import {
  constants, createCipheriv, createDecipheriv, createHash, createPublicKey,
  generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes,
} from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertMainUnmoved, assertTrustedRun, checkCommit, checkPassed, compare, fileAt, git, github, PREVIEW_BASE, Refused, REQUIRED_WORKFLOWS } from "./alpha.mjs";
import { packageVersion, releaseNotes, TEST_PUBLISHER } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const ENVIRONMENT = "stable-release";
const WORKFLOW = ".github/workflows/stable.yml";
const RECORDS = "release-records";
export const SIZE_LIMIT = 100_000_000;
const SEAL = "TALARIS-CANDIDATE-1\n";
const LAUNCH_MARKET = "PH";
// GitHub keeps a public repository's run history for 90 days at most. A version
// is built only while that history still reaches back past its first commit.
const BUILD_DAYS = 80;

const refuse = (message) => {
  throw new Refused(message);
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function parseRequest({ step, commit, version }) {
  if (!["candidate", "submit", "promote"].includes(step)) refuse(`The step is submit, candidate or promote, not "${step}".`);
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) refuse(`The commit must be all 40 characters of a commit on main, not "${commit}".`);
  const parts = /^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version ?? "");
  if (!parts || parts.slice(1).some((part) => Number(part) > 65535)) {
    refuse(`A stable version is X.Y.Z with X of 1 or more, not "${version}".`);
  }
  return { step, commit, version, tag: `v${version}`, windows: `${version}.0` };
}

/** The values Partner Center gives a reserved app, never the ones tests use. */
export function parseIdentity({ name, publisher, publisherDisplayName }) {
  if (!/^(?=.{3,50}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(name ?? "") || /LocalTest/i.test(name)) {
    refuse(`STORE_IDENTITY_NAME must be the package name Partner Center shows, not "${name ?? ""}".`);
  }
  if (!/^CN=[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(publisher ?? "")) {
    refuse(`STORE_PUBLISHER must be the CN=<GUID> publisher Partner Center shows, not "${publisher ?? ""}".`);
  }
  if (!publisherDisplayName?.trim() || /Local Test/i.test(publisherDisplayName)) {
    refuse(`STORE_PUBLISHER_DISPLAY_NAME must be the publisher display name Partner Center shows.`);
  }
  return { name, publisher, publisherDisplayName };
}

export function parseProductId(productId) {
  if (!/^9[A-Z0-9]{11}$/.test(productId ?? "")) refuse(`STORE_PRODUCT_ID must be the Store ID Partner Center shows, not "${productId ?? ""}".`);
  return productId;
}

export function parsePublicKey(pem) {
  // createPublicKey would also take a private key, which must never be a variable.
  if (!pem?.trim().startsWith("-----BEGIN PUBLIC KEY-----")) refuse("STORE_CANDIDATE_KEY must hold the public key from keygen.");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails.modulusLength < 3072) {
    refuse("STORE_CANDIDATE_KEY must be an RSA key of 3072 bits or more.");
  }
  return key;
}

export const notesAt = (root, commit, version) => releaseNotes(fileAt(root, commit, "scripts/msix/release-notes.md"), version);

export function checkSource({ root, request, mainRef = "origin/main", previewBase = PREVIEW_BASE }) {
  const { commit, version } = request;
  checkCommit({ root, commit, mainRef, previewBase });
  const source = packageVersion(root, (path) => fileAt(root, commit, path));
  if (source !== request.windows) refuse(`${commit} holds version ${source.replace(/\.0$/, "")}, not ${version}.`);
  notesAt(root, commit, version);
}

export async function releasesAndTags(api) {
  const releases = await api.all("releases");
  const refs = await api.call("GET", "git/matching-refs/tags/");
  const tags = new Map(refs.map((ref) => [ref.ref.replace("refs/tags/", ""), ref.object.sha]));
  return { releases, tags };
}

/** A stable release never goes out behind a newer one. Alphas do not count. */
export function checkNewest({ releases, tags }, request) {
  for (const tag of [...releases.map((release) => release.tag_name), ...tags.keys()]) {
    const stable = /^v?(\d+\.\d+\.\d+)$/.exec(tag);
    if (!stable) continue;
    if (compare(stable[1], request.version) > 0) refuse(`${tag} is newer than ${request.version}.`);
    if (stable[1] === request.version && tag !== request.tag) refuse(`${tag} already stands for ${request.version}.`);
  }
}

async function listed(api, path, key) {
  const found = [];
  for (let page = 1; ; page++) {
    const batch = (await api.call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`))[key];
    found.push(...batch);
    if (batch.length < 100) return found;
  }
}

/**
 * Only main may use the environment, which holds the Store sign-in. It asks for no
 * reviewer: a person starts each submission, and the first update then waits for
 * their Publish now.
 */
export async function checkEnvironment(api) {
  const environment = await api.call("GET", `environments/${ENVIRONMENT}`, { allow: [404] });
  if (!environment) refuse(`The ${ENVIRONMENT} environment does not exist.`);
  if (environment.can_admins_bypass !== false) refuse(`Administrators can bypass the ${ENVIRONMENT} environment.`);
  const policies = environment.deployment_branch_policy?.custom_branch_policies
    ? await listed(api, `environments/${ENVIRONMENT}/deployment-branch-policies`, "branch_policies")
    : [];
  if (policies.length !== 1 || policies[0].name !== "main" || (policies[0].type ?? "branch") !== "branch") {
    refuse(`The ${ENVIRONMENT} environment must allow deployments from main only.`);
  }
}

export const recordPath = (version) => `${RECORDS}/v${version}.json`;
export const candidateName = ({ version, commit }, sha256) => `stable-candidate-${version}-${commit}-${sha256}`;

function readRecord(root, ref, path) {
  try {
    return JSON.parse(fileAt(root, ref, path));
  } catch {
    return refuse(`${path} on main is missing or is not JSON.`);
  }
}

/**
 * The record must name this very candidate, and a Store install of it, and have
 * reached main through a pull request.
 */
export async function checkRecord({ api, root, request, identity, productId, mainRef, repository }) {
  const path = recordPath(request.version);
  const record = readRecord(root, mainRef, path);
  const { package: built = {}, store = {}, installed = {}, identity: recorded = {} } = record;
  const problems = [
    record.version !== request.version && "is for another version",
    record.commit !== request.commit && "is for another commit",
    REQUIRED_WORKFLOWS.some((workflow) => !record.checks?.some?.((check) => check.workflow === workflow)) && "lacks the checks of the commit",
    ["name", "publisher", "publisherDisplayName"].some((key) => recorded[key] !== identity[key]) && "has another identity than the repository's variables",
    built.file !== `Talaris_${request.windows}_x64.msix` && "names another package",
    !/^[0-9a-f]{64}$/.test(built.sha256 ?? "") && "has no package SHA-256",
    !(built.bytes > 0 && built.bytes < SIZE_LIMIT) && "has a package size outside the limit",
    record.notesSha256 !== digest(notesAt(root, request.commit, request.version)) && "has other release notes than the commit",
    store.productId !== productId && "names another Store product than STORE_PRODUCT_ID",
    !/^\d+$/.test(store.submissionId ?? "") && "has no submission ID",
    store.market !== LAUNCH_MARKET && `was not checked in the launch market, ${LAUNCH_MARKET}`,
    store.audience !== "public" && "is not of a public submission",
    store.price !== "free" && "is not of a free product",
    store.availability !== "published" && "is of a submission that is not published",
    installed.signatureKind !== "Store" && "shows a package the Store did not sign",
    (installed.name !== identity.name || installed.publisher !== identity.publisher) && "shows another installed identity",
    !installed.packageFamilyName?.startsWith(`${identity.name}_`) && "shows another package family",
    !new RegExp(`^${request.version.replaceAll(".", "\\.")}\\.\\d+$`).test(installed.version ?? "") && `shows installed version ${installed.version}`,
  ].filter(Boolean);
  if (problems.length) refuse(`${path} ${problems.join(", and ")}.`);

  const others = git(root, "ls-tree", "--name-only", mainRef, `${RECORDS}/`).split("\n").filter((name) => name.endsWith(".json") && name !== path);
  for (const other of others) {
    const held = readRecord(root, mainRef, other);
    if (held.package?.sha256 === built.sha256 || held.store?.submissionId === store.submissionId || held.candidateRunId === record.candidateRunId) {
      refuse(`${path} repeats the package, submission or run of ${other}.`);
    }
  }

  const changed = git(root, "log", "-1", "--format=%H", mainRef, "--", path).trim();
  const pulls = await api.call("GET", `commits/${changed}/pulls`);
  if (!pulls.some((pull) => pull.merged_at && pull.base.ref === "main")) refuse(`${path} did not reach main through a merged pull request.`);

  for (const { workflow, runId, attempt } of record.checks) {
    const checked = await api.call("GET", `actions/runs/${runId}/attempts/${attempt}`, { allow: [404] });
    const passed =
      checked?.path === `.github/workflows/${workflow}` && checked.head_sha === request.commit && checked.event === "push" &&
      checked.head_branch === "main" && checked.conclusion === "success";
    if (!passed) refuse(`${path} names a ${workflow} run that did not pass for ${request.commit} on main.`);
  }

  const found = Number.isSafeInteger(record.candidateRunId)
    ? await api.call("GET", `actions/runs/${record.candidateRunId}`, { allow: [404] })
    : null;
  const run = found && (await firstAttempt(api, found));
  const trusted =
    run?.path === WORKFLOW && run.event === "workflow_dispatch" && run.head_branch === "main" && run.run_attempt === 1 &&
    run.conclusion === "success" && run.head_repository?.full_name === repository;
  if (!trusted) refuse(`${path} names no successful candidate run of this workflow on main.`);
  const artifacts = await listed(api, `actions/runs/${run.id}/artifacts`, "artifacts");
  if (!artifacts.some((artifact) => artifact.name === candidateName(request, built.sha256) && !artifact.expired)) {
    refuse(`Run ${run.id} holds no available package of the kind ${path} names.`);
  }
  return record;
}

export function stableNotes({ root, request, record }) {
  const values = {
    version: request.version,
    commit: request.commit,
    changes: notesAt(root, request.commit, request.version),
    store: `https://apps.microsoft.com/detail/${record.store.productId}`,
    installed: record.installed.version,
  };
  return readFileSync(join(here, "stable-notes.md"), "utf8")
    .replace(/\r\n/g, "\n")
    .replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? refuse(`The notes ask for ${key}, which was not given.`));
}

/** A candidate is built by a run's first attempt alone, whatever a rerun did later. */
async function firstAttempt(api, run) {
  return run.run_attempt > 1 ? api.call("GET", `actions/runs/${run.id}/attempts/1`) : run;
}

/** A release GitHub holds must be the one asked for, down to its words. */
function assertExpected(release, request, body) {
  const differs = [
    release.tag_name !== request.tag && "tag",
    release.name !== `Talaris ${request.version}` && "name",
    (release.body ?? "").replace(/\r\n/g, "\n") !== body && "notes",
    release.prerelease && "pre-release mark",
    release.assets.length > 0 && "attached files",
    release.draft && release.target_commitish !== request.commit && "target commit",
  ].filter(Boolean);
  if (differs.length) refuse(`Release ${release.id} for ${request.tag} has another ${differs.join(", ")}. Look at it by hand.`);
}

/**
 * What GitHub already holds of this release. Anything that is not exactly the
 * release being asked for is refused and left as it is.
 */
export function standing({ releases, tags }, request, body) {
  const tagged = tags.get(request.tag);
  if (tagged !== undefined && tagged !== request.commit) refuse(`Tag ${request.tag} points at ${tagged}. A tag is never moved.`);
  const held = releases.filter((release) => release.tag_name === request.tag);
  if (held.length > 1) refuse(`GitHub holds ${held.length} releases for ${request.tag}.`);
  const release = held[0] ?? null;
  if (release) {
    assertExpected(release, request, body);
    if (!release.draft && tagged === undefined) refuse(`Release ${release.id} is public without the tag ${request.tag}.`);
  }
  return { tagged: tagged !== undefined, release };
}

/**
 * One package per version: a retry downloads it again, and a change takes a
 * higher version.
 */
async function checkUnbuilt({ api, root, request, mainRef, now }) {
  const { version } = request;
  if (git(root, "ls-tree", "--name-only", mainRef, recordPath(version)).trim()) refuse(`${version} already has a release record.`);
  const set = git(
    root, "log", "--reverse", "--format=%ct", `-G"version": *"${version.replaceAll(".", "[.]")}"`, mainRef,
    "--", "apps/desktop/src-tauri/tauri.conf.json",
  ).split("\n")[0];
  if (!(now - Number(set) * 1000 < BUILD_DAYS * 86_400_000)) {
    refuse(`${version} was set more than ${BUILD_DAYS} days ago, past what the run history can vouch for. Raise the version.`);
  }
  // The workflow's run-name.
  const title = `Stable candidate ${version} live`;
  const runs = await listed(api, "actions/workflows/stable.yml/runs?event=workflow_dispatch&branch=main", "workflow_runs");
  for (const run of runs.filter((each) => each.display_title === title)) {
    const first = await firstAttempt(api, run);
    if (first.conclusion === "success") refuse(`${version} already has a candidate, from run ${run.id}.`);
  }
}

/** The candidate the person named: a successful live build of this very commit and version. */
export async function checkCandidate({ api, request, runId, repository, expired = false }) {
  if (!/^[1-9]\d*$/.test(runId ?? "")) refuse(`The candidate is a candidate run's ID, not "${runId ?? ""}".`);
  const found = await api.call("GET", `actions/runs/${runId}`, { allow: [404] });
  const run = found && (await firstAttempt(api, found));
  const trusted =
    run?.path === WORKFLOW && run.event === "workflow_dispatch" && run.head_branch === "main" && run.run_attempt === 1 &&
    run.conclusion === "success" && run.head_repository?.full_name === repository &&
    run.display_title === `Stable candidate ${request.version} live`;
  if (!trusted) refuse(`Run ${runId} is not a successful live candidate run of ${request.version} on main.`);
  const prefix = candidateName(request, "");
  const held = (await listed(api, `actions/runs/${run.id}/artifacts`, "artifacts")).filter(
    (artifact) => artifact.name.startsWith(prefix) && /^[0-9a-f]{64}$/.test(artifact.name.slice(prefix.length)) && (expired || !artifact.expired),
  );
  if (held.length !== 1) refuse(`Run ${runId} holds no available candidate of ${request.commit}.`);
  return { runId: run.id, sha256: held[0].name.slice(prefix.length) };
}

/** Every check of a manual request. Writes nothing. */
export async function gate({ api, root, asked, env, live, mainRef = "origin/main", previewBase = PREVIEW_BASE, now = Date.now() }) {
  assertTrustedRun(env);
  await assertMainUnmoved(api, env);
  const request = parseRequest(asked);
  checkSource({ root, request, mainRef, previewBase });
  const checks = await checkPassed(api, request.commit);
  const held = await releasesAndTags(api);
  checkNewest(held, request);

  if (request.step === "candidate") {
    if (held.tags.has(request.tag) || held.releases.some((release) => release.tag_name === request.tag)) {
      refuse(`${request.tag} already exists. Raise the version.`);
    }
    if (!live) return { request, checks };
    const identity = parseIdentity({
      name: env.STORE_IDENTITY_NAME,
      publisher: env.STORE_PUBLISHER,
      publisherDisplayName: env.STORE_PUBLISHER_DISPLAY_NAME,
    });
    parsePublicKey(env.STORE_CANDIDATE_KEY);
    await checkUnbuilt({ api, root, request, mainRef, now });
    return { request, checks, identity };
  }

  await checkEnvironment(api);
  const identity = parseIdentity({
    name: env.STORE_IDENTITY_NAME,
    publisher: env.STORE_PUBLISHER,
    publisherDisplayName: env.STORE_PUBLISHER_DISPLAY_NAME,
  });
  const productId = parseProductId(env.STORE_PRODUCT_ID);
  if (request.step === "submit") {
    const candidate = await checkCandidate({ api, request, runId: env.CANDIDATE, repository: env.GITHUB_REPOSITORY });
    if (held.tags.has(request.tag) || held.releases.some((release) => release.tag_name === request.tag && !release.draft)) {
      refuse(`${request.tag} is already released or tagged. Raise the version.`);
    }
    return { request, checks, identity, productId, candidate };
  }
  const record = await checkRecord({ api, root, request, identity, productId, mainRef, repository: env.GITHUB_REPOSITORY });
  const body = stableNotes({ root, request, record });
  return { request, identity, record, body, held: standing(held, request, body) };
}

export async function publish({ log = console.log, ...options }) {
  if (options.asked.step !== "promote") refuse("Only the promote step publishes.");
  // Asked again here: main and the releases may have moved since the gate job ran.
  return showAsLatest(options.api, await gate({ ...options, live: true }), log);
}

/**
 * Draft, tag, then show it as Latest, doing only what is not done yet. A failure
 * deletes nothing, and the next run picks up from what is there.
 */
export async function showAsLatest(api, { request, body, held }, log) {
  let { release } = held;
  let left = release ? `Release ${release.id} is as it was.` : "Nothing was made.";
  try {
    if (!release) {
      release = await api.json("POST", "releases", {
        tag_name: request.tag,
        target_commitish: request.commit,
        name: `Talaris ${request.version}`,
        body,
        draft: true,
        prerelease: false,
      });
      left = `Draft release ${release.id} is left unpublished.`;
      assertExpected(release, request, body);
    }
    if (!held.tagged) {
      await api.json("POST", "git/refs", { ref: `refs/tags/${request.tag}`, sha: request.commit });
      left = `Tag ${request.tag} exists and release ${release.id} may be unpublished.`;
    }
    const latest = async () => (await api.call("GET", "releases/latest", { allow: [404] }))?.id;
    if (release.draft || (await latest()) !== release.id) {
      await api.json("PATCH", `releases/${release.id}`, { draft: false, prerelease: false, make_latest: "true" });
      left = `Release ${release.id} (${request.tag}) is public and failed its check.`;
    }
    const shown = await api.call("GET", `releases/${release.id}`);
    const tag = await api.call("GET", `git/ref/tags/${request.tag}`);
    if (shown.draft) refuse("The release is not shown as a published release.");
    assertExpected(shown, request, body);
    if (tag.object.sha !== request.commit) refuse(`The tag points at ${tag.object.sha}.`);
    if ((await latest()) !== release.id) refuse("The release is not GitHub's Latest.");
    log(`Published ${shown.html_url}`);
    return shown;
  } catch (error) {
    error.message = `${error.message}\n${left} Run the same request again once the cause is fixed.`;
    throw error;
  }
}

/**
 * A pull request's trial: sample notes for its own head, what GitHub shows of its
 * releases and whether the environment is protected. It asks for no commit
 * check, Store value or release record.
 */
export async function rehearse({ api, root, commit, log = console.log }) {
  const version = packageVersion(root, (path) => fileAt(root, commit, path)).replace(/\.0$/, "");
  const request = parseRequest({ step: "candidate", commit, version });
  const record = { store: { productId: "9XXXXXXXXXXX" }, installed: { version: request.windows } };
  log(`A release of ${request.tag} would read:\n\n${stableNotes({ root, request, record })}`);
  const held = await releasesAndTags(api);
  log(`GitHub holds ${held.releases.length} releases; ${request.tag} is ${held.tags.has(request.tag) ? "tagged" : "free"}.`);
  try {
    await checkEnvironment(api);
    log(`The ${ENVIRONMENT} environment is protected.`);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    log(`Promotion would be refused: ${error.message}`);
  }
  return { request };
}

/** The built package must be the stable one asked for, under this identity. */
export function checkBuild({ folder, request, identity, inputs }) {
  const reports = readdirSync(folder).filter((name) => name.endsWith(".report.json"));
  if (reports.length !== 1) refuse(`Expected one package report, found ${reports.length}.`);
  const report = JSON.parse(readFileSync(join(folder, reports[0]), "utf8"));
  const name = `Talaris_${request.windows}_x64.msix`;
  const symbols = `Talaris_${request.windows}_x64.appxsym`;
  const bytes = readFileSync(join(folder, name));
  const problems = [
    report.commit !== request.commit && `was built from ${report.commit}`,
    report.uncommittedChanges !== false && "was built with uncommitted changes",
    report.version !== request.windows && `is version ${report.version}`,
    (report.identity?.name !== identity.name || report.identity?.publisher !== identity.publisher) && "has another identity",
    report.signed !== false && "claims to be signed",
    report.package.file !== name && `is named ${report.package.file}`,
    report.package.sha256 !== digest(bytes) && "does not match its report",
    report.symbols.sha256 !== digest(readFileSync(join(folder, symbols))) && "has other symbols than its report",
    bytes.length >= SIZE_LIMIT && `is ${bytes.length} bytes, over the ${SIZE_LIMIT} limit`,
    report.files.some((file) => inputs.models.some((model) => file.path === `speech/${model.file}`)) && "carries a speech model",
  ].filter(Boolean);
  if (problems.length) refuse(`The package ${problems.join(", and ")}.`);
  return { report, names: [name, symbols, reports[0]], sha256: digest(bytes), bytes: bytes.length };
}

/**
 * One encrypted file: in a public repository anyone signed in can download a
 * run's artifacts, so only the holder of the private key may read this one.
 */
export function seal(files, publicKey) {
  const index = Buffer.from(`${JSON.stringify(files.map(([name, bytes]) => ({ name, bytes: bytes.length })))}\n`);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(index), ...files.map(([, bytes]) => cipher.update(bytes)), cipher.final()]);
  const header = {
    key: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key).toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
  return Buffer.concat([Buffer.from(`${SEAL}${JSON.stringify(header)}\n`), body]);
}

export function unseal(sealed, privateKey) {
  if (sealed.subarray(0, SEAL.length).toString() !== SEAL) refuse("This is not a sealed Talaris candidate.");
  const end = sealed.indexOf("\n", SEAL.length);
  const header = JSON.parse(sealed.toString("utf8", SEAL.length, end));
  let plain;
  try {
    const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(header.key, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(header.tag, "base64"));
    plain = Buffer.concat([decipher.update(sealed.subarray(end + 1)), decipher.final()]);
  } catch {
    refuse("The candidate does not open with this key, or was changed.");
  }
  let at = plain.indexOf("\n") + 1;
  return JSON.parse(plain.toString("utf8", 0, at)).map(({ name, bytes }) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) refuse(`The candidate holds a file named ${name}.`);
    return [name, plain.subarray(at, (at += bytes))];
  });
}

export function sealBuild({ folder, out, request, checks, identity, inputs, publicKey }) {
  const build = checkBuild({ folder, request, identity, inputs });
  const candidate = {
    version: request.version,
    commit: request.commit,
    checks,
    identity,
    package: { file: build.names[0], sha256: build.sha256, bytes: build.bytes },
    notesSha256: digest(build.report.releaseNotes),
  };
  const files = build.names.map((name) => [name, readFileSync(join(folder, name))]);
  files.push(["candidate.json", Buffer.from(`${JSON.stringify(candidate, null, 2)}\n`)]);
  mkdirSync(out, { recursive: true });
  const file = join(out, `Talaris_${request.version}.candidate`);
  writeFileSync(file, seal(files, publicKey));
  return { file, name: candidateName(request, build.sha256), candidate };
}

/** Zips the folder's files under any name. Windows ships tar, which writes a zip for .zip alone. */
export function zip(folder, archive, names) {
  if (process.platform === "win32") {
    const tar = join(process.env.SystemRoot, "System32", "tar.exe");
    execFileSync(tar, ["-a", "-cf", `${archive}.zip`, ...names], { cwd: folder });
    renameSync(join(folder, `${archive}.zip`), join(folder, archive));
  } else {
    execFileSync("zip", ["-q", "-X", archive, ...names], { cwd: folder });
  }
}

export function open({ sealed, privateKey, out }) {
  const files = unseal(readFileSync(sealed), privateKey);
  if (existsSync(out) && readdirSync(out).length) refuse(`${out} is not empty.`);
  mkdirSync(out, { recursive: true });
  for (const [name, bytes] of files) writeFileSync(join(out, name), bytes);
  const candidate = JSON.parse(readFileSync(join(out, "candidate.json"), "utf8"));
  if (digest(readFileSync(join(out, candidate.package.file))) !== candidate.package.sha256) refuse("The package is not the one the candidate names.");
  // An .msixupload is a zip of the package and its symbols.
  const base = candidate.package.file.replace(/\.msix$/, "");
  zip(out, `${base}.msixupload`, [candidate.package.file, `${base}.appxsym`]);
  return candidate;
}

export function writeRecord({ root, opened, proof, runId, ...store }) {
  const candidate = JSON.parse(readFileSync(join(opened, "candidate.json"), "utf8"));
  const installed = JSON.parse(readFileSync(proof, "utf8").replace(/^\uFEFF/, ""));
  const record = { ...candidate, candidateRunId: Number(runId), store, installed };
  const path = join(root, recordPath(candidate.version));
  mkdirSync(dirname(path), { recursive: true });
  // A record is evidence: it is corrected in review, never written over.
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  return path;
}

export function keygen(folder) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "candidate-private.pem"), privateKey, { flag: "wx", mode: 0o600 });
  writeFileSync(join(folder, "candidate-public.pem"), publicKey, { flag: "wx" });
}

function output(values) {
  const text = Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join("");
  process.stdout.write(text);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
}

async function main([command, ...args], env) {
  const root = resolve(here, "..", "..");
  const api = () => github({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, url: env.GITHUB_API_URL });
  const asked = { step: env.STEP, commit: env.COMMIT, version: env.VERSION };
  const live = env.LIVE === "true";
  const inputs = () => JSON.parse(readFileSync(join(root, "scripts", "release-inputs.json"), "utf8"));
  // A trial packages with package.mjs's own disposable identity.
  const testIdentity = { name: "Talaris.LocalTest", publisher: TEST_PUBLISHER, publisherDisplayName: "Talaris Local Test" };
  const storeIdentity = () =>
    parseIdentity({ name: env.STORE_IDENTITY_NAME, publisher: env.STORE_PUBLISHER, publisherDisplayName: env.STORE_PUBLISHER_DISPLAY_NAME });

  if (command === "gate") {
    const { request, checks, body } = await gate({ api: api(), root, asked, env, live });
    if (body) console.log(`The release would read:\n\n${body}`);
    console.log(live ? "Every check passed." : "Every check passed. This is a rehearsal: nothing is kept or published.");
    output({ commit: request.commit, version: request.version, windows: request.windows, checks: JSON.stringify(checks ?? []) });
  } else if (command === "rehearse") {
    const { request } = await rehearse({ api: api(), root, commit: env.COMMIT });
    output({ commit: request.commit, version: request.version, windows: request.windows });
  } else if (command === "seal") {
    assertTrustedRun(env);
    const request = parseRequest(asked);
    const sealed = sealBuild({
      folder: resolve(args[0]), out: resolve(args[1]), request, checks: JSON.parse(env.CHECKS), identity: storeIdentity(), inputs: inputs(),
      publicKey: parsePublicKey(env.STORE_CANDIDATE_KEY),
    });
    output({ file: sealed.file, name: sealed.name });
  } else if (command === "seal-trial") {
    const request = parseRequest(asked);
    const temporary = mkdtempSync(join(tmpdir(), "talaris-trial-"));
    try {
      keygen(temporary);
      const sealed = sealBuild({
        folder: resolve(args[0]), out: temporary, request, checks: [], identity: testIdentity, inputs: inputs(),
        publicKey: parsePublicKey(readFileSync(join(temporary, "candidate-public.pem"), "utf8")),
      });
      const candidate = open({ sealed: sealed.file, privateKey: readFileSync(join(temporary, "candidate-private.pem")), out: join(temporary, "opened") });
      console.log(`Sealed and opened ${candidate.package.file}, ${candidate.package.bytes} bytes, SHA-256 ${candidate.package.sha256}. Nothing is kept.`);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  } else if (command === "publish") {
    await publish({ api: api(), root, asked, env });
  } else if (command === "keygen") {
    keygen(resolve(args[0]));
  } else if (command === "open") {
    const candidate = open({ sealed: resolve(args[0]), privateKey: readFileSync(resolve(args[1])), out: resolve(args[2]) });
    console.log(`Opened ${candidate.package.file} from ${candidate.commit}, SHA-256 ${candidate.package.sha256}.`);
  } else if (command === "record") {
    const names = ["product-id", "submission-id", "run-id", "market", "audience", "price", "availability"];
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, options: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
    });
    if (names.some((name) => !values[name]) || positionals.length !== 2) {
      refuse(`record takes <opened> <store proof> and --${names.join(", --")}.`);
    }
    console.log(writeRecord({
      root, opened: resolve(positionals[0]), proof: resolve(positionals[1]), runId: values["run-id"],
      productId: values["product-id"], submissionId: values["submission-id"], market: values.market,
      audience: values.audience, price: values.price, availability: values.availability,
    }));
  } else {
    refuse(`Unknown command: ${command}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error instanceof Refused ? `Refused: ${error.message}` : error);
    process.exitCode = 1;
  }
}
