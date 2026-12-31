// Uses the yaml package already installed for apps/site so workflow checks run
// offline without adding a second YAML parser or dependency.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const yaml = require("../../apps/site/node_modules/yaml");

export function parseWorkflowYaml(text) {
  const doc = yaml.parseDocument(text, { uniqueKeys: true, prettyErrors: true });
  if (doc.errors.length) throw new Error(doc.errors.map((err) => err.message).join("\n"));
  const value = doc.toJSON();
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const isCheckout = (step) => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@");
const isUpload = (step) => typeof step?.uses === "string" && step.uses.startsWith("actions/upload-artifact@");
const needsList = (job) => (Array.isArray(job?.needs) ? job.needs : typeof job?.needs === "string" ? [job.needs] : []);
const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const pathLines = (value) => String(value ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const sameSet = (left, right) =>
  left.length === right.length && new Set(left).size === left.length && left.every((item) => right.includes(item));
const stripPsComments = (text) =>
  String(text ?? "").split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join("\n");
const activeLines = (text) =>
  stripPsComments(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

function hasOnlyPermissions(perms, allowed) {
  if (!perms || typeof perms !== "object" || Array.isArray(perms)) return false;
  const keys = Object.keys(perms);
  const allowedKeys = Object.keys(allowed);
  return keys.length === allowedKeys.length && allowedKeys.every((scope) => perms[scope] === allowed[scope]);
}

// The one secret a stable workflow may read: it opens the sealed candidate.
// Only the step that runs the submitting command may.
const CANDIDATE_KEY = "${{ secrets.STORE_CANDIDATE_PRIVATE_KEY }}";

const candidateKeyTrail = (stable) => {
  const step = (stable.jobs?.submit?.steps ?? []).findIndex((each) => each?.name === "Submit");
  return `stable.yml.jobs.submit.steps[${step}].env.STORE_CANDIDATE_PRIVATE_KEY`;
};

function findSecretsReferences(value, trail, errors, keyTrail) {
  if (typeof value === "string") {
    const allowed = trail === keyTrail && value === CANDIDATE_KEY;
    if (!allowed && /\bsecrets\s*(?:\.|\[)/i.test(value)) errors.push(`secret reference not allowed at ${trail}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findSecretsReferences(item, `${trail}[${index}]`, errors, keyTrail));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) findSecretsReferences(entry, `${trail}.${key}`, errors, keyTrail);
  }
}

function checkPermissions(name, workflow, allowedByJob, errors) {
  if (!hasOnlyPermissions(workflow.permissions, { contents: "read" })) {
    errors.push(`${name}: top-level permissions must be exactly { contents: read }`);
  }
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const allowed = allowedByJob[jobId];
    if (allowed?.required) {
      if (!hasOnlyPermissions(job?.permissions, allowed.scopes)) {
        errors.push(`${name}:${jobId}: permissions must be exactly ${JSON.stringify(allowed.scopes)}`);
      }
      continue;
    }
    if (job?.permissions === undefined) continue;
    const expected = allowed?.scopes ?? { contents: "read" };
    if (!hasOnlyPermissions(job.permissions, expected)) {
      errors.push(`${name}:${jobId}: permissions must not exceed ${JSON.stringify(expected)}`);
    }
  }
}

function expectSingleCheckout(label, job, { ref, persistCredentials }, errors) {
  const checkouts = (job?.steps ?? []).filter(isCheckout);
  if (checkouts.length !== 1) {
    errors.push(`${label}: expected exactly 1 checkout step, found ${checkouts.length}`);
    return;
  }
  const withCfg = checkouts[0].with ?? {};
  if (withCfg.repository !== undefined) errors.push(`${label}: unexpected checkout repository "${String(withCfg.repository)}"`);
  if (withCfg.path !== undefined) errors.push(`${label}: unexpected checkout path "${String(withCfg.path)}"`);
  if ((withCfg.ref ?? undefined) !== ref) {
    errors.push(`${label}: checkout ref must be ${ref ?? "unset (default main)"}, got ${String(withCfg.ref ?? "unset")}`);
  }
  if (persistCredentials !== undefined && withCfg["persist-credentials"] !== persistCredentials) {
    errors.push(`${label}: checkout must set persist-credentials: ${String(persistCredentials)}`);
  }
}

function expectOutputs(label, job, expected, errors) {
  const outputs = job?.outputs ?? {};
  for (const [key, value] of Object.entries(expected)) {
    if (outputs[key] !== value) {
      errors.push(`${label}: output "${key}" must be "${value}", got ${String(outputs[key] ?? "missing")}`);
    }
  }
}

function checkNoDefaultWorkingDirectory(label, workflow, job, errors) {
  if (workflow?.defaults?.run?.["working-directory"] !== undefined) {
    errors.push(`${label}: workflow must not set defaults.run.working-directory`);
  }
  if (job?.defaults?.run?.["working-directory"] !== undefined) {
    errors.push(`${label}: job must not set defaults.run.working-directory`);
  }
}

function expectUploads(label, job, expected, errors) {
  const uploads = (job?.steps ?? []).filter(isUpload);
  if (uploads.length !== expected.length) {
    errors.push(`${label}: expected ${expected.length} upload-artifact step(s), found ${uploads.length}`);
    return;
  }
  for (const spec of expected) {
    const match = uploads.find((step) => step.with?.name === spec.name);
    if (!match) {
      errors.push(`${label}: missing upload-artifact step "${spec.name}"`);
      continue;
    }
    if (normalize(match.if) !== normalize(spec.if)) {
      errors.push(`${label}: upload "${spec.name}" condition must be "${spec.if}", got "${normalize(match.if)}"`);
    }
    if (!sameSet(pathLines(match.with?.path), spec.paths)) {
      errors.push(`${label}: upload "${spec.name}" paths must be ${JSON.stringify(spec.paths)}, got ${JSON.stringify(pathLines(match.with?.path))}`);
    }
    if (spec.ifNoFilesFound && match.with?.["if-no-files-found"] !== spec.ifNoFilesFound) {
      errors.push(`${label}: upload "${spec.name}" must set if-no-files-found: ${spec.ifNoFilesFound}`);
    }
  }
}

function checkNoIgnoredFailure(label, job, step, errors) {
  if (job?.["continue-on-error"] !== undefined && job["continue-on-error"] !== false) {
    errors.push(`${label}: job must not set continue-on-error (${String(job["continue-on-error"])})`);
  }
  if (!step) return;
  if (step.if !== undefined) errors.push(`${label}: step "${step.name}" must not be conditional (${String(step.if)})`);
  if (step["continue-on-error"] !== undefined && step["continue-on-error"] !== false) {
    errors.push(`${label}: step "${step.name}" must not set continue-on-error (${String(step["continue-on-error"])})`);
  }
  const runText = stripPsComments(step.run ?? "");
  if (/\|\|\s*(?:true|exit\s+0)\b|\|\|\s*:|;\s*exit\s+0\b/i.test(runText)) {
    errors.push(`${label}: step "${step.name}" must not swallow failures`);
  }
}

const STORE_SIGN_IN = ["STORE_PRODUCT_ID", "STORE_TENANT_ID", "STORE_CLIENT_ID"];

/** Jobs that write a release take turns, and a waiting one is never dropped. */
function checkDraftQueue(label, job, errors) {
  const queue = job?.concurrency;
  if (queue?.group !== "stable-drafts" || queue["cancel-in-progress"] !== false || queue.queue !== "max") {
    errors.push(`${label} must queue in stable-drafts without cancelling or dropping a run`);
  }
}

/** A job that signs in to the Store: main's code, the protected environment, GitHub's actions alone. */
function checkStoreJob(label, workflow, job, { name, run }, errors) {
  checkNoDefaultWorkingDirectory(label, workflow, job, errors);
  checkDraftQueue(label, job, errors);
  if (job?.steps?.find(isCheckout)?.with?.["fetch-depth"] !== 0) errors.push(`${label} must check out main's history`);
  if (job?.environment !== "stable-release") errors.push(`${label} must require environment: stable-release`);
  expectSingleCheckout(label, job, { ref: undefined, persistCredentials: false }, errors);
  if ((job?.steps ?? []).some((s) => s?.uses && !s.uses.startsWith("actions/"))) {
    errors.push(`${label} must run no action but GitHub's own`);
  }
  const step = (job?.steps ?? []).find((s) => s?.name === name);
  if (step?.["working-directory"] !== undefined || normalize(step?.run) !== run) {
    errors.push(`${label} must execute ${run} from main`);
  }
  for (const key of STORE_SIGN_IN) {
    if (step?.env?.[key] !== `\${{ vars.${key} }}`) errors.push(`${label} must bind ${key} from the environment's variables`);
  }
  expectUploads(label, job, [], errors);
}

function checkCertification(certification, errors) {
  const file = "stable-certify.yml";
  if (!sameSet(Object.keys(certification.on ?? {}), ["schedule", "workflow_dispatch"])) {
    errors.push(`${file}: only its schedule and a manual run may start it`);
  }
  if (certification.concurrency?.group !== "stable-certification" || certification.concurrency?.["cancel-in-progress"] !== false) {
    errors.push(`${file}: runs must be serialized without cancelling in progress`);
  }
  checkPermissions(file, certification, {
    waiting: { required: true, scopes: { contents: "write" } },
    certify: { required: true, scopes: { contents: "write", actions: "read", "id-token": "write" } },
  }, errors);
  findSecretsReferences(certification, file, errors);
  if (!sameSet(Object.keys(certification.jobs ?? {}), ["waiting", "certify"])) {
    errors.push(`${file}: holds exactly the waiting and certify jobs`);
  }
  const { waiting, certify } = certification.jobs ?? {};
  if (normalize(waiting?.if) !== "github.ref == 'refs/heads/main'" || waiting?.environment !== undefined) {
    errors.push(`${file}:waiting runs on main only, outside every environment`);
  }
  if (!sameSet(needsList(certify), ["waiting"]) ||
      normalize(certify?.if) !== "github.ref == 'refs/heads/main' && needs.waiting.outputs.waiting == 'true'") {
    errors.push(`${file}:certify runs on main and only when a submission is waiting`);
  }
  const checking = (certify?.steps ?? []).find((s) => s?.name === "Check certification");
  if (checking?.env?.STORE_CANDIDATE_KEY !== "${{ vars.STORE_CANDIDATE_KEY }}") {
    errors.push(`${file}:certify must check signatures with the repository's candidate key`);
  }
  checkStoreJob(`${file}:certify`, certification, certify, {
    name: "Check certification",
    run: "node scripts/msix/stable-submit.mjs certify",
  }, errors);
}

function checkWorkflowMap(parsed) {
  const errors = [];
  const alpha = parsed["alpha.yml"];
  if (alpha) {
    checkPermissions("alpha.yml", alpha, {
      gate: { required: true, scopes: { contents: "read", actions: "read" } },
      publish: { required: true, scopes: { contents: "write", actions: "read" } },
    }, errors);

    if (!alpha.on?.pull_request) errors.push("alpha.yml: pull_request trial trigger is required");
    if (alpha.on?.workflow_dispatch?.inputs?.publish?.default !== false) {
      errors.push("alpha.yml: workflow_dispatch publish input must default to false");
    }
    const alphaConcurrency = "${{ github.event_name == 'workflow_dispatch' && 'alpha-release' || format('alpha-rehearsal-{0}', github.ref) }}";
    if (normalize(alpha.concurrency?.group) !== alphaConcurrency || alpha.concurrency?.["cancel-in-progress"] !== false) {
      errors.push("alpha.yml: concurrency must serialize workflow_dispatch runs without cancelling in progress");
    }

    const gate = alpha.jobs?.gate;
    checkNoDefaultWorkingDirectory("alpha.yml:gate", alpha, gate, errors);
    expectSingleCheckout("alpha.yml:gate", gate, { ref: undefined }, errors);
    expectOutputs("alpha.yml:gate", gate, {
      commit: "${{ steps.gate.outputs.commit }}",
      version: "${{ steps.gate.outputs.version }}",
      windows: "${{ steps.gate.outputs.windows }}",
      previous_tag: "${{ steps.gate.outputs.previous_tag }}",
      previous_asset: "${{ steps.gate.outputs.previous_asset }}",
      previous_digest: "${{ steps.gate.outputs.previous_digest }}",
    }, errors);
    const gateStep = (gate?.steps ?? []).find((s) => s?.id === "gate");
    const expectedGateRun = "node scripts/msix/alpha.mjs ${{ github.event_name == 'pull_request' && 'rehearse' || 'gate' }}";
    if (normalize(gateStep?.run) !== expectedGateRun) {
      errors.push("alpha.yml:gate must run rehearse on pull_request and gate on dispatch");
    }
    if (gateStep?.env?.COMMIT !== "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || inputs.commit }}") {
      errors.push("alpha.yml:gate must pass the PR head SHA on pull_request and inputs.commit on dispatch");
    }
    expectUploads("alpha.yml:gate", gate, [], errors);

    const build = alpha.jobs?.build;
    if (!sameSet(needsList(build), ["gate"])) errors.push("alpha.yml:build must depend on gate");
    expectOutputs("alpha.yml:build", build, {
      sha256: "${{ steps.package.outputs.sha256 }}",
    }, errors);
    expectSingleCheckout("alpha.yml:build", build, { ref: "${{ needs.gate.outputs.commit }}", persistCredentials: false }, errors);
    const pkgStep = (build?.steps ?? []).find((s) => s?.id === "package");
    if (!normalize(pkgStep?.run).includes("node scripts/msix/package.mjs") ||
        !normalize(pkgStep?.run).includes("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }") ||
        !normalize(pkgStep?.run).includes('"sha256=$($report.package.sha256)" >> $env:GITHUB_OUTPUT')) {
      errors.push("alpha.yml:build package step must check exit code and output report sha256");
    }
    const buildInstall = (build?.steps ?? []).find((s) => s?.name === "Install, upgrade and uninstall");
    if (!activeLines(buildInstall?.run).includes("scripts/msix/verify-install.ps1 -Package $package -Upgrade $upgrade -Models target/release-downloads")) {
      errors.push("alpha.yml:build must run scripts/msix/verify-install.ps1");
    }
    checkNoIgnoredFailure("alpha.yml:build", build, buildInstall, errors);
    expectUploads("alpha.yml:build", build, [
      { name: "alpha-checks", if: "always()", paths: ["target/msix/*.report.json", "target/msix/verify/results.json"] },
      { name: "alpha-package", if: "inputs.publish || needs.gate.outputs.previous_tag != ''", paths: ["target/msix/*.msix", "target/msix/*.report.json"], ifNoFilesFound: "error" },
    ], errors);

    const upgrade = alpha.jobs?.upgrade;
    if (!sameSet(needsList(upgrade), ["gate", "build"])) errors.push("alpha.yml:upgrade must depend on gate and build");
    if (normalize(upgrade?.if) !== "needs.gate.outputs.previous_tag != ''") {
      errors.push("alpha.yml:upgrade condition must be exactly \"needs.gate.outputs.previous_tag != ''\"");
    }
    expectSingleCheckout("alpha.yml:upgrade", upgrade, { ref: "${{ needs.gate.outputs.commit }}", persistCredentials: false }, errors);
    const fetchPrev = (upgrade?.steps ?? []).find((s) => s?.name === "Fetch the last alpha");
    const fetchLines = activeLines(fetchPrev?.run);
    if (fetchPrev?.env?.TAG !== "${{ needs.gate.outputs.previous_tag }}" ||
        fetchPrev?.env?.ASSET !== "${{ needs.gate.outputs.previous_asset }}" ||
        fetchPrev?.env?.DIGEST !== "${{ needs.gate.outputs.previous_digest }}") {
      errors.push("alpha.yml:upgrade must bind TAG, ASSET and DIGEST from gate outputs");
    }
    if (!fetchLines.includes("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }") ||
        !fetchLines.includes('$hash = (Get-FileHash "target/previous/$env:ASSET" -Algorithm SHA256).Hash.ToLower()') ||
        !fetchLines.some((line) => line.startsWith('if ("sha256:$hash" -ne $env:DIGEST) { throw '))) {
      errors.push("alpha.yml:upgrade must verify previous alpha SHA-256 against DIGEST and fail on mismatch");
    }
    checkNoIgnoredFailure("alpha.yml:upgrade", upgrade, fetchPrev, errors);
    const upgradeInstall = (upgrade?.steps ?? []).find((s) => s?.name === "Upgrade from it to this package");
    if (!activeLines(upgradeInstall?.run).includes("scripts/msix/verify-install.ps1 -Package $previous -Upgrade $candidate -Models target/release-downloads")) {
      errors.push("alpha.yml:upgrade must run scripts/msix/verify-install.ps1 against previous and candidate");
    }
    checkNoIgnoredFailure("alpha.yml:upgrade", upgrade, upgradeInstall, errors);
    expectUploads("alpha.yml:upgrade", upgrade, [
      { name: "alpha-upgrade-checks", if: "always()", paths: ["target/msix/verify/results.json"] },
    ], errors);

    const pub = alpha.jobs?.publish;
    checkNoDefaultWorkingDirectory("alpha.yml:publish", alpha, pub, errors);
    if (!sameSet(needsList(pub), ["gate", "build", "upgrade"])) {
      errors.push("alpha.yml:publish must depend on gate, build and upgrade");
    }
    const expectedPubIf = "!cancelled() && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.publish && needs.gate.result == 'success' && needs.build.result == 'success' && (needs.upgrade.result == 'success' || needs.upgrade.result == 'skipped')";
    if (normalize(pub?.if) !== expectedPubIf) {
      errors.push(`alpha.yml:publish condition must be exact manual main + verified-needs guard, got "${normalize(pub?.if)}"`);
    }
    expectSingleCheckout("alpha.yml:publish", pub, { ref: undefined, persistCredentials: false }, errors);
    const pubStep = (pub?.steps ?? []).find((s) => s?.name === "Publish");
    if (pubStep?.["working-directory"] !== undefined) {
      errors.push("alpha.yml:publish must not override working-directory");
    }
    if (pubStep?.env?.BUILT_SHA256 !== "${{ needs.build.outputs.sha256 }}" ||
        pubStep?.env?.COMMIT !== "${{ inputs.commit }}" ||
        pubStep?.env?.VERSION !== "${{ inputs.version }}") {
      errors.push("alpha.yml:publish must bind COMMIT, VERSION and BUILT_SHA256 from request and build outputs");
    }
    if (normalize(pubStep?.run) !== "node scripts/msix/alpha.mjs publish target/candidate") {
      errors.push("alpha.yml:publish must run node scripts/msix/alpha.mjs publish target/candidate from main");
    }
    expectUploads("alpha.yml:publish", pub, [], errors);
  }

  const stable = parsed["stable.yml"];
  if (stable) {
    checkPermissions("stable.yml", stable, {
      gate: { required: true, scopes: { contents: "read", actions: "read", "pull-requests": "read" } },
      candidate: { required: true, scopes: { contents: "read" } },
      submit: { required: true, scopes: { contents: "write", actions: "read", "id-token": "write" } },
      publish: { required: true, scopes: { contents: "write", actions: "read", "pull-requests": "read" } },
    }, errors);
    findSecretsReferences(stable, "stable.yml", errors, candidateKeyTrail(stable));
    if (!sameSet(Object.keys(stable.on ?? {}), ["workflow_dispatch", "pull_request"])) {
      errors.push("stable.yml: only a person's manual run and a pull request's trial may start it");
    }
    if (!sameSet(Object.keys(stable.jobs ?? {}), ["gate", "candidate", "submit", "publish"])) {
      errors.push("stable.yml: holds exactly the gate, candidate, submit and publish jobs");
    }

    const submit = stable.jobs?.submit;
    if (!sameSet(needsList(submit), ["gate"])) errors.push("stable.yml:submit must depend on gate");
    const expectedSubmitIf = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.step == 'submit' && inputs.live && github.run_attempt == 1";
    if (normalize(submit?.if) !== expectedSubmitIf) {
      errors.push(`stable.yml:submit condition must match exact manual live guard, got "${normalize(submit?.if)}"`);
    }
    const inputs = stable.on?.workflow_dispatch?.inputs;
    if (!sameSet(inputs?.step?.options ?? [], ["candidate", "submit", "promote"]) || inputs?.candidate?.type !== "string") {
      errors.push("stable.yml: a run must offer the candidate, submit and promote steps and take a candidate");
    }
    const bound = { STEP: "step", COMMIT: "commit", VERSION: "version", CANDIDATE: "candidate" };
    const sending = (submit?.steps ?? []).find((s) => s?.name === "Submit");
    if (Object.entries(bound).some(([key, input]) => sending?.env?.[key] !== `\${{ inputs.${input} }}`)) {
      errors.push("stable.yml:submit must send what the person entered");
    }
    checkStoreJob("stable.yml:submit", stable, submit, {
      name: "Submit",
      run: "node scripts/msix/stable-submit.mjs submit target/candidate",
    }, errors);
    const chosen = (submit?.steps ?? []).find((s) => s?.name === "Fetch the chosen candidate");
    if (chosen?.with?.["run-id"] !== "${{ inputs.candidate }}" ||
        chosen?.with?.pattern !== "stable-candidate-${{ needs.gate.outputs.version }}-${{ needs.gate.outputs.commit }}-*") {
      errors.push("stable.yml:submit must fetch the chosen run's candidate of this version and commit");
    }

    const expectedRunName = "Stable ${{ inputs.step || 'trial' }} ${{ inputs.version }}${{ inputs.live && ' live' || '' }}";
    if (stable["run-name"] !== expectedRunName) {
      errors.push(`stable.yml: run-name must match checkUnbuilt display title "${expectedRunName}"`);
    }
    if (!stable.on?.pull_request) errors.push("stable.yml: pull_request trial trigger is required");
    if (stable.on?.workflow_dispatch?.inputs?.live?.default !== false) {
      errors.push("stable.yml: workflow_dispatch live input must default to false");
    }
    const stableConcurrency = "${{ github.event_name == 'workflow_dispatch' && 'stable-release' || format('stable-rehearsal-{0}', github.ref) }}";
    if (normalize(stable.concurrency?.group) !== stableConcurrency || stable.concurrency?.["cancel-in-progress"] !== false) {
      errors.push("stable.yml: concurrency must serialize workflow_dispatch runs without cancelling in progress");
    }

    const gate = stable.jobs?.gate;
    checkNoDefaultWorkingDirectory("stable.yml:gate", stable, gate, errors);
    expectSingleCheckout("stable.yml:gate", gate, { ref: undefined, persistCredentials: false }, errors);
    expectOutputs("stable.yml:gate", gate, {
      commit: "${{ steps.gate.outputs.commit }}",
      version: "${{ steps.gate.outputs.version }}",
      windows: "${{ steps.gate.outputs.windows }}",
      checks: "${{ steps.gate.outputs.checks }}",
    }, errors);
    const gateStep = (gate?.steps ?? []).find((s) => s?.id === "gate");
    const expectedStableGateRun = "node scripts/msix/stable.mjs ${{ github.event_name == 'pull_request' && 'rehearse' || 'gate' }}";
    if (normalize(gateStep?.run) !== expectedStableGateRun) {
      errors.push("stable.yml:gate must run rehearse on pull_request and gate on dispatch");
    }
    if (gateStep?.env?.COMMIT !== "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || inputs.commit }}") {
      errors.push("stable.yml:gate must pass PR head SHA on pull_request and inputs.commit on dispatch");
    }
    if (gateStep?.env?.CANDIDATE !== "${{ inputs.candidate }}") {
      errors.push("stable.yml:gate must check the candidate the person entered");
    }
    if (gateStep?.env?.LIVE !== "${{ inputs.live }}" ||
        gateStep?.env?.STEP !== "${{ inputs.step }}" ||
        gateStep?.env?.VERSION !== "${{ inputs.version }}") {
      errors.push("stable.yml:gate must bind STEP, VERSION and LIVE from workflow inputs");
    }
    expectUploads("stable.yml:gate", gate, [], errors);

    const candidate = stable.jobs?.candidate;
    checkNoDefaultWorkingDirectory("stable.yml:candidate", stable, candidate, errors);
    if (!sameSet(needsList(candidate), ["gate"])) errors.push("stable.yml:candidate must depend on gate");
    const expectedCandidateIf = "github.event_name == 'pull_request' || (inputs.step == 'candidate' && (!inputs.live || (github.ref == 'refs/heads/main' && github.run_attempt == 1)))";
    if (normalize(candidate?.if) !== expectedCandidateIf) {
      errors.push(`stable.yml:candidate condition must match exact trial/live-main-first-attempt guard, got "${normalize(candidate?.if)}"`);
    }
    const checkouts = (candidate?.steps ?? []).filter(isCheckout);
    if (checkouts.length !== 2) {
      errors.push(`stable.yml:candidate must have exactly 2 checkouts (tooling and source), found ${checkouts.length}`);
    } else {
      const tooling = checkouts.find((s) => s.with?.path === "tooling");
      const source = checkouts.find((s) => s.with?.path === "source");
      if (!tooling || tooling.with?.repository !== undefined || tooling.with?.ref !== undefined || tooling.with?.["persist-credentials"] !== false) {
        errors.push("stable.yml:candidate tooling checkout must use default main with persist-credentials: false");
      }
      if (!source || source.with?.repository !== undefined || source.with?.ref !== "${{ needs.gate.outputs.commit }}" || source.with?.["persist-credentials"] !== false) {
        errors.push("stable.yml:candidate source checkout must pin needs.gate.outputs.commit with persist-credentials: false");
      }
    }
    const trialStep = (candidate?.steps ?? []).find((s) => s?.name === "Try sealing it");
    if (normalize(trialStep?.if) !== "${{ !inputs.live }}" ||
        trialStep?.["working-directory"] !== undefined ||
        normalize(trialStep?.run) !== "node tooling/scripts/msix/stable.mjs seal-trial source/target/msix") {
      errors.push("stable.yml:candidate seal-trial must run tooling/scripts/msix/stable.mjs only when !inputs.live");
    }
    const sealStep = (candidate?.steps ?? []).find((s) => s?.name === "Seal it");
    if (normalize(sealStep?.if) !== "github.event_name == 'workflow_dispatch' && inputs.live" ||
        sealStep?.["working-directory"] !== undefined ||
        normalize(sealStep?.run) !== "node tooling/scripts/msix/stable.mjs seal source/target/msix sealed") {
      errors.push("stable.yml:candidate seal must run tooling/scripts/msix/stable.mjs only on live workflow_dispatch");
    }
    if (sealStep?.env?.CHECKS !== "${{ needs.gate.outputs.checks }}" ||
        sealStep?.env?.COMMIT !== "${{ needs.gate.outputs.commit }}" ||
        sealStep?.env?.VERSION !== "${{ needs.gate.outputs.version }}") {
      errors.push("stable.yml:candidate seal must bind COMMIT, VERSION and CHECKS from gate outputs");
    }
    expectUploads("stable.yml:candidate", candidate, [
      {
        name: "${{ steps.seal.outputs.name }}",
        if: "github.event_name == 'workflow_dispatch' && inputs.live",
        paths: ["${{ steps.seal.outputs.file }}"],
        ifNoFilesFound: "error",
      },
    ], errors);

    const pub = stable.jobs?.publish;
    checkNoDefaultWorkingDirectory("stable.yml:publish", stable, pub, errors);
    checkDraftQueue("stable.yml:publish", pub, errors);
    if (!sameSet(needsList(pub), ["gate"])) errors.push("stable.yml:publish must depend on gate");
    if (pub?.environment !== "stable-release") errors.push("stable.yml:publish must require environment: stable-release");
    const expectedStablePubIf = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.step == 'promote' && inputs.live && github.run_attempt == 1";
    if (normalize(pub?.if) !== expectedStablePubIf) {
      errors.push(`stable.yml:publish condition must match exact protected promote guard, got "${normalize(pub?.if)}"`);
    }
    expectSingleCheckout("stable.yml:publish", pub, { ref: undefined, persistCredentials: false }, errors);
    const pubStep = (pub?.steps ?? []).find((s) => s?.name === "Publish");
    if (pubStep?.["working-directory"] !== undefined) {
      errors.push("stable.yml:publish must not override working-directory");
    }
    if (normalize(pubStep?.run) !== "node scripts/msix/stable.mjs publish") {
      errors.push("stable.yml:publish must execute node scripts/msix/stable.mjs publish from main");
    }
    expectUploads("stable.yml:publish", pub, [], errors);
  }

  const certification = parsed["stable-certify.yml"];
  if (certification) checkCertification(certification, errors);

  const release = parsed["release.yml"];
  if (release) {
    checkPermissions("release.yml", release, {}, errors);
    const msix = release.jobs?.msix;
    const msixInstall = (msix?.steps ?? []).find((s) => s?.name === "Install, upgrade and uninstall");
    if (!msixInstall || !activeLines(msixInstall.run).includes("scripts/msix/verify-install.ps1 -Package $package -Upgrade $upgrade -Models target/release-downloads")) {
      errors.push("release.yml:msix must run scripts/msix/verify-install.ps1");
    } else {
      checkNoIgnoredFailure("release.yml:msix", msix, msixInstall, errors);
    }
    expectUploads("release.yml:msix", msix, [
      {
        name: "msix-report",
        if: "always()",
        paths: ["target/msix/*.report.json", "target/msix/*.appxsym", "target/msix/verify/results.json"],
      },
      {
        name: "msix-package",
        if: "github.event_name == 'workflow_dispatch'",
        paths: ["target/msix/*.msix"],
        ifNoFilesFound: "error",
      },
    ], errors);
  }

  if (parsed["ci.yml"]) checkPermissions("ci.yml", parsed["ci.yml"], {}, errors);
  if (parsed["site.yml"]) checkPermissions("site.yml", parsed["site.yml"], {}, errors);

  return errors;
}

export function checkWorkflows(sources) {
  const parsed = {};
  for (const [name, text] of Object.entries(sources)) parsed[name] = parseWorkflowYaml(text);
  return checkWorkflowMap(parsed);
}

export function checkParsedWorkflows(parsed) {
  return checkWorkflowMap(parsed);
}

const isSha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isHttps = (value) => typeof value === "string" && value.startsWith("https://");

export function checkReleaseInputs(inputs) {
  const errors = [];
  const checkPin = (label, item) => {
    if (!isHttps(item?.url)) errors.push(`${label}: URL must use https://`);
    if (!isSha256(item?.sha256)) errors.push(`${label}: sha256 must be 64 lowercase hex characters`);
  };
  for (const key of ["engine", "speaker", "segmentation", "embedding", "vcRuntime"]) checkPin(key, inputs?.[key]);
  for (const model of inputs?.models ?? []) {
    checkPin(`models/${model.file}`, model);
    if (!Number.isSafeInteger(model?.size) || model.size <= 0) {
      errors.push(`models/${model.file}: size must be a positive integer`);
    }
  }
  for (const source of inputs?.coveredSource ?? []) checkPin(`coveredSource/${source.name}`, source);
  for (const notice of inputs?.notices ?? []) checkPin(`notices/${notice.file}`, notice);

  const components = inputs?.components ?? [];
  const engineExpected = (inputs?.engine?.files ?? []).map((f) => `speech/${f}`);
  const engineComponent = components.find((c) => (c.files ?? []).includes("speech/whisper-cli.exe"));
  if (!engineComponent || engineComponent.optional || !sameSet(engineComponent.files ?? [], engineExpected)) {
    errors.push("engine.files and non-optional speech engine component files must match in both directions");
  }

  const vcSpeechExpected = (inputs?.vcRuntime?.files ?? []).map((f) => `speech/${f}`);
  const vcRootExpected = [...(inputs?.vcRuntime?.files ?? [])];
  const vcSpeechComponent = components.find((c) => !c.optional && (c.files ?? []).includes("speech/vcruntime140.dll"));
  const vcRootComponent = components.find((c) => c.optional && (c.files ?? []).includes("vcruntime140.dll"));
  if (!vcSpeechComponent || !sameSet(vcSpeechComponent.files ?? [], vcSpeechExpected)) {
    errors.push("vcRuntime.files and required speech VC runtime component must match in both directions");
  }
  if (!vcSpeechComponent?.notices?.includes("VC-RUNTIME-NOTICE.txt")) {
    errors.push("required speech VC runtime component must include VC-RUNTIME-NOTICE.txt");
  }
  if (!vcRootComponent || !sameSet(vcRootComponent.files ?? [], vcRootExpected)) {
    errors.push("vcRuntime.files and optional root VC runtime component must match in both directions");
  }
  if (!vcRootComponent?.notices?.includes("VC-RUNTIME-NOTICE.txt")) {
    errors.push("optional root VC runtime component must include VC-RUNTIME-NOTICE.txt");
  }

  return errors;
}

function functionBody(text, name) {
  const start = text.indexOf(`function ${name}`);
  if (start < 0) return "";
  const open = text.indexOf("{", start);
  if (open < 0) return "";
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return "";
}

export function checkScriptSafeguards({ verifyInstall, prepareSpeech, packageScript, fetchModels, notices, alpha }) {
  const errors = [];

  const activeVerify = stripPsComments(verifyInstall);
  if (!activeLines(activeVerify).includes('if (-not $env:CI) { throw "This installs and removes software. Run it only on a disposable CI machine." }')) {
    errors.push("verify-install.ps1: must refuse to run outside CI");
  }
  if (!activeLines(activeVerify).includes('if (Test-Path -LiteralPath $folder) { throw "$folder exists before the install; this machine is not clean." }')) {
    errors.push("verify-install.ps1: must refuse pre-existing outside/unpackaged folders");
  }
  const outsideCalls = activeVerify.match(/^\s*Assert-OutsideUntouched\s+"/gm) ?? [];
  if (outsideCalls.length < 2) {
    errors.push("verify-install.ps1: must call Assert-OutsideUntouched after use and after upgrade/uninstall");
  }

  const startApp = functionBody(activeVerify, "Start-App");
  if (!/Wait-For\s+"the speech files to be read"\s+\d+\s+\{\s*-not\s+\(Invoke-App\s+"get_snapshot"\)\.speech_files_checking\s*\}/.test(startApp)) {
    errors.push("verify-install.ps1: Start-App must Wait-For -not speech_files_checking");
  }
  const catchMatch = /catch\s*\{([\s\S]*?)throw\s*\}/.exec(startApp);
  if (!catchMatch) {
    errors.push("verify-install.ps1: Start-App must have a redacted catch block");
  } else {
    const catchBlock = catchMatch[1];
    if (!catchBlock.includes('Write-Host "Talaris running: $running; debugging port open: $listening"')) {
      errors.push("verify-install.ps1: Start-App failure must emit redacted status line");
    }
    if (/Get-CommandLines|CommandLine|Get-WinEvent|\$env:|ArgumentList/i.test(catchBlock)) {
      errors.push("verify-install.ps1: Start-App catch block must not print command lines, events or env");
    }
  }

  const addAccurateAt = activeVerify.indexOf("Add-SpeechFile $accurateFile");
  const readDetailAt = activeVerify.indexOf('$windows = @((Invoke-App "get_job_detail"');
  if (addAccurateAt < 0 || readDetailAt <= addAccurateAt) {
    errors.push("verify-install.ps1: missing passive second-listen interval after Add-SpeechFile");
  } else {
    const interval = activeVerify.slice(addAccurateAt, readDetailAt);
    if (interval.includes("get_job_detail")) {
      errors.push("verify-install.ps1: passive interval after Add-SpeechFile must not call get_job_detail");
    }
    if (!/Wait-For\s+"the second listen to start by itself"\s+\d+\s+\{\s*\(Get-Item\s+-LiteralPath\s+\$listenState\)\.LastWriteTimeUtc\s+-gt\s+\$addedAt\s*\}/.test(interval)) {
      errors.push("verify-install.ps1: passive interval must Wait-For listenState modification time");
    }
    if (!/Wait-For\s+"the second listens to go quiet"\s+\d+\s+\{\s*\$since\s*=\s*\(Get-Date\)\.ToUniversalTime\(\)\.AddSeconds\(-60\)\s+-not\s+\(Get-Process\s+whisper-cli\s+-ErrorAction\s+SilentlyContinue\)\s+-and\s+-not\s+\(Get-Item\s+-LiteralPath\s+\$listenState,\s*\$otherState\s*\|\s*Where-Object\s*\{\s*\$_\.LastWriteTimeUtc\s+-gt\s+\$since\s*\}\)\s*\}/.test(interval)) {
      errors.push("verify-install.ps1: passive interval must Wait-For 60-second two-file and whisper-cli quiet window with -and");
    }
  }

  if (!activeVerify.includes('$results.explorerWindow = if ($shown) { $shown } else { "not observed" }')) {
    errors.push("verify-install.ps1: unobserved Explorer window must record 'not observed', never success");
  }
  if (!activeVerify.includes("::warning::Open interviews folder is not proved")) {
    errors.push("verify-install.ps1: unobserved Explorer window must emit a warning");
  }
  if (!activeVerify.includes('if ($shown -and $shown -ne $jobs) { throw "Explorer opened $shown instead of $jobs." }')) {
    errors.push("verify-install.ps1: mismatched Explorer window must throw");
  }

  const activePrepare = stripPsComments(prepareSpeech);
  if (!activePrepare.includes('"unpacked-" + [guid]::NewGuid().ToString("N")')) {
    errors.push("prepare-bundled-speech.ps1: must unpack into a unique GUID-named folder");
  }
  if (!activePrepare.includes("if (Test-Path -LiteralPath $unpacked) { Remove-Item -Recurse -Force -LiteralPath $unpacked }")) {
    errors.push("prepare-bundled-speech.ps1: must remove only $unpacked after staging");
  }
  const keepAssignments = activePrepare.match(/\$keep\s*=/g) ?? [];
  if (keepAssignments.length !== 1 || !activePrepare.includes("$keep = [bool]$DownloadDir")) {
    errors.push("prepare-bundled-speech.ps1: $keep must be bound once from [bool]$DownloadDir");
  }
  const downloadDeletes = activePrepare.match(/Remove-Item\b[^\r\n]*\$DownloadDir\b/g) ?? [];
  if (downloadDeletes.length !== 1 ||
      !activePrepare.includes("if (-not $keep) { Remove-Item -Recurse -Force -LiteralPath $DownloadDir }")) {
    errors.push("prepare-bundled-speech.ps1: must delete DownloadDir only when caller did not pass -DownloadDir");
  }
  if (!activeLines(activePrepare).includes("if ($Sha256 -notmatch '^[0-9a-f]{64}$') { throw \"No pinned SHA-256 for $Name.\" }")) {
    errors.push("prepare-bundled-speech.ps1: must reject missing or invalid SHA-256 pins before download");
  }
  if (!/-notmatch\s+'debug_nonredist'/.test(activePrepare)) {
    errors.push("prepare-bundled-speech.ps1: must exclude debug_nonredist runtime files with -notmatch");
  }
  if (!activeLines(activePrepare).includes("Remove-Item -Force -LiteralPath $path")) {
    errors.push("prepare-bundled-speech.ps1: must delete downloaded file on SHA-256 mismatch");
  }

  if (!packageScript.includes('mkdtempSync(join(out, "stage-"))')) {
    errors.push("package.mjs: must stage files in a run-specific temp directory");
  }
  if (/rmSync\(\s*out\b/.test(packageScript)) {
    errors.push("package.mjs: must never remove caller-owned output directory");
  }
  if (!packageScript.includes("rmSync(stage, { recursive: true, force: true })")) {
    errors.push("package.mjs: must clean up the staging folder");
  }
  const layoutCheckAt = packageScript.indexOf("const problems = layoutProblems(layout, inputs);");
  const packAt = packageScript.indexOf('sdkTool("makeappx.exe")');
  if (layoutCheckAt < 0 || packAt < 0 || layoutCheckAt > packAt ||
      !packageScript.slice(layoutCheckAt, packAt).includes("if (problems.length) throw new Error(")) {
    errors.push("package.mjs: must stop on layoutProblems before calling makeappx.exe");
  }
  if (!packageScript.includes("if (inputs.vcRuntime.files.includes(name))")) {
    errors.push("package.mjs: must copy only listed VC runtime DLLs imported by the app");
  }

  if (!fetchModels.includes("existsSync(path) && statSync(path).size === model.size && sha256(path) === model.sha256")) {
    errors.push("fetch-models.mjs: matches() must check exact size and SHA-256");
  }
  if (!fetchModels.includes("createWriteStream(partial)")) {
    errors.push("fetch-models.mjs: must stream download to partial before verification");
  }
  const okAt = fetchModels.indexOf("if (!response.ok) throw");
  const partialAt = fetchModels.indexOf("const partial = `${path}.partial`;");
  const verifyAt = fetchModels.indexOf("if (!matches(partial, model))");
  const renameAt = fetchModels.indexOf("renameSync(partial, path)");
  if (okAt < 0 || partialAt < 0 || verifyAt < 0 || renameAt < 0 ||
      !(okAt < partialAt && partialAt < verifyAt && verifyAt < renameAt) ||
      !fetchModels.slice(verifyAt, renameAt).includes("rmSync(partial)") ||
      !fetchModels.slice(verifyAt, renameAt).includes("throw new Error(")) {
    errors.push("fetch-models.mjs: must check ok, write .partial, verify size/SHA-256 and delete mismatch before rename");
  }

  if (!/const download = \(address, signal, redirects = \d+\) =>/.test(notices)) {
    errors.push("notices.mjs: download must initialize redirects to a finite integer bound");
  }

  if (!notices.includes("get(address, { signal,")) {
    errors.push("notices.mjs: download must pass signal into https.get");
  }
  if (!notices.includes("if (!redirects) return reject(") ||
      !notices.includes("download(new URL(headers.location, address).href, signal, redirects - 1)")) {
    errors.push("notices.mjs: download must reject at zero redirects and decrement on recursion");
  }
  if (!/const signal = AbortSignal\.timeout\(\d[\d_]*\);/.test(notices) ||
      !notices.includes("await download(source, signal)")) {
    errors.push("notices.mjs: checkSource must pass AbortSignal.timeout signal to download");
  }
  if (!notices.includes("got.status !== 200") || !notices.includes("got.sha256 !== sha256")) {
    errors.push("notices.mjs: must verify HTTP 200 and exact SHA-256");
  }

  if (!alpha.includes(".slice(0, 500)")) {
    errors.push("alpha.mjs: must truncate HTTP error bodies in failure logs");
  }

  return errors;
}
