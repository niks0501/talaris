// Offline structural checks for release workflows, pinned inputs and packaging
// scripts. Kept separate from existing MSIX, alpha and stable tests so each
// broken condition or tampered artifact fails independently.

function parseScalar(raw) {
  const value = raw.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    const inner = value.slice(1, -1);
    return value.startsWith("\"") ? inner.replace(/\\(["\\])/g, "$1") : inner.replace(/''/g, "'");
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    return inner ? inner.split(",").map((item) => parseScalar(item)) : [];
  }
  return value;
}

function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && quote === "\"") {
      i++;
      continue;
    }
    if ((ch === "\"" || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? null : ch;
      continue;
    }
    if (ch === "#" && !quote && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

/** Parses the YAML subset used by GitHub Actions workflows in this repository. */
export function parseWorkflowYaml(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const tokens = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\t/.test(lines[i])) throw new Error(`YAML line ${i + 1}: tabs are not allowed for indentation`);
    const cleaned = stripInlineComment(lines[i]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    tokens.push({ line: i + 1, indent, text: cleaned.trimStart(), raw: lines[i] });
  }

  let index = 0;

  function readBlockScalar(parentIndent, style) {
    const parts = [];
    let baseIndent = null;
    while (index < tokens.length) {
      const next = tokens[index];
      if (next.indent <= parentIndent) break;
      if (baseIndent === null) baseIndent = next.indent;
      parts.push(next.raw.slice(Math.min(baseIndent, next.indent)).trimEnd());
      index++;
    }
    if (style.startsWith(">")) return parts.map((part) => part.trim()).filter(Boolean).join(" ");
    return parts.join("\n");
  }

  function splitKeyValue(str, line) {
    let quote = null;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === "\\" && quote === "\"") {
        i++;
        continue;
      }
      if ((ch === "\"" || ch === "'") && (!quote || quote === ch)) {
        quote = quote ? null : ch;
        continue;
      }
      if (ch === ":" && !quote && (i === str.length - 1 || str[i + 1] === " ")) {
        const key = parseScalar(str.slice(0, i));
        const rest = str.slice(i + 1).trim();
        return [String(key), rest];
      }
    }
    throw new Error(`YAML line ${line}: expected key: value, got "${str}"`);
  }

  function parseBlock(minIndent) {
    if (index >= tokens.length || tokens[index].indent < minIndent) return null;
    return tokens[index].text.startsWith("- ") || tokens[index].text === "-"
      ? parseSequence(tokens[index].indent)
      : parseMapping(tokens[index].indent);
  }

  function parseSequence(indent) {
    const items = [];
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.indent < indent) break;
      if (token.indent > indent) throw new Error(`YAML line ${token.line}: unexpected indentation in sequence`);
      if (!(token.text.startsWith("- ") || token.text === "-")) break;
      const rest = token.text === "-" ? "" : token.text.slice(2).trim();
      index++;
      if (!rest) {
        items.push(parseBlock(indent + 1));
      } else if (/^[|>][+-]?$/.test(rest)) {
        items.push(readBlockScalar(indent, rest));
      } else if (/^[^"'][^:]*:(?:\s|$)/.test(rest)) {
        const [key, valueText] = splitKeyValue(rest, token.line);
        const entry = {};
        if (!valueText) {
          entry[key] = parseBlock(indent + 2);
        } else if (/^[|>][+-]?$/.test(valueText)) {
          entry[key] = readBlockScalar(indent + 1, valueText);
        } else {
          entry[key] = parseScalar(valueText);
        }
        if (index < tokens.length && tokens[index].indent > indent) {
          const more = parseMapping(tokens[index].indent);
          for (const [k, v] of Object.entries(more)) {
            if (k in entry) throw new Error(`YAML line ${token.line}: duplicate key "${k}"`);
            entry[k] = v;
          }
        }
        items.push(entry);
      } else {
        items.push(parseScalar(rest));
      }
    }
    return items;
  }

  function parseMapping(indent) {
    const map = {};
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.indent < indent) break;
      if (token.indent > indent) throw new Error(`YAML line ${token.line}: unexpected indentation in mapping`);
      if (token.text.startsWith("- ") || token.text === "-") break;
      const [key, valueText] = splitKeyValue(token.text, token.line);
      if (key in map) throw new Error(`YAML line ${token.line}: duplicate key "${key}"`);
      index++;
      if (!valueText) {
        map[key] = parseBlock(indent + 1);
      } else if (/^[|>][+-]?$/.test(valueText)) {
        map[key] = readBlockScalar(indent, valueText);
      } else {
        map[key] = parseScalar(valueText);
      }
    }
    return map;
  }

  return parseBlock(0) ?? {};
}

const isCheckout = (step) => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@");
const isUpload = (step) => typeof step?.uses === "string" && step.uses.startsWith("actions/upload-artifact@");
const needsList = (job) => (Array.isArray(job?.needs) ? job.needs : typeof job?.needs === "string" ? [job.needs] : []);
const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function hasOnlyPermissions(perms, allowed) {
  if (!perms || typeof perms !== "object" || Array.isArray(perms)) return false;
  for (const [scope, level] of Object.entries(perms)) {
    if (allowed[scope] !== level) return false;
  }
  return Object.keys(allowed).every((scope) => perms[scope] === allowed[scope]);
}

function checkLeastPrivilege(name, workflow, errors) {
  if (!hasOnlyPermissions(workflow.permissions, { contents: "read" })) {
    errors.push(`${name}: top-level permissions must be exactly { contents: read }`);
  }
  const writeJobs = new Set(
    name === "alpha.yml" || name === "stable.yml" ? ["publish"] : [],
  );
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const perms = job?.permissions;
    if (!perms) continue;
    if (typeof perms !== "object" || Array.isArray(perms)) {
      errors.push(`${name}:${jobId}: permissions must be an explicit mapping, not ${String(perms)}`);
      continue;
    }
    for (const [scope, level] of Object.entries(perms)) {
      if (level !== "read" && level !== "none") {
        if (!(writeJobs.has(jobId) && scope === "contents" && level === "write")) {
          errors.push(`${name}:${jobId}: unexpected write permission ${scope}: ${String(level)}`);
        }
      }
    }
  }
}

/** Verifies workflow boundaries, least privilege, candidate isolation and promotion gates. */
export function checkWorkflows(sources) {
  const errors = [];
  const parsed = {};
  for (const [name, text] of Object.entries(sources)) {
    parsed[name] = parseWorkflowYaml(text);
    checkLeastPrivilege(name, parsed[name], errors);
  }

  const alpha = parsed["alpha.yml"];
  if (alpha) {
    if (alpha.on?.workflow_dispatch?.inputs?.publish?.default !== false) {
      errors.push("alpha.yml: workflow_dispatch publish input must default to false");
    }
    const group = normalize(alpha.concurrency?.group);
    if (!group.includes("workflow_dispatch") || alpha.concurrency?.["cancel-in-progress"] !== false) {
      errors.push("alpha.yml: concurrency must serialize workflow_dispatch runs without cancelling in progress");
    }

    const gateSteps = alpha.jobs?.gate?.steps ?? [];
    const gateRun = gateSteps.find((s) => s?.id === "gate")?.run ?? "";
    if (!gateRun.includes("pull_request") || !gateRun.includes("rehearse") || !gateRun.includes("gate")) {
      errors.push("alpha.yml:gate must run rehearse on pull_request and gate on dispatch");
    }

    const build = alpha.jobs?.build;
    if (!needsList(build).includes("gate")) errors.push("alpha.yml:build must depend on gate");
    const buildCheckout = (build?.steps ?? []).find(isCheckout);
    if (buildCheckout?.with?.ref !== "${{ needs.gate.outputs.commit }}" || buildCheckout?.with?.["persist-credentials"] !== false) {
      errors.push("alpha.yml:build checkout must pin needs.gate.outputs.commit with persist-credentials: false");
    }

    const upgrade = alpha.jobs?.upgrade;
    if (!needsList(upgrade).includes("gate") || !needsList(upgrade).includes("build")) {
      errors.push("alpha.yml:upgrade must depend on gate and build");
    }
    const upgradeCheckout = (upgrade?.steps ?? []).find(isCheckout);
    if (upgradeCheckout?.with?.ref !== "${{ needs.gate.outputs.commit }}" || upgradeCheckout?.with?.["persist-credentials"] !== false) {
      errors.push("alpha.yml:upgrade checkout must pin needs.gate.outputs.commit with persist-credentials: false");
    }
    const fetchPrev = (upgrade?.steps ?? []).find((s) => s?.name === "Fetch the last alpha")?.run ?? "";
    if (!fetchPrev.includes("Get-FileHash") || !fetchPrev.includes("SHA256") || !fetchPrev.includes("$env:DIGEST")) {
      errors.push("alpha.yml:upgrade must verify previous alpha SHA-256 against DIGEST before install");
    }

    const pub = alpha.jobs?.publish;
    const pubNeeds = needsList(pub);
    for (const req of ["gate", "build", "upgrade"]) {
      if (!pubNeeds.includes(req)) errors.push(`alpha.yml:publish must depend on ${req}`);
    }
    const pubIf = normalize(pub?.if);
    for (const clause of [
      "!cancelled()",
      "github.event_name == 'workflow_dispatch'",
      "github.ref == 'refs/heads/main'",
      "inputs.publish",
      "needs.gate.result == 'success'",
      "needs.build.result == 'success'",
      "needs.upgrade.result == 'success' || needs.upgrade.result == 'skipped'",
    ]) {
      if (!pubIf.includes(clause)) errors.push(`alpha.yml:publish condition missing "${clause}"`);
    }
    const pubCheckout = (pub?.steps ?? []).find(isCheckout);
    if (!pubCheckout || pubCheckout.with?.ref || pubCheckout.with?.["persist-credentials"] !== false) {
      errors.push("alpha.yml:publish must check out default main (no candidate ref) with persist-credentials: false");
    }
    const pubStep = (pub?.steps ?? []).find((s) => s?.name === "Publish");
    if (pubStep?.env?.BUILT_SHA256 !== "${{ needs.build.outputs.sha256 }}") {
      errors.push("alpha.yml:publish must pass BUILT_SHA256 from needs.build.outputs.sha256");
    }
    if (!normalize(pubStep?.run).startsWith("node scripts/msix/alpha.mjs publish ")) {
      errors.push("alpha.yml:publish must execute scripts/msix/alpha.mjs from main's checkout");
    }
  }

  const stable = parsed["stable.yml"];
  if (stable) {
    if (stable.on?.workflow_dispatch?.inputs?.live?.default !== false) {
      errors.push("stable.yml: workflow_dispatch live input must default to false");
    }
    const group = normalize(stable.concurrency?.group);
    if (!group.includes("workflow_dispatch") || stable.concurrency?.["cancel-in-progress"] !== false) {
      errors.push("stable.yml: concurrency must serialize workflow_dispatch runs without cancelling in progress");
    }

    const gateSteps = stable.jobs?.gate?.steps ?? [];
    const gateRun = gateSteps.find((s) => s?.id === "gate")?.run ?? "";
    if (!gateRun.includes("pull_request") || !gateRun.includes("rehearse") || !gateRun.includes("gate")) {
      errors.push("stable.yml:gate must run rehearse on pull_request and gate on dispatch");
    }

    const candidate = stable.jobs?.candidate;
    if (!needsList(candidate).includes("gate")) errors.push("stable.yml:candidate must depend on gate");
    if (!hasOnlyPermissions(candidate?.permissions, { contents: "read" })) {
      errors.push("stable.yml:candidate must explicitly set permissions: { contents: read }");
    }
    const candIf = normalize(candidate?.if);
    if (!candIf.includes("github.ref == 'refs/heads/main'") || !candIf.includes("github.run_attempt == 1")) {
      errors.push("stable.yml:candidate must restrict live builds to refs/heads/main and run_attempt == 1");
    }
    const checkouts = (candidate?.steps ?? []).filter(isCheckout);
    const tooling = checkouts.find((s) => s.with?.path === "tooling");
    const source = checkouts.find((s) => s.with?.path === "source");
    if (!tooling || tooling.with?.ref || tooling.with?.["persist-credentials"] !== false) {
      errors.push("stable.yml:candidate must check out tooling from default main with persist-credentials: false");
    }
    if (!source || source.with?.ref !== "${{ needs.gate.outputs.commit }}" || source.with?.["persist-credentials"] !== false) {
      errors.push("stable.yml:candidate must check out source at needs.gate.outputs.commit with persist-credentials: false");
    }
    const trialStep = (candidate?.steps ?? []).find((s) => s?.name === "Try sealing it");
    if (!normalize(trialStep?.if).includes("!inputs.live") || !normalize(trialStep?.run).startsWith("node tooling/scripts/msix/stable.mjs seal-trial ")) {
      errors.push("stable.yml:candidate seal-trial must run tooling/scripts/msix/stable.mjs only when !inputs.live");
    }
    const sealStep = (candidate?.steps ?? []).find((s) => s?.name === "Seal it");
    const sealIf = normalize(sealStep?.if);
    if (!sealIf.includes("github.event_name == 'workflow_dispatch'") || !sealIf.includes("inputs.live")) {
      errors.push("stable.yml:candidate seal must run only on workflow_dispatch when inputs.live");
    }
    if (!normalize(sealStep?.run).startsWith("node tooling/scripts/msix/stable.mjs seal ")) {
      errors.push("stable.yml:candidate seal must execute tooling/scripts/msix/stable.mjs, never source checkout");
    }
    if (sealStep?.env?.CHECKS !== "${{ needs.gate.outputs.checks }}") {
      errors.push("stable.yml:candidate seal must pass CHECKS from needs.gate.outputs.checks");
    }
    const sealUpload = (candidate?.steps ?? []).find(isUpload);
    const uploadIf = normalize(sealUpload?.if);
    if (!uploadIf.includes("github.event_name == 'workflow_dispatch'") || !uploadIf.includes("inputs.live")) {
      errors.push("stable.yml:candidate must upload the sealed artifact only on live workflow_dispatch");
    }

    const pub = stable.jobs?.publish;
    if (!needsList(pub).includes("gate")) errors.push("stable.yml:publish must depend on gate");
    if (pub?.environment !== "stable-release") errors.push("stable.yml:publish must require environment: stable-release");
    const pubIf = normalize(pub?.if);
    for (const clause of [
      "github.event_name == 'workflow_dispatch'",
      "github.ref == 'refs/heads/main'",
      "inputs.step == 'promote'",
      "inputs.live",
      "github.run_attempt == 1",
    ]) {
      if (!pubIf.includes(clause)) errors.push(`stable.yml:publish condition missing "${clause}"`);
    }
    const pubCheckout = (pub?.steps ?? []).find(isCheckout);
    if (!pubCheckout || pubCheckout.with?.ref || pubCheckout.with?.["persist-credentials"] !== false) {
      errors.push("stable.yml:publish must check out default main (no candidate ref) with persist-credentials: false");
    }
    const pubStep = (pub?.steps ?? []).find((s) => s?.name === "Publish");
    if (!normalize(pubStep?.run).startsWith("node scripts/msix/stable.mjs publish")) {
      errors.push("stable.yml:publish must execute scripts/msix/stable.mjs from main's checkout");
    }
    for (const val of Object.values(pubStep?.env ?? {})) {
      if (String(val).includes("secrets.")) {
        errors.push(`stable.yml:publish must not use secrets for Store promotion (${String(val)})`);
      }
    }
  }

  const release = parsed["release.yml"];
  if (release) {
    const msixUpload = (release.jobs?.msix?.steps ?? []).find((s) => isUpload(s) && s.with?.name === "msix-package");
    if (!msixUpload || normalize(msixUpload.if) !== "github.event_name == 'workflow_dispatch'") {
      errors.push("release.yml: msix-package artifact upload must be limited to workflow_dispatch");
    }
  }

  return errors;
}

const isSha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isHttps = (value) => typeof value === "string" && value.startsWith("https://");

/** Verifies pinned downloads use HTTPS + SHA-256 and runtime/notice manifests stay aligned. */
export function checkReleaseInputs(inputs) {
  const errors = [];
  const checkPin = (label, item) => {
    if (!isHttps(item?.url)) errors.push(`${label}: URL must use https://`);
    if (!isSha256(item?.sha256)) errors.push(`${label}: sha256 must be 64 lowercase hex characters`);
  };
  for (const key of ["engine", "speaker", "segmentation", "embedding", "vcRuntime"]) {
    checkPin(key, inputs?.[key]);
  }
  for (const model of inputs?.models ?? []) {
    checkPin(`models/${model.file}`, model);
    if (!Number.isSafeInteger(model?.size) || model.size <= 0) {
      errors.push(`models/${model.file}: size must be a positive integer`);
    }
  }
  for (const source of inputs?.coveredSource ?? []) checkPin(`coveredSource/${source.name}`, source);
  for (const notice of inputs?.notices ?? []) checkPin(`notices/${notice.file}`, notice);

  const componentFiles = new Set((inputs?.components ?? []).flatMap((c) => c.files ?? []));
  for (const file of inputs?.engine?.files ?? []) {
    if (!componentFiles.has(`speech/${file}`)) errors.push(`engine file speech/${file} is missing from components`);
  }
  for (const file of inputs?.vcRuntime?.files ?? []) {
    if (!componentFiles.has(`speech/${file}`)) errors.push(`vcRuntime file speech/${file} is missing from components`);
  }
  return errors;
}

/** Checks staging isolation, redaction, download bounds and passive install-proof invariants. */
export function checkScriptSafeguards({ verifyInstall, prepareSpeech, packageScript, fetchModels, notices, alpha }) {
  const errors = [];

  if (!verifyInstall.includes("if (-not $env:CI)")) {
    errors.push("verify-install.ps1: must refuse to run outside CI");
  }
  if (!verifyInstall.includes("exists before the install; this machine is not clean")) {
    errors.push("verify-install.ps1: must refuse pre-existing outside/unpackaged folders");
  }
  if (!verifyInstall.includes("Assert-OutsideUntouched")) {
    errors.push("verify-install.ps1: must assert outside user data remains untouched");
  }
  if (!verifyInstall.includes("Talaris running: $running; debugging port open: $listening")) {
    errors.push("verify-install.ps1: Start-App failure must emit redacted status only");
  }
  if (!verifyInstall.includes("speech_files_checking")) {
    errors.push("verify-install.ps1: Start-App must wait for real setup completion (speech_files_checking)");
  }
  const passiveStart = verifyInstall.indexOf('Wait-For "the second listen to start by itself"');
  const passiveEnd = verifyInstall.indexOf('$windows = @((Invoke-App "get_job_detail"');
  if (passiveStart < 0 || passiveEnd <= passiveStart) {
    errors.push("verify-install.ps1: missing passive second-listen wait before reading job detail");
  } else {
    const passiveSection = verifyInstall.slice(passiveStart, passiveEnd);
    if (passiveSection.includes("get_job_detail")) {
      errors.push("verify-install.ps1: passive second-listen wait must not call get_job_detail");
    }
    if (!passiveSection.includes("LastWriteTimeUtc -gt $addedAt")) {
      errors.push("verify-install.ps1: passive second-listen wait must watch state file modification time");
    }
    if (!passiveSection.includes("Get-Process whisper-cli")) {
      errors.push("verify-install.ps1: passive second-listen wait must wait for whisper-cli to go quiet");
    }
  }
  if (!verifyInstall.includes('if ($shown) { $shown } else { "not observed" }')) {
    errors.push("verify-install.ps1: unobserved Explorer window must record 'not observed', never success");
  }
  if (!verifyInstall.includes("::warning::Open interviews folder is not proved")) {
    errors.push("verify-install.ps1: unobserved Explorer window must emit a warning");
  }
  if (!verifyInstall.includes('if ($shown -and $shown -ne $jobs) { throw "Explorer opened $shown instead of $jobs." }')) {
    errors.push("verify-install.ps1: mismatched Explorer window must throw");
  }

  if (!prepareSpeech.includes('unpacked-')) {
    errors.push("prepare-bundled-speech.ps1: must unpack into an isolated run-specific folder");
  }
  if (!prepareSpeech.includes("^[0-9a-f]{64}$")) {
    errors.push("prepare-bundled-speech.ps1: must reject missing or invalid SHA-256 pins before download");
  }
  if (!prepareSpeech.includes("debug_nonredist")) {
    errors.push("prepare-bundled-speech.ps1: must exclude debug_nonredist runtime files");
  }
  if (!prepareSpeech.includes("Remove-Item -Force -LiteralPath $path")) {
    errors.push("prepare-bundled-speech.ps1: must delete downloaded file on SHA-256 mismatch");
  }

  if (!packageScript.includes('mkdtempSync(join(out, "stage-"))')) {
    errors.push("package.mjs: must stage files in a run-specific temp directory");
  }
  if (!packageScript.includes("rmSync(stage, { recursive: true, force: true })")) {
    errors.push("package.mjs: must clean up the staging folder");
  }
  if (!packageScript.includes("layoutProblems(layout, inputs)")) {
    errors.push("package.mjs: must validate staged layout before packing");
  }
  if (!packageScript.includes("inputs.vcRuntime.files.includes(name)")) {
    errors.push("package.mjs: must copy only listed VC runtime DLLs imported by the app");
  }

  if (!fetchModels.includes("`${path}.partial`")) {
    errors.push("fetch-models.mjs: must download to a .partial file before verifying");
  }
  if (!fetchModels.includes("statSync(path).size === model.size && sha256(path) === model.sha256")) {
    errors.push("fetch-models.mjs: must verify exact size and SHA-256");
  }
  if (!fetchModels.includes("rmSync(partial)")) {
    errors.push("fetch-models.mjs: must remove .partial on verification failure");
  }

  if (!/AbortSignal\.timeout\(\d[\d_]*\)/.test(notices)) {
    errors.push("notices.mjs: must bound source downloads with AbortSignal.timeout");
  }
  if (!/redirects\s*=\s*\d+/.test(notices) || !notices.includes("if (!redirects)")) {
    errors.push("notices.mjs: must cap HTTP redirects");
  }
  if (!notices.includes("got.status !== 200") || !notices.includes("got.sha256 !== sha256")) {
    errors.push("notices.mjs: must verify HTTP 200 and exact SHA-256");
  }

  if (!alpha.includes(".slice(0, 500)")) {
    errors.push("alpha.mjs: must truncate HTTP error bodies in failure logs");
  }

  return errors;
}
