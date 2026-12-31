// Sends the candidate a person chose to the Microsoft Store, and announces it on
// GitHub only once the Store reports that submission published. STABLE.md says how
// to run it. It needs Node, git, a full clone and, to submit, zip.
//
//   submit <folder with the downloaded candidate>   in the Stable release workflow
//   waiting                                         says whether a submission is followed
//   certify                                         in the Stable certification workflow
//
// Until then the release is a draft, which only this repository's writers see. A
// hidden line at its end names the Store submission it waits for, signed with the
// candidate key.
import { createHash, sign, verify } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { github, Refused } from "./alpha.mjs";
import {
  checkCandidate, checkEnvironment, checkNewest, checkSource, gate, notesAt, open, parseProductId, parsePublicKey,
  releasesAndTags, showAsLatest, SIZE_LIMIT, stableNotes, standing, zip,
} from "./stable.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// Partner Center's limit for "What's new in this version".
const NOTES_LIMIT = 1500;
const AUDIENCE = "api://AzureADTokenExchange";
const ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
// Microsoft's submission API: https://learn.microsoft.com/windows/uwp/monetize/manage-app-submissions
const STORE = "https://manage.devcenter.microsoft.com";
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

// Anyone who can edit a release can retype its hidden line, and only the submit
// job holds the key that signs what the line says of the product and submission.
// "stopped" is left out: the certification job, which adds it, cannot sign.
const claim = (productId, { commit, version, run, submission, replaces }) =>
  Buffer.from(JSON.stringify([productId, commit, version, run, submission, replaces]));
export const signed = (privateKey, productId, mark) => ({
  ...mark,
  signature: sign("sha256", claim(productId, mark), privateKey).toString("base64"),
});
const genuine = (key, productId, mark) =>
  Boolean(mark.signature) && verify("sha256", claim(productId, mark), key, Buffer.from(mark.signature, "base64"));
function checkSigned(key, productId, release) {
  if (!genuine(key, productId, markOf(release))) {
    refuse(`The submit step did not sign the hidden line of release ${release.id} (${release.tag_name}) as it reads now. Nothing was changed.`);
  }
}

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
 * and candidate run its hidden line names: same tag, name, words and target, no
 * attached file, the line signed, and still a draft. Anything else is left as it is.
 */
async function verified({ api, root, key, productId, repository, release, held, mainRef, previewBase }) {
  const mark = markOf(release);
  const request = { tag: `v${mark.version}`, version: mark.version, commit: mark.commit, windows: `${mark.version}.0` };
  checkSource({ root, request, mainRef, previewBase });
  await checkCandidate({ api, request, runId: mark.run, repository, expired: true });
  const body = marked(notesFor(root, productId, request), mark);
  const state = standing(held, request, body);
  if (state.release?.id !== release.id) refuse(`Release ${release.id} is not the ${request.tag} release its hidden line names.`);
  // Read again here: a draft somebody has since published must not be written.
  if (!state.release.draft) refuse(`Release ${release.id} (${request.tag}) is public. Nothing was written to it.`);
  checkSigned(key, productId, release);
  return { request, body, held: state };
}

const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
};

/** A digest of what must come back unchanged from the published submission. */
function pricingOf(submission) {
  const { priceId, marketSpecificPricings } = submission.pricing ?? {};
  if (priceId !== "Free" || !marketSpecificPricings) {
    refuse(`Submission ${submission.id} shows the price ${priceId ?? "nothing"}, not Free with its markets.`);
  }
  return digest(JSON.stringify(sorted({ priceId, marketSpecificPricings })));
}

/** GitHub's token for this job, which Microsoft Entra takes in place of a secret. */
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
 * Signs in once, for longer than a job may run, and names every submission it
 * reads, writes or deletes by its ID: one somebody else opens is never touched.
 */
async function storeFor(env, productId, request) {
  for (const name of ["STORE_TENANT_ID", "STORE_CLIENT_ID"]) {
    if (!env[name]) refuse(`The ${name} variable of the stable-release environment is not set.`);
  }
  const answered = async (response, what) => {
    if (response.ok) return response.text();
    const message = `${what} answered ${response.status}: ${(await response.text()).slice(0, 500)}`;
    throw Object.assign(new Refused(message), { status: response.status });
  };
  const signedIn = await request(`https://login.microsoftonline.com/${env.STORE_TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.STORE_CLIENT_ID,
      client_assertion_type: ASSERTION,
      client_assertion: await idToken(env, request),
      scope: `${STORE}/.default`,
    }),
  });
  const { access_token: token } = JSON.parse(await answered(signedIn, "Microsoft Entra"));
  process.stdout.write(`::add-mask::${token}\n`);

  const call = async (method, path, body) => {
    const response = await request(`${STORE}/v1.0/my/applications/${productId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    const text = await answered(response, `The Store, to ${method} ${path || "the product"},`);
    return text ? JSON.parse(text) : null;
  };
  return {
    app: () => call("GET", ""),
    get: (id) => call("GET", `/submissions/${id}`),
    /** A copy of the published submission. The Store refuses while another is pending. */
    create: () => call("POST", "/submissions"),
    update: (submission) => call("PUT", `/submissions/${submission.id}`, submission),
    remove: (id) => call("DELETE", `/submissions/${id}`),
    commit: (id) => call("POST", `/submissions/${id}/commit`),
    async upload(address, file) {
      // The address carries its own signature, so it is never printed, and a bare
      // "+" in it would be read as a space. Without a recent x-ms-version the
      // signature's own age limits the size of one upload.
      const response = await request(address.replaceAll("+", "%2B"), {
        method: "PUT",
        headers: { "x-ms-blob-type": "BlockBlob", "x-ms-version": "2021-08-06", "content-type": "application/zip" },
        body: readFileSync(file),
      });
      if (!response.ok) refuse(`The Store's file upload answered ${response.status}.`);
    },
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
 * Makes a submission for the chosen candidate, with its notes and publish mode,
 * uploads it and commits it.
 * Nothing is committed unless the price and markets come back unchanged.
 */
export async function submit({ folder, privateKey, http = fetch, log = console.log, ...options }) {
  const { api, root, asked, env } = options;
  if (asked.step !== "submit") refuse("Only the submit step sends to the Store.");
  const { request, identity, productId, candidate } = await gate({ ...options, live: true });
  const notes = notesAt(root, request.commit, request.version);
  if (notes.length > NOTES_LIMIT) refuse(`The release notes are ${notes.length} characters. The Store takes ${NOTES_LIMIT}.`);

  const held = await releasesAndTags(api);
  const { releases } = held;
  const check = (release) =>
    verified({ ...options, api, root, key: privateKey, productId, repository: env.GITHUB_REPOSITORY, release, held });
  const own = releases.filter((release) => release.tag_name === request.tag);
  if (own.length > 1) refuse(`GitHub holds ${own.length} releases for ${request.tag}.`);
  if (own[0] && !markOf(own[0])) refuse(`Release ${own[0].id} is a draft for ${request.tag} that this workflow did not make.`);
  if (own[0]) await check(own[0]);
  const followed = releases.filter((release) => release.draft && markOf(release));

  const temporary = mkdtempSync(join(tmpdir(), "talaris-submit-"));
  try {
    const upload = openCandidate({ folder, privateKey, out: join(temporary, "opened"), request, identity, candidate, notes });
    const store = await storeFor(env, productId, http);

    const app = await store.app();
    const published = app.lastPublishedApplicationSubmission?.id;
    if (!published) refuse("The product has no published submission. The first release is submitted in Partner Center.");
    const unannounced = followed.find((release) => markOf(release).submission === published);
    if (unannounced) refuse(`${unannounced.tag_name} is published in the Store but not on GitHub. Run Stable certification first.`);

    const pending = app.pendingApplicationSubmission?.id ?? null;
    if (pending) {
      const holder = followed.find((release) => [markOf(release).submission, markOf(release).replaces].includes(pending));
      if (!holder) refuse(`Partner Center already holds submission ${pending}, which this workflow did not make. Nothing was changed.`);
      const { status } = await store.get(pending);
      if (!REPLACEABLE.includes(status)) refuse(`Submission ${pending} is ${status}. Wait until the Store has finished it.`);
      await check(holder);
      // Said before it is deleted, so that nothing takes it for lost.
      if (holder.tag_name !== request.tag) await remark(api, holder, { ...markOf(holder), stopped: "replaced" });
    }
    const pricing = pricingOf(await store.get(published));

    // Only a submission this workflow made for this product, that the Store then
    // published and GitHub announced, ends the first hold. The line is signed as
    // soon as the submission exists, so it says nothing of publication.
    const wentOut = async (submission) => {
      if (submission === published) return true;
      try {
        return (await store.get(submission)).status === "Published";
      } catch (error) {
        if (error.status !== 404) throw error;
        return false;
      }
    };
    let announced = false;
    for (const release of releases) {
      const mark = !release.draft && markOf(release);
      const ours = Boolean(mark && mark.submission && !mark.stopped) && genuine(privateKey, productId, mark) &&
        release.tag_name === `v${mark.version}` && held.tags.get(release.tag_name) === mark.commit &&
        release.assets.length === 0;
      if (ours && (await wentOut(mark.submission))) {
        announced = true;
        break;
      }
    }
    const mode = announced ? "Immediate" : "Manual";
    const mark = { commit: request.commit, version: request.version, run: env.CANDIDATE, submission: null, replaces: pending };
    const text = notesFor(root, productId, request);
    const wanted = {
      tag_name: request.tag,
      target_commitish: request.commit,
      name: `Talaris ${request.version}`,
      body: marked(text, signed(privateKey, productId, mark)),
      draft: true,
      prerelease: false,
    };
    const release = own[0]
      ? await api.json("PATCH", `releases/${own[0].id}`, wanted)
      : await api.json("POST", "releases", wanted);

    if (pending) await store.remove(pending);
    const created = await store.create();
    const { id } = created;
    await remark(api, release, signed(privateKey, productId, { ...mark, submission: id }));

    const name = basename(upload);
    const samePricing = (submission) => {
      if (submission.id !== id) refuse(`Partner Center now shows submission ${submission.id}, not ${id}.`);
      if (pricingOf(submission) !== pricing) {
        refuse(`Submission ${id} would change the price or markets. It is not committed: look at it in Partner Center.`);
      }
    };
    const listing = created.listings?.["en-us"]?.baseListing;
    if (!listing) refuse(`Submission ${id} has no en-us listing. It is not committed.`);
    samePricing(created);
    listing.releaseNotes = notes;
    created.targetPublishMode = mode;
    // The published packages come along in the copy, and go. The two minimums are
    // required, and only Windows 8 apps have a use for them.
    created.applicationPackages = [
      ...(created.applicationPackages ?? [])
        .filter((each) => each.fileStatus !== "PendingUpload")
        .map((each) => ({ ...each, fileStatus: "PendingDelete" })),
      { fileName: name, fileStatus: "PendingUpload", minimumDirectXVersion: "None", minimumSystemRam: "None" },
    ];
    await store.update(created);
    zip(dirname(upload), "upload.zip", [name]);
    await store.upload(created.fileUploadUrl, join(dirname(upload), "upload.zip"));

    const sent = await store.get(id);
    samePricing(sent);
    const packages = (sent.applicationPackages ?? []).filter((each) => each.fileStatus !== "PendingDelete");
    if (packages.length !== 1 || packages[0].fileName !== name) {
      refuse(`Submission ${id} does not hold exactly the chosen package. It is not committed.`);
    }
    const kept = sent.listings?.["en-us"]?.baseListing?.releaseNotes?.replace(/\r\n/g, "\n");
    if (kept !== notes || sent.targetPublishMode !== mode) {
      refuse(`Submission ${id} did not keep the release notes and publish mode. It is not committed.`);
    }
    const look = "Look at it in Partner Center before any new run.";
    const unknown = `It is unknown whether the Store committed submission ${id}. ${look}`;
    const rejected = `The Store did not commit submission ${id}. ${look}`;
    let committed;
    try {
      committed = await store.commit(id);
    } catch (error) {
      // Only a refusal of the request says nothing happened.
      refuse(`${error.status >= 400 && error.status < 500 ? rejected : unknown}\n${error.message}`);
    }
    if (committed?.status === "CommitFailed") refuse(`${rejected}\nIt answered CommitFailed.`);
    if (committed?.status !== "CommitStarted") refuse(`${unknown}\nIt answered ${committed?.status ?? "no status"}.`);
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
export async function certify({ api, root, env, http = fetch, log = console.log, mainRef, previewBase }) {
  if (!["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) || env.GITHUB_REF !== "refs/heads/main") {
    refuse("Certification is checked from main, on its schedule or by hand.");
  }
  await checkEnvironment(api);
  const followed = await waiting(api);
  if (!followed.length) return log("No submission is waiting.");
  const productId = parseProductId(env.STORE_PRODUCT_ID);
  const key = parsePublicKey(env.STORE_CANDIDATE_KEY);
  const store = await storeFor(env, productId, http);
  const check = (release, held) =>
    verified({ api, root, key, productId, repository: env.GITHUB_REPOSITORY, release, held, mainRef, previewBase });
  for (const release of followed) {
    const mark = markOf(release);
    const app = await store.app();
    if (app.lastPublishedApplicationSubmission?.id === mark.submission) {
      const held = await releasesAndTags(api);
      const draft = await check(release, held);
      checkNewest(held, draft.request);
      await showAsLatest(api, draft, log);
      continue;
    }
    const pending = app.pendingApplicationSubmission?.id === mark.submission;
    const status = pending ? (await store.get(mark.submission)).status : null;
    if (status && !FAILED.includes(status)) {
      log(`${release.tag_name}: submission ${mark.submission} is ${status}. GitHub is left as it was.`);
      continue;
    }
    await check(release, await releasesAndTags(api));
    // Said once: the next run no longer follows it.
    await remark(api, release, { ...mark, stopped: status ?? "gone" });
    refuse(`${release.tag_name}: submission ${mark.submission} is ${status ?? "no longer in Partner Center"}. Nothing is published on GitHub.`);
  }
}

async function main([command, folder], env) {
  const root = resolve(here, "..", "..");
  const api = github({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, url: env.GITHUB_API_URL });
  if (command === "submit") {
    const asked = { step: env.STEP, commit: env.COMMIT, version: env.VERSION };
    const privateKey = env.STORE_CANDIDATE_PRIVATE_KEY;
    if (!privateKey) refuse("The STORE_CANDIDATE_PRIVATE_KEY secret of the stable-release environment is not set.");
    await submit({ api, root, asked, env, folder: resolve(folder), privateKey });
  } else if (command === "waiting") {
    const text = `waiting=${(await waiting(api)).length > 0}\n`;
    process.stdout.write(text);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, text);
  } else if (command === "certify") {
    await certify({ api, root, env });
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
