import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CapabilityLink, PolicyFactMap, PrivacyPolicyMeta } from "./claims-types.ts";
import type { Claim, ClaimState } from "../src/claims.ts";

export interface ExpectedClaim {
  state: ClaimState;
  docs: string | null;
}

export interface ClaimValidationOptions {
  repoRoot: string;
  docsSlugs: ReadonlySet<string>;
  expected?: Readonly<Record<string, ExpectedClaim>>;
  readFile?: (fullPath: string) => string;
  fileExists?: (fullPath: string) => boolean;
}

export interface ValidationIssue {
  code: string;
  message: string;
}

export function listDocsSlugs(docsDir: string): Set<string> {
  return new Set(
    readdirSync(docsDir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.replace(/\.md$/, "")),
  );
}

/**
 * Validates claims for unique stable IDs, verifiable evidence targets, valid docs destinations,
 * and (when provided) exact per-ID state/destination expectations so swapped availability at an
 * unchanged total fails.
 */
export function validateClaims(
  list: readonly Claim[],
  options: ClaimValidationOptions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const read = options.readFile ?? ((fullPath: string) => readFileSync(fullPath, "utf8"));
  const exists = options.fileExists ?? existsSync;

  for (const claim of list) {
    if (!claim.id.trim()) {
      issues.push({ code: "empty-id", message: `Claim "${claim.text}" has an empty id.` });
      continue;
    }
    if (seen.has(claim.id)) {
      issues.push({ code: "duplicate-id", message: `Duplicate claim id "${claim.id}".` });
    }
    seen.add(claim.id);

    if (claim.docs !== null && !options.docsSlugs.has(claim.docs)) {
      issues.push({
        code: "missing-docs",
        message: `Claim "${claim.id}" points to missing docs page "${claim.docs}".`,
      });
    }

    if (claim.state === "checked") {
      if (claim.targets.length === 0) {
        issues.push({
          code: "missing-target",
          message: `Checked claim "${claim.id}" has no verifiable evidence targets.`,
        });
      }
      for (const target of claim.targets) {
        const fullPath = join(options.repoRoot, target.path);
        if (!exists(fullPath)) {
          issues.push({
            code: "missing-file",
            message: `Claim "${claim.id}" references missing file "${target.path}".`,
          });
          continue;
        }
        const content = read(fullPath);
        if (!content.includes(target.symbol)) {
          issues.push({
            code: "missing-symbol",
            message: `Claim "${claim.id}" references missing symbol "${target.symbol}" in "${target.path}".`,
          });
        }
      }
    }

    if (options.expected && claim.id in options.expected) {
      const exp = options.expected[claim.id];
      if (claim.state !== exp.state) {
        issues.push({
          code: "reversed-state",
          message: `Claim "${claim.id}" has state "${claim.state}" (expected "${exp.state}").`,
        });
      }
      if (claim.docs !== exp.docs) {
        issues.push({
          code: "wrong-docs",
          message: `Claim "${claim.id}" points to docs "${claim.docs}" (expected "${exp.docs}").`,
        });
      }
    }
  }

  if (options.expected) {
    for (const id of Object.keys(options.expected)) {
      if (!seen.has(id)) {
        issues.push({ code: "missing-claim", message: `Expected claim "${id}" is missing.` });
      }
    }
  }

  return issues;
}

/** Validates capability metadata outside the 10-row home claims table (such as name-hiding). */
export function validateCapabilities(
  list: readonly CapabilityLink[],
  options: Pick<ClaimValidationOptions, "repoRoot" | "docsSlugs" | "readFile" | "fileExists">,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const read = options.readFile ?? ((fullPath: string) => readFileSync(fullPath, "utf8"));
  const exists = options.fileExists ?? existsSync;

  for (const cap of list) {
    for (const slug of cap.docs) {
      if (!options.docsSlugs.has(slug)) {
        issues.push({
          code: "missing-capability-docs",
          message: `Capability "${cap.id}" points to missing docs page "${slug}".`,
        });
      }
    }
    if (cap.state === "checked") {
      if (cap.targets.length === 0) {
        issues.push({
          code: "missing-capability-target",
          message: `Checked capability "${cap.id}" has no verifiable evidence targets.`,
        });
      }
      for (const target of cap.targets) {
        const fullPath = join(options.repoRoot, target.path);
        if (!exists(fullPath)) {
          issues.push({
            code: "missing-capability-file",
            message: `Capability "${cap.id}" references missing file "${target.path}".`,
          });
          continue;
        }
        if (!read(fullPath).includes(target.symbol)) {
          issues.push({
            code: "missing-capability-symbol",
            message: `Capability "${cap.id}" references missing symbol "${target.symbol}" in "${target.path}".`,
          });
        }
      }
    }
  }
  return issues;
}

/**
 * Rejects an outdated ProofPack illustration where name hiding is promised before it is built
 * (for example, "[name]" or "silent at the name" when name-hiding is "not-yet").
 */
export function validateProofPackIllustration(
  source: string,
  nameHidingState: ClaimState,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const claimsHidden = source.includes("[name]") || /silent at the name/i.test(source);
  if (nameHidingState === "not-yet" && claimsHidden) {
    issues.push({
      code: "outdated-name-hiding-illustration",
      message: "ProofPack illustration claims name hiding while name-hiding capability is not yet built.",
    });
  }
  return issues;
}

function parseDisplayDate(value: string): number {
  const match = /^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(value.trim());
  if (!match) return Number.NaN;
  const parsed = Date.parse(`${match[2]} ${match[1]}, ${match[3]} UTC`);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

/**
 * Validates that the privacy policy separates a real effective date from the latest dated change
 * entry and that every finite policy fact matches its code or configuration source.
 */
export function validatePrivacyPolicy(
  policy: PrivacyPolicyMeta,
  facts: PolicyFactMap,
  options: Pick<ClaimValidationOptions, "repoRoot" | "readFile" | "fileExists">,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const read = options.readFile ?? ((fullPath: string) => readFileSync(fullPath, "utf8"));
  const exists = options.fileExists ?? existsSync;

  const effectiveMs = parseDisplayDate(policy.effectiveDate);
  const changedMs = parseDisplayDate(policy.lastChanged);
  if (Number.isNaN(effectiveMs)) {
    issues.push({
      code: "invalid-effective-date",
      message: `Privacy effective date "${policy.effectiveDate}" is not a published calendar date.`,
    });
  }
  if (Number.isNaN(changedMs)) {
    issues.push({
      code: "invalid-changed-date",
      message: `Privacy lastChanged date "${policy.lastChanged}" is not a published calendar date.`,
    });
  }
  if (!Number.isNaN(effectiveMs) && !Number.isNaN(changedMs) && effectiveMs > changedMs) {
    issues.push({
      code: "date-order",
      message: `Privacy effective date "${policy.effectiveDate}" is after lastChanged "${policy.lastChanged}".`,
    });
  }
  if (policy.changes.length === 0) {
    issues.push({ code: "missing-change-entry", message: "Privacy policy has no dated change entries." });
  } else if (policy.changes[0].date !== policy.lastChanged) {
    issues.push({
      code: "changed-date-mismatch",
      message: `Latest change entry date "${policy.changes[0].date}" does not match lastChanged "${policy.lastChanged}".`,
    });
  }

  const targets = [
    { label: "cspConnectSrcNone", ...facts.cspConnectSrcNone },
    { label: "webview2Args", ...facts.webview2Args },
    { label: "notificationBody", ...facts.notificationBody },
    { label: "maskedNameToken", ...facts.maskedNameToken },
    { label: "publicReportUrlPrefix", ...facts.publicReportUrlPrefix },
    ...facts.aiRecipients.map((item) => ({ label: `aiRecipient:${item.name}`, path: item.path, symbol: item.symbol })),
  ];

  for (const target of targets) {
    const fullPath = join(options.repoRoot, target.path);
    if (!exists(fullPath)) {
      issues.push({
        code: "missing-policy-file",
        message: `Policy fact "${target.label}" references missing file "${target.path}".`,
      });
      continue;
    }
    if (!read(fullPath).includes(target.symbol)) {
      issues.push({
        code: "missing-policy-symbol",
        message: `Policy fact "${target.label}" symbol "${target.symbol}" not found in "${target.path}".`,
      });
    }
  }

  return issues;
}

/**
 * Checks docs markdown markers so feature availability comes from claims.ts rather than hardcoded
 * `<!--soon-->` comments that drift out of date (as happened with second-listen in PR #36).
 */
export function validateDocsClaimMarkers(
  docsDir: string,
  list: readonly Claim[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const ids = new Set(list.map((claim) => claim.id));
  const files = readdirSync(docsDir).filter((name) => name.endsWith(".md")).sort();

  for (const file of files) {
    const text = readFileSync(join(docsDir, file), "utf8");
    const slug = file.replace(/\.md$/, "");
    for (const match of text.matchAll(/<!--claim-status:([a-z0-9-]+)-->/g)) {
      const id = match[1];
      if (!ids.has(id as Claim["id"])) {
        issues.push({
          code: "unknown-claim-marker",
          message: `Docs page "${slug}" references unknown claim status marker "${id}".`,
        });
      }
    }
    if (slug === "second-listen") {
      if (!text.includes("<!--claim-status:second-listen-->")) {
        issues.push({
          code: "unwired-second-listen",
          message: `Docs page "second-listen" must use <!--claim-status:second-listen--> so availability shares claims.ts.`,
        });
      }
      if (text.includes("<!--soon-->")) {
        issues.push({
          code: "stale-second-listen-soon",
          message: `Docs page "second-listen" must not hardcode <!--soon-->.`,
        });
      }
    }
  }

  return issues;
}
