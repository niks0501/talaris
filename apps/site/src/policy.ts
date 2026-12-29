import type { ClaimState, EvidenceTarget } from "./claims";

export interface PolicyChangeEntry {
  date: string;
  summary: string;
}

export interface PrivacyPolicyMeta {
  /** Date the published privacy policy took effect (must not be future-launch prose). */
  effectiveDate: string;
  /** Date of the latest dated change entry shown on /privacy/. */
  lastChanged: string;
  /** Dated change log entries, newest first. */
  changes: readonly PolicyChangeEntry[];
}

export const privacyPolicy: PrivacyPolicyMeta = {
  effectiveDate: "25 December 2026",
  lastChanged: "29 December 2026",
  changes: [
    {
      date: "29 December 2026",
      summary: "we added the date this policy took effect. How Talaris handles your data has not changed.",
    },
    {
      date: "27 December 2026",
      summary: "this page now says that removing a packaged Talaris deletes the interviews kept with it, and that reports go to public GitHub issues.",
    },
    {
      date: "27 December 2026",
      summary: "Claude now answers inside Talaris through Claude Code, and this page names it beside ChatGPT and Antigravity.",
    },
    {
      date: "26 December 2026",
      summary: "Talaris began encrypting saved interviews, and this page now says what is not encrypted and what a Windows reset can cost.",
    },
    {
      date: "26 December 2026",
      summary: "notifications stopped naming the interview, and this page now says how far a locked name reaches and what to do when consent is taken back.",
    },
  ],
};

/** Finite policy facts tied to production code or configuration files. */
export const policyFacts = {
  cspConnectSrcNone: {
    path: "apps/desktop/src-tauri/tauri.conf.json",
    symbol: "connect-src 'none'",
  },
  webview2Args: {
    path: "apps/desktop/src-tauri/src/main.rs",
    symbol: "WEBVIEW2_BROWSER_ARGS",
  },
  notificationBody: {
    path: "apps/desktop/src-tauri/src/commands/capture.rs",
    symbol: 'let body = "A transcript is ready to read.";',
  },
  maskedNameToken: {
    path: "crates/core/src/transcript.rs",
    symbol: 'pub const MASKED_NAME: &str = "[name]";',
  },
  aiRecipients: [
    { name: "Claude", path: "apps/desktop/src-tauri/src/ask_ai.rs", symbol: 'Self::Claude => "Claude"' },
    { name: "ChatGPT", path: "apps/desktop/src-tauri/src/ask_ai.rs", symbol: 'Self::Chatgpt => "ChatGPT"' },
    { name: "Antigravity", path: "apps/desktop/src-tauri/src/ask_ai.rs", symbol: 'Self::Antigravity => "Antigravity"' },
  ],
  publicReportUrlPrefix: {
    path: "apps/desktop/src-tauri/src/ask_ai.rs",
    symbol: "https://github.com/niks0501/talaris/issues/new?title={}&body={}",
  },
} as const;

export interface CapabilityLink {
  id: string;
  state: ClaimState;
  docs: readonly string[];
  targets: readonly EvidenceTarget[];
}

/** Capabilities checked on docs/privacy/illustrations outside the 10-row home claims table. */
export const capabilities: readonly CapabilityLink[] = [
  {
    id: "name-hiding",
    state: "checked",
    docs: ["my-words", "labels"],
    targets: [
      policyFacts.maskedNameToken,
      { path: "crates/core/src/theme_export.rs", symbol: "write_quote_clip" },
    ],
  },
];
