// Intent (the approved release plan): only a person starts a stable release, from
// main; the Store package has the Partner Center identity and is never readable
// by the public; GitHub announces it only after a free public Store launch of that
// very package in the Philippines is on record, from an environment only main can
// use; and a
// retry never moves a tag, replaces a release or builds again.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { github } from "../../../scripts/msix/alpha.mjs";
import { TEST_PUBLISHER } from "../../../scripts/msix/checks.mjs";
import { candidateName, gate, keygen, open, parsePublicKey, publish, rehearse, sealBuild, writeRecord } from "../../../scripts/msix/stable.mjs";
import { certify, markOf, signed, submit } from "../../../scripts/msix/stable-submit.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "talaris-stable-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// A small history of this repository's shape, with its real inputs and notes.
const root = join(scratch, "repo");
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const commit = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "change");
  return git("rev-parse", "HEAD");
};
const real = (path: string) => readFileSync(join(repo, path), "utf8").replace(/\r\n/g, "\n");
const inputs = JSON.parse(real("scripts/release-inputs.json"));
const versioned = (version: string) => ({
  "apps/desktop/src-tauri/tauri.conf.json": JSON.stringify({ version }),
  "apps/desktop/src-tauri/Cargo.toml": `[package]\nversion = "${version}"\n`,
  "apps/desktop/package.json": JSON.stringify({ version }),
});
mkdirSync(root);
git("init", "-q", "-b", "main");
const notesText = real("scripts/msix/release-notes.md");
const tooOld = commit({ ...versioned("1.0.0"), "scripts/msix/release-notes.md": notesText });
const previewBase = commit({});
const oldWorkflows = commit({ "apps/x": "1" });
const good = commit({ ".github/workflows/stable.yml": "name: Stable release\n" });
const unchecked = commit({ "apps/x": "2" });
git("switch", "-q", "-c", "side");
const offMain = commit({ "apps/x": "3" });
git("switch", "-q", "main");
const notes = notesText.split("## 1.0.0\n\n")[1].trim();

// The shapes Partner Center gives; the reserved values do not exist yet.
const identity = {
  name: "12345ExamplePublisher.Talaris",
  publisher: "CN=1A2B3C4D-1111-2222-3333-444455556666",
  publisherDisplayName: "Example Publisher",
};
const keys = join(scratch, "keys");
keygen(keys);
const publicKey = readFileSync(join(keys, "candidate-public.pem"), "utf8");
const privateKey = readFileSync(join(keys, "candidate-private.pem"), "utf8");
const env = {
  GITHUB_SHA: "d".repeat(40),
  STORE_PRODUCT_ID: "9NBLGGH4R315",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: "o/r",
  STORE_IDENTITY_NAME: identity.name,
  STORE_PUBLISHER: identity.publisher,
  STORE_PUBLISHER_DISPLAY_NAME: identity.publisherDisplayName,
  STORE_CANDIDATE_KEY: publicKey,
};
const packageSha = sha("the package the Store was given");
const asked = { step: "promote", commit: good, version: "1.0.0" };

const checks = [
  { workflow: "ci.yml", runId: 5001, attempt: 1 },
  { workflow: "release.yml", runId: 5002, attempt: 1 },
];

const record = () => ({
  version: "1.0.0",
  commit: good,
  checks: checks.map((check) => ({ ...check })),
  identity: { ...identity },
  package: { file: "Talaris_1.0.0.0_x64.msix", sha256: packageSha, bytes: 50_864_872 },
  notesSha256: sha(notes),
  candidateRunId: 7001,
  store: {
    productId: "9NBLGGH4R315",
    submissionId: "1152921505695000000",
    market: "PH",
    audience: "public",
    price: "free",
    availability: "published",
  },
  installed: {
    name: identity.name,
    publisher: identity.publisher,
    version: "1.0.0.0",
    packageFamilyName: `${identity.name}_8wekyb3d8bbwe`,
    signatureKind: "Store",
  },
});
let branches = 0;
/** A main whose tip holds these records, as merged pull requests would leave it. */
const mainWith = (files: Record<string, unknown> = { "1.0.0": record() }) => {
  const branch = `main-${++branches}`;
  git("switch", "-q", "-c", branch, unchecked);
  commit(Object.fromEntries(Object.entries(files).map(([v, value]) => [`release-records/v${v}.json`, JSON.stringify(value)])));
  git("switch", "-q", "main");
  return branch;
};
const recorded = mainWith();

type Release = { id: number; tag_name: string; name?: string; body?: string; draft: boolean; prerelease: boolean; target_commitish?: string; assets: unknown[] };
const protectedEnvironment = {
  can_admins_bypass: false,
  protection_rules: [{ type: "branch_policy" }],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
};
type World = {
  releases?: Release[];
  tags?: Record<string, string>;
  checks?: Record<string, string>;
  environment?: object | null;
  branches?: string[];
  run?: object;
  artifacts?: string[];
  pulls?: object[];
  expired?: boolean;
  /** Candidate runs of this workflow, and the first attempt of a rerun one. */
  builds?: object[];
  first?: object;
  checkRun?: object;
  main?: string;
  draftDrift?: object;
  shownDrift?: object;
};

/** Stands for the GitHub routes the release reads and writes. */
async function standIn(world: World = {}) {
  const state = {
    releases: world.releases ?? [],
    tags: world.tags ?? {},
    writes: [] as string[],
    failOnce: "",
    latest: null as number | null,
  };
  let next = 100;
  const run = {
    id: 7001, path: ".github/workflows/stable.yml", event: "workflow_dispatch", head_branch: "main", run_attempt: 1,
    conclusion: "success", head_repository: { full_name: "o/r" }, ...world.run,
  };
  const artifacts = world.artifacts ?? [candidateName(asked, packageSha)];
  const environment = world.environment === undefined ? protectedEnvironment : world.environment;
  const read = async (request: IncomingMessage) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    return parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null;
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://stand.in");
    const path = url.pathname.replace("/repos/o/r/", "");
    const body = await read(request);
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.method !== "GET") {
      const write = `${request.method} ${path.replace(/\d+/g, "N")}`;
      if (state.failOnce === write) {
        state.failOnce = "";
        return send(502, { message: "Server Error" });
      }
      state.writes.push(write);
    }
    let found: RegExpExecArray | null;
    if (path === "releases" && request.method === "GET") return send(200, state.releases);
    if (path === "releases") {
      const release = { ...body, id: next++, assets: [] };
      state.releases.push(release);
      return send(201, { ...release, ...world.draftDrift });
    }
    if (path === "releases/latest") return state.latest ? send(200, { id: state.latest }) : send(404, {});
    if ((found = /^releases\/(\d+)$/.exec(path))) {
      const release = state.releases.find((r) => r.id === Number(found![1]))!;
      if (request.method === "PATCH") {
        Object.assign(release, body);
        if (body.make_latest === "true") state.latest = release.id;
        // GitHub makes a release's tag only when the release stops being a draft.
        if (body.draft === false) state.tags[release.tag_name] ??= release.target_commitish!;
      }
      return send(200, request.method === "GET" ? { ...release, ...world.shownDrift } : release);
    }
    if (path === "git/ref/heads/main") return send(200, { object: { sha: world.main ?? env.GITHUB_SHA } });
    if (path === "actions/workflows/stable.yml/runs") return send(200, { workflow_runs: world.builds ?? [] });
    if (path === "actions/runs/6001/attempts/1") return send(200, world.first);
    if (path === `actions/runs/${run.id}/attempts/1`) return send(200, { ...run, run_attempt: 1, ...world.first });
    if ((found = /^actions\/runs\/(500[12])\/attempts\/1$/.exec(path))) {
      const workflow = found[1] === "5001" ? "ci.yml" : "release.yml";
      return send(200, {
        path: `.github/workflows/${workflow}`, head_sha: good, event: "push", head_branch: "main", conclusion: "success",
        ...world.checkRun,
      });
    }
    if (path === "git/matching-refs/tags/") {
      return send(200, Object.entries(state.tags).map(([tag, at]) => ({ ref: `refs/tags/${tag}`, object: { sha: at, type: "commit" } })));
    }
    if (path === "git/refs") {
      const tag = body.ref.replace("refs/tags/", "");
      if (tag in state.tags) return send(422, { message: "Reference already exists" });
      state.tags[tag] = body.sha;
      return send(201, {});
    }
    if ((found = /^git\/ref\/tags\/(.+)$/.exec(path))) return send(200, { object: { sha: state.tags[found[1]] } });
    if ((found = /^actions\/workflows\/(.+)\/runs$/.exec(path))) {
      const head_sha = url.searchParams.get("head_sha")!;
      const conclusion = world.checks?.[`${found[1]} ${head_sha}`] ?? (head_sha === unchecked ? undefined : "success");
      const id = found[1] === "ci.yml" ? 5001 : 5002;
      return send(200, { workflow_runs: conclusion ? [{ id, run_attempt: 1, head_sha, run_number: 7, status: "completed", conclusion }] : [] });
    }
    if (path === "environments/stable-release") return environment ? send(200, environment) : send(404, {});
    if (path === "environments/stable-release/deployment-branch-policies") {
      return send(200, { branch_policies: (world.branches ?? ["main"]).map((name) => ({ name, type: "branch" })) });
    }
    if (path === `actions/runs/${run.id}`) return send(200, run);
    if (path === `actions/runs/${run.id}/artifacts`) {
      return send(200, { artifacts: artifacts.map((name) => ({ name, expired: world.expired ?? false })) });
    }
    if (/^commits\/[0-9a-f]{40}\/pulls$/.test(path)) {
      return send(200, world.pulls ?? [{ merged_at: "2026-12-28T00:00:00Z", base: { ref: "main" } }]);
    }
    send(404, {});
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  server.unref();
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, api: github({ repository: "o/r", token: "t", url: address }) };
}

type Ask = { change?: object; world?: World; run?: object; live?: boolean; mainRef?: string; now?: number };
const ask = async ({ change = {}, world = {}, run = {}, live = true, mainRef = recorded, now }: Ask = {}) => {
  const { api, state } = await standIn(world);
  try {
    return await gate({ api, root, asked: { ...asked, ...change }, env: { ...env, ...run }, live, mainRef, previewBase, now });
  } finally {
    assert.deepEqual(state.writes, [], "a check must write nothing");
  }
};
const candidate = (options: Ask = {}) =>
  ask({ mainRef: unchecked, ...options, change: { step: "candidate", ...options.change } });

test("only a first manual run from main is obeyed", async () => {
  await assert.rejects(ask({ run: { GITHUB_EVENT_NAME: "push" } }), /Only a manual run/);
  await assert.rejects(ask({ run: { GITHUB_EVENT_NAME: "pull_request" } }), /Only a manual run/);
  await assert.rejects(ask({ run: { GITHUB_REF: "refs/heads/side" } }), /from main/);
  await assert.rejects(ask({ run: { GITHUB_RUN_ATTEMPT: "2" } }), /rerun/);
});

test("a run that main has moved past is refused", async () => {
  await assert.rejects(ask({ world: { main: "e".repeat(40) } }), /main moved to e{40} after this run started/);
});

test("the version is a stable X.Y.Z and the commit is typed in full", async () => {
  for (const version of ["1.0.0.1", "1.0.0.0", "1.0.0-alpha.1", "v1.0.0", "0.9.0", "1.00.0", "1.0.65536", ""]) {
    await assert.rejects(candidate({ change: { version } }), /A stable version is X\.Y\.Z/, version);
  }
  await assert.rejects(candidate({ change: { commit: good.slice(0, 7) } }), /all 40 characters/);
  await assert.rejects(candidate({ change: { step: "publish" } }), /candidate or promote/);
});

test("a stale or unchecked commit is refused", async () => {
  await assert.rejects(candidate({ change: { commit: offMain } }), /not a commit on main/);
  await assert.rejects(candidate({ change: { commit: tooOld } }), /older than preview packaging/);
  await assert.rejects(candidate({ change: { commit: oldWorkflows } }), /workflow files changed on main/);
  await assert.rejects(candidate({ change: { version: "1.0.1" } }), /holds version 1\.0\.0/);
  await assert.rejects(candidate({ change: { commit: unchecked } }), /ci\.yml has not passed .*no run/);
  await assert.rejects(candidate({ world: { checks: { [`release.yml ${good}`]: "failure" } } }), /release\.yml has not passed .*failure/);
});

test("a live candidate takes only Partner Center's identity and a public key", async () => {
  const wrong: [object, RegExp][] = [
    [{ STORE_IDENTITY_NAME: "Talaris.LocalTest" }, /STORE_IDENTITY_NAME/],
    [{ STORE_IDENTITY_NAME: "" }, /STORE_IDENTITY_NAME/],
    [{ STORE_PUBLISHER: TEST_PUBLISHER }, /STORE_PUBLISHER must/],
    [{ STORE_PUBLISHER: "CN=Example" }, /STORE_PUBLISHER must/],
    [{ STORE_PUBLISHER_DISPLAY_NAME: "Talaris Local Test" }, /DISPLAY_NAME/],
    [{ STORE_CANDIDATE_KEY: privateKey }, /public key/],
    [{ STORE_CANDIDATE_KEY: undefined }, /public key/],
  ];
  for (const [run, reason] of wrong) await assert.rejects(candidate({ run }), reason);
  assert.deepEqual((await candidate()).identity, identity);
  // A rehearsal needs none of them.
  assert.equal((await candidate({ live: false, run: { STORE_IDENTITY_NAME: "", STORE_CANDIDATE_KEY: "" } })).request.windows, "1.0.0.0");
});

test("a version already released or passed is not built again", async () => {
  await assert.rejects(candidate({ world: { tags: { "v1.0.0": good } } }), /already exists\. Raise the version/);
  await assert.rejects(candidate({ world: { tags: { "v1.2.0": good } } }), /v1\.2\.0 is newer/);
  // Alphas of this version do not stand in its way.
  await candidate({ world: { tags: { "v1.0.0-alpha.1": good } } });
});

test("a version that was built once is not built again, even when its artifact is gone", async () => {
  const run = { id: 6001, run_attempt: 1, conclusion: "success", display_title: "Stable candidate 1.0.0 live" };
  await assert.rejects(candidate({ world: { builds: [run] } }), /already has a candidate, from run 6001/);
  // A later rerun's failure does not hide that the first attempt built.
  const rerun = { ...run, run_attempt: 2, conclusion: "failure" };
  await assert.rejects(candidate({ world: { builds: [rerun], first: run } }), /already has a candidate, from run 6001/);
  await assert.rejects(candidate({ mainRef: recorded }), /already has a release record/);
  await assert.rejects(candidate({ now: Date.now() + 81 * 86_400_000 }), /set more than 80 days ago/);
  // Rehearsals, failed builds and other versions use up nothing.
  await candidate({
    world: {
      builds: [
        { ...run, display_title: "Stable candidate 1.0.0" },
        { ...run, display_title: "Stable candidate 1.0.1 live" },
        { ...run, conclusion: "failure" },
      ],
    },
  });
});

test("a promotion rehearsal runs every check, shows the Store link and writes nothing", async () => {
  const { request, body } = await ask({ live: false });
  if (typeof body !== "string") throw new Error("Expected promotion notes, not a candidate result");
  assert.equal(request.tag, "v1.0.0");
  assert.ok(body.includes("https://apps.microsoft.com/detail/9NBLGGH4R315"));
  await assert.rejects(ask({ live: false, run: { STORE_PRODUCT_ID: "" } }), /STORE_PRODUCT_ID must be/);
  await assert.rejects(ask({ live: false, mainRef: unchecked }), /missing or is not JSON/);
});

test("promotion needs an environment only main can use", async () => {
  const wrong: [World, RegExp][] = [
    [{ environment: null }, /does not exist/],
    [{ environment: { ...protectedEnvironment, can_admins_bypass: true } }, /can bypass/],
    [{ environment: { ...protectedEnvironment, deployment_branch_policy: null } }, /from main only/],
    [{ branches: ["main", "release/*"] }, /from main only/],
  ];
  for (const [world, reason] of wrong) await assert.rejects(ask({ world }), reason);
});

test("a record that does not show the public Store launch of this candidate is refused", async () => {
  const wrong: [RegExp, (r: ReturnType<typeof record>) => void][] = [
    [/another version/, (r) => (r.version = "1.0.1")],
    [/another commit/, (r) => (r.commit = unchecked)],
    [/another identity than/, (r) => (r.identity.name = "Other.Talaris")],
    [/no package SHA-256/, (r) => (r.package.sha256 = "")],
    [/size outside the limit/, (r) => (r.package.bytes = 100_000_000)],
    [/other release notes/, (r) => (r.notesSha256 = sha("other words"))],
    [/another Store product/, (r) => (r.store.productId = "9WZDNCRFHVN5")],
    [/lacks the checks/, (r) => r.checks.pop()],
    [/launch market, PH/, (r) => (r.store.market = "US")],
    [/not of a public submission/, (r) => (r.store.audience = "private")],
    [/not of a free product/, (r) => (r.store.price = "paid")],
    [/not published/, (r) => (r.store.availability = "held")],
    [/no submission ID/, (r) => (r.store.submissionId = "")],
    [/the Store did not sign/, (r) => (r.installed.signatureKind = "None")],
    [/another installed identity/, (r) => (r.installed.publisher = TEST_PUBLISHER)],
    [/installed version 1\.0\.1\.0/, (r) => (r.installed.version = "1.0.1.0")],
    [/holds no available package/, (r) => (r.package.sha256 = sha("another package"))],
    [/no successful candidate run/, (r) => (r.candidateRunId = 1)],
  ];
  for (const [reason, change] of wrong) {
    const changed = record();
    change(changed);
    await assert.rejects(ask({ mainRef: mainWith({ "1.0.0": changed }) }), reason, String(reason));
  }
  await assert.rejects(ask({ mainRef: unchecked }), /missing or is not JSON/);
  await assert.rejects(ask({ world: { expired: true } }), /holds no available package/);
  for (const checkRun of [{ conclusion: "failure" }, { head_sha: unchecked }, { event: "pull_request" }]) {
    await assert.rejects(ask({ world: { checkRun } }), /names a ci\.yml run that did not pass/, JSON.stringify(checkRun));
  }
  // The Store may set the fourth part of the version it delivers.
  const delivered = record();
  delivered.installed.version = "1.0.0.7";
  await ask({ mainRef: mainWith({ "1.0.0": delivered }) });
});

test("evidence used twice, unreviewed or from another run is refused", async () => {
  const earlier = { ...record(), version: "0.9.0" };
  await assert.rejects(ask({ mainRef: mainWith({ "1.0.0": record(), "0.9.0": earlier }) }), /repeats the package, submission or run/);
  await assert.rejects(ask({ world: { pulls: [] } }), /merged pull request/);
  await assert.rejects(ask({ world: { pulls: [{ merged_at: null, base: { ref: "main" } }] } }), /merged pull request/);
  for (const run of [
    { event: "pull_request" }, { head_branch: "side" }, { conclusion: "failure" },
    { path: ".github/workflows/release.yml" }, { head_repository: { full_name: "fork/r" } },
  ]) {
    await assert.rejects(ask({ world: { run } }), /no successful candidate run/, JSON.stringify(run));
  }
  // A rerun is judged by the first attempt, the only one that could have built.
  const rerun = { run_attempt: 2, conclusion: "success" };
  await assert.rejects(ask({ world: { run: rerun, first: { conclusion: "failure" } } }), /no successful candidate run/);
  await ask({ world: { run: { ...rerun, conclusion: "failure" }, first: { conclusion: "success" } } });
});

const send = (api: ReturnType<typeof github>, step = "promote") =>
  publish({ api, root, asked: { ...asked, step }, env, mainRef: recorded, previewBase, log: () => {} });

test("an approved promotion tags the commit and publishes Latest with the Store link and no file", async () => {
  const { api, state } = await standIn();
  await send(api);
  const [release] = state.releases;
  assert.deepEqual(
    [release.tag_name, release.name, release.draft, release.prerelease, release.assets, state.tags["v1.0.0"], state.latest],
    ["v1.0.0", "Talaris 1.0.0", false, false, [], good, release.id],
  );
  assert.deepEqual(state.writes, ["POST releases", "POST git/refs", "PATCH releases/N"]);
  for (const words of ["https://apps.microsoft.com/detail/9NBLGGH4R315", good, notes, "no installer to download"]) {
    assert.ok(release.body!.includes(words), words);
  }
  // Asking again finds it done.
  await send(api);
  assert.equal(state.writes.length, 3);
  await assert.rejects(send(api, "candidate"), /Only the promote step publishes/);
});

test("a publication that stops partway is finished by doing only what is missing", async () => {
  const cases: [string, string[], RegExp][] = [
    ["POST git/refs", ["POST git/refs", "PATCH releases/N"], /is left unpublished/],
    ["PATCH releases/N", ["PATCH releases/N"], /Tag v1\.0\.0 exists/],
  ];
  for (const [fault, rest, left] of cases) {
    const { api, state } = await standIn();
    state.failOnce = fault;
    await assert.rejects(send(api), left);
    assert.equal(state.releases[0].draft, true);
    state.writes.length = 0;
    await send(api);
    assert.deepEqual(state.writes, rest, fault);
    assert.equal(state.releases.length, 1);
  }
});

test("a release or tag that differs is left as it is", async () => {
  const first = await standIn();
  await send(first.api);
  const [published] = first.state.releases;
  const wrong: [RegExp, World][] = [
    [/never moved/, { tags: { "v1.0.0": unchecked } }],
    [/another notes/, { releases: [{ ...published, draft: true, body: "Other words" }] }],
    [/attached files/, { releases: [{ ...published, assets: [{ name: "Talaris.msix" }] }], tags: { "v1.0.0": good } }],
    [/target commit/, { releases: [{ ...published, draft: true, target_commitish: "main" }] }],
    [/holds 2 releases/, { releases: [{ ...published, draft: true }, { ...published, id: 2, draft: true }] }],
    [/public without the tag/, { releases: [published] }],
    [/v1\.0\.1 is newer/, { tags: { "v1.0.1": unchecked } }],
  ];
  for (const [reason, world] of wrong) {
    const { api, state } = await standIn(world);
    await assert.rejects(send(api), reason);
    assert.deepEqual(state.writes, [], String(reason));
  }
});

test("a release GitHub answers back differently is never taken as published", async () => {
  for (const draftDrift of [{ body: "Other words" }, { name: "Talaris" }, { tag_name: "v9.0.0" }]) {
    const { api, state } = await standIn({ draftDrift });
    await assert.rejects(send(api), /has another \w+.*\n.*is left unpublished/, JSON.stringify(draftDrift));
    // Stopped after the draft, before any tag or publication.
    assert.deepEqual(state.writes, ["POST releases"]);
  }
  // Read back only once public, so every write has happened by then.
  const { api, state } = await standIn({ shownDrift: { body: "Other words" } });
  await assert.rejects(send(api), /has another notes/);
  assert.deepEqual(state.writes, ["POST releases", "POST git/refs", "PATCH releases/N"]);
});

test("a pull request's trial writes nothing and says what promotion still lacks", async () => {
  const { api, state } = await standIn({ environment: null });
  const said: string[] = [];
  await rehearse({ api, root, commit: offMain, log: (line: string) => said.push(line) });
  assert.match(said.join("\n"), /Promotion would be refused: The stable-release environment does not exist/);
  assert.deepEqual(state.writes, []);
});

/** A built package, its symbols and report, as package.mjs leaves them. */
function built(change: (report: any) => void = () => {}, bytes = Buffer.from("the package the Store was given")) {
  const folder = mkdtempSync(join(scratch, "built-"));
  const name = "Talaris_1.0.0.0_x64";
  const symbols = Buffer.from("line tables");
  const report = {
    commit: good,
    uncommittedChanges: false,
    version: "1.0.0.0",
    identity: { name: identity.name, publisher: identity.publisher },
    signed: false,
    package: { file: `${name}.msix`, bytes: bytes.length, sha256: sha(bytes) },
    symbols: { file: `${name}.appxsym`, sha256: sha(symbols) },
    releaseNotes: notes,
    files: [{ path: "talaris-desktop.exe" }, { path: "speaker/embedding.onnx" }],
  };
  change(report);
  writeFileSync(join(folder, `${name}.msix`), bytes);
  writeFileSync(join(folder, `${name}.appxsym`), symbols);
  writeFileSync(join(folder, `${name}.report.json`), JSON.stringify(report));
  return folder;
}
const sealIn = (folder: string) =>
  sealBuild({
    folder, out: mkdtempSync(join(scratch, "sealed-")), request: { commit: good, version: "1.0.0", windows: "1.0.0.0" },
    checks, identity, inputs, publicKey: parsePublicKey(publicKey),
  });

test("the candidate opens only with the private key and yields the package and its record", () => {
  const sealed = sealIn(built());
  assert.equal(sealed.name, `stable-candidate-1.0.0-${good}-${packageSha}`);
  const held = readFileSync(sealed.file);
  for (const plain of ["the package the Store was given", "line tables", identity.publisher]) {
    assert.ok(!held.includes(plain), plain);
  }

  const out = join(mkdtempSync(join(scratch, "opened-")), "files");
  open({ sealed: sealed.file, privateKey, out });
  assert.equal(readFileSync(join(out, "Talaris_1.0.0.0_x64.msix"), "utf8"), "the package the Store was given");
  if (process.platform === "win32") assert.ok(existsSync(join(out, "Talaris_1.0.0.0_x64.msixupload")));
  assert.throws(() => open({ sealed: sealed.file, privateKey, out }), /is not empty/);

  const other = join(scratch, "other-keys");
  keygen(other);
  const elsewhere = () => join(mkdtempSync(join(scratch, "no-")), "files");
  assert.throws(() => open({ sealed: sealed.file, privateKey: readFileSync(join(other, "candidate-private.pem")), out: elsewhere() }), /does not open/);
  held[held.length - 1] ^= 1;
  const changed = join(scratch, "changed.candidate");
  writeFileSync(changed, held);
  assert.throws(() => open({ sealed: changed, privateKey, out: elsewhere() }), /was changed/);

  // The record takes what was built from the candidate and what Windows reports.
  const proof = join(scratch, "proof.json");
  writeFileSync(proof, `\uFEFF${JSON.stringify(record().installed)}`);
  const { store } = record();
  const entry = { root: join(scratch, "records"), opened: out, proof, ...store, runId: "7001" };
  const path = writeRecord(entry);
  const expected = record();
  expected.package.bytes = "the package the Store was given".length;
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), expected);
  assert.throws(() => writeRecord(entry), /EEXIST/);
});

const script = (args: string[], run: object = {}) =>
  execFileSync(process.execPath, [join(repo, "scripts/msix/stable.mjs"), ...args], {
    env: { ...process.env, ...env, ...run },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

test("a rerun seals nothing, and a record needs every fact of the launch", () => {
  assert.throws(
    () => script(["seal", built(), join(scratch, "never")], { STEP: "candidate", COMMIT: good, VERSION: "1.0.0", GITHUB_RUN_ATTEMPT: "2" }),
    /This is a rerun/,
  );
  assert.throws(() => script(["record", "opened", "proof.json", "--market", "PH"]), /record takes/);
});

test("a package that is not this stable release is never sealed", () => {
  const wrong: [RegExp, (r: any) => void][] = [
    [/was built from/, (r) => (r.commit = unchecked)],
    [/uncommitted/, (r) => (r.uncommittedChanges = true)],
    [/is version 1\.0\.0\.1/, (r) => (r.version = "1.0.0.1")],
    [/another identity/, (r) => (r.identity.publisher = TEST_PUBLISHER)],
    [/does not match its report/, (r) => (r.package.sha256 = "0".repeat(64))],
    [/other symbols/, (r) => (r.symbols.sha256 = "0".repeat(64))],
    [/carries a speech model/, (r) => r.files.push({ path: `speech/${inputs.models[0].file}` })],
  ];
  for (const [reason, change] of wrong) assert.throws(() => sealIn(built(change)), reason);
  assert.throws(() => sealIn(built(() => {}, Buffer.alloc(100_000_000))), /over the 100000000 limit/);
});

// Intent (the approved automation): only a person starts a submission, of the
// candidate they chose; the first update waits for Publish now and later ones do
// not; the price and markets go back unchanged; GitHub follows the Store.
const sealedCandidate = () => dirname(sealIn(built()).file);
/** What a zip holds under one name. */
const fromZip = (file: string, name: string) =>
  process.platform === "win32"
    ? execFileSync(join(process.env.SystemRoot!, "System32", "tar.exe"), ["-xOf", file, name])
    : execFileSync("unzip", ["-p", file, name]);
const storeSignIn = {
  CANDIDATE: "7001",
  STORE_TENANT_ID: "11111111-2222-3333-4444-555555555555",
  STORE_CLIENT_ID: "66666666-7777-8888-9999-000000000000",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.invalid/id?v=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
};
const chosen: World = { run: { display_title: "Stable candidate 1.0.0 live" } };

type Submission = {
  id: string;
  status: string;
  targetPublishMode: string;
  pricing: { priceId: string; marketSpecificPricings: Record<string, string> };
  listings: Record<string, { baseListing: { releaseNotes: string } }>;
  applicationPackages: { fileName: string; fileStatus: string }[];
  fileUploadUrl?: string;
};
const onStore = (): Submission => ({
  id: "100",
  status: "Published",
  targetPublishMode: "Manual",
  pricing: { priceId: "Free", marketSpecificPricings: { PH: "NotAvailable", US: "NotAvailable" } },
  listings: { "en-us": { baseListing: { releaseNotes: "Earlier." } } },
  applicationPackages: [{ fileName: "Talaris_0.9.0.0_x64.msixupload", fileStatus: "Uploaded" }],
});
/** A draft somebody else opened in Partner Center. */
const theirs = (): Submission => ({ ...onStore(), id: "77", status: "PendingCommit" });

type Behaviour = {
  pending?: Submission;
  /** Submissions published or dropped before the one the Store serves. */
  older?: Submission[];
  /** Runs before a Store call, named as in `calls`. */
  before?: (call: string, state: { pending: Submission | null; calls: string[] }) => void;
  created?: (submission: Submission) => void;
  updated?: (stored: Submission) => void;
  commitFails?: boolean;
  /** What a commit answers instead of starting. */
  commitAnswers?: () => Response;
};

/** Stands for Microsoft's sign-in, submission API and upload storage, over HTTP. */
function partnerCenter(behaviour: Behaviour = {}) {
  const state = {
    published: onStore(), pending: behaviour.pending ?? null, calls: [] as string[],
    signIn: {} as Record<string, string>,
  };
  let next = 200;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const http = async (address: string | URL, init: RequestInit = {}) => {
    const url = new URL(address);
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url.host === "token.example.invalid") {
      assert.equal(url.searchParams.get("audience"), "api://AzureADTokenExchange");
      return json({ value: "github-token" });
    }
    if (url.host === "login.microsoftonline.com") {
      state.calls.push("token");
      assert.equal(url.pathname, `/${storeSignIn.STORE_TENANT_ID}/oauth2/v2.0/token`);
      state.signIn = Object.fromEntries(init.body as URLSearchParams);
      return json({ access_token: "store-token" });
    }
    if (url.host === "upload.example.invalid") {
      state.calls.push("upload");
      assert.equal(url.search, "?sig=a%2Bb", "a bare + would be read as a space");
      assert.equal(headers.authorization, undefined);
      assert.equal(headers["x-ms-blob-type"], "BlockBlob");
      const folder = mkdtempSync(join(scratch, "uploaded-"));
      const outer = join(folder, "upload.zip");
      writeFileSync(outer, init.body as Buffer);
      const inner = join(folder, "Talaris_1.0.0.0_x64.msixupload");
      writeFileSync(inner, fromZip(outer, "Talaris_1.0.0.0_x64.msixupload"));
      assert.equal(String(fromZip(inner, "Talaris_1.0.0.0_x64.msix")), "the package the Store was given");
      assert.equal(String(fromZip(inner, "Talaris_1.0.0.0_x64.appxsym")), "line tables");
      return new Response(null, { status: 201 });
    }
    assert.equal(url.host, "manage.devcenter.microsoft.com");
    assert.equal(headers.authorization, "Bearer store-token");
    const application = `/v1.0/my/applications/${env.STORE_PRODUCT_ID}`;
    assert.ok(url.pathname.startsWith(application), url.pathname);
    const [, id, action] = url.pathname.slice(application.length).split("/").filter(Boolean);
    const verb = init.method === "GET" ? "get" : init.method === "PUT" ? "update" : init.method === "DELETE" ? "delete"
      : action ?? "create";
    const call = url.pathname === application ? "app" : [verb, id].filter(Boolean).join(" ");
    behaviour.before?.(call, state);
    state.calls.push(call);
    if (call === "app") {
      return json({
        id: env.STORE_PRODUCT_ID,
        lastPublishedApplicationSubmission: { id: state.published.id },
        ...(state.pending && { pendingApplicationSubmission: { id: state.pending.id } }),
      });
    }
    if (verb === "create") {
      if (state.pending) return json({ code: "InvalidState" }, 409);
      state.pending = {
        ...structuredClone(state.published), id: String(next++), status: "PendingCommit",
        fileUploadUrl: "https://upload.example.invalid/blob?sig=a+b",
      };
      behaviour.created?.(state.pending);
      return json(state.pending, 201);
    }
    const found = [state.pending, state.published, ...(behaviour.older ?? [])].find((each) => each?.id === id);
    if (!found) return json({ code: "ResourceNotFound" }, 404);
    if (verb === "get") return json(found);
    assert.equal(found, state.pending, "a published submission is never written");
    if (verb === "delete") state.pending = null;
    if (verb === "update") {
      state.pending = JSON.parse(String(init.body));
      behaviour.updated?.(state.pending!);
      return json(state.pending);
    }
    if (verb === "commit") {
      if (behaviour.commitFails) return json({ code: "InvalidState" }, 409);
      if (behaviour.commitAnswers) return behaviour.commitAnswers();
      found.status = "CommitStarted";
      return json({ status: "CommitStarted" }, 202);
    }
    return new Response(null, { status: 204 });
  };
  return { state, http: http as typeof fetch };
}

async function submitting(store = partnerCenter(), world: World = {}, run: Record<string, string> = {}, folder = sealedCandidate()) {
  const github = await standIn({ ...chosen, ...world });
  const send = () =>
    submit({
      api: github.api, root, asked: { ...asked, step: "submit" }, env: { ...env, ...storeSignIn, ...run },
      folder, privateKey, http: store.http, log: () => {}, mainRef: "main", previewBase,
    });
  return { github, store, send };
}

const certifying = (at: Awaited<ReturnType<typeof submitting>>, event = "schedule") =>
  certify({
    api: at.github.api, root, env: { ...env, ...storeSignIn, GITHUB_EVENT_NAME: event }, http: at.store.http,
    log: () => {}, mainRef: "main", previewBase,
  });

const goLive = (store: ReturnType<typeof partnerCenter>) => {
  store.state.published = { ...store.state.pending!, status: "Published" };
  store.state.pending = null;
};

test("submit sends the chosen candidate, holding the first update and not later ones", async () => {
  const { github, store, send } = await submitting();
  const sent = await send();
  assert.equal(sent.mode, "Manual");
  assert.deepEqual(store.state.calls, ["token", "app", "get 100", "create", "update 200", "upload", "get 200", "commit 200"]);
  assert.deepEqual(store.state.signIn, {
    grant_type: "client_credentials",
    client_id: storeSignIn.STORE_CLIENT_ID,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: "github-token",
    scope: "https://manage.devcenter.microsoft.com/.default",
  });
  const pending = store.state.pending!;
  assert.equal(pending.status, "CommitStarted");
  assert.equal(pending.targetPublishMode, "Manual");
  assert.equal(pending.listings["en-us"].baseListing.releaseNotes, notes);
  assert.deepEqual(pending.pricing, onStore().pricing);
  assert.deepEqual(pending.applicationPackages.map((each) => [each.fileName, each.fileStatus]), [
    ["Talaris_0.9.0.0_x64.msixupload", "PendingDelete"],
    ["Talaris_1.0.0.0_x64.msixupload", "PendingUpload"],
  ]);
  // GitHub holds a draft only its writers see: no tag, nothing Latest.
  const [draft] = github.state.releases;
  assert.equal(draft.draft, true);
  assert.equal(draft.target_commitish, good);
  assert.equal(markOf(draft).submission, pending.id);
  assert.deepEqual(github.state.tags, {});
  assert.equal(github.state.latest, null);

});

// Intent (the person's choice): the first update sent from CI waits for Publish now.
test("only an earlier submission this workflow signed for this product ends the first hold", async () => {
  const facts = { commit: previewBase, version: "0.9.0", run: "6001", submission: "100", replaces: null };
  const line = (mark: object) => `x\n<!-- talaris-store ${JSON.stringify(mark)} -->\n`;
  const genuine = signed(privateKey, env.STORE_PRODUCT_ID, facts);
  const mode = async (body: string, older: Submission[] = []) => {
    const release = { id: 90, tag_name: "v0.9.0", name: "Talaris 0.9.0", draft: false, prerelease: false, assets: [], body };
    const at = await submitting(partnerCenter({ older }), {
      releases: [{ ...release, target_commitish: previewBase }], tags: { "v0.9.0": previewBase },
    });
    return (await at.send()).mode;
  };
  assert.equal(await mode(line(genuine)), "Immediate");
  // The Store serves submission 100. An earlier one counts only if the Store
  // still shows it published: a failed attempt made public by hand does not.
  const earlier = line(signed(privateKey, env.STORE_PRODUCT_ID, { ...facts, submission: "90" }));
  assert.equal(await mode(earlier, [{ ...onStore(), id: "90" }]), "Immediate");
  assert.equal(await mode(earlier, [{ ...onStore(), id: "90", status: "CertificationFailed" }]), "Manual");
  assert.equal(await mode(earlier), "Manual", "a submission the Store no longer holds");
  const unproven: [string, object][] = [
    ["a line with no run or submission", { commit: previewBase, version: "0.9.0" }],
    ["an unsigned line", facts],
    ["a changed submission ID", { ...genuine, submission: "91" }],
    ["another product's", signed(privateKey, "9WZDNCRFHVN5", facts)],
    ["one stopped before it had a submission", signed(privateKey, env.STORE_PRODUCT_ID, { ...facts, submission: null })],
    ["one that failed certification", { ...genuine, stopped: "CertificationFailed" }],
    ["another version's", signed(privateKey, env.STORE_PRODUCT_ID, { ...facts, version: "0.8.0" })],
  ];
  for (const [what, mark] of unproven) assert.equal(await mode(line(mark)), "Manual", what);
});

// Intent (the approved automation): success is said only for a commit that started.
test("a commit is reported started only when the Store says so", async () => {
  const answers: [() => Response, RegExp][] = [
    [() => new Response('{"status":"CommitFailed"}'), /did not commit/],
    [() => new Response("{}"), /unknown whether[^]*no status/],
    [() => new Response('{"status":"PendingCommit"}'), /unknown whether[^]*PendingCommit/],
    [() => new Response("busy", { status: 503 }), /unknown whether[^]*503/],
    [() => { throw new TypeError("fetch failed"); }, /unknown whether[^]*fetch failed/],
  ];
  for (const [commitAnswers, reason] of answers) {
    const { send } = await submitting(partnerCenter({ commitAnswers }));
    await assert.rejects(send(), reason);
  }
});

test("submit changes nothing for a candidate, commit or release it should refuse", async () => {
  const untouched: [World, Record<string, string>, RegExp][] = [
    [{ run: { display_title: "Stable candidate 1.0.0" } }, {}, /not a successful live candidate/],
    [{}, { CANDIDATE: "" }, /candidate run's ID/],
    [{ artifacts: [candidateName(asked, "0".repeat(64))] }, {}, /not the package its run named/],
    [{ checks: { [`ci.yml ${good}`]: "failure" } }, {}, /ci\.yml has not passed/],
    [{ environment: { ...protectedEnvironment, can_admins_bypass: true } }, {}, /can bypass/],
    [{ tags: { "v1.0.0": good } }, {}, /already released or tagged/],
  ];
  for (const [world, run, reason] of untouched) {
    const { github, store, send } = await submitting(partnerCenter(), world, run);
    await assert.rejects(send(), reason);
    assert.deepEqual(github.state.writes, []);
    assert.ok(!store.state.calls.includes("create"), String(reason));
  }
  const otherBuilds: [string, RegExp][] = [
    [dirname(sealIn(built((report) => (report.releaseNotes = "Other words."))).file), /other release notes/],
    [
      dirname(sealBuild({
        folder: built(), out: mkdtempSync(join(scratch, "sealed-")), checks, identity, inputs,
        request: { commit: good, version: "1.0.1", windows: "1.0.0.0" }, publicKey: parsePublicKey(publicKey),
      }).file),
      /another version/,
    ],
  ];
  for (const [folder, reason] of otherBuilds) {
    const { github, store, send } = await submitting(partnerCenter(), {}, {}, folder);
    await assert.rejects(send(), reason);
    assert.deepEqual(github.state.writes, []);
    assert.deepEqual(store.state.calls, []);
  }
});

test("submit leaves a submission it did not make and commits nothing that differs", async () => {
  const foreign = partnerCenter({ pending: theirs() });
  await assert.rejects((await submitting(foreign)).send(), /did not make/);
  assert.deepEqual(foreign.state.calls, ["token", "app"]);

  const extra = { fileName: "x.msix", fileStatus: "PendingUpload" };
  const wrong: [Behaviour, RegExp][] = [
    [{ created: (s) => (s.pricing.marketSpecificPricings.PH = "Free") }, /change the price or markets/],
    [{ updated: (s) => (s.pricing.priceId = "Tier2") }, /not Free/],
    [{ updated: (s) => (s.applicationPackages = s.applicationPackages.slice(0, 1)) }, /exactly the chosen package/],
    [{ updated: (s) => s.applicationPackages.push(extra) }, /exactly the chosen package/],
    [{ updated: (s) => (s.listings["en-us"].baseListing.releaseNotes = "Other.") }, /did not keep the release notes/],
    [{ commitFails: true }, /did not commit/],
  ];
  for (const [behaviour, reason] of wrong) {
    const store = partnerCenter(behaviour);
    await assert.rejects((await submitting(store)).send(), reason);
    assert.notEqual(store.state.pending!.status, "CommitStarted");
    assert.equal(store.state.calls.includes("commit 200"), Boolean(behaviour.commitFails));
    if (behaviour.created) assert.ok(!store.state.calls.includes("upload"), "a changed price stops before the upload");
  }
});

// Intent (the approved plan): no overlapping submissions, and only the chosen
// candidate is sent. Somebody may open their own draft between any two calls.
test("a draft somebody else opens during a run is never deleted, written or committed", async () => {
  // Theirs appears after this call of a first run, and after the last of a retry's
  // reads, before it deletes its own.
  for (const boundary of ["app", "create", "upload", "get 200", "get 100"]) {
    const retry = boundary === "get 100";
    let armed = !retry;
    const other = theirs();
    const behaviour: Behaviour = {
      commitFails: retry,
      before: (_call, state) => {
        if (armed && state.calls.at(-1) === boundary) [armed, state.pending] = [false, other];
      },
    };
    const at = await submitting(partnerCenter(behaviour));
    if (retry) {
      await assert.rejects(at.send(), /did not commit/);
      behaviour.commitFails = false;
      at.store.state.calls.length = 0;
      armed = true;
    }
    await assert.rejects(at.send(), /answered (404|409)|did not commit/, boundary);
    assert.equal(at.store.state.pending, other, boundary);
    assert.deepEqual(other, theirs(), boundary);
  }
});

test("GitHub publishes only the submission the Store reports published, at the built commit", async () => {
  const at = await submitting();
  const { id } = await at.send();
  const [draft] = at.github.state.releases;
  at.github.state.writes.length = 0;
  for (const status of ["CommitStarted", "Certification", "PendingPublication"]) {
    at.store.state.pending!.status = status;
    await certifying(at);
  }
  // Another submission being the published one says nothing about this one.
  at.store.state.published = { ...onStore(), id: "999" };
  await certifying(at);
  assert.notEqual(id, "999");
  assert.deepEqual(at.github.state.writes, []);

  goLive(at.store);
  await certifying(at);
  assert.deepEqual(at.github.state.tags, { "v1.0.0": good });
  assert.equal(draft.draft, false);
  assert.equal(at.github.state.latest, draft.id);
  at.github.state.writes.length = 0;
  await certifying(at);
  assert.deepEqual(at.github.state.writes, [], "a published release is never written again");
});

test("a failed certification is reported once, and a moved tag is left alone", async () => {
  const failed = await submitting();
  await failed.send();
  failed.store.state.pending!.status = "CertificationFailed";
  await assert.rejects(certifying(failed, "workflow_dispatch"), /CertificationFailed/);
  await certifying(failed);
  assert.equal(failed.github.state.releases[0].draft, true);
  assert.deepEqual(failed.github.state.tags, {});

  const moved = await submitting();
  await moved.send();
  goLive(moved.store);
  moved.github.state.tags["v1.0.0"] = unchecked;
  await assert.rejects(certifying(moved), /never moved/);
  assert.equal(moved.github.state.releases[0].draft, true);
  await assert.rejects(certifying(moved, "push"), /on its schedule or by hand/);
});

test("a draft that is no longer what the workflow wrote is neither published nor replaced", async () => {
  const changes: [(draft: Release, store: { pending: Submission | null }) => void, RegExp][] = [
    [(draft) => (draft.assets = [{ name: "Talaris.msix" }]), /attached files/],
    [(draft) => (draft.body = draft.body!.replace("<!--", "Edited.\n<!--")), /another notes/],
    [(draft) => (draft.target_commitish = unchecked), /target commit/],
    [(draft) => (draft.name = "Mine"), /another name/],
    [(draft) => (draft.prerelease = true), /pre-?release/],
    [(draft) => (draft.body = draft.body!.replace('"version":"1.0.0"', '"version":"1.0.1"')), /1\.0\.1/],
    [(draft) => (draft.body = draft.body!.replace('"run":"7001"', '"run":"0"')), /candidate run's ID/],
    [(draft) => (draft.body = draft.body!.replace('"submission":"200"', '"submission":"999"')), /did not (sign|make)/],
    // Retyped to claim a draft somebody opened by hand.
    [(draft, store) => {
      draft.body = draft.body!.replace('"replaces":null', '"replaces":"77"');
      store.pending = theirs();
    }, /did not sign|no longer in Partner Center/],
  ];
  for (const [change, reason] of changes) {
    const behaviour: Behaviour = { commitFails: true };
    const at = await submitting(partnerCenter(behaviour));
    await assert.rejects(at.send(), /did not commit/);
    change(at.github.state.releases[0], at.store.state);
    at.github.state.writes.length = 0;
    at.store.state.calls.length = 0;
    behaviour.commitFails = false;
    await assert.rejects(at.send(), reason);
    assert.ok(!at.store.state.calls.some((call) => /^(delete|create|update|commit)/.test(call)), String(reason));
    // Neither a failed nor a vanished submission marks a draft that was changed.
    const ours = at.store.state.pending!;
    for (const pending of [{ ...ours, status: "CertificationFailed" }, null]) {
      at.store.state.pending = pending;
      await assert.rejects(certifying(at), reason);
    }
    at.store.state.pending = ours;
    goLive(at.store);
    await assert.rejects(certifying(at), reason);
    assert.deepEqual(at.github.state.writes, []);
    assert.deepEqual(at.github.state.tags, {});
  }
});

test("a run after a failed commit replaces the submission it made itself", async () => {
  const behaviour: Behaviour = { commitFails: true };
  const at = await submitting(partnerCenter(behaviour));
  await assert.rejects(at.send(), /did not commit/);
  const first = at.store.state.pending!.id;
  behaviour.commitFails = false;
  at.store.state.calls.length = 0;
  const { id, mode } = await at.send();
  assert.notEqual(id, first);
  assert.equal(mode, "Manual", "nothing is released yet");
  assert.ok(at.store.state.calls.includes(`delete ${first}`));
  assert.equal(at.store.state.pending!.status, "CommitStarted");
  assert.equal(at.github.state.releases.length, 1);
  assert.equal(markOf(at.github.state.releases[0]).replaces, first);
});
