// Sends the candidate a person chose to the Microsoft Store, and announces it on
// GitHub only once the Store reports that submission published. STABLE.md says how
// to run it. It needs Node, git, a full clone and the msstore CLI (0.4.5).
//
//   submit <folder with the downloaded candidate>   in the Stable release workflow
//   waiting                                         says whether a submission is followed
//   certify                                         in the Stable certification workflow
//
// Until then the release is a draft, which only this repository's writers see. A
// hidden line at its end names the Store submission it waits for.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { github, Refused } from "./alpha.mjs";
import {
  checkCandidate, checkEnvironment, checkNewest, checkSource, gate, notesAt, open, parseProductId, releasesAndTags,
  showAsLatest, SIZE_LIMIT, stableNotes, standing,
} from "./stable.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// Partner Center's limit for "What's new in this version".
const NOTES_LIMIT = 1500;
const AUDIENCE = "api://AzureADTokenExchange";
const FAILED = ["CommitFailed", "PreProcessingFailed", "CertificationFailed", "ReleaseFailed", "PublishFailed", "Canceled"];
/** A submission of our own that a new upload may take the place of. */
const REPLACEABLE = ["PendingCommit", ...FAILED];

const refuse = (message) => {
  throw new Refused(message);
};
const digest = (text) => createHash("sha256").update(text).digest("hex");

const MARK = /\n<!-- talaris-store (\{.*\}) -->\s*$/;
export function markOf(release) {
  const found = MARK.exec((release.body ?? "").replace(/\r\n/g, "\n"));
  return found ? JSON.parse(found[1]) : null;
}
const marked = (notes, mark) => `${notes.replace(MARK, "")}\n<!-- talaris-store ${JSON.stringify(mark)} -->\n`;

/** Everything GitHub needs on each change of a draft, or it may rename its tag. */
const fields = (release, mark) => ({
  tag_name: release.tag_name,
  target_commitish: release.target_commitish,
  name: release.name,
  body: marked(release.body, mark),
  prerelease: false,
});
const remark = (api, release, mark) => api.json("PATCH", `releases/${release.id}`, { ...fields(release, mark), draft: true });

const notesFor = (root, productId, request) =>
  stableNotes({ root, request, record: { store: { productId }, installed: { version: request.windows } } });

/**
 * A draft is used only while it still is what this workflow wrote for the commit
 * and candidate run its hidden line names: same tag, name, words and target, and
 * no attached file. Anything else is left as it is.
 */
async function verified({ api, root, productId, repository, release, held, mainRef, previewBase }) {
  const mark = markOf(release);
  const request = { tag: `v${mark.version}`, version: mark.version, commit: mark.commit, windows: `${mark.version}.0` };
  checkSource({ root, request, mainRef, previewBase });
  await checkCandidate({ api, request, runId: mark.run, repository, expired: true });
  const body = marked(notesFor(root, productId, request), mark);
  const state = standing(held, request, body);
  if (state.release?.id !== release.id) refuse(`Release ${release.id} is not the ${request.tag} release its hidden line names.`);
  return { request, body, held: state };
}

const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
};

/** A digest of what must come back unchanged from the published submission. */
function pricingOf(submission) {
  const { PriceId, MarketSpecificPricings } = submission.Pricing ?? {};
  if (PriceId !== "Free" || !MarketSpecificPricings) {
    refuse(`Submission ${submission.Id} shows the price ${PriceId ?? "nothing"}, not Free with its markets.`);
  }
  return digest(JSON.stringify(sorted({ PriceId, MarketSpecificPricings })));
}

/** A fresh token each time: GitHub's last only minutes, less than an upload. */
async function idToken(env, request) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    refuse("This job is offered no sign-in token. It needs id-token: write.");
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", AUDIENCE);
  const response = await request(url, { headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  if (!response.ok) refuse(`GitHub answered ${response.status} to the request for a sign-in token.`);
  const { value } = await response.json();
  process.stdout.write(`::add-mask::${value}\n`);
  return value;
}

/**
 * Runs msstore with a token of its own and none of the job's other credentials.
 * @param {Record<string, string | undefined>} env
 * @param {{ run?: (file: string, args: string[], options: { env: Record<string, string> }) => string,
 *   request?: (url: URL, init?: RequestInit) => Promise<Response> }} [with_]
 */
export function msstoreCli(env, { run = execFileSync, request = fetch } = {}) {
  const passed = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(GITHUB_TOKEN$|ACTIONS_|STORE_CANDIDATE_PRIVATE_KEY$)/.test(key)),
  );
  return async (args) =>
    run("msstore", args, {
      encoding: "utf8",
      env: { ...passed, MSSTORE_CLIENT_ASSERTION: await idToken(env, request) },
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 32 * 1024 * 1024,
    });
}

async function signIn(exec, env) {
  for (const name of ["STORE_TENANT_ID", "STORE_SELLER_ID", "STORE_CLIENT_ID"]) {
    if (!env[name]) refuse(`The ${name} variable of the stable-release environment is not set.`);
  }
  await exec([
    "reconfigure", "--tenantId", env.STORE_TENANT_ID, "--sellerId", env.STORE_SELLER_ID,
    "--clientId", env.STORE_CLIENT_ID, "--clientAssertion",
  ]);
  // Only after signing in: before that the command fails.
  await exec(["settings", "--enableTelemetry", "false"]);
}

function storeFor(exec, productId, temporary) {
  const read = async (args) => {
    const text = await exec(args);
    return JSON.parse(text.slice(text.indexOf("{")));
  };
  return {
    app: () => read(["apps", "get", productId]),
    /** The pending submission, or the published one when none is pending. */
    submission: () => read(["submission", "get", productId]),
    // Deletes a pending submission first, so ask what is pending before calling.
    upload: (file) => exec(["publish", file, "--appId", productId, "--noCommit", "--replacePackages"]),
    update: (submission) => {
      const file = join(temporary, "submission.json");
      writeFileSync(file, JSON.stringify(submission));
      return exec(["submission", "update", productId, file]);
    },
    commit: () => exec(["submission", "publish", productId]),
  };
}

/** The downloaded candidate, opened and held to what the run and the commit say of it. */
function openCandidate({ folder, privateKey, out, request, identity, candidate, notes }) {
  const sealed = readdirSync(folder).filter((name) => name.endsWith(".candidate"));
  if (sealed.length !== 1) refuse(`Expected one sealed candidate, found ${sealed.length}.`);
  const opened = open({ sealed: join(folder, sealed[0]), privateKey, out });
  const problems = [
    opened.version !== request.version && "is another version",
    opened.commit !== request.commit && "is of another commit",
    ["name", "publisher", "publisherDisplayName"].some((key) => opened.identity?.[key] !== identity[key]) && "has another identity",
    opened.package.file !== `Talaris_${request.windows}_x64.msix` && "names another package",
    opened.package.sha256 !== candidate.sha256 && "is not the package its run named",
    !(opened.package.bytes < SIZE_LIMIT) && "is over the size limit",
    opened.notesSha256 !== digest(notes) && "has other release notes than the commit",
  ].filter(Boolean);
  if (problems.length) refuse(`The candidate ${problems.join(", and ")}.`);
  return join(out, opened.package.file.replace(/\.msix$/, ".msixupload"));
}

/**
 * Uploads the chosen candidate, sets its notes and publish mode, and commits it.
 * Nothing is committed unless the price and markets come back unchanged.
 */
export async function submit({ folder, privateKey, exec, log = console.log, ...options }) {
  const { api, root, asked, env } = options;
  if (asked.step !== "submit") refuse("Only the submit step sends to the Store.");
  const { request, identity, productId, candidate } = await gate({ ...options, live: true });
  const notes = notesAt(root, request.commit, request.version);
  if (notes.length > NOTES_LIMIT) refuse(`The release notes are ${notes.length} characters. The Store takes ${NOTES_LIMIT}.`);

  const held = await releasesAndTags(api);
  const { releases } = held;
  const check = (release) =>
    verified({ ...options, api, root, productId, repository: env.GITHUB_REPOSITORY, release, held });
  const own = releases.filter((release) => release.tag_name === request.tag);
  if (own.length > 1) refuse(`GitHub holds ${own.length} releases for ${request.tag}.`);
  if (own[0] && !markOf(own[0])) refuse(`Release ${own[0].id} is a draft for ${request.tag} that this workflow did not make.`);
  if (own[0]) await check(own[0]);
  const followed = releases.filter((release) => release.draft && markOf(release));

  const temporary = mkdtempSync(join(tmpdir(), "talaris-submit-"));
  try {
    const upload = openCandidate({ folder, privateKey, out: join(temporary, "opened"), request, identity, candidate, notes });
    await signIn(exec, env);
    const store = storeFor(exec, productId, temporary);

    const app = await store.app();
    const published = app.LastPublishedApplicationSubmission?.Id;
    if (!published) refuse("The product has no published submission. The first release is submitted in Partner Center.");
    const unannounced = followed.find((release) => markOf(release).submission === published);
    if (unannounced) refuse(`${unannounced.tag_name} is published in the Store but not on GitHub. Run Stable certification first.`);

    const pending = app.PendingApplicationSubmission?.Id ?? null;
    let pricing;
    if (pending) {
      const holder = followed.find((release) => [markOf(release).submission, markOf(release).replaces].includes(pending));
      if (!holder) refuse(`Partner Center already holds submission ${pending}, which this workflow did not make. Nothing was changed.`);
      const { Status } = await store.submission();
      if (!REPLACEABLE.includes(Status)) refuse(`Submission ${pending} is ${Status}. Wait until the Store has finished it.`);
      await check(holder);
      pricing = markOf(holder).pricing;
      // Said before the upload deletes it, so that nothing takes it for lost.
      if (holder.tag_name !== request.tag) await remark(api, holder, { ...markOf(holder), stopped: "replaced" });
    } else {
      pricing = pricingOf(await store.submission());
    }

    // Only a release this workflow itself announced ends the first hold.
    const announced = releases.some((release) => {
      const mark = !release.draft && markOf(release);
      return Boolean(mark) && release.tag_name === `v${mark.version}` && held.tags.get(release.tag_name) === mark.commit &&
        release.assets.length === 0;
    });
    const mode = announced ? "Immediate" : "Manual";
    const mark = {
      commit: request.commit, version: request.version, run: env.CANDIDATE, submission: null, replaces: pending, pricing,
    };
    const text = notesFor(root, productId, request);
    const wanted = {
      tag_name: request.tag,
      target_commitish: request.commit,
      name: `Talaris ${request.version}`,
      body: marked(text, mark),
      draft: true,
      prerelease: false,
    };
    const release = own[0]
      ? await api.json("PATCH", `releases/${own[0].id}`, wanted)
      : await api.json("POST", "releases", wanted);

    await store.upload(upload);
    const id = (await store.app()).PendingApplicationSubmission?.Id;
    if (!id) refuse("The upload left no submission in Partner Center.");
    await remark(api, release, { ...mark, submission: id });

    const unchanged = (submission) => {
      if (submission.Id !== id) refuse(`Partner Center now shows submission ${submission.Id}, not ${id}.`);
      if (pricingOf(submission) !== pricing) {
        refuse(`Submission ${id} would change the price or markets. It is not committed: look at it in Partner Center.`);
      }
      const packages = (submission.ApplicationPackages ?? []).filter((each) => each.FileStatus !== "PendingDelete");
      if (packages.length !== 1 || packages[0].FileName !== basename(upload)) {
        refuse(`Submission ${id} does not hold exactly the chosen package. It is not committed.`);
      }
    };
    const draft = await store.submission();
    unchanged(draft);
    const listing = draft.Listings?.["en-us"]?.BaseListing;
    if (!listing) refuse(`Submission ${id} has no en-us listing. It is not committed.`);
    listing.ReleaseNotes = notes;
    draft.TargetPublishMode = mode;
    await store.update(draft);

    const sent = await store.submission();
    unchanged(sent);
    const kept = sent.Listings?.["en-us"]?.BaseListing?.ReleaseNotes?.replace(/\r\n/g, "\n");
    if (kept !== notes || sent.TargetPublishMode !== mode) {
      refuse(`Submission ${id} did not keep the release notes and publish mode. It is not committed.`);
    }
    try {
      await store.commit();
    } catch (error) {
      refuse(`The Store did not commit submission ${id}. Look at it in Partner Center before any new run.\n${error.message}`);
    }
    log(`Submission ${id} of ${request.tag} is committed for certification.`);
    log(
      mode === "Manual"
        ? "This first update waits: select Publish now in Partner Center once it is certified."
        : "The Store publishes it once it is certified.",
    );
    return { id, mode, release: release.id };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** The drafts whose submission the Store has not finished with. */
export async function waiting(api) {
  return (await api.all("releases")).filter((release) => {
    const mark = release.draft && markOf(release);
    return Boolean(mark && mark.submission && !mark.stopped);
  });
}

/** Publishes on GitHub what the Store now serves. Everything else is left alone. */
export async function certify({ api, root, env, exec, log = console.log, mainRef, previewBase }) {
  if (!["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) || env.GITHUB_REF !== "refs/heads/main") {
    refuse("Certification is checked from main, on its schedule or by hand.");
  }
  await checkEnvironment(api);
  const followed = await waiting(api);
  if (!followed.length) return log("No submission is waiting.");
  const temporary = mkdtempSync(join(tmpdir(), "talaris-certify-"));
  try {
    await signIn(exec, env);
    const productId = parseProductId(env.STORE_PRODUCT_ID);
    const store = storeFor(exec, productId, temporary);
    for (const release of followed) {
      const mark = markOf(release);
      const app = await store.app();
      if (app.LastPublishedApplicationSubmission?.Id === mark.submission) {
        const held = await releasesAndTags(api);
        const draft = await verified({
          api, root, productId, repository: env.GITHUB_REPOSITORY, release, held, mainRef, previewBase,
        });
        checkNewest(held, draft.request);
        await showAsLatest(api, draft, log);
        continue;
      }
      const status = app.PendingApplicationSubmission?.Id === mark.submission ? (await store.submission()).Status : null;
      if (status && !FAILED.includes(status)) {
        log(`${release.tag_name}: submission ${mark.submission} is ${status}. GitHub is left as it was.`);
        continue;
      }
      // Said once: the next run no longer follows it.
      await remark(api, release, { ...mark, stopped: status ?? "gone" });
      refuse(`${release.tag_name}: submission ${mark.submission} is ${status ?? "no longer in Partner Center"}. Nothing is published on GitHub.`);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function main([command, folder], env) {
  const root = resolve(here, "..", "..");
  const api = github({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, url: env.GITHUB_API_URL });
  if (command === "submit") {
    const asked = { step: env.STEP, commit: env.COMMIT, version: env.VERSION };
    const privateKey = env.STORE_CANDIDATE_PRIVATE_KEY;
    if (!privateKey) refuse("The STORE_CANDIDATE_PRIVATE_KEY secret of the stable-release environment is not set.");
    await submit({ api, root, asked, env, folder: resolve(folder), privateKey, exec: msstoreCli(env) });
  } else if (command === "waiting") {
    const text = `waiting=${(await waiting(api)).length > 0}\n`;
    process.stdout.write(text);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, text);
  } else if (command === "certify") {
    await certify({ api, root, env, exec: msstoreCli(env) });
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
