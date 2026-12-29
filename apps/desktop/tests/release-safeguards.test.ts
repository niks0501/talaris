// Existing msix.test.ts, alpha.test.ts and stable.test.ts retain ownership of
// version, digest, rerun, Store proof and Latest behavior.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { github } from "../../../scripts/msix/alpha.mjs";
// @ts-expect-error The build scripts are plain JavaScript with no declarations.
import { layoutProblems } from "../../../scripts/msix/checks.mjs";
// @ts-expect-error The release script is plain JavaScript with no declarations.
import { keygen, open, parsePublicKey, seal, writeRecord } from "../../../scripts/msix/stable.mjs";
// @ts-expect-error The release check helper is plain JavaScript with no declarations.
import { checkReleaseInputs, checkScriptSafeguards, checkWorkflows, parseWorkflowYaml } from "../../../scripts/msix/workflow-checks.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8").replace(/\r\n/g, "\n");

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "talaris-safeguards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const workflowNames = ["alpha.yml", "stable.yml", "release.yml", "ci.yml", "site.yml"] as const;
const realWorkflows = () =>
  Object.fromEntries(workflowNames.map((name) => [name, read(`.github/workflows/${name}`)])) as Record<string, string>;

const realScripts = () => ({
  verifyInstall: read("scripts/msix/verify-install.ps1"),
  prepareSpeech: read("scripts/prepare-bundled-speech.ps1"),
  packageScript: read("scripts/msix/package.mjs"),
  fetchModels: read("scripts/msix/fetch-models.mjs"),
  notices: read("scripts/msix/notices.mjs"),
  alpha: read("scripts/msix/alpha.mjs"),
});

test("YAML parser reads workflow structure and rejects malformed indentation and duplicate keys", () => {
  const alpha = parseWorkflowYaml(read(".github/workflows/alpha.yml"));
  assert.equal(alpha.name, "Alpha release");
  assert.deepEqual(alpha.permissions, { contents: "read" });
  assert.equal(alpha.on.workflow_dispatch.inputs.publish.default, false);
  assert.throws(() => parseWorkflowYaml("a:\n\tb: 1\n"), /tabs are not allowed/);
  assert.throws(() => parseWorkflowYaml("a: 1\na: 2\n"), /duplicate key "a"/);
});

test("all repository workflows satisfy manual write, PR trial, least privilege and isolation boundaries", () => {
  assert.deepEqual(checkWorkflows(realWorkflows()), []);
});

test("each broken workflow boundary is rejected individually", () => {
  const cases: [string, string, (text: string) => string, RegExp][] = [
    ["site.yml", "top-level write", (s) => s.replace("contents: read", "contents: write"), /top-level permissions/],
    ["ci.yml", "job write escalation", (s) => s.replace("  windows:\n", "  windows:\n    permissions:\n      contents: write\n"), /unexpected write permission/],
    ["alpha.yml", "publish default true", (s) => s.replace("default: false", "default: true"), /publish input must default to false/],
    ["alpha.yml", "publish without main ref", (s) => s.replace("github.ref == 'refs/heads/main' && ", ""), /missing "github\.ref == 'refs\/heads\/main'"/],
    ["alpha.yml", "publish without upgrade need", (s) => s.replace("needs: [gate, build, upgrade]", "needs: [gate, build]"), /must depend on upgrade/],
    ["alpha.yml", "publish candidate checkout", (s) => s.replace("      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n          persist-credentials: false", "      - uses: actions/checkout@v4\n        with:\n          ref: ${{ inputs.commit }}\n          persist-credentials: false"), /default main \(no candidate ref\)/],
    ["alpha.yml", "publish missing built sha256", (s) => s.replace("BUILT_SHA256: ${{ needs.build.outputs.sha256 }}", "BUILT_SHA256: other"), /BUILT_SHA256/],
    ["stable.yml", "live default true", (s) => s.replace("default: false", "default: true"), /live input must default to false/],
    ["stable.yml", "missing protected environment", (s) => s.replace("    environment: stable-release\n", ""), /environment: stable-release/],
    ["stable.yml", "seal from source checkout", (s) => s.replace("node tooling/scripts/msix/stable.mjs seal ", "node source/scripts/msix/stable.mjs seal "), /never source checkout/],
    ["stable.yml", "seal-trial from source checkout", (s) => s.replace("node tooling/scripts/msix/stable.mjs seal-trial ", "node source/scripts/msix/stable.mjs seal-trial "), /seal-trial must run tooling/],
    ["stable.yml", "candidate missing read permissions", (s) => s.replace("    permissions:\n      contents: read\n    steps:\n      # The sealing", "    steps:\n      # The sealing"), /candidate must explicitly set permissions/],
    ["stable.yml", "promote without run_attempt == 1", (s) => s.replace("&& inputs.live && github.run_attempt == 1", "&& inputs.live"), /missing "github\.run_attempt == 1"/],
    ["stable.yml", "promote uses secret", (s) => s.replaceAll("vars.STORE_PRODUCT_ID", "secrets.STORE_PRODUCT_ID"), /must not use secrets/],
    ["release.yml", "PR uploads msix-package", (s) => s.replace("if: github.event_name == 'workflow_dispatch'", "if: always()"), /msix-package artifact upload/],
  ];
  for (const [file, label, mutate, expected] of cases) {
    const mutated = realWorkflows();
    const next = mutate(mutated[file]);
    assert.notEqual(next, mutated[file], `mutation did not change ${file} for ${label}`);
    mutated[file] = next;
    const errors = checkWorkflows(mutated);
    assert.ok(errors.some((e: string) => expected.test(e)), `${label}: expected ${expected}, got ${JSON.stringify(errors)}`);
  }
});

test("release-inputs.json pins use HTTPS, 64-hex SHA-256 and aligned runtime components", () => {
  const inputs = JSON.parse(read("scripts/release-inputs.json"));
  assert.deepEqual(checkReleaseInputs(inputs), []);

  const badUrl = structuredClone(inputs);
  badUrl.models[0].url = "http://example.invalid/model.bin";
  assert.ok(checkReleaseInputs(badUrl).some((e: string) => /https:\/\//.test(e)));

  const badHash = structuredClone(inputs);
  badHash.notices[0].sha256 = "abc";
  assert.ok(checkReleaseInputs(badHash).some((e: string) => /64 lowercase hex/.test(e)));

  const missingRuntime = structuredClone(inputs);
  missingRuntime.vcRuntime.files.push("extra140.dll");
  assert.ok(checkReleaseInputs(missingRuntime).some((e: string) => /speech\/extra140\.dll/.test(e)));
});

test("packaging, download, redaction and install-proof scripts satisfy all offline safeguards", () => {
  assert.deepEqual(checkScriptSafeguards(realScripts()), []);
});

test("each mutated script safeguard violation is rejected individually", () => {
  const cases: [keyof ReturnType<typeof realScripts>, string, (s: string) => string, RegExp][] = [
    ["verifyInstall", "Explorer unobserved treated as success", (s) => s.replace('else { "not observed" }', 'else { "ok" }'), /record 'not observed'/],
    ["verifyInstall", "passive wait calls get_job_detail", (s) => s.replace('Wait-For "the second listens to go quiet"', 'Invoke-App "get_job_detail" | Out-Null\nWait-For "the second listens to go quiet"'), /must not call get_job_detail/],
    ["verifyInstall", "skips setup completion wait", (s) => s.replace("speech_files_checking", "ready"), /speech_files_checking/],
    ["verifyInstall", "drops CI refusal", (s) => s.replace("if (-not $env:CI)", "if ($false)"), /outside CI/],
    ["verifyInstall", "drops outside-folder assertion", (s) => s.replaceAll("Assert-OutsideUntouched", "NoOp"), /outside user data/],
    ["prepareSpeech", "allows debug_nonredist", (s) => s.replace("debug_nonredist", "never_match"), /debug_nonredist/],
    ["prepareSpeech", "drops invalid SHA refusal", (s) => s.replace("^[0-9a-f]{64}$", ".*"), /SHA-256 pins/],
    ["packageScript", "drops staging temp folder", (s) => s.replace('mkdtempSync(join(out, "stage-"))', 'join(out, "stage")'), /run-specific temp directory/],
    ["fetchModels", "drops partial download file", (s) => s.replace("`${path}.partial`", "path"), /\.partial file/],
    ["notices", "drops download timeout", (s) => s.replace("AbortSignal.timeout(120_000)", "undefined"), /AbortSignal\.timeout/],
    ["notices", "drops redirect limit", (s) => s.replace("if (!redirects)", "if (false)"), /cap HTTP redirects/],
    ["alpha", "drops error body truncation", (s) => s.replace(".slice(0, 500)", ""), /truncate HTTP error bodies/],
  ];
  for (const [key, label, mutate, expected] of cases) {
    const mutated = realScripts();
    const next = mutate(mutated[key]);
    assert.notEqual(next, mutated[key], `mutation did not change ${key} for ${label}`);
    mutated[key] = next;
    const errors = checkScriptSafeguards(mutated);
    assert.ok(errors.some((e: string) => expected.test(e)), `${label}: expected ${expected}, got ${JSON.stringify(errors)}`);
  }
});

test("alpha github() helper truncates oversized failure logs and omits auth token", async (t) => {
  const token = "ghp_disposable_test_token_value";
  const server = createServer((_request, response) => {
    response.writeHead(502, { "content-type": "text/plain" });
    response.end(`prefix-${"x".repeat(1200)}-TAIL_SHOULD_BE_CUT`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const api = github({ repository: "o/r", token, url: `http://127.0.0.1:${port}` });
  await assert.rejects(
    api.call("GET", "releases"),
    (error: Error) => {
      assert.match(error.message, /502/);
      assert.match(error.message, /prefix-/);
      assert.doesNotMatch(error.message, /TAIL_SHOULD_BE_CUT/);
      assert.doesNotMatch(error.message, new RegExp(token));
      assert.ok(error.message.length < 620, `error too long: ${error.message.length}`);
      return true;
    },
  );
});

test("stable open() and writeRecord() refuse overwriting existing staging or record files", (t) => {
  const dir = scratch(t);
  const keyDir = join(dir, "keys");
  keygen(keyDir);
  const publicKey = parsePublicKey(readFileSync(join(keyDir, "candidate-public.pem"), "utf8"));
  const privateKey = readFileSync(join(keyDir, "candidate-private.pem"), "utf8");
  const candidateJson = JSON.stringify({
    version: "1.0.0",
    package: { file: "Talaris_1.0.0.0_x64.msix", sha256: createHash("sha256").update("pkg").digest("hex") },
  });
  const sealedPath = join(dir, "test.candidate");
  writeFileSync(
    sealedPath,
    seal(
      [
        ["Talaris_1.0.0.0_x64.msix", Buffer.from("pkg")],
        ["Talaris_1.0.0.0_x64.appxsym", Buffer.from("sym")],
        ["candidate.json", Buffer.from(candidateJson)],
      ],
      publicKey,
    ),
  );

  const occupied = join(dir, "occupied");
  mkdirSync(occupied);
  writeFileSync(join(occupied, "keep.txt"), "existing");
  assert.throws(() => open({ sealed: sealedPath, privateKey, out: occupied }), /is not empty/);
  assert.equal(readFileSync(join(occupied, "keep.txt"), "utf8"), "existing");

  const opened = join(dir, "opened");
  open({ sealed: sealedPath, privateKey, out: opened });
  const proof = join(dir, "proof.json");
  writeFileSync(proof, JSON.stringify({ signatureKind: "Store" }));
  const recordRoot = join(dir, "records");
  const path = writeRecord({ root: recordRoot, opened, proof, runId: "1", productId: "9A", submissionId: "1", market: "PH", audience: "public", price: "free", availability: "published" });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).version, "1.0.0");
  assert.throws(
    () => writeRecord({ root: recordRoot, opened, proof, runId: "2", productId: "9A", submissionId: "2", market: "PH", audience: "public", price: "free", availability: "published" }),
    /EEXIST/,
  );
});

test("layoutProblems rejects empty, tampered, unlisted and missing-notice artifacts in disposable staging", (t) => {
  const dir = scratch(t);
  const noticeName = "VC-RUNTIME-NOTICE.txt";
  const noticeBytes = Buffer.from("Microsoft Visual C++ notice");
  const noticePin = createHash("sha256").update(noticeBytes).digest("hex");
  const inputs = {
    models: [],
    embedding: { sha256: "" },
    notices: [{ file: noticeName, sha256: noticePin }],
    components: [{ files: ["notes.txt"], notices: [noticeName] }],
  };

  mkdirSync(join(dir, "licenses"), { recursive: true });
  writeFileSync(join(dir, "notes.txt"), "ok");
  writeFileSync(join(dir, "licenses", noticeName), noticeBytes);
  assert.deepEqual(layoutProblems(dir, inputs), []);

  writeFileSync(join(dir, "notes.txt"), "");
  assert.deepEqual(layoutProblems(dir, inputs), ["notes.txt is empty"]);
  writeFileSync(join(dir, "notes.txt"), "ok");

  writeFileSync(join(dir, "extra.dll"), "unlisted");
  assert.ok(layoutProblems(dir, inputs).some((p: string) => p.includes("extra.dll has no listed licence")));
  rmSync(join(dir, "extra.dll"));

  writeFileSync(join(dir, "licenses", noticeName), "tampered");
  assert.ok(layoutProblems(dir, inputs).some((p: string) => p.includes("does not match its pinned SHA-256")));
  rmSync(join(dir, "licenses", noticeName));
  assert.ok(layoutProblems(dir, inputs).some((p: string) => p.includes("VC-RUNTIME-NOTICE.txt is missing")));
});
