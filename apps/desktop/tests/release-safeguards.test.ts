// Existing msix.test.ts, alpha.test.ts and stable.test.ts retain ownership of
// version, digest, rerun, Store proof and Latest behavior.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { layoutProblems } from "../../../scripts/msix/checks.mjs";
import { keygen, open, parsePublicKey, seal, writeRecord } from "../../../scripts/msix/stable.mjs";
import { checkParsedWorkflows, checkReleaseInputs, checkScriptSafeguards, checkWorkflows, parseWorkflowYaml } from "../../../scripts/msix/workflow-checks.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8").replace(/\r\n/g, "\n");

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "talaris-safeguards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const workflowNames = ["alpha.yml", "stable.yml", "stable-certify.yml", "release.yml", "ci.yml", "site.yml"] as const;
const realWorkflows = () =>
  Object.fromEntries(workflowNames.map((name) => [name, read(`.github/workflows/${name}`)])) as Record<string, string>;
const parsedWorkflows = () =>
  Object.fromEntries(workflowNames.map((name) => [name, parseWorkflowYaml(read(`.github/workflows/${name}`))]));

const realScripts = () => ({
  verifyInstall: read("scripts/msix/verify-install.ps1"),
  prepareSpeech: read("scripts/prepare-bundled-speech.ps1"),
  packageScript: read("scripts/msix/package.mjs"),
  fetchModels: read("scripts/msix/fetch-models.mjs"),
  notices: read("scripts/msix/notices.mjs"),
  alpha: read("scripts/msix/alpha.mjs"),
});

test("YAML parser reads quoted keys, block scalars and rejects duplicate keys", () => {
  const sample = parseWorkflowYaml('steps:\n  - "name": Check\n    run: |\n      echo one\n    env:\n      FOO: bar\n');
  assert.equal(sample.steps[0].name, "Check");
  assert.equal(sample.steps[0].env.FOO, "bar");
  assert.throws(() => parseWorkflowYaml("a: 1\na: 2\n"), /unique/i);
});

test("all repository workflows satisfy manual write, PR trial, least privilege and isolation boundaries", () => {
  assert.deepEqual(checkWorkflows(realWorkflows()), []);
});

test("each broken workflow boundary is rejected individually on parsed workflow structure", () => {
  const cases: [string, (w: ReturnType<typeof parsedWorkflows>) => void, RegExp][] = [
    ["site.yml top-level write", (w) => { w["site.yml"].permissions = { contents: "write" }; }, /top-level permissions/],
    ["ci.yml job write escalation", (w) => { w["ci.yml"].jobs.windows.permissions = { contents: "write" }; }, /permissions must not exceed/],
    ["alpha.yml extra read scope on build", (w) => { w["alpha.yml"].jobs.build.permissions = { contents: "read", actions: "read" }; }, /permissions must not exceed/],
    ["alpha.yml missing PR trigger", (w) => { delete w["alpha.yml"].on.pull_request; }, /pull_request trial trigger/],
    ["alpha.yml publish default true", (w) => { w["alpha.yml"].on.workflow_dispatch.inputs.publish.default = true; }, /publish input must default to false/],
    ["alpha.yml swapped rehearse/gate", (w) => {
      const step = w["alpha.yml"].jobs.gate.steps.find((s: { id?: string }) => s.id === "gate");
      step.run = step.run.replace("'rehearse' || 'gate'", "'gate' || 'rehearse'");
    }, /rehearse on pull_request/],
    ["alpha.yml upgrade.if forced false", (w) => { w["alpha.yml"].jobs.upgrade.if = false; }, /upgrade condition must be exactly/],
    ["alpha.yml build drops verify-install", (w) => {
      const step = w["alpha.yml"].jobs.build.steps.find((s: { name?: string }) => s.name === "Install, upgrade and uninstall");
      step.run = "echo skipped";
    }, /build must run scripts\/msix\/verify-install\.ps1/],
    ["alpha.yml build ignores install failure", (w) => {
      const step = w["alpha.yml"].jobs.build.steps.find((s: { name?: string }) => s.name === "Install, upgrade and uninstall");
      step["continue-on-error"] = "${{ github.event_name == 'workflow_dispatch' }}";
    }, /must not set continue-on-error/],
    ["alpha.yml build comments out verify-install", (w) => {
      const step = w["alpha.yml"].jobs.build.steps.find((s: { name?: string }) => s.name === "Install, upgrade and uninstall");
      step.run = step.run.replace("scripts/msix/verify-install.ps1", "# scripts/msix/verify-install.ps1");
    }, /build must run scripts\/msix\/verify-install\.ps1/],
    ["alpha.yml upgrade comments out digest throw", (w) => {
      const step = w["alpha.yml"].jobs.upgrade.steps.find((s: { name?: string }) => s.name === "Fetch the last alpha");
      step.run = step.run.replace('if ("sha256:$hash"', '# if ("sha256:$hash"');
    }, /verify previous alpha SHA-256/],
    ["alpha.yml upgrade drops digest check", (w) => {
      const step = w["alpha.yml"].jobs.upgrade.steps.find((s: { name?: string }) => s.name === "Fetch the last alpha");
      step.run = step.run.replace('if ("sha256:$hash" -ne $env:DIGEST) { throw ', 'if ($false) { throw ');
    }, /verify previous alpha SHA-256/],
    ["alpha.yml publish bypassed with || always()", (w) => { w["alpha.yml"].jobs.publish.if += " || always()"; }, /exact manual main/],
    ["alpha.yml publish second candidate checkout", (w) => {
      w["alpha.yml"].jobs.publish.steps.push({ uses: "actions/checkout@v4", with: { ref: "${{ inputs.commit }}", "persist-credentials": false } });
    }, /expected exactly 1 checkout step/],
    ["alpha.yml publish missing built sha256", (w) => {
      w["alpha.yml"].jobs.publish.steps.find((s: { name?: string }) => s.name === "Publish").env.BUILT_SHA256 = "other";
    }, /BUILT_SHA256/],
    ["alpha.yml gate drops previous_tag output", (w) => { delete w["alpha.yml"].jobs.gate.outputs.previous_tag; }, /output "previous_tag"/],
    ["alpha.yml build drops sha256 output", (w) => { delete w["alpha.yml"].jobs.build.outputs.sha256; }, /output "sha256"/],
    ["alpha.yml build install forced false", (w) => {
      w["alpha.yml"].jobs.build.steps.find((s: { name?: string }) => s.name === "Install, upgrade and uninstall").if = false;
    }, /must not be conditional/],
    ["alpha.yml upgrade fetch ignores failure", (w) => {
      w["alpha.yml"].jobs.upgrade.steps.find((s: { name?: string }) => s.name === "Fetch the last alpha")["continue-on-error"] = true;
    }, /Fetch the last alpha.*continue-on-error/],
    ["alpha.yml publish checkout from another repo", (w) => {
      w["alpha.yml"].jobs.publish.steps.find((s: { uses?: string }) => s.uses?.startsWith("actions/checkout@")).with.repository = "evil/repo";
    }, /unexpected checkout repository/],
    ["alpha.yml publish sets default working directory", (w) => {
      w["alpha.yml"].jobs.publish.defaults = { run: { "working-directory": "target/candidate" } };
    }, /defaults\.run\.working-directory/],
    ["stable.yml missing PR trigger", (w) => { delete w["stable.yml"].on.pull_request; }, /pull_request trial trigger/],
    ["stable.yml changed run-name whitespace", (w) => { w["stable.yml"]["run-name"] = w["stable.yml"]["run-name"].replace("' live'", "'  live'"); }, /run-name must match/],
    ["stable.yml gate drops LIVE binding", (w) => {
      delete w["stable.yml"].jobs.gate.steps.find((s: { id?: string }) => s.id === "gate").env.LIVE;
    }, /bind STEP, VERSION and LIVE/],
    ["stable.yml gate drops checks output", (w) => { delete w["stable.yml"].jobs.gate.outputs.checks; }, /output "checks"/],
    ["stable.yml live default true", (w) => { w["stable.yml"].on.workflow_dispatch.inputs.live.default = true; }, /live input must default to false/],
    ["stable.yml missing protected environment", (w) => { delete w["stable.yml"].jobs.publish.environment; }, /environment: stable-release/],
    ["stable.yml publish bypassed with || always()", (w) => { w["stable.yml"].jobs.publish.if += " || always()"; }, /exact protected promote guard/],
    ["stable.yml seal from source checkout", (w) => {
      w["stable.yml"].jobs.candidate.steps.find((s: { name?: string }) => s.name === "Seal it").run = "node source/scripts/msix/stable.mjs seal source/target/msix sealed";
    }, /seal must run tooling/],
    ["stable.yml seal-trial from source checkout", (w) => {
      w["stable.yml"].jobs.candidate.steps.find((s: { name?: string }) => s.name === "Try sealing it").run = "node source/scripts/msix/stable.mjs seal-trial source/target/msix";
    }, /seal-trial must run tooling/],
    ["stable.yml tooling checkout from another repo", (w) => {
      w["stable.yml"].jobs.candidate.steps.find((s: { with?: { path?: string } }) => s.with?.path === "tooling").with.repository = "evil/repo";
    }, /tooling checkout/],
    ["stable.yml upload path changed to unsealed msix", (w) => {
      w["stable.yml"].jobs.candidate.steps.find((s: { uses?: string }) => s.uses?.startsWith("actions/upload-artifact@")).with.path = "source/target/msix";
    }, /paths must be/],
    ["stable.yml extra unconditional upload", (w) => {
      w["stable.yml"].jobs.candidate.steps.push({ uses: "actions/upload-artifact@v4", with: { name: "leak", path: "source/target/msix" } });
    }, /expected 1 upload-artifact step/],
    ["stable.yml secret reference in gate env", (w) => {
      w["stable.yml"].jobs.gate.steps.find((s: { id?: string }) => s.id === "gate").env.STORE_PRODUCT_ID = "${{ secrets.STORE_PRODUCT_ID }}";
    }, /secret reference not allowed/],
    ["stable.yml bracketed secret reference", (w) => {
      w["stable.yml"].jobs.gate.steps.find((s: { id?: string }) => s.id === "gate").env.STORE_PRODUCT_ID = "${{ secrets['STORE_PRODUCT_ID'] }}";
    }, /secret reference not allowed/],
    // Intent: only a person starts a candidate or a submission, and the Store
    // sign-in stays with main's code in its environment.
    ["stable.yml built on push", (w) => { w["stable.yml"].on.push = { branches: ["main"] }; }, /only a person's manual run/],
    ["stable.yml submitted on a schedule", (w) => { w["stable.yml"].on.schedule = [{ cron: "0 0 * * *" }]; }, /only a person's manual run/],
    ["stable.yml submit bypassed with || always()", (w) => { w["stable.yml"].jobs.submit.if += " || always()"; }, /exact manual live guard/],
    ["stable.yml submit without environment", (w) => { delete w["stable.yml"].jobs.submit.environment; }, /submit must require environment/],
    ["stable.yml submit runs another's action", (w) => {
      w["stable.yml"].jobs.submit.steps.push({ uses: "another/action@v1" });
    }, /no action but GitHub's own/],
    ["stable.yml submit takes a client secret", (w) => {
      w["stable.yml"].jobs.submit.steps.find((s: { name?: string }) => s.name === "Submit").env.STORE_CLIENT_SECRET = "${{ secrets.STORE_CLIENT_SECRET }}";
    }, /secret reference not allowed/],
    ["stable.yml submit takes the newest candidate", (w) => {
      delete w["stable.yml"].jobs.submit.steps.find((s: { name?: string }) => s.name === "Fetch the chosen candidate").with["run-id"];
    }, /chosen run's candidate/],
    ["stable.yml no submit step offered", (w) => { w["stable.yml"].on.workflow_dispatch.inputs.step.options = ["candidate", "promote"]; }, /offer the candidate, submit and promote steps/],
    ["stable.yml no candidate input", (w) => { delete w["stable.yml"].on.workflow_dispatch.inputs.candidate; }, /take a candidate/],
    ["stable.yml gate checks no candidate", (w) => {
      delete w["stable.yml"].jobs.gate.steps.find((s: { id?: string }) => s.id === "gate").env.CANDIDATE;
    }, /gate must check the candidate/],
    ["stable.yml submit sends another candidate", (w) => {
      delete w["stable.yml"].jobs.submit.steps.find((s: { name?: string }) => s.name === "Submit").env.CANDIDATE;
    }, /send what the person entered/],
    ["stable.yml key handed to another step", (w) => {
      const steps = w["stable.yml"].jobs.submit.steps;
      steps[0].env = { STORE_CANDIDATE_PRIVATE_KEY: "${{ secrets.STORE_CANDIDATE_PRIVATE_KEY }}" };
    }, /secret reference not allowed/],
    ["stable.yml submit writes drafts out of turn", (w) => { delete w["stable.yml"].jobs.submit.concurrency; }, /submit must queue in stable-drafts/],
    ["stable.yml promote writes drafts out of turn", (w) => { delete w["stable.yml"].jobs.publish.concurrency; }, /publish must queue in stable-drafts/],
    ["stable-certify.yml drops a waiting run", (w) => { delete w["stable-certify.yml"].jobs.certify.concurrency.queue; }, /certify must queue in stable-drafts/],
    ["stable-certify.yml checks drafts without history", (w) => {
      delete w["stable-certify.yml"].jobs.certify.steps[0].with["fetch-depth"];
    }, /main's history/],
    ["stable-certify.yml checks no signature", (w) => {
      delete w["stable-certify.yml"].jobs.certify.steps.find((s: { name?: string }) => s.name === "Check certification").env.STORE_CANDIDATE_KEY;
    }, /check signatures/],
    ["stable-certify.yml started by a push", (w) => { w["stable-certify.yml"].on.push = null; }, /only its schedule and a manual run/],
    ["stable-certify.yml signs in with nothing waiting", (w) => { w["stable-certify.yml"].jobs.certify.if = "github.ref == 'refs/heads/main'"; }, /only when a submission is waiting/],
    ["stable-certify.yml waiting job signs in", (w) => { w["stable-certify.yml"].jobs.waiting.environment = "stable-release"; }, /outside every environment/],
    ["release.yml missing install step", (w) => {
      w["release.yml"].jobs.msix.steps = w["release.yml"].jobs.msix.steps.filter((s: { name?: string }) => s.name !== "Install, upgrade and uninstall");
    }, /must run scripts\/msix\/verify-install\.ps1/],
    ["release.yml always-uploaded report includes msix", (w) => {
      w["release.yml"].jobs.msix.steps.find((s: { with?: { name?: string } }) => s.with?.name === "msix-report").with.path += "\ntarget/msix/*.msix";
    }, /msix-report.*paths must be/],
    ["release.yml PR uploads msix-package", (w) => {
      w["release.yml"].jobs.msix.steps.find((s: { with?: { name?: string } }) => s.with?.name === "msix-package").if = "always()";
    }, /msix-package.*condition must be/],
  ];
  for (const [label, mutate, expected] of cases) {
    const mutated = parsedWorkflows();
    mutate(mutated);
    const errors = checkParsedWorkflows(mutated);
    assert.ok(errors.some((e: string) => expected.test(e)), `${label}: expected ${expected}, got ${JSON.stringify(errors)}`);
  }
});

test("release-inputs.json pins use HTTPS, 64-hex SHA-256 and bidirectional runtime/notice parity", () => {
  const inputs = JSON.parse(read("scripts/release-inputs.json"));
  assert.deepEqual(checkReleaseInputs(inputs), []);

  const badUrl = structuredClone(inputs);
  badUrl.models[0].url = "http://example.invalid/model.bin";
  assert.ok(checkReleaseInputs(badUrl).some((e: string) => /https:\/\//.test(e)));

  const badHash = structuredClone(inputs);
  badHash.notices[0].sha256 = "abc";
  assert.ok(checkReleaseInputs(badHash).some((e: string) => /64 lowercase hex/.test(e)));

  const droppedRuntime = structuredClone(inputs);
  droppedRuntime.vcRuntime.files.pop();
  assert.ok(checkReleaseInputs(droppedRuntime).some((e: string) => /both directions/.test(e)));

  const droppedRootNotice = structuredClone(inputs);
  const rootVc = droppedRootNotice.components.find((c: { optional?: boolean; files: string[] }) => c.optional && c.files.includes("vcruntime140.dll"));
  rootVc.notices = [];
  assert.ok(checkReleaseInputs(droppedRootNotice).some((e: string) => /optional root VC runtime component must include VC-RUNTIME-NOTICE\.txt/.test(e)));

  const optionalEngine = structuredClone(inputs);
  const engine = optionalEngine.components.find((c: { files: string[] }) => c.files.includes("speech/whisper-cli.exe"));
  engine.optional = true;
  assert.ok(checkReleaseInputs(optionalEngine).some((e: string) => /non-optional speech engine component/.test(e)));
});

test("packaging, download, redaction and install-proof scripts satisfy all offline safeguards", () => {
  assert.deepEqual(checkScriptSafeguards(realScripts()), []);
});

test("each mutated script safeguard violation is rejected individually", () => {
  const cases: [keyof ReturnType<typeof realScripts>, string, (s: string) => string, RegExp][] = [
    ["verifyInstall", "Explorer unobserved treated as success", (s) => s.replace('else { "not observed" }', 'else { "ok" }'), /record 'not observed'/],
    ["verifyInstall", "get_job_detail right after Add-SpeechFile", (s) => s.replace('Add-SpeechFile $accurateFile | Out-Null', 'Add-SpeechFile $accurateFile | Out-Null\nInvoke-App "get_job_detail" | Out-Null'), /must not call get_job_detail/],
    ["verifyInstall", "drops 60s quiet window", (s) => s.replace("AddSeconds(-60)", "AddSeconds(-5)"), /60-second two-file/],
    ["verifyInstall", "weakens quiet window conjunction to -or", (s) => s.replace("whisper-cli -ErrorAction SilentlyContinue) -and", "whisper-cli -ErrorAction SilentlyContinue) -or"), /with -and/],
    ["verifyInstall", "replaces setup Wait-For with single check", (s) => s.replace('Wait-For "the speech files to be read" 600 { -not (Invoke-App "get_snapshot").speech_files_checking } | Out-Null', '$null = -not (Invoke-App "get_snapshot").speech_files_checking'), /Wait-For -not speech_files_checking/],
    ["verifyInstall", "comments out CI refusal", (s) => s.replace("if (-not $env:CI)", "# if (-not $env:CI)"), /refuse to run outside CI/],
    ["verifyInstall", "comments out pre-existing folder refusal", (s) => s.replace("if (Test-Path -LiteralPath $folder)", "# if (Test-Path -LiteralPath $folder)"), /pre-existing outside\/unpackaged folders/],
    ["verifyInstall", "comments out setup Wait-For", (s) => s.replace('Wait-For "the speech files to be read"', '# Wait-For "the speech files to be read"'), /Wait-For -not speech_files_checking/],
    ["verifyInstall", "replaces passive Wait-For with one-shot check", (s) => s.replace('Wait-For "the second listen to start by itself" 900 {', '$null = & {'), /Wait-For listenState modification time/],
    ["verifyInstall", "drops -not from setup completion wait", (s) => s.replace('-not (Invoke-App "get_snapshot").speech_files_checking', '(Invoke-App "get_snapshot").speech_files_checking'), /Wait-For -not speech_files_checking/],
    ["verifyInstall", "prints command lines in Start-App catch", (s) => s.replace('Write-Host "Talaris running: $running; debugging port open: $listening"', 'Write-Host "Talaris running: $running; debugging port open: $listening"\nGet-CommandLines $started'), /must not print command lines/],
    ["verifyInstall", "removes Assert-OutsideUntouched calls", (s) => s.replace(/^\s*Assert-OutsideUntouched\s+".*$/gm, ""), /must call Assert-OutsideUntouched/],
    ["prepareSpeech", "constant unpacked directory", (s) => s.replace('[guid]::NewGuid().ToString("N")', '"static"'), /unique GUID-named folder/],
    ["prepareSpeech", "unpacked cleanup targets DownloadDir", (s) => s.replace("Remove-Item -Recurse -Force -LiteralPath $unpacked", "Remove-Item -Recurse -Force -LiteralPath $DownloadDir"), /remove only \$unpacked/],
    ["prepareSpeech", "reassigns keep to false before cleanup", (s) => s.replace("if (-not $keep) { Remove-Item", "$keep = $false\nif (-not $keep) { Remove-Item"), /bound once from \[bool\]\$DownloadDir/],
    ["prepareSpeech", "extra Remove-Item -Path DownloadDir", (s) => s.replace("if (-not $keep) { Remove-Item", "Remove-Item -Recurse -Force -Path $DownloadDir\nif (-not $keep) { Remove-Item"), /caller did not pass -DownloadDir/],
    ["prepareSpeech", "deletes DownloadDir unconditionally", (s) => s.replace("if (-not $keep) { Remove-Item -Recurse -Force -LiteralPath $DownloadDir }", "Remove-Item -Recurse -Force -LiteralPath $DownloadDir"), /caller did not pass -DownloadDir/],
    ["prepareSpeech", "inverts debug_nonredist filter", (s) => s.replace("-notmatch 'debug_nonredist'", "-match 'debug_nonredist'"), /with -notmatch/],
    ["prepareSpeech", "comments out mismatch cleanup", (s) => s.replace("Remove-Item -Force -LiteralPath $path", "# Remove-Item -Force -LiteralPath $path"), /SHA-256 mismatch/],
    ["packageScript", "removes caller-owned output dir", (s) => s.replace("rmSync(stage, { recursive: true, force: true });", "rmSync(out, { recursive: true, force: true });"), /caller-owned output directory/],
    ["packageScript", "ignores layoutProblems before packing", (s) => s.replace("if (problems.length) throw new Error(", "if (false) throw new Error("), /stop on layoutProblems before calling makeappx/],
    ["packageScript", "inverts vcRuntime import filter", (s) => s.replace("if (inputs.vcRuntime.files.includes(name))", "if (!inputs.vcRuntime.files.includes(name))"), /only listed VC runtime DLLs/],
    ["fetchModels", "drops sha256 from matches", (s) => s.replace(" && sha256(path) === model.sha256", ""), /exact size and SHA-256/],
    ["fetchModels", "streams to final path instead of partial", (s) => s.replace("createWriteStream(partial)", "createWriteStream(path)"), /stream download to partial/],
    ["fetchModels", "skips verification before rename", (s) => s.replace("if (!matches(partial, model))", "if (false)"), /verify size\/SHA-256/],
    ["notices", "starts redirects at Infinity", (s) => s.replace("redirects = 5", "redirects = Infinity"), /finite integer bound/],
    ["notices", "drops signal from https.get", (s) => s.replace("get(address, { signal,", "get(address, {"), /pass signal into https\.get/],
    ["notices", "resets redirects on recursion", (s) => s.replace("redirects - 1", "5"), /decrement on recursion/],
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

test("alpha github() helper truncates oversized failure logs and leaks no token to error or stdout/stderr", async (t) => {
  const token = "ghp_disposable_test_token_value";
  const server = createServer((_request, response) => {
    response.writeHead(502, { "content-type": "text/plain" });
    response.end(`prefix-${"x".repeat(1200)}-TAIL_SHOULD_BE_CUT`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const port = (server.address() as AddressInfo).port;
  const alphaUrl = pathToFileURL(join(repo, "scripts/msix/alpha.mjs")).href;
  const probe = `import { github } from ${JSON.stringify(alphaUrl)}; const api = github({ repository: "o/r", token: ${JSON.stringify(token)}, url: "http://127.0.0.1:${port}" }); try { await api.call("GET", "releases"); } catch (e) { console.error(e.message); process.exitCode = 1; }`;
  let failed = false;
  try {
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8" });
  } catch (error) {
    failed = true;
    const output = error as { stdout?: string; stderr?: string };
    const combined = `${output.stdout ?? ""}\n${output.stderr ?? ""}`;
    assert.match(combined, /502/);
    assert.match(combined, /prefix-/);
    assert.doesNotMatch(combined, /TAIL_SHOULD_BE_CUT/);
    assert.doesNotMatch(combined, new RegExp(token));
    assert.ok((output.stderr ?? "").length < 700, `stderr too long: ${(output.stderr ?? "").length}`);
  }
  assert.equal(failed, true);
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

function peStub(imports: string[]): Buffer {
  const bytes = Buffer.alloc(0x600);
  const pe = 0x40;
  const optional = pe + 24;
  const section = optional + 240;
  const address = 0x1000;
  const raw = 0x400;
  bytes.writeUInt32LE(pe, 0x3c);
  bytes.write("PE", pe);
  bytes.writeUInt16LE(1, pe + 6);
  bytes.writeUInt16LE(240, pe + 20);
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeUInt32LE(address, optional + 112 + 8);
  bytes.writeUInt32LE(0x200, section + 8);
  bytes.writeUInt32LE(address, section + 12);
  bytes.writeUInt32LE(0x200, section + 16);
  bytes.writeUInt32LE(raw, section + 20);
  let name = (imports.length + 1) * 20;
  imports.forEach((dll, i) => {
    bytes.writeUInt32LE(address + name, raw + i * 20 + 12);
    bytes.write(dll, raw + name);
    name += dll.length + 1;
  });
  return bytes;
}

test("layoutProblems accepts a valid baseline and rejects each defect separately", (t) => {
  const dir = scratch(t);
  const noticeName = "VC-RUNTIME-NOTICE.txt";
  const noticeBytes = Buffer.from("Microsoft Visual C++ notice");
  const noticePin = createHash("sha256").update(noticeBytes).digest("hex");
  const validDll = peStub(["api-ms-win-crt-runtime-l1-1-0.dll"]);
  const inputs = {
    models: [],
    embedding: { sha256: "" },
    notices: [{ file: noticeName, sha256: noticePin }],
    components: [{ files: ["speech/vcruntime140.dll", "notes.txt"], notices: [noticeName] }],
  };

  mkdirSync(join(dir, "speech"), { recursive: true });
  mkdirSync(join(dir, "licenses"), { recursive: true });
  writeFileSync(join(dir, "speech", "vcruntime140.dll"), validDll);
  writeFileSync(join(dir, "notes.txt"), "ok");
  writeFileSync(join(dir, "licenses", noticeName), noticeBytes);
  assert.deepEqual(layoutProblems(dir, inputs), []);

  rmSync(join(dir, "speech", "vcruntime140.dll"));
  assert.deepEqual(layoutProblems(dir, inputs), ["speech/vcruntime140.dll is missing"]);
  writeFileSync(join(dir, "speech", "vcruntime140.dll"), validDll);

  writeFileSync(join(dir, "notes.txt"), "");
  assert.deepEqual(layoutProblems(dir, inputs), ["notes.txt is empty"]);
  writeFileSync(join(dir, "notes.txt"), "ok");

  writeFileSync(join(dir, "extra.txt"), "unlisted");
  assert.deepEqual(layoutProblems(dir, inputs), ["extra.txt has no listed licence"]);
  rmSync(join(dir, "extra.txt"));

  writeFileSync(join(dir, "licenses", noticeName), "tampered");
  assert.deepEqual(layoutProblems(dir, inputs), [`licenses/${noticeName} does not match its pinned SHA-256`]);
  writeFileSync(join(dir, "licenses", noticeName), noticeBytes);

  rmSync(join(dir, "licenses", noticeName));
  assert.deepEqual(layoutProblems(dir, inputs), [`licenses/${noticeName} is missing, needed by notes.txt`]);
});
