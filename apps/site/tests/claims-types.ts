import type { ClaimState, EvidenceTarget } from "../src/claims.ts";

export interface PolicyChangeEntry {
  date: string;
  summary: string;
}

export interface PrivacyPolicyMeta {
  effectiveDate: string;
  lastChanged: string;
  changes: readonly PolicyChangeEntry[];
}

export interface AiRecipientFact {
  name: string;
  path: string;
  symbol: string;
}

export interface PolicyFactMap {
  cspConnectSrcNone: EvidenceTarget;
  webview2Args: EvidenceTarget;
  notificationBody: EvidenceTarget;
  maskedNameToken: EvidenceTarget;
  publicReportUrlPrefix: EvidenceTarget;
  aiRecipients: readonly AiRecipientFact[];
}

export interface CapabilityLink {
  id: string;
  state: ClaimState;
  docs: readonly string[];
  targets: readonly EvidenceTarget[];
}
