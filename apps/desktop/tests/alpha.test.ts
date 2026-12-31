// Intent: a public alpha is a commit and a version a person typed, checked on
// main, never replacing or following behind an earlier one, and shown only after
// GitHub holds the very bytes that were installed and tested.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gate, github, publish, rehearse } from "../../../scripts/msix/alpha.mjs";
import { TEST_PUBLISHER } from "../../../scripts/msix/checks.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "talaris-alpha-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// A small history of this repository's shape, holding its real pinned inputs.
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
const inputsText = readFileSync(join(repo, "scripts", "release-inputs.json"), "utf8");
const versioned = (version: string) => ({
  "apps/desktop/src-tauri/tauri.conf.json": JSON.stringify({ version }),
  "apps/desktop/src-tauri/Cargo.toml": `[package]\nversion = "${version}"\n`,
  "apps/desktop/package.json": JSON.stringify({ version }),
});
mkdirSync(root);
git("init", "-q", "-b", "main");
const tooOld = commit({ ...versioned("1.0.0"), "scripts/release-inputs.json": inputsText });
const previewBase = commit({});
const oldWorkflows = commit({ "apps/x": "1" });
const good = commit({ ".github/workflows/alpha.yml": "name: Alpha\n" });
const unchecked = commit({ "apps/x": "2" });
git("switch", "-q", "-c", "side");
const offMain = commit({ "apps/x": "3" });
git("switch", "-q", "main");

type Asset = { id: number; name: string; digest: string; bytes: Buffer };
type Release = { id: number; tag_name: string; draft: boolean; prerelease: boolean; body?: string; make_latest?: string; assets: Asset[] };

/** Stands for GitHub's release, tag and run routes, keeping what was asked of it. */
async function standIn({ releases = [] as Release[], tags = {} as Record<string, string>, runs = {} as Record<string, string> } = {}) {
  const state = { releases, tags, head: unchecked, writes: [] as string[], corrupt: false, takeTag: false, moveLatest: false, latest: null as number | null };
  let next = 100;
  const read = async (request: IncomingMessage) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    return Buffer.concat(parts);
  };
  const server = createServer(async (request, response) => {
    // Avoid reusing idle keep-alive sockets after synchronous Git checks stall the shared event loop.
    response.setHeader("connection", "close");
    const url = new URL(request.url!, "http://stand.in");
    const path = url.pathname.replace("/repos/o/r/", "");
    const body = await read(request);
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value, (key, v) => (key === "bytes" ? undefined : v)));
    };
    const shown = (r: Release) => ({ ...r, upload_url: `${address}/repos/o/r/upload/${r.id}{?name,label}`, html_url: `r/${r.tag_name}` });
    if (request.method !== "GET") state.writes.push(`${request.method} ${path}`);
    let found: RegExpExecArray | null;
    if (path === "releases" && request.method === "GET") return send(200, state.releases.map(shown));
    if (path === "releases") {
      const release = { ...JSON.parse(body.toString()), id: next++, assets: [] };
      state.releases.push(release);
      return send(201, shown(release));
    }
    if ((found = /^upload\/(\d+)$/.exec(path))) {
      const release = state.releases.find((r) => r.id === Number(found![1]))!;
      const bytes = Buffer.from(body);
      if (state.corrupt && url.searchParams.get("name")!.endsWith(".msix")) bytes[0] ^= 1;
      release.assets.push({ id: next++, name: url.searchParams.get("name")!, digest: "", bytes });
      if (state.takeTag) state.tags[release.tag_name] = "f".repeat(40);
      return send(201, {});
    }
    if ((found = /^releases\/assets\/(\d+)$/.exec(path))) {
      const asset = state.releases.flatMap((r) => r.assets).find((a) => a.id === Number(found![1]))!;
      response.writeHead(200);
      return response.end(asset.bytes);
    }
    if (path === "releases/latest") return state.latest ? send(200, { id: state.latest }) : send(404, {});
    if ((found = /^releases\/(\d+)$/.exec(path))) {
      const release = state.releases.find((r) => r.id === Number(found![1]))!;
      if (request.method === "PATCH") {
        const change = JSON.parse(body.toString());
        Object.assign(release, change);
        if (change.make_latest === "true" || state.moveLatest) state.latest = release.id;
      }
      return send(200, shown(release));
    }
    if (path === "git/ref/heads/main") return send(200, { object: { sha: state.head } });
    if (path === "git/matching-refs/tags/") return send(200, Object.keys(state.tags).map((tag) => ({ ref: `refs/tags/${tag}` })));
    if (path === "git/refs") {
      const { ref, sha } = JSON.parse(body.toString());
      const tag = ref.replace("refs/tags/", "");
      if (tag in state.tags) return send(422, { message: "Reference already exists" });
      state.tags[tag] = sha;
      return send(201, {});
    }
    if ((found = /^git\/ref\/tags\/(.+)$/.exec(path))) return send(200, { object: { sha: state.tags[found[1]] } });
    if ((found = /^actions\/workflows\/(.+)\/runs$/.exec(path))) {
      const head_sha = url.searchParams.get("head_sha")!;
      const conclusion = runs[`${found[1]} ${head_sha}`] ?? (head_sha === unchecked ? undefined : "success");
      return send(200, { workflow_runs: conclusion ? [{ head_sha, run_number: 7, status: "completed", conclusion }] : [] });
    }
    send(404, {});
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  server.unref();
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, state, api: github({ repository: "o/r", token: "t", url: address }) };
}

const env = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_RUN_ATTEMPT: "1",
  // The run was started from main's tip.
  GITHUB_SHA: unchecked,
};
const asked = { commit: good, version: "1.0.0-alpha.3" };
const released = (tag_name: string, extra: Partial<Release> = {}): Release => ({
  id: 1, tag_name, draft: false, prerelease: true, assets: [], ...extra,
});
const ask = async (change: object = {}, world: Parameters<typeof standIn>[0] = {}, run: object = {}) => {
  const { api } = await standIn(world);
  return gate({ api, root, asked: { ...asked, ...change }, env: { ...env, ...run }, mainRef: "main", previewBase });
};

test("only a first manual run from main is obeyed", async () => {
  await assert.rejects(ask({}, {}, { GITHUB_EVENT_NAME: "push" }), /Only a manual run publishes/);
  await assert.rejects(ask({}, {}, { GITHUB_REF: "refs/heads/side" }), /from main/);
  await assert.rejects(ask({}, {}, { GITHUB_RUN_ATTEMPT: "2" }), /rerun/);
});

test("a version or commit that is not typed out in full is refused", async () => {
  for (const version of ["1.0.0", "v1.0.0-alpha.1", "1.0.0-alpha.0", "1.0.0-alpha.01", "1.0.0-alpha.65536", "01.0.0-alpha.1", "1.0.0-beta.1", ""]) {
    await assert.rejects(ask({ version }), /must be X\.Y\.Z-alpha\.N/, version);
  }
  await assert.rejects(ask({ commit: good.slice(0, 7) }), /all 40 characters/);
  await assert.rejects(ask({ commit: "main" }), /all 40 characters/);
});

test("the commit must be on main, hold the preview work and the asked version", async () => {
  await assert.rejects(ask({ commit: offMain }), /not a commit on main/);
  await assert.rejects(ask({ commit: "a".repeat(40) }), /not a commit on main/);
  await assert.rejects(ask({ commit: tooOld }), /older than preview packaging/);
  await assert.rejects(ask({ commit: oldWorkflows }), /workflow files changed/);
  await assert.rejects(ask({ version: "1.0.1-alpha.1" }), /holds version 1\.0\.0/);
});

test("the commit's own push to main must have passed both Windows workflows", async () => {
  await assert.rejects(ask({ commit: unchecked }), /ci\.yml has not passed .*no run/);
  await assert.rejects(ask({}, { runs: { [`release.yml ${good}`]: "failure" } }), /release\.yml has not passed .*failure/);
});

test("nothing already taken, older or closed is published", async () => {
  const refused = async (world: Parameters<typeof standIn>[0], reason: RegExp) => assert.rejects(ask({}, world), reason);
  await refused({ tags: { "v1.0.0-alpha.3": good } }, /already exists/);
  await refused({ releases: [released("v1.0.0-alpha.3", { draft: true })] }, /already exists/);
  await refused({ releases: [released("v1.0.0-alpha.4")] }, /not newer than v1\.0\.0-alpha\.4/);
  await refused({ tags: { "v1.0.1-alpha.1": good } }, /not newer than v1\.0\.1-alpha\.1/);
  await refused({ tags: { "v1.0.0": good } }, /released as v1\.0\.0/);
  await refused({ releases: [released("v1.2.0", { prerelease: false })] }, /released as v1\.2\.0/);
});

test("a higher number is accepted, naming the last published alpha to upgrade from", async () => {
  const msix = (name: string) => [{ id: 5, name, digest: `sha256:${"a".repeat(64)}`, bytes: Buffer.alloc(0) }];
  const result = await ask({}, {
    tags: { "v0.9.0": good, unrelated: good },
    releases: [
      released("v1.0.0-alpha.1", { assets: msix("Talaris_1.0.0.1_x64.msix") }),
      released("v1.0.0-alpha.2", { assets: msix("Talaris_1.0.0.2_x64.msix") }),
    ],
  });
  assert.equal(result.windows, "1.0.0.3");
  assert.deepEqual([result.previous?.tag, result.previous?.asset], ["v1.0.0-alpha.2", "Talaris_1.0.0.2_x64.msix"]);
  assert.equal((await ask()).previous, null);
  // Without GitHub's checksum the upgrade from it could not be proven.
  const unhashed = [{ id: 5, name: "a.msix", digest: "", bytes: Buffer.alloc(0) }];
  await assert.rejects(ask({}, { releases: [released("v1.0.0-alpha.2", { assets: unhashed })] }), /no SHA-256 for a\.msix/);
});

test("a pull request's trial is numbered above the last alpha", async () => {
  const assets = [{ id: 5, name: "a.msix", digest: `sha256:${"a".repeat(64)}`, bytes: Buffer.alloc(0) }];
  const { api } = await standIn({ releases: [released("v1.0.0-alpha.8", { assets })] });
  const trial = await rehearse({ api, root, commit: offMain });
  assert.deepEqual([trial.windows, trial.previous?.tag], ["1.0.0.9", "v1.0.0-alpha.8"]);
});

interface Report {
  commit: string;
  uncommittedChanges: boolean;
  version: string;
  identity: { name: string; publisher: string };
  signed: boolean;
  package: { file: string; bytes: number; sha256: string };
  releaseNotes: string;
  files: { path: string }[];
}

/** A built package and its report, as package.mjs leaves them. */
function built(change: (report: Report) => void = () => {}) {
  const folder = mkdtempSync(join(scratch, "built-"));
  const bytes = Buffer.from("the tested package");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const name = "Talaris_1.0.0.3_x64.msix";
  const report: Report = {
    commit: good,
    uncommittedChanges: false,
    version: "1.0.0.3",
    identity: { name: "Talaris.LocalTest", publisher: TEST_PUBLISHER },
    signed: false,
    package: { file: name, bytes: bytes.length, sha256 },
    releaseNotes: "The first packaged version of Talaris.",
    files: [{ path: "talaris-desktop.exe" }, { path: "speaker/embedding.onnx" }],
  };
  change(report);
  writeFileSync(join(folder, name), bytes);
  writeFileSync(join(folder, "Talaris_1.0.0.3_x64.report.json"), JSON.stringify(report));
  return { folder, bytes, sha256, name };
}

const send = (api: ReturnType<typeof github>, made: ReturnType<typeof built>, run: object = {}) =>
  publish({ api, root, asked, env: { ...env, ...run }, folder: made.folder, builtSha256: made.sha256, mainRef: "main", previewBase, log: () => {} });

test("the tested bytes become a pre-release that is never Latest, with its notes and checksum", async () => {
  const { api, state, server } = await standIn();
  const made = built();
  await send(api, made);
  const [release] = state.releases;
  assert.deepEqual(
    [release.tag_name, release.draft, release.prerelease, release.make_latest, state.tags["v1.0.0-alpha.3"]],
    ["v1.0.0-alpha.3", false, true, "false", good],
  );
  assert.deepEqual(release.assets.map((a) => a.name), [made.name, `${made.name}.sha256`]);
  assert.deepEqual(release.assets[0].bytes, made.bytes);
  assert.equal(release.assets[1].bytes.toString(), `${made.sha256}  ${made.name}\n`);
  // The draft is filled and the tag taken before anyone can see the release.
  assert.deepEqual(state.writes.map((w) => w.replace(/\d+/g, "N")), [
    "POST releases", "POST upload/N", "POST upload/N", "POST git/refs", "PATCH releases/N",
  ]);
  const { models } = JSON.parse(inputsText);
  for (const words of [made.sha256, good, "as administrator", "-AllowUnsigned", "Uninstalling deletes", "made-up interviews", models[0].url, models[1].url]) {
    assert.ok(release.body!.includes(words), words);
  }
  // Asking again must still reach the duplicate check after the first run's idle connections expire.
  server.closeIdleConnections();
  await assert.rejects(send(api, made), /already exists/);
});

test("a package that is not the tested one, or not an alpha's shape, is never drafted", async () => {
  const wrong: [string, (report: Report) => void][] = [
    ["was built from", (r) => (r.commit = unchecked)],
    ["uncommitted", (r) => (r.uncommittedChanges = true)],
    ["is version", (r) => (r.version = "1.0.0.0")],
    ["another identity", (r) => (r.identity.name = "Talaris.Store")],
    ["not the file that was tested", (r) => (r.package.sha256 = "0".repeat(64))],
    ["carries a speech model", (r) => r.files.push({ path: "speech/ggml-small.bin" })],
  ];
  for (const [reason, change] of wrong) {
    const { api, state } = await standIn();
    await assert.rejects(send(api, built(change)), new RegExp(reason), reason);
    assert.deepEqual(state.writes, [], reason);
  }
  const { api, state } = await standIn();
  await assert.rejects(send(api, built(), { GITHUB_RUN_ATTEMPT: "2" }), /rerun/);
  assert.deepEqual(state.writes, []);
});

test("changed bytes on GitHub or a tag taken meanwhile leave nothing public", async () => {
  for (const [fault, reason] of [["corrupt", /holds other bytes/], ["takeTag", /422/]] as const) {
    const { api, state } = await standIn();
    state[fault] = true;
    await assert.rejects(send(api, built()), (error: Error) => {
      assert.match(error.message, reason);
      assert.match(error.message, /left unpublished/);
      return true;
    });
    assert.equal(state.releases[0].draft, true, fault);
    assert.ok(!state.writes.some((w) => w.startsWith("PATCH") || w.startsWith("DELETE")), fault);
    if (fault === "takeTag") assert.equal(state.tags["v1.0.0-alpha.3"], "f".repeat(40));
  }
});

test("a run that main has moved past publishes nothing, though its checkout still holds the commit", async () => {
  const { api, state } = await standIn();
  // As when the commit is withdrawn from main while the package is tested.
  state.head = previewBase;
  await assert.rejects(send(api, built()), /main moved to [0-9a-f]{40} after this run started/);
  assert.deepEqual(state.writes, []);
});

test("a publication that moved Latest is reported as public and wrong", async () => {
  const { api, state } = await standIn();
  state.moveLatest = true;
  await assert.rejects(send(api, built()), /Latest release changed[\s\S]*is PUBLIC/);
});
