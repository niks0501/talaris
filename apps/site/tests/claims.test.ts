// Intent: TALA-217 / Goal F — give checked capabilities stable IDs and verifiable evidence targets,
// share one availability source across home and docs, tie finite privacy facts to code/config, and
// reject the past contradictions (PR #23, #24, #30, #36, #44, #48, #63, #107).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { claims } from "../src/claims.ts";
import { APP_DEFAULT_KEYS } from "../src/lib/keys.ts";
import { capabilities, policyFacts, privacyPolicy } from "../src/policy.ts";
import {
  listDocsSlugs,
  validateCapabilities,
  validateClaims,
  validateDocsClaimMarkers,
  validatePrivacyPolicy,
  validateProofPackIllustration,
  type ExpectedClaim,
} from "./claims-check.ts";

const siteRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(siteRoot, "../..");
const docsDir = join(siteRoot, "src/content/docs");
const docsSlugs = listDocsSlugs(docsDir);

const expectedClaims: Record<string, ExpectedClaim> = {
  "offline-after-setup": { state: "checked", docs: "files" },
  languages: { state: "checked", docs: "listening" },
  "crash-recovery": { state: "checked", docs: "record" },
  "hear-before-lock": { state: "checked", docs: "check" },
  "theme-export": { state: "checked", docs: "save" },
  "wait-for-sound-end": { state: "checked", docs: "check" },
  "second-listen": { state: "checked", docs: "second-listen" },
  "speaker-guess": { state: "checked", docs: "speakers" },
  "lectures-and-meetings": { state: "not-yet", docs: null },
  "chapter-note": { state: "checked", docs: "save" },
};

test("every claim has a unique stable id, verifiable evidence target, and expected state/docs", () => {
  assert.deepEqual(
    validateClaims(claims, { repoRoot, docsSlugs, expected: expectedClaims }),
    [],
  );
});

test("swapping availability at an unchanged total (9 checked / 1 not-yet) is rejected", () => {
  const swapped = claims.map((claim) => {
    if (claim.id === "second-listen") return { ...claim, state: "not-yet" as const };
    if (claim.id === "lectures-and-meetings") {
      return {
        ...claim,
        state: "checked" as const,
        targets: [{ path: "crates/core/src/engine.rs", symbol: "pub fn whisper_language" }],
      };
    }
    return claim;
  });
  assert.equal(swapped.filter((c) => c.state === "checked").length, 9);
  assert.equal(swapped.filter((c) => c.state === "not-yet").length, 1);

  const issues = validateClaims(swapped, { repoRoot, docsSlugs, expected: expectedClaims });
  assert.ok(issues.some((i) => i.code === "reversed-state" && i.message.includes("second-listen")));
  assert.ok(issues.some((i) => i.code === "reversed-state" && i.message.includes("lectures-and-meetings")));
});

test("missing evidence files, missing symbols and wrong docs destinations are rejected", () => {
  const broken = claims.map((claim) => {
    if (claim.id === "languages") {
      return { ...claim, targets: [{ path: "crates/core/src/does-not-exist.rs", symbol: "nope" }] };
    }
    if (claim.id === "crash-recovery") {
      return { ...claim, targets: [{ path: "crates/core/src/recording.rs", symbol: "pub fn removed_fn" }] };
    }
    if (claim.id === "second-listen") {
      return { ...claim, docs: "files" };
    }
    if (claim.id === "chapter-note") {
      return { ...claim, docs: "missing-slug" };
    }
    return claim;
  });

  const issues = validateClaims(broken, { repoRoot, docsSlugs, expected: expectedClaims });
  assert.ok(issues.some((i) => i.code === "missing-file" && i.message.includes("languages")));
  assert.ok(issues.some((i) => i.code === "missing-symbol" && i.message.includes("crash-recovery")));
  assert.ok(issues.some((i) => i.code === "wrong-docs" && i.message.includes("second-listen")));
  assert.ok(issues.some((i) => i.code === "missing-docs" && i.message.includes("chapter-note")));
});

test("name-hiding capability is backed by source and rejects the PR #30 ProofPack contradiction", () => {
  assert.deepEqual(validateCapabilities(capabilities, { repoRoot, docsSlugs }), []);

  const currentProofPack = readFileSync(join(siteRoot, "src/components/ProofPack.astro"), "utf8");
  assert.deepEqual(validateProofPackIllustration(currentProofPack, "checked"), []);

  // Historical contradiction from commit 2eafa49^ (PR #30).
  const outdatedProofPack = `<div class="grow"><b>“I ask [name] when the library closes.”</b><small>P02 3-08 Time.wav, silent at the name</small></div>`;
  const issues = validateProofPackIllustration(outdatedProofPack, "not-yet");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "outdated-name-hiding-illustration");
});

test("privacy policy dates and finite policy facts match source and reject PR #107 contradiction", () => {
  assert.deepEqual(validatePrivacyPolicy(privacyPolicy, policyFacts, { repoRoot }), []);

  // Historical contradiction from PR #107: future-launch wording instead of an effective date.
  const futureDate = validatePrivacyPolicy(
    { ...privacyPolicy, effectiveDate: "when this site opens" },
    policyFacts,
    { repoRoot },
  );
  assert.ok(futureDate.some((i) => i.code === "invalid-effective-date"));

  const staleChange = validatePrivacyPolicy(
    { ...privacyPolicy, lastChanged: "30 December 2026" },
    policyFacts,
    { repoRoot },
  );
  assert.ok(staleChange.some((i) => i.code === "changed-date-mismatch"));

  const driftedFact = validatePrivacyPolicy(
    privacyPolicy,
    {
      ...policyFacts,
      notificationBody: {
        path: "apps/desktop/src-tauri/src/commands/capture.rs",
        symbol: 'let body = "Participant transcript ready";',
      },
    },
    { repoRoot },
  );
  assert.ok(driftedFact.some((i) => i.code === "missing-policy-symbol"));
});

test("docs claim status markers share claims.ts and reject stale second-listen soon marker", () => {
  assert.deepEqual(validateDocsClaimMarkers(docsDir, claims), []);

  const tmp = mkdtempSync(join(tmpdir(), "talaris-docs-claims-"));
  try {
    writeFileSync(join(tmp, "second-listen.md"), "---\ntitle: Second listen\n---\n\n<!--soon-->\n");
    writeFileSync(join(tmp, "other.md"), "---\ntitle: Other\n---\n\n<!--claim-status:unknown-claim-->\n");
    const issues = validateDocsClaimMarkers(tmp, claims);
    assert.ok(issues.some((i) => i.code === "unwired-second-listen"));
    assert.ok(issues.some((i) => i.code === "stale-second-listen-soon"));
    assert.ok(issues.some((i) => i.code === "unknown-claim-marker"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Intent: approved comment hygiene plan, the first two shortcuts the docs list are the app's defaults.
test("the key table starts with the app's default shortcuts", () => {
  const settings = readFileSync(join(repoRoot, "apps/desktop/src-tauri/src/settings.rs"), "utf8");
  const shortcut = (name: string) =>
    new RegExp(`const DEFAULT_${name}_SHORTCUT: &str = "([^"]+)";`).exec(settings)?.[1];
  assert.deepEqual(APP_DEFAULT_KEYS.map(({ key }) => key), [shortcut("WAKE"), shortcut("MARK")]);
});
