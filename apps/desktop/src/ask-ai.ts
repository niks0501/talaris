// Ask AI: the sheet beside an interview. Rust builds the text, checks the quotes
// and keeps the record; this shows them and holds what the student has chosen.

import { formatClock } from "./api.ts";
import { icon } from "./icons.ts";
import { escapeHtml, pluralize } from "./panel-view.ts";
import type {
  AskAnswerDto,
  AskMark,
  AskAppKind,
  AskFailure,
  AskQuestion,
  AskReaderDto,
  AskScope,
  AskShareDto,
  AskShareRequest,
  AskStatusDto,
  CheckedQuoteDto,
  JobDetailDto,
} from "./types.ts";

export type AskScreen = "apps" | "setup" | "share" | "wait" | "paste" | "findings" | "record";

export interface AskState {
  jobId: string | null;
  screen: AskScreen;
  app: AskAppKind;
  /** For the share being made only; it labels nothing on the recording. */
  kind: "interview" | "lecture";
  question: AskQuestion;
  own: string;
  scope: AskScope;
  /** Ticked turns as "start-end", so an edit drops a tick rather than moving it. */
  picked: Set<string>;
  hidden: string[];
  /** Each other interview's hidden words, kept while this Review window is open so they stay hidden there. */
  hiddenElsewhere: Map<string, string[]>;
  /** Typed under Words to hide and not yet entered. */
  hideDraft: string;
  share: AskShareDto | null;
  shareError: string;
  /** `share` is being built again, so what is on screen may not be what would leave. */
  stale: boolean;
  readToEnd: boolean;
  /** Ticked permissions, one per interview and kind, asked again after Talaris closes. */
  consented: Set<string>;
  /** Ticked for each AI app, asked again after Talaris closes. */
  trainingOff: Set<AskAppKind>;
  trainingHelp: boolean;
  status: AskStatusDto | null;
  problem: "no_app" | "offline" | "busy" | AskFailure | null;
  /** The earlier answer looked at; the newest one when unset. */
  viewing: number | null;
  /** The apps a sign-in from here has succeeded for since Talaris started. */
  signedIn: Set<AskAppKind>;
  /** When a used-up plan opens again, if its program said. */
  resetsAt: number | null;
  error: string;
  answer: string;
  reader: AskReaderDto | null;
  shownTexts: Set<string>;
}

export function createAskState(): AskState {
  return {
    jobId: null,
    screen: "apps",
    app: "claude",
    kind: "interview",
    question: "missed",
    own: "",
    scope: "whole",
    picked: new Set(),
    hidden: [],
    hiddenElsewhere: new Map(),
    hideDraft: "",
    share: null,
    shareError: "",
    stale: false,
    readToEnd: false,
    consented: new Set(),
    trainingOff: new Set(),
    trainingHelp: false,
    status: null,
    problem: null,
    viewing: null,
    signedIn: new Set(),
    resetsAt: null,
    error: "",
    answer: "",
    reader: null,
    shownTexts: new Set(),
  };
}

/** A new interview starts from nothing chosen; the ticks and hidden words stay with what they were given for. */
export function forInterview(ask: AskState, jobId: string): void {
  if (ask.jobId === jobId) return;
  const { consented, trainingOff, hiddenElsewhere, signedIn } = ask;
  if (ask.jobId) hiddenElsewhere.set(ask.jobId, ask.hidden);
  const hidden = hiddenFor(ask, jobId);
  Object.assign(ask, createAskState(), { consented, trainingOff, hiddenElsewhere, signedIn, hidden, jobId });
}

export function hiddenFor(ask: AskState, jobId: string): string[] {
  return jobId === ask.jobId ? ask.hidden : (ask.hiddenElsewhere.get(jobId) ?? []);
}

/** A participant's yes never stands for a teacher's, so each kind has its own tick. */
export function consentKey(ask: AskState, kind = ask.kind): string {
  return `${kind}:${ask.jobId ?? ""}`;
}

/** The smallest text each question needs. */
export function chooseQuestion(ask: AskState, question: AskQuestion): void {
  ask.question = question;
  ask.scope = question === "test" ? "locked" : question === "missed" ? "whole" : "picked";
  if (ask.app === "antigravity") ask.scope = "locked";
}

/**
 * Antigravity reads locked quotes and nothing else, which cannot answer what was
 * missed; leaving it gives the question its own text again.
 */
export function chooseApp(ask: AskState, app: AskAppKind): void {
  const was = ask.app;
  ask.app = app;
  if (app === "antigravity") chooseQuestion(ask, ask.question === "missed" ? "test" : ask.question);
  else if (was === "antigravity") chooseQuestion(ask, ask.question);
}

export function askRequest(ask: AskState): AskShareRequest {
  return {
    question: ask.question,
    own_question: ask.own,
    scope: ask.scope,
    picked: [...ask.picked].map((turn) => turn.split("-").map(Number) as [number, number]),
    hidden: ask.hidden,
  };
}

/** What still keeps the button off, first thing first; nothing when it is on. */
export function askNeeds(ask: AskState): { id: string; words: string } | null {
  if (ask.question === "own" && !ask.own.trim()) return { id: "ask-own", words: "Write your question" };
  // A name typed there is meant to stay on this PC, entered or not.
  if (ask.hideDraft.trim()) return { id: "ask-hide", words: "Press Enter to hide that word" };
  if (!ask.share || ask.stale) {
    const words = ask.shareError || "Preparing the text";
    return { id: ask.scope === "picked" && !ask.share ? "ask-pick" : "ask-text", words };
  }
  if (ask.scope === "whole" && !ask.readToEnd) return { id: "ask-text", words: "Read the text to its end" };
  if (!ask.consented.has(consentKey(ask))) {
    const words = ask.kind === "lecture" ? "Tick that this is allowed" : "Tick what this person agreed to";
    return { id: "ask-consent", words };
  }
  if (!ask.trainingOff.has(ask.app)) return { id: "ask-training", words: "Tick the training setting" };
  return null;
}

const NAMES: Record<AskAppKind, string> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  antigravity: "Antigravity",
  other: "Another AI",
};

export function appName(app: AskAppKind): string {
  return NAMES[app];
}

export function appNamed(name: string): AskAppKind | undefined {
  return (Object.keys(NAMES) as AskAppKind[]).find((app) => NAMES[app] === name);
}

/** What a row, the Ask AI button and a toast say of one interview's question. */
export function markLine(mark: AskMark): string {
  if (mark.state === "asking") return `Asking ${mark.app}`;
  if (mark.state === "failed") return `${mark.app} did not answer`;
  return `${pluralize(mark.count, "finding")} ready`;
}

/** The line a row adds for a question waiting, answered or unanswered. */
export function markRow(mark: AskMark | null | undefined, classes: string): string {
  if (!mark) return "";
  const name = mark.state === "ready" ? "circle-check" : mark.state === "failed" ? "triangle-alert" : "circle-dashed";
  return `<span class="${classes} ask-mark is-${mark.state}">${icon(name)}<span>${escapeHtml(markLine(mark))}</span></span>`;
}

/** The answer on the findings screen. */
export function viewed(ask: AskState): AskAnswerDto | null {
  const record = ask.status?.record;
  const answers = [record?.answer, ...(record?.earlier ?? [])];
  return answers.find((a) => a?.at_unix_ms === ask.status?.viewing) ?? record?.answer ?? null;
}

function signingIn(ask: AskState): boolean {
  const now = ask.status?.sign_in;
  return now?.app === ask.app && !now.failed;
}

function signInControl(ask: AskState): string {
  return signingIn(ask)
    ? `<span class="ask-signing" role="status">Waiting for you to sign in</span><button class="btn" data-action="ask-cancel-sign-in">Cancel</button>`
    : `<button class="btn" data-action="ask-sign-in">Sign in</button>`;
}

/** The apps that answer inside Talaris, each through its company's own program. */
const INSIDE = {
  chatgpt: {
    program: "Codex",
    maker: "OpenAI",
    account: "ChatGPT account",
    use: "Use ChatGPT",
    ask: "Ask ChatGPT",
    row: "Answers here, through Codex on this PC.",
    training: "In ChatGPT: Settings, Data controls, Improve the model for everyone.",
  },
  antigravity: {
    program: "Antigravity CLI",
    maker: "Google",
    account: "Google account",
    use: "Use Antigravity",
    ask: "Ask Antigravity",
    row: "Google AI plan. Reads locked quotes only.",
    training: "In Antigravity: Settings, Account, Enable Telemetry.",
  },
} as const;

function inside(app: AskAppKind) {
  return app === "chatgpt" || app === "antigravity" ? INSIDE[app] : null;
}

/** "Today, 2:14 PM", or the date before today. */
export function sharedAt(unixMs: number, now = Date.now()): string {
  const at = new Date(unixMs);
  const time = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const day =
    at.toDateString() === new Date(now).toDateString()
      ? "Today"
      : at.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return `${day}, ${time}`;
}

function sharingHere(ask: AskState): boolean {
  return ask.status?.active?.job_id === ask.jobId;
}

function head(title: string, back: boolean): string {
  return `<div class="rev-side-head">
    ${back ? `<button class="round round-sm" data-action="ask-back" aria-label="Back" title="Back">${icon("chevron-left")}</button>` : ""}
    <h2 class="grow" id="ask-title" tabindex="-1">${escapeHtml(title)}</h2>
    <button class="round round-sm" data-action="toggle-ai" aria-label="Close" title="Close">${icon("x")}</button>
  </div>`;
}

function warning(title: string, sub: string, button = ""): string {
  return `<div class="plate plate-stack" role="alert">
    <div class="warning">${icon("triangle-alert")}<div class="grow">
      <span class="row-title">${escapeHtml(title)}</span>
      ${sub ? `<span class="row-sub">${escapeHtml(sub)}</span>` : ""}
      ${button ? `<div class="actions notice-actions">${button}</div>` : ""}
    </div></div>
  </div>`;
}

/** What happened to an answer asked for inside Talaris. */
function insideProblem(ask: AskState): string | null {
  const own = inside(ask.app);
  if (!own) return null;
  const failedSignIn = ask.status?.sign_in?.app === ask.app && ask.status.sign_in.failed;
  // Only where a sign-in is offered; over an answer it would be old news.
  if (failedSignIn && (ask.screen === "setup" || ask.screen === "share")) {
    return warning(
      "The sign-in did not finish",
      "Press Sign in to try again.",
      ask.screen === "setup" ? "" : signInControl(ask),
    );
  }
  if (!ask.problem || ask.problem === "busy") return null;
  const name = appName(ask.app);
  const again = `<button class="btn" data-action="ask-go">Try again</button>`;
  const kept = "Your choices are kept.";
  switch (ask.problem) {
    case "no_app":
      return warning(
        `${own.program} is not on this PC`,
        `The ${name} app alone is not enough. Get it once from ${own.maker}, sign in there, then come back.`,
        `<button class="btn" data-action="ask-get-program">Get it from ${own.maker}</button>`,
      );
    case "offline":
      // Unlike Claude's warning, no "Nothing left": the program may already have sent the text.
      return warning(
        "There is no internet",
        `Talaris works without it, but ${name} needs it. ${kept}`,
        ask.screen === "setup" ? "" : again,
      );
    case "signed_out":
      return warning(
        `You are not signed in to ${own.program}`,
        `Sign in with your ${own.account}, then ask again. Talaris never sees your password.`,
        ask.screen === "setup" ? "" : signInControl(ask),
      );
    case "limit":
      return warning(
        `Your ${name} plan is used up for now`,
        ask.resetsAt
          ? `It opens again ${opensAt(ask.resetsAt)}. Your question and choices are kept.`
          : "Your question and choices are kept.",
        `<button class="btn" data-action="ask-back">Ask another AI app</button>`,
      );
    case "refused":
      return warning(`${name} tried to do more than answer`, `Talaris stopped it. ${kept}`, again);
    case "no_quotes":
      return warning(`${name} sent no quotes to check`, "Ask again, or ask another AI app.", again);
    default:
      return warning(
        `${name} stopped before answering`,
        `${kept} If this keeps happening, update ${own.program}.`,
        again,
      );
  }
}

/** "at 6:00 PM" today, or "Dec 27, 6:00 PM". */
function opensAt(unixMs: number): string {
  const when = sharedAt(unixMs);
  return when.startsWith("Today, ") ? `at ${when.slice("Today, ".length)}` : when;
}

function problem(ask: AskState): string {
  if (ask.problem === "busy") {
    return warning(
      "Three interviews are already waiting",
      "Ask again when one of them has its answer. Your choices are kept.",
    );
  }
  const own = insideProblem(ask);
  if (own) return own;
  if (ask.problem === "no_app") {
    return warning(
      "Claude is not on this PC",
      "Get it once from Anthropic, sign in there, then come back.",
      `<button class="btn" data-action="ask-get-claude">Get it from Anthropic</button>`,
    );
  }
  if (ask.problem === "offline") {
    return warning(
      "There is no internet",
      "Talaris works without it, but Claude needs it. Nothing left this PC.",
      `<button class="btn" data-action="ask-go">Try again</button>`,
    );
  }
  return ask.error ? warning(ask.error, "") : "";
}

function appRow(action: string, title: string, sub: string, off: boolean): string {
  return `<button type="button" class="row" data-action="${action}"${off ? " disabled" : ""}>
    <span class="grow"><span class="row-title">${escapeHtml(title)}</span><span class="row-sub">${escapeHtml(sub)}</span></span>
    <span class="row-chevron">${icon("chevron-right")}</span>
  </button>`;
}

/** A pasted answer could be from any AI, so it is not named. */
function answeredBy(app: string): string {
  return app === NAMES.other ? "your AI" : app;
}

function sharingWith(ask: AskState): string {
  const app = ask.status?.active?.app ?? NAMES.claude;
  return app === NAMES.claude ? "Claude can read the text you shared." : `${app} is answering.`;
}

/** Every answer this interview has had, newest first. */
function answerRows(ask: AskState): string {
  const record = ask.status?.record;
  const rows = [record?.answer, ...(record?.earlier ?? [])]
    .filter((a): a is AskAnswerDto => Boolean(a?.findings?.length))
    .map((a) => {
      const asked = a.question ? `<span class="row-sub">${escapeHtml(a.question)}</span>` : "";
      return `<button type="button" class="row" data-action="ask-answer" data-at="${a.at_unix_ms}">
    <span class="grow"><span class="row-title">${pluralize(a.findings.length, "finding")}</span><span class="row-sub">From ${escapeHtml(answeredBy(a.app))}, ${sharedAt(a.at_unix_ms)}</span>${asked}</span>
    <span class="row-chevron">${icon("chevron-right")}</span>
  </button>`;
    })
    .join("");
  return rows ? `<div class="plate plate-stack">${rows}</div>` : "";
}

/** A question saved without internet. Only a press on Send now sends it. */
function draftPlate(ask: AskState): string {
  const draft = ask.status?.draft;
  if (!draft) return "";
  const shown = ask.shownTexts.has("draft");
  const changed = draft.changed || ask.hidden.some((term) => !draft.hidden.includes(term));
  const sub = changed
    ? "The words changed since you saved it, so it can no longer be sent."
    : `For ${answeredBy(appName(draft.app))}, saved ${sharedAt(draft.at_unix_ms)}. Nothing has left this PC.`;
  // A name typed there is meant to stay on this PC, and the saved text still holds it.
  const held = !ask.status?.online || Boolean(ask.hideDraft.trim());
  const send = changed
    ? ""
    : `<button class="btn" data-action="ask-send-draft"${held ? " disabled" : ""}>Send now</button>`;
  return `<div class="plate plate-stack ask-entry ask-draft">
    <p class="row-title">Saved, not sent</p>
    <p class="row-sub">${escapeHtml(sub)}</p>
    <button type="button" class="btn-link" data-action="ask-show-text" id="ask-show-draft" data-id="draft" aria-expanded="${shown}">${shown ? "Hide the text" : "Show the text"}</button>
    ${shown ? `<div class="preview ask-text" tabindex="0" role="region" aria-label="Saved text">${escapeHtml(draft.text)}</div>` : ""}
    <div class="actions"><button class="btn btn-quiet" data-action="ask-discard-draft">Discard</button>${send}</div>
  </div>`;
}

function appsScreen(ask: AskState): string {
  const record = ask.status?.record;
  const kept = Boolean(record?.keep_on_pc);
  const sharing = sharingHere(ask)
    ? `<div class="plate plate-stack">${appRow("ask-waiting", "Sharing is on", sharingWith(ask), false)}</div>`
    : "";
  const after = kept
    ? `<div class="plate plate-stack"><div class="row">${icon("lock")}<span class="grow"><span class="row-title">This interview stays on this PC</span><span class="row-sub">No AI app can read it until you change this.</span></span></div></div>`
    : "";
  const past = record?.shares.length
    ? `<button type="button" class="btn-link" data-action="ask-record">What left this PC</button>`
    : `<p class="my-words-quiet">Nothing from this interview has left this PC.</p>`;
  return `${head("Ask AI", false)}
  <div class="rev-side-body">
    <p class="my-words-quiet">Use the AI plan you already pay for. Talaris works the same without one.</p>
    ${problem(ask)}
    ${answerRows(ask)}
    ${sharing}
    <div class="plate plate-stack">
      ${appRow("ask-claude", "Claude", "Opens the Claude app. Findings come back here.", kept)}
      ${appRow("ask-chatgpt", "ChatGPT", INSIDE.chatgpt.row, kept)}
      ${appRow("ask-antigravity", "Antigravity", INSIDE.antigravity.row, kept)}
      ${appRow("ask-other", "Another AI", "Copy the text, then paste the answer back.", kept)}
    </div>
    <div class="plate plate-stack">
      <label class="row"><input type="checkbox" data-ask="keep"${kept ? " checked" : ""} />
        <span class="grow"><span class="row-title">Keep this interview on this PC</span><span class="row-sub">For people who said no to AI.</span></span>
      </label>
    </div>
    ${after}
    ${past}
  </div>`;
}

function steps(items: [string, string][]): string {
  return `<ol class="ask-steps">${items
    .map(([title, sub]) => `<li><span class="row-title">${escapeHtml(title)}</span><span class="row-sub">${escapeHtml(sub)}</span></li>`)
    .join("")}</ol>`;
}

function insideSetup(ask: AskState, own: NonNullable<ReturnType<typeof inside>>): string {
  const name = appName(ask.app);
  const found = Boolean(ask.status?.installed.includes(ask.app));
  const signed = ask.signedIn.has(ask.app) && Boolean(ask.status?.set_up.includes(ask.app));
  const row = (done: boolean, title: string, sub: string) =>
    `<div class="row">${icon(done ? "circle-check" : "circle-dashed")}<span class="grow"><span class="row-title">${escapeHtml(title)}</span><span class="row-sub">${escapeHtml(sub)}</span></span></div>`;
  // While a sign-in is waited for, using the app would skip the wait.
  const footer = found
    ? signingIn(ask)
      ? signInControl(ask)
      : `${signed ? "<span></span>" : signInControl(ask)}<button class="btn btn-primary" data-action="ask-use">${own.use}</button>`
    : `<button class="btn btn-quiet" data-action="ask-recheck">Check again</button>
       <button class="btn btn-primary" data-action="ask-get-program">Get it from ${own.maker}</button>`;
  return `${head(`Set up ${name}`, true)}
  <div class="rev-side-body">
    <p class="my-words-quiet">Once per PC.</p>
    ${problem(ask)}
    <div class="plate plate-stack">
      ${
        found
          ? row(true, `${own.program} is on this PC`, `${own.maker}’s own program, not changed by Talaris.`)
          : row(false, `${own.program} is not on this PC yet`, `Get it once from ${own.maker}.`)
      }
      ${row(signed, signed ? "Signed in there" : "Sign in there", `${own.maker} keeps your sign-in. Talaris never sees it.`)}
    </div>
    <p class="my-words-quiet">Talaris starts it only when you ask, and shows every answer here.</p>
  </div>
  <div class="rev-side-footer">${footer}</div>`;
}

function setupScreen(ask: AskState): string {
  const own = inside(ask.app);
  if (own) return insideSetup(ask, own);
  const reader = ask.reader;
  const list: [string, string][] = !reader
    ? [
        ["Press Add to Claude", "Talaris saves one small file, a reader for Claude."],
        ["Install it in Claude", "You do this once on this PC."],
        ["Come back here", "Then choose your question."],
      ]
    : reader.opened
      ? [["Choose Install in Claude", "It adds a small reader named Talaris."], ["Come back here", "You do this once."]]
      : [
          ["In Claude, open Settings", "Then Extensions, then Advanced settings."],
          ["Choose Install Extension", `Pick ${reader.name}. The folder it is in is now open.`],
          ["Come back here", "You do this once."],
        ];
  const where = reader ? `<p class="my-words-quiet ask-path">${escapeHtml(reader.path)}</p>` : "";
  const footer = reader
    ? `<button class="btn btn-quiet" data-action="ask-add">Show the file again</button>
       <button class="btn btn-primary" data-action="ask-added">Done, ask Claude</button>`
    : `<span></span><button class="btn btn-primary" data-action="ask-add">Add to Claude</button>`;
  return `${head("Set up Claude", true)}
  <div class="rev-side-body">
    <p class="my-words-quiet">Once per PC.</p>
    ${problem(ask)}
    ${steps(list)}
    ${where}
    <p class="my-words-quiet">Talaris never asks for your Claude password. Claude is for people 18 and older.</p>
  </div>
  <div class="rev-side-footer">${footer}</div>`;
}

const QUESTIONS: [AskQuestion, string, string][] = [
  ["missed", "What did I miss?", "Themes you have not labelled yet"],
  ["test", "Do my quotes hold up?", "Weak themes and other ways to read them"],
  ["own", "My own question", "You write it"],
];

const SCOPES: [AskScope, string][] = [
  ["locked", "Locked quotes"],
  ["picked", "Picked"],
  ["whole", "Whole interview"],
];

function shareScreen(ask: AskState): string {
  const claude = ask.app === "claude";
  const company = inside(ask.app);
  const name = appName(ask.app);
  const lockedOnly = ask.app === "antigravity";
  const who = ask.app === "other" ? "it" : name;
  const questions = QUESTIONS.filter(([value]) => !(lockedOnly && value === "missed")).map(
    ([value, title, sub]) => `<label class="row"><input type="radio" name="ask-question" id="ask-q-${value}" data-ask="question" value="${value}"${ask.question === value ? " checked" : ""} />
      <span class="grow"><span class="row-title">${title}</span><span class="row-sub">${sub}</span></span></label>`,
  ).join("");
  const own =
    ask.question === "own"
      ? `<input id="ask-own" class="ask-input" type="text" data-ask="own" value="${escapeHtml(ask.own)}" placeholder="Write your question" aria-label="Write your question" />`
      : "";
  const scopes = SCOPES.map(
    ([value, title]) =>
      `<button type="button" class="seg-btn${ask.scope === value ? " seg-active" : ""}" data-action="ask-scope" id="ask-scope-${value}" data-scope="${value}" aria-pressed="${ask.scope === value}">${title}</button>`,
  ).join("");
  const tags = ask.hidden
    .map(
      (term, index) =>
        `<button class="tag" data-action="ask-unhide" data-index="${index}" aria-label="Stop hiding ${escapeHtml(term)}">${escapeHtml(term)}${icon("x")}</button>`,
    )
    .join("");
  const passages = ask.share
    ? ask.scope === "locked"
      ? pluralize(ask.share.passages, "locked quote")
      : pluralize(ask.share.passages, "passage")
    : "Nothing yet";
  const kinds = (["interview", "lecture"] as const)
    .map(
      (kind) =>
        `<button type="button" class="seg-btn${ask.kind === kind ? " seg-active" : ""}" data-action="ask-kind" id="ask-kind-${kind}" data-kind="${kind}" aria-pressed="${ask.kind === kind}">${kind === "lecture" ? "Lecture" : "Interview"}</button>`,
    )
    .join("");
  const [allowed, allows] =
    ask.kind === "lecture"
      ? ["My teacher or school allows this", "An AI service may read this lecture."]
      : ["This person agreed in writing", "An AI service may read their words."];
  const need = askNeeds(ask);
  const ready = claude ? "Sharing stops after 24 hours" : company ? "Sharing ends with the answer" : "Ready to copy";
  const footer = need
    ? `<button type="button" class="btn-link" data-action="ask-fix-need" data-target="${need.id}">${escapeHtml(need.words)}</button>`
    : `<span>${ready}</span>`;
  const readable = lockedOnly
    ? `<p class="my-words-quiet" id="ask-scope">Only quotes you locked for your chapter. Google asks people not to give Antigravity anything confidential.</p>`
    : `<div class="mode-toggle" id="ask-scope" role="group" aria-label="What ${who} reads">${scopes}</div>`;
  const whose = claude ? "Claude’s" : company ? `${name}’s` : "that AI’s";
  const where = claude
    ? "In Claude: Settings, Privacy, Model improvement."
    : (company?.training ?? "Look for model training in its privacy settings.");
  const other = ask.app === "other"
    ? `<button type="button" class="btn-link" data-action="ask-paste">I already have the answer</button>`
    : `<button type="button" class="btn-link" data-action="ask-setup">Set up ${name} again</button>`;
  return `${head(ask.app === "other" ? "Copy for another AI" : `Ask ${name}`, true)}
  <div class="rev-side-body">
    <button type="button" class="btn-link" data-action="ask-back">Switch AI</button>
    ${problem(ask)}
    ${draftPlate(ask)}
    ${answerRows(ask)}
    <p class="section-label">This recording is</p>
    <div class="mode-toggle" role="group" aria-label="This recording is">${kinds}</div>
    <p class="section-label" id="ask-q-label">Question</p>
    <div class="plate plate-stack" role="radiogroup" aria-labelledby="ask-q-label">${questions}</div>
    ${own}
    <p class="section-label">What ${who} reads</p>
    ${readable}
    ${ask.scope === "picked" ? `<p class="my-words-quiet">Tick passages in the interview.</p>` : ""}
    <p class="section-label">Words to hide</p>
    <div class="plate plate-stack"><div class="tags">${tags}<input id="ask-hide" type="text" data-ask="hide" value="${escapeHtml(ask.hideDraft)}" placeholder="Add a name" aria-label="Add a word to hide" /></div></div>
    <p class="section-label" id="ask-text-label">Exactly what leaves this PC</p>
    <div class="plate plate-stack"><div class="preview ask-text" id="ask-text" tabindex="0" role="region" aria-labelledby="ask-text-label">${escapeHtml(ask.share?.text ?? ask.shareError)}</div></div>
    <p class="my-words-quiet">${claude ? "The first paragraph is typed into Claude; Claude reads the rest. " : ""}${passages}. Never the sound, the interview’s name or your notes.</p>
    <div class="plate plate-stack">
      <label class="row"><input type="checkbox" id="ask-consent" data-ask="consent"${ask.consented.has(consentKey(ask)) ? " checked" : ""} />
        <span class="grow"><span class="row-title">${allowed}</span><span class="row-sub">${allows}</span></span></label>
      <label class="row"><input type="checkbox" id="ask-training" data-ask="training"${ask.trainingOff.has(ask.app) ? " checked" : ""} />
        <span class="grow"><span class="row-title">I turned off training</span><span class="row-sub">In ${whose} own settings. Talaris cannot check it.</span></span></label>
    </div>
    <button type="button" class="btn-link" data-action="ask-training-help" aria-expanded="${ask.trainingHelp}">Where is the training setting?</button>
    ${ask.trainingHelp ? `<p class="my-words-quiet">${where}</p>` : ""}
    ${other}
  </div>
  <div class="rev-side-footer">
    ${footer}
    <button class="btn btn-primary" data-action="ask-go"${need ? " disabled" : ""}>${claude ? "Open Claude" : company ? company.ask : "Copy"}</button>
  </div>`;
}

function waitScreen(ask: AskState): string {
  const status = ask.status;
  const share = status?.record.shares.find((s) => s.id === status.active?.record_id);
  const stage = status?.active?.stage ?? "reading";
  const read = Boolean(share?.read) || stage !== "reading";
  const step = (done: boolean, words: string) =>
    `<li class="${done ? "is-done" : ""}">${icon(done ? "circle-check" : "circle-dashed")}<span>${escapeHtml(words)}</span><span class="sr-only">${done ? ", done" : ", not yet"}</span></li>`;
  const progress = `<ul class="ask-progress" aria-live="polite">
      ${step(read, `Reading ${pluralize(share?.passages ?? 0, "passage")}`)}
      ${step(stage !== "reading", "Writing findings")}
      ${step(stage === "checking", "Checking every quote on this PC")}
    </ul>`;
  const stop = `<div class="rev-side-footer"><span>Sharing is on</span><button class="btn" data-action="ask-stop">Stop sharing</button></div>`;
  if (inside(ask.app)) {
    return `${head(`Asking ${appName(ask.app)}`, true)}
  <div class="rev-side-body">
    ${problem(ask)}
    ${progress}
    <p class="my-words-quiet">You can keep checking quotes meanwhile.</p>
    <button type="button" class="btn-link" data-action="ask-back">Ask another AI app</button>
  </div>
  ${stop}`;
  }
  return `${head("Asking Claude", true)}
  <div class="rev-side-body">
    <p>Your question is waiting in Claude. Press Send there.</p>
    ${problem(ask)}
    ${progress}
    <p class="my-words-quiet">You can keep checking quotes meanwhile. If Claude says your plan is used up for now, your question is kept: come back and open Claude again.</p>
    <button type="button" class="btn-link" data-action="ask-reopen">Open Claude again</button>
    <button type="button" class="btn-link" data-action="ask-back">Ask another AI app</button>
    <button type="button" class="btn-link" data-action="ask-setup">Set up Claude again</button>
  </div>
  ${stop}`;
}

function pasteScreen(ask: AskState): string {
  return `${head("Paste the answer", true)}
  <div class="rev-side-body">
    <p>Copied. Paste it into your AI, then bring the answer back here. Talaris checks every quote in it.</p>
    ${problem(ask)}
    <textarea id="ask-answer" class="ask-answer" data-ask="answer" rows="10" aria-label="The AI’s answer" placeholder="Paste the answer here">${escapeHtml(ask.answer)}</textarea>
  </div>
  <div class="rev-side-footer"><span>Waiting for the answer</span><button class="btn btn-primary" data-action="ask-check"${ask.answer.trim() ? "" : " disabled"}>Check quotes</button></div>`;
}

/** The passage a quote stands in, and what the student has already done with it. */
function quoteCard(quote: CheckedQuoteDto, finding: number, index: number, detail: JobDetailDto): string {
  const said = `“${escapeHtml(quote.text)}”`;
  if (quote.kind === "differs") {
    return `<div class="ask-quote is-warn"><p>${said}</p><p class="ask-verdict">${icon("triangle-alert")}<span>Words differ. They said “${escapeHtml(quote.said ?? "")}”</span></p></div>`;
  }
  if (quote.kind === "missing") {
    return `<div class="ask-quote is-warn"><p>${said}</p><p class="ask-verdict">${icon("triangle-alert")}<span>Not in this interview. You cannot quote it.</span></p></div>`;
  }
  const first = quote.first ?? 0;
  const last = quote.last ?? first;
  const turn = detail.turns.find((t) => first >= t.first_word && first <= t.last_word);
  const code = turn?.participant_code || turn?.speaker || "Speaker";
  const time = formatClock(detail.words?.[first]?.start_ms ?? turn?.start_ms ?? 0);
  const held = detail.highlights.find((h) => first >= h.first && last <= h.last);
  const state = held?.checked ? "Already locked" : held ? "Quoted" : "Word for word";
  return `<button type="button" class="ask-quote is-ok" data-action="ask-quote" id="ask-quote-${finding}-${index}" data-finding="${finding}" data-quote="${index}"><span>${said}</span><span class="ask-verdict">${icon(held?.checked ? "lock" : "circle-check")}<span>${state}, ${escapeHtml(code)} ${time}</span></span></button>`;
}

function findingsScreen(ask: AskState, detail: JobDetailDto): string {
  const findings = ask.status?.findings ?? [];
  const quotes = findings.flatMap((f) => f.quotes);
  const good = quotes.filter((q) => q.kind === "exact").length;
  const answer = viewed(ask);
  const from = `From ${answeredBy(answer?.app ?? NAMES.other)}.`;
  const asked = answer?.question ? `<p class="my-words-quiet">${escapeHtml(answer.question)}</p>` : "";
  const plates = findings
    .map(
      (f, at) => `<div class="plate plate-stack ask-finding">
        ${f.finding ? `<p class="row-title">${escapeHtml(f.finding)}</p>` : ""}
        ${f.quotes.map((q, i) => quoteCard(q, at, i, detail)).join("")}
        ${f.quotes.length === 0 ? `<p class="row-sub">No quote came with this one.</p>` : ""}
      </div>`,
    )
    .join("");
  return `${head(pluralize(findings.length, "finding"), true)}
  <div class="rev-side-body">
    <p class="my-words-quiet">${from} Press a quote to hear it.</p>
    ${asked}
    ${problem(ask)}
    ${plates}
    <button type="button" class="btn-link" data-action="ask-another">Ask another question</button>
  </div>
  <div class="rev-side-footer"><span>${good} of ${pluralize(quotes.length, "quote")} ${good === 1 && quotes.length === 1 ? "matches" : "match"} word for word</span><button class="btn" data-action="ask-record">What left this PC</button></div>`;
}

function stopsItself(ask: AskState): string {
  return ask.status?.active?.app === NAMES.claude
    ? "It also stops by itself after 24 hours."
    : "It also ends by itself with the answer.";
}

function recordScreen(ask: AskState): string {
  const shares = [...(ask.status?.record.shares ?? [])].reverse();
  const on = sharingHere(ask);
  const entries = shares
    .map((s) => {
      const shown = ask.shownTexts.has(s.id);
      const hidden = s.hidden ? `, ${pluralize(s.hidden, "part")} hidden` : "";
      const unread = s.read
        ? ""
        : s.app === NAMES.claude
          ? " The interview has not been read."
          : s.app === NAMES.other
            ? " No answer brought back yet."
            : " Not sent yet.";
      return `<div class="plate plate-stack ask-entry">
        <p class="row-title">${escapeHtml(s.app)}</p>
        <p class="row-sub">${sharedAt(s.at_unix_ms)}. ${pluralize(s.passages, "passage")}${hidden}. No sound.${unread}</p>
        <button type="button" class="btn-link" data-action="ask-show-text" id="ask-show-${escapeHtml(s.id)}" data-id="${escapeHtml(s.id)}" aria-expanded="${shown}">${shown ? "Hide the text" : "Show the text"}</button>
        ${shown ? `<div class="preview ask-text" tabindex="0" role="region" aria-label="Text shared with ${escapeHtml(s.app)}">${escapeHtml(s.text)}</div>` : ""}
      </div>`;
    })
    .join("");
  return `${head("What left this PC", true)}
  <div class="rev-side-body">
    ${entries || `<p class="my-words-quiet">Nothing from this interview has left this PC.</p>`}
    <p class="section-label">If this person changes their mind</p>
    ${steps([
      ["Stop sharing", on ? stopsItself(ask) : "Stopped. No AI app can read it now."],
      ["Delete the chat in the AI app", "Talaris cannot take back what it already read."],
    ])}
  </div>
  <div class="rev-side-footer"><span>Sharing is ${on ? "on" : "off"}</span>${on ? `<button class="btn" data-action="ask-stop">Stop sharing</button>` : ""}</div>`;
}

export function renderAskSheet(ask: AskState, detail: JobDetailDto): string {
  const body =
    ask.screen === "setup"
      ? setupScreen(ask)
      : ask.screen === "share"
        ? shareScreen(ask)
        : ask.screen === "wait"
          ? waitScreen(ask)
          : ask.screen === "paste"
            ? pasteScreen(ask)
            : ask.screen === "findings"
              ? findingsScreen(ask, detail)
              : ask.screen === "record"
                ? recordScreen(ask)
                : appsScreen(ask);
  return `<aside class="glass thick rev-side ask-sheet" aria-label="Ask AI" data-screen="${ask.screen}">${body}</aside>`;
}
