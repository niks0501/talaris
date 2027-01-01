import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../src/api.ts";
import { TEXT, activeShare, controller, detail, share, status } from "./ask-fixtures.ts";
import { askNeeds, chooseQuestion, createAskState, forInterview, renderAskSheet } from "../src/ask-ai.ts";
import type { AskState } from "../src/ask-ai.ts";
import type { AskMark, AskShareDto, AskStage, AskStatusDto } from "../src/types.ts";

/** A tick made or taken off on the sheet. */
function tick(ask: AskState, what: string, checked: boolean): Promise<void> {
  const input = { dataset: { ask: what }, checked } as unknown as HTMLInputElement;
  return controller(ask, () => "[]").change(input);
}

const press = (ask: AskState, action: string, data: Record<string, string> = {}) =>
  controller(ask, () => "[]").action(action, { dataset: data } as unknown as HTMLElement);

const settled = () => new Promise((done) => setImmediate(done));

function sharing(): AskState {
  const ask = createAskState();
  forInterview(ask, "library");
  ask.screen = "share";
  return ask;
}

/** The send button as the sheet draws it. */
const button = (ask: AskState) => renderAskSheet(ask, detail).match(/data-action="ask-go"( disabled)?>/)![1] ?? "";

test("the button stays off until the text is there, read to its end and both ticks are given", async () => {
  // Intent: TALA-62, the button stays off until the text matches, the written
  // yes and the training tick are given, and a whole interview is read.
  const ask = sharing();
  chooseQuestion(ask, "missed");
  assert.equal(button(ask), " disabled");
  ask.share = share;
  assert.equal(askNeeds(ask)?.words, "Read the text to its end");
  ask.readToEnd = true;
  assert.equal(askNeeds(ask)?.words, "Tick what this person agreed to");
  await tick(ask, "consent", true);
  assert.equal(askNeeds(ask)?.words, "Tick the training setting");
  assert.equal(button(ask), " disabled");
  ask.trainingOff.add("claude");
  assert.equal(button(ask), "");
  ask.app = "other";
  assert.equal(button(ask), " disabled");
});

test("a lecture needs its own permission tick, which keeping it on this PC takes back", async (t) => {
  // Intent: TALA-63, a student can choose Lecture for one share, with the tick
  // "My teacher or school allows this".
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  assert.equal(button(ask), "");

  await press(ask, "ask-kind", { kind: "lecture" });
  assert.equal(button(ask), " disabled", "a participant's yes is not a teacher's");
  assert.match(renderAskSheet(ask, detail), /My teacher or school allows this/);
  await tick(ask, "consent", true);
  assert.equal(button(ask), "");

  t.mock.method(api, "askKeep", async () => status());
  await tick(ask, "keep", true);
  assert.equal(button(ask), " disabled");
  await press(ask, "ask-kind", { kind: "interview" });
  assert.equal(button(ask), " disabled");
});

test("the button is off while the text is being built again", async (t) => {
  // Intent: TALA-62, the button stays off until the text matches.
  const ask = sharing();
  let preview: () => Promise<AskShareDto> = async () => share;
  t.mock.method(api, "askPreview", () => preview());
  const asking = controller(ask, () => "[]");
  await asking.preview();
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  assert.equal(button(ask), "");

  preview = () => new Promise<AskShareDto>(() => {});
  void asking.preview();
  assert.equal(button(ask), " disabled");
});

test("hiding one more word stops a share that is already on", async (t) => {
  // Intent: TALA-62, the student hides words and they do not leave this PC;
  // a share made before the word was hidden still holds it.
  const ask = sharing();
  const active = activeShare("Claude", "one");
  ask.status = status({ active });
  t.mock.method(api, "askPreview", async () => share);
  const stopped: string[] = [];
  t.mock.method(api, "askStop", async (job: string) => {
    stopped.push(job);
    return status();
  });
  const input = { value: " Ate Liza " } as HTMLInputElement;
  await controller(ask, () => "[]").hide(input);
  assert.deepEqual(stopped, ["library"]);
  assert.deepEqual(ask.hidden, ["Ate Liza"]);
});

test("a missing Claude or no internet says so, keeps every choice and sends on the next press", async (t) => {
  // Intent: TALA-62, a missing app, no internet or a used-up plan keeps the
  // question, the hidden words and the ticks for another try.
  const ask = sharing();
  chooseQuestion(ask, "test");
  const scope = ask.scope;
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  ask.hidden = ["Ate Liza"];
  await tick(ask, "consent", true);
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStatus", async () => status());
  const sent: unknown[] = [];
  let start: typeof api.askStart = async () => {};
  t.mock.method(api, "askStart", (...args: Parameters<typeof api.askStart>) => start(...args));
  for (const [failure, says] of [["no_app", "Claude Code is not on this PC"], ["offline", "There is no internet"]]) {
    start = async () => Promise.reject(failure);
    await press(ask, "ask-go");
    await settled();
    assert.ok(renderAskSheet(ask, detail).includes(says), failure);
    assert.deepEqual(ask.hidden, ["Ate Liza"]);
    assert.equal(ask.question, "test");
    assert.equal(button(ask), "");
  }
  start = async (_job, app, request) => {
    sent.push({ app, question: request.question, scope: request.scope, hidden: request.hidden });
  };
  await press(ask, "ask-go");
  assert.deepEqual(sent, [{ app: "claude", question: "test", scope, hidden: ["Ate Liza"] }]);
  assert.equal(ask.screen, "wait");
});

test("Antigravity is offered the locked quotes only, and leaving it restores the question's own choice", async (t) => {
  // Intent: TALA-62, the captain's choice that Antigravity reads only quotes
  // already locked for the chapter.
  const ask = sharing();
  ask.status = status({ set_up: ["antigravity"], installed: ["antigravity"] });
  t.mock.method(api, "askPreview", async () => share);
  chooseQuestion(ask, "missed");
  await press(ask, "ask-antigravity");
  assert.deepEqual([ask.screen, ask.question, ask.scope], ["share", "test", "locked"]);
  const html = renderAskSheet(ask, detail);
  assert.doesNotMatch(html, /value="missed"/);
  assert.doesNotMatch(html, /data-action="ask-scope"/);
  chooseQuestion(ask, "own");
  assert.equal(ask.scope, "locked");
  await press(ask, "ask-claude");
  assert.equal(ask.scope, "picked");
});

test("an answer asked for inside Talaris opens the findings, or says why there is none and keeps the choices", async (t) => {
  // Intent: TALA-64, program missing, not signed in, plan used up and no
  // internet each say what happened and keep the student's choices.
  const ask = sharing();
  chooseQuestion(ask, "test");
  ask.app = "chatgpt";
  ask.hidden = ["Ate Liza"];
  const active = activeShare("ChatGPT", "one");
  let now = status({ active });
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askPreview", async () => share);
  let start: typeof api.askStart = async () => {};
  t.mock.method(api, "askStart", (...args: Parameters<typeof api.askStart>) => start(...args));
  const asking = controller(ask, () => "[]");
  const cases = [
    ["no_app", "Codex is not on this PC"],
    ["signed_out", "You are not signed in to Codex"],
    ["limit", "Your ChatGPT plan is used up for now"],
    ["offline", "There is no internet"],
  ] as const;
  for (const [kind, says] of cases) {
    if (kind === "no_app") {
      ask.share = share;
      ask.trainingOff.add("chatgpt");
      await tick(ask, "consent", true);
      start = async () => Promise.reject(kind);
      await press(ask, "ask-go");
    } else {
      now = status({ active });
      ask.screen = "wait";
      await asking.changed("library");
      now = status({ unanswered: kind === "limit" ? { app: "ChatGPT", kind, resets_unix_ms: null } : { app: "ChatGPT", kind } });
      await asking.changed("library");
    }
    assert.equal(ask.screen, "share", kind);
    assert.ok(renderAskSheet(ask, detail).includes(says), kind);
    assert.deepEqual([ask.question, ask.scope, ask.hidden], ["test", "locked", ["Ate Liza"]], kind);
  }

  ask.screen = "wait";
  now = status({ active });
  await asking.changed("library");
  const sent = { terms: [], question: "What did I miss?", id: "one", app: "ChatGPT", at_unix_ms: 1, scope: "locked" as const, passages: 1, hidden: 0, text: TEXT, read: true };
  const answer = { question: "What did I miss?", app: "ChatGPT", at_unix_ms: 2, findings: [], hidden: [], share_id: "one" };
  now = status({ record: { earlier: [], draft: null, keep_on_pc: false, shares: [sent], answer, found: [] } });
  await asking.changed("library");
  assert.equal(ask.screen, "findings");
  assert.doesNotMatch(renderAskSheet(ask, detail), /Sharing stopped|sharing stopped/);
});

test("a share still being answered is returned to under its own app's name", async (t) => {
  // Intent: TALA-64, the sheet shows ChatGPT's own wait, and why it failed.
  const ask = sharing();
  const active = activeShare("ChatGPT", "two");
  let now = status({ active });
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askPreview", async () => share);
  ask.status = now;
  ask.screen = "apps";
  const asking = controller(ask, () => "[]");
  await asking.action("ask-waiting", {} as HTMLElement);
  assert.match(renderAskSheet(ask, detail), /Asking ChatGPT/);
  ask.app = "claude";
  ask.screen = "apps";
  await asking.open();
  assert.match(renderAskSheet(ask, detail), /Asking ChatGPT/);
  now = status({ unanswered: { app: "ChatGPT", kind: "signed_out" } });
  await asking.changed("library");
  assert.match(renderAskSheet(ask, detail), /You are not signed in to Codex/);
});

test("a failure seen from the app list is not blamed on hidden words, and Stop never opens older findings", async (t) => {
  // Intent: TALA-64, each failure says what happened.
  const ask = sharing();
  ask.app = "chatgpt";
  const old = { terms: [], question: "What did I miss?", id: "one", app: "ChatGPT", at_unix_ms: 1, scope: "locked" as const, passages: 1, hidden: 0, text: TEXT, read: true };
  const record = { earlier: [], draft: null,
    keep_on_pc: false,
    shares: [old],
    answer: { question: "What did I miss?", app: "ChatGPT", at_unix_ms: 2, findings: [], hidden: [], share_id: "one" },
    found: [],
  };
  const active = activeShare("ChatGPT", "two");
  let now = status({ record, active });
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askStop", async () => status({ record }));
  t.mock.method(api, "askPreview", async () => share);
  const asking = controller(ask, () => "[]");
  ask.screen = "apps";
  await asking.changed("library");
  now = status({ record, unanswered: { app: "ChatGPT", kind: "offline" } });
  await asking.changed("library");
  assert.doesNotMatch(renderAskSheet(ask, detail), /You hid more words/);

  now = status({ record, active });
  ask.screen = "wait";
  await asking.changed("library");
  await asking.action("ask-stop", {} as HTMLElement);
  assert.equal(ask.screen, "apps");
});

test("a lecture stays a lecture, with its permission, until a company's program has answered", async (t) => {
  // Intent: TALA-64, failures keep the student's choices.
  const ask = sharing();
  ask.app = "chatgpt";
  ask.kind = "lecture";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("chatgpt");
  await tick(ask, "consent", true);
  const active = activeShare("ChatGPT", "one");
  let now = status({ active });
  t.mock.method(api, "askStart", async () => {});
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStatus", async () => now);
  const asking = controller(ask, () => "[]");
  await asking.action("ask-go", {} as HTMLElement);
  now = status({ unanswered: { app: "ChatGPT", kind: "offline" } });
  await asking.changed("library");
  assert.equal(ask.kind, "lecture");
  assert.equal(button(ask), "");

  now = status({ active });
  await asking.action("ask-go", {} as HTMLElement);
  const answer = { question: "What did I miss?", app: "ChatGPT", at_unix_ms: 2, findings: [], hidden: [], share_id: "one" };
  now = status({ record: { earlier: [], draft: null, keep_on_pc: false, shares: [], answer, found: [] } });
  await asking.changed("library");
  assert.equal(ask.screen, "findings");
  assert.equal(ask.kind, "interview");
});

test("Claude is set up like the other apps, and asked once its sign-in is made", async (t) => {
  // Intent: TALA-113, Claude answers inside Talaris through Claude Code, set up
  // with the same two rows as the others.
  const ask = sharing();
  ask.status = status({ installed: ["claude"] });
  t.mock.method(api, "askStatus", async () => status({ installed: ["claude"], set_up: ["claude"] }));
  t.mock.method(api, "askPreview", async () => share);
  await press(ask, "ask-claude");
  const setup = renderAskSheet(ask, detail);
  assert.match(setup, /Claude Code is on this PC/);
  assert.match(setup, /data-action="ask-sign-in"/);
  assert.match(setup, /may be API charges\. Claude is for people 18 and older\./);
  ask.status = await api.askStatus("library", null);
  await press(ask, "ask-claude");
  assert.equal(ask.screen, "share");
  assert.match(renderAskSheet(ask, detail), />Ask Claude<\/button>/);
});

test("a question saved for the Claude app can be discarded but not sent", () => {
  // Intent: TALA-113, a draft made for the old way of asking needs a fresh look.
  const ask = sharing();
  const draft = { app: "claude" as const, at_unix_ms: 1, text: TEXT, hidden: [], changed: false, outdated: true };
  ask.status = status({ draft });
  const html = renderAskSheet(ask, detail);
  assert.match(html, /saved for the Claude app, so it cannot be sent/);
  assert.match(html, /data-action="ask-discard-draft"/);
  assert.doesNotMatch(html, /data-action="ask-send-draft"/);
});

test("a Claude Code that Talaris will not send to says nothing left this PC", () => {
  // Intent: TALA-113, when safety cannot be shown, no text is sent and the
  // sheet says why.
  const ask = sharing();
  const cases = [
    ["managed", "Talaris cannot ask Claude on this PC"],
    ["outdated", "Claude Code is too old"],
    ["unverified", "This Claude Code is not signed by Anthropic"],
    ["too_long", "The text is too long for Claude"],
  ] as const;
  for (const [kind, says] of cases) {
    ask.problem = kind;
    const html = renderAskSheet(ask, detail);
    assert.ok(html.includes(says), kind);
    assert.match(html, /Nothing left this PC\./, kind);
  }
  ask.problem = null;
  ask.status = status({ sign_in: { app: "claude", failed: { kind: "outdated" } } });
  const html = renderAskSheet(ask, detail);
  assert.match(html, /Claude Code is too old/);
  assert.doesNotMatch(html, /The sign-in did not finish/);
});

test("Claude's wait screen leads back to the list of AI apps", () => {
  // Intent: TALA-62, the approved prototype's "Ask another AI app".
  const ask = sharing();
  ask.screen = "wait";
  assert.match(renderAskSheet(ask, detail), /data-action="ask-back">Ask another AI app/);
});

test("a word typed under Words to hide keeps the button off until it is entered", async (t) => {
  // Intent: TALA-62, the student hides words and they do not leave this PC.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStop", async () => status());
  const input = { dataset: { ask: "hide" }, value: "Liza" } as unknown as HTMLInputElement;
  controller(ask, () => "[]").typed(input);
  assert.equal(button(ask), " disabled");
  assert.match(renderAskSheet(ask, detail), /data-ask="hide" value="Liza"/);
  await controller(ask, () => "[]").hide(input);
  await settled();
  assert.deepEqual(ask.hidden, ["Liza"]);
  assert.equal(ask.hideDraft, "");
});

test("a status asked for earlier does not undo a later one", async (t) => {
  // Intent: TALA-63, the sheet shows what stands now.
  const ask = sharing();
  const answers: Array<(value: AskStatusDto) => void> = [];
  t.mock.method(api, "askStatus", () => new Promise((done) => answers.push(done)));
  const asking = controller(ask, () => "[]");
  const first = asking.changed("library");
  const second = asking.changed("library");
  answers[1](status({ online: false }));
  answers[0](status({ online: true }));
  await Promise.all([first, second]);
  assert.equal(ask.status?.online, false);
});

test("a pressed quote opens its passage only if it is still the one that was checked", async (t) => {
  // Intent: TALA-62, only a matching quote can be used.
  const ask = sharing();
  ask.screen = "findings";
  const quoted = { text: "It is quiet", kind: "exact" as const, first: 3, last: 5, turn: 0 };
  const answered = status({
    record: {
      earlier: [], draft: null,
      keep_on_pc: false,
      shares: [],
      answer: { question: "What did I miss?", share_id: "one", app: "Claude", at_unix_ms: 7, hidden: [], findings: [] },
      found: [],
    },
    findings: [{ finding: "Quiet.", quotes: [quoted] }],
  });
  ask.status = answered;
  t.mock.method(api, "askStatus", async () => answered);
  const opened: number[][] = [];
  const asking = controller(ask, () => "[]", {
    openPassage: (first, last) => opened.push([first, last]),
  });
  const quote = () =>
    asking.action("ask-quote", { dataset: { finding: "0", quote: "0" } } as unknown as HTMLElement);

  const pressed: unknown[] = [];
  let foundReply: typeof api.askFound = async (_job, shown) => {
    pressed.push(shown);
    return Promise.reject({ plain: "Those words changed. Read the results again." });
  };
  t.mock.method(api, "askFound", (...args: Parameters<typeof api.askFound>) => foundReply(...args));
  await quote();
  assert.deepEqual(pressed, [
    { finding: 0, quote: 0, answered_at_unix_ms: 7, text: "It is quiet", first: 3, last: 5 },
  ]);
  assert.deepEqual(opened, []);
  assert.match(renderAskSheet(ask, detail), /Those words changed\./);

  foundReply = async () => answered;
  await quote();
  assert.deepEqual(opened, [[3, 5]]);
});

test("a text counts as read only when its end is in view", () => {
  // Intent: TALA-62, a whole interview is read to its end before it is shared.
  const ask = sharing();
  ask.share = share;
  const box = (bottom: number) =>
    ({
      scrollTop: 100,
      clientHeight: 100,
      scrollHeight: 200,
      getBoundingClientRect: () => ({ bottom }),
      closest: () => ({ getBoundingClientRect: () => ({ top: 100, bottom: 500 }) }),
    }) as unknown as HTMLElement;
  const asking = controller(ask, () => "[]");
  asking.measure(box(600));
  assert.equal(ask.readToEnd, false, "below the sheet's fold");
  asking.measure(box(50));
  assert.equal(ask.readToEnd, false, "scrolled away above the sheet");
  asking.measure(box(400));
  assert.equal(ask.readToEnd, true);
});

test("a word hidden before the sheet has heard of the share still ends it", async (t) => {
  // Intent: TALA-62, hiding more ends sharing.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStart", async () => {});
  t.mock.method(api, "askStatus", () => new Promise<AskStatusDto>(() => {}));
  const stopped: string[] = [];
  t.mock.method(api, "askStop", async (job: string) => {
    stopped.push(job);
    return status();
  });
  const asking = controller(ask, () => "[]");
  const press = (action: string) => asking.action(action, { dataset: {} } as unknown as HTMLElement);
  void press("ask-go");
  await settled();
  await press("ask-other");
  await asking.hide({ value: "Liza" } as HTMLInputElement);
  assert.deepEqual(stopped, ["library"]);
  assert.match(renderAskSheet(ask, detail), /You hid more words, so sharing stopped\./);
});

test("findings saved while another interview was in view show on the way back", async (t) => {
  // Intent: TALA-63, a late reply stays with its own share.
  const ask = createAskState();
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStatus", async () =>
    status({
      active: activeShare("Claude", "one"),
      record: {
        earlier: [], draft: null,
        keep_on_pc: false,
        shares: [],
        answer: { question: "What did I miss?", app: "Claude", share_id: "one", at_unix_ms: 1, findings: [], hidden: [] },
        found: [],
      },
    }));
  await controller(ask, () => "[]").open();
  assert.equal(ask.screen, "findings");
});

test("a send that fails brings its warning into view", async (t) => {
  // Intent: TALA-63, a student sees why nothing was sent.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStart", async () => {
    throw "offline";
  });
  const seen: string[] = [];
  const asking = controller(ask, () => "[]", {
    showProblem: () => seen.push(renderAskSheet(ask, detail)),
  });
  await asking.action("ask-go", { dataset: {} } as unknown as HTMLElement);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /role="alert"[\s\S]*There is no internet/);
});

test("hiding a word after a copy never says sharing stopped", async (t) => {
  // Intent: TALA-63, the sheet says sharing stopped only when a share did.
  const ask = sharing();
  ask.app = "other";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("other");
  await tick(ask, "consent", true);
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStart", async () => {});
  const elsewhere = activeShare("Claude", "two", "market");
  t.mock.method(api, "askStatus", async () => status({ active: elsewhere }));
  t.mock.method(api, "askStop", async () => status({ active: elsewhere }));
  const asking = controller(ask, () => "[]");
  const press = (action: string) => asking.action(action, { dataset: {} } as unknown as HTMLElement);
  await press("ask-go");
  await press("ask-other");
  await asking.hide({ value: "Liza" } as HTMLInputElement);
  assert.doesNotMatch(renderAskSheet(ask, detail), /sharing stopped/);
});

test("a word hidden while the share is being sent does not end on the waiting screen", async (t) => {
  // Intent: TALA-62, hiding more ends sharing, and the sheet says so.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  t.mock.method(api, "askPreview", async () => share);
  let arrive = () => {};
  t.mock.method(api, "askStart", () => new Promise<void>((done) => (arrive = done)));
  t.mock.method(api, "askStop", async () => status());
  t.mock.method(api, "askStatus", async () => status());
  const asking = controller(ask, () => "[]");
  const going = asking.action("ask-go", { dataset: {} } as unknown as HTMLElement);
  const hiding = asking.hide({ value: "Liza" } as HTMLInputElement);
  arrive();
  await Promise.all([going, hiding]);
  assert.equal(ask.screen, "share");
  assert.match(renderAskSheet(ask, detail), /You hid more words, so sharing stopped\./);
});

test("only the quote pressed last opens, or says it cannot, however the checks come back", async (t) => {
  // Intent: TALA-62, the passage of the chosen quote opens.
  const ask = sharing();
  ask.screen = "findings";
  const quoted = (first: number) => ({ text: "q" + first, kind: "exact" as const, first, last: first, turn: 0 });
  const answered = status({
    record: {
      earlier: [], draft: null,
      keep_on_pc: false,
      shares: [],
      answer: { question: "What did I miss?", share_id: "one", app: "Claude", at_unix_ms: 7, hidden: [], findings: [] },
      found: [],
    },
    findings: [{ finding: "Quiet.", quotes: [quoted(1), quoted(2)] }],
  });
  ask.status = answered;
  t.mock.method(api, "askStatus", async () => answered);
  const opened: number[] = [];
  const asking = controller(ask, () => "[]", {
    openPassage: (first) => opened.push(first),
  });
  const checks: Array<{ pass: () => void; fail: () => void }> = [];
  t.mock.method(api, "askFound", () =>
    new Promise<AskStatusDto>((done, reject) =>
      checks.push({ pass: () => done(answered), fail: () => reject({ plain: "Those words changed." }) }),
    ));
  const quote = (index: number) =>
    asking.action("ask-quote", { dataset: { finding: "0", quote: String(index) } } as unknown as HTMLElement);

  let presses = [quote(0), quote(1)];
  checks[1].pass();
  checks[0].pass();
  await Promise.all(presses);
  assert.deepEqual(opened, [2]);

  presses = [quote(0), quote(1)];
  checks[3].pass();
  checks[2].fail();
  await Promise.all(presses);
  assert.deepEqual(opened, [2, 2]);
  assert.doesNotMatch(renderAskSheet(ask, detail), /Those words changed\./);

  presses = [quote(0), quote(1)];
  checks[5].fail();
  await presses[1];
  checks[4].fail();
  await presses[0];
  assert.match(renderAskSheet(ask, detail), /Those words changed\./);
});

test("a sheet drawn for one interview does nothing while another is shown", async (t) => {
  // Intent: TALA-62, only the interview the student is looking at is shared.
  const ask = sharing();
  forInterview(ask, "market");
  ask.screen = "share";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  const sent: string[] = [];
  t.mock.method(api, "askStart", async (job: string) => {
    sent.push(job);
  });
  await press(ask, "ask-go");
  assert.deepEqual(sent, []);
});

test("hiding a name in My words rebuilds the text on screen, though the interview did not change", async (t) => {
  // Intent: hiding a name in My words changes settings only, and the text on
  // screen must not stay as it was and then be sent.
  const ask = sharing();
  let words = "[]";
  let text = TEXT;
  t.mock.method(api, "askPreview", async () => ({ ...share, text }));
  const asking = controller(ask, () => words);
  asking.drawn();
  await settled();
  assert.equal(ask.share?.text, TEXT);
  ask.readToEnd = true;

  text = TEXT.replace("Ate Liza", "[name]");
  words = '[{"text":"Ate Liza","hidden":true}]';
  asking.drawn();
  await settled();
  assert.equal(ask.share?.text, text);
  assert.equal(ask.readToEnd, false);
});

test("a share ended by a newly hidden name leaves the waiting screen and says why", async (t) => {
  // Intent: the same for a share already on: Rust ends it, and the
  // student is told instead of waiting on an app that can read nothing.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const ask = sharing();
  ask.screen = "wait";
  let words = "[]";
  const active = activeShare("Claude", "one");
  ask.status = status({ active });
  t.mock.method(api, "askStatus", async () => status(words === "[]" ? { active } : {}));
  const asking = controller(ask, () => words);
  asking.drawn();
  await settled();
  assert.equal(ask.screen, "wait");

  words = '[{"text":"Ate Liza","hidden":true}]';
  asking.drawn();
  await settled();
  assert.equal(ask.screen, "apps");
  assert.match(renderAskSheet(ask, detail), /You hid more words, so sharing stopped\./);
});

test("only a quote that matches word for word can be used", () => {
  // Intent: TALA-62, every returned quote shows one of three results, and a
  // non-matching quote cannot be used.
  const ask = sharing();
  ask.screen = "findings";
  ask.status = status({
    findings: [
      {
        finding: "Home is loud.",
        quotes: [
          { text: "It is quiet", kind: "exact", first: 0, last: 2, turn: 0 },
          { text: "It is so quiet", kind: "differs", first: 0, turn: 0, said: "It is quiet," },
          { text: "I am scared", kind: "missing" },
        ],
      },
    ],
  });
  const html = renderAskSheet(ask, detail);
  assert.equal(html.match(/data-action="ask-quote"/g)?.length, 1);
  assert.match(html, /data-quote="0"/);
  assert.match(html, /Words differ\. They said “It is quiet,”/);
  assert.match(html, /Not in this interview\. You cannot quote it\./);
  assert.match(html, /1 of 3 quotes match word for word/);
});

test("an interview kept on this PC offers no AI app", () => {
  // Intent: TALA-62, Keep this interview on this PC removes every AI app for it.
  const ask = sharing();
  ask.screen = "apps";
  ask.status = status({ record: { earlier: [], draft: null, keep_on_pc: true, shares: [], answer: null, found: [] } });
  const html = renderAskSheet(ask, detail);
  for (const action of ["ask-claude", "ask-chatgpt", "ask-antigravity", "ask-other"]) {
    assert.match(html, new RegExp(`data-action="${action}"[^>]*disabled`));
  }
});

test("the missing passage link puts the passages on screen before it looks for a tick", async () => {
  // Intent: TALA-62, "pick a passage" leads to the tick even while Study cues has the page.
  const order: string[] = [];
  const before = globalThis.document;
  globalThis.document = {
    querySelector: () => {
      order.push("look");
      return null;
    },
  } as unknown as Document;
  try {
    const asking = controller(sharing(), () => "[]", {
      showTranscript: async () => {
        await settled();
        order.push("show");
      },
    });
    await asking.action("ask-fix-need", { dataset: { target: "ask-pick" } } as unknown as HTMLElement);
  } finally {
    globalThis.document = before;
  }
  assert.deepEqual(order, ["show", "look"]);
});

const PROGRAMS: Partial<AskStatusDto> = { set_up: ["chatgpt"], installed: ["chatgpt"] };
const found = [{ finding: "Home is loud.", quotes: [] }];

test("the sheet opens on what has not been looked at, then on the app asked last while it is ready", async (t) => {
  // Intent: TALA-81, "I want to make it seamless and async": the sheet returns
  // to what arrived, or to the question of the app last used.
  const looked: string[] = [];
  let statusOver: Partial<AskStatusDto> = {};
  t.mock.method(api, "askSeen", async (job: string) => {
    looked.push(job);
  });
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askStatus", async () => status(statusOver));
  const opened = async (over: Partial<AskStatusDto>, mark: AskMark | null = null) => {
    statusOver = over;
    const ask = createAskState();
    await controller(ask, () => "[]").open(mark);
    return { ask, html: renderAskSheet(ask, detail) };
  };

  const last = await opened({ ...PROGRAMS, last_app: "chatgpt" });
  assert.equal(last.ask.screen, "share");
  assert.match(last.html, />Ask ChatGPT</);
  assert.match(last.html, />Switch AI</);
  assert.equal((await opened({ last_app: "chatgpt" })).ask.screen, "apps", "Codex is gone from this PC");
  assert.deepEqual(looked, []);

  const ready = await opened({ last_app: "chatgpt", findings: found }, { app: "ChatGPT", state: "ready", count: 1 });
  assert.equal(ready.ask.screen, "findings");
  assert.deepEqual(looked, ["library"]);

  const failed = await opened(
    { ...PROGRAMS, unanswered: { app: "ChatGPT", kind: "limit", resets_unix_ms: null } },
    { app: "ChatGPT", state: "failed" },
  );
  assert.equal(failed.ask.screen, "share");
  assert.match(failed.html, /Your ChatGPT plan is used up for now/);
});

test("every answer stays as a row, and asking again keeps what the AI reads and the hidden words", async (t) => {
  // Intent: TALA-81, "store per-interview findings history" and "add Ask
  // another question keeping scope and redactions".
  const quote = { finding: "Home is loud.", quotes: [] };
  const first = { app: "ChatGPT", at_unix_ms: 1, share_id: "one", question: "Do my quotes hold up?", hidden: ["Ate Liza"], findings: [quote] };
  const second = { share_id: null, app: "Claude", at_unix_ms: 2, question: "What did I miss?", hidden: [], findings: [quote, quote] };
  const sent = { terms: [], question: "What did I miss?", id: "one", app: "ChatGPT", at_unix_ms: 1, scope: "locked" as const, passages: 1, hidden: 1, text: TEXT, read: true };
  const record = { draft: null, keep_on_pc: false, shares: [sent], answer: second, earlier: [first], found: [] };
  const asked: (number | null | undefined)[] = [];
  t.mock.method(api, "askStatus", async (_job: string, viewing?: number | null) => {
    asked.push(viewing);
    return status({ ...PROGRAMS, record, viewing: viewing ?? 2, findings: [quote] });
  });
  t.mock.method(api, "askPreview", async () => share);
  const ask = sharing();
  ask.screen = "apps";
  await controller(ask, () => "[]").open();
  const list = renderAskSheet(ask, detail);
  assert.ok(list.indexOf("2 findings") > 0 && list.indexOf("2 findings") < list.indexOf("1 finding<"), "newest first");
  assert.match(list, /From ChatGPT[\s\S]*Do my quotes hold up\?/);

  await press(ask, "ask-answer", { at: "1" });
  assert.equal(asked.at(-1), 1);
  assert.equal(ask.screen, "findings");
  assert.match(renderAskSheet(ask, detail), /From ChatGPT\. [\s\S]*Ask another question/);

  await press(ask, "ask-another");
  assert.deepEqual(
    [ask.screen, ask.app, ask.question, ask.own, ask.scope, ask.hidden],
    ["share", "chatgpt", "own", "", "locked", ["Ate Liza"]],
  );
});

test("without internet the question is saved, and only Send now sends it", async (t) => {
  // Intent: TALA-81, the captain's choice that a question asked offline is kept
  // and sent only when the student confirms it online.
  const ask = sharing();
  ask.app = "chatgpt";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("chatgpt");
  await tick(ask, "consent", true);
  const draft = { app: "chatgpt" as const, at_unix_ms: 3, text: TEXT, hidden: [], changed: false, outdated: false };
  let now = status({ ...PROGRAMS, draft, online: false });
  t.mock.method(api, "askStart", async () => {});
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askPreview", async () => share);
  const sends: string[] = [];
  t.mock.method(api, "askSendDraft", async (job: string) => {
    sends.push(job);
    const active = { app: "ChatGPT", record_id: "one", job_id: job, stage: "reading" as const };
    now = status({ ...PROGRAMS, active });
  });
  const asking = controller(ask, () => "[]");
  const send = () => renderAskSheet(ask, detail).match(/data-action="ask-send-draft"( disabled)?>/);

  await asking.action("ask-go", {} as HTMLElement);
  await settled();
  assert.equal(ask.screen, "share");
  assert.match(renderAskSheet(ask, detail), /Saved, not sent/);
  assert.equal(send()?.[1], " disabled");

  now = status({ ...PROGRAMS, draft });
  await asking.resumed();
  assert.ok(send(), "the saved question can be sent");
  assert.equal(send()?.[1], undefined);
  assert.deepEqual(sends, [], "coming back online sends nothing");

  ask.hidden = ["Ate Liza"];
  assert.equal(send(), null);
  assert.match(renderAskSheet(ask, detail), /The words changed since you saved it/);
  ask.hidden = [];

  ask.hideDraft = "Liza";
  assert.equal(send()?.[1], " disabled", "a name not yet entered holds the saved text too");
  ask.hideDraft = "";

  await asking.action("ask-send-draft", {} as HTMLElement);
  assert.deepEqual(sends, ["library"]);
  assert.equal(ask.screen, "wait");
});

test("Sign in waits for the company's own sign-in and sends nothing by itself", async (t) => {
  // Intent: TALA-81, "Add one-click Sign in via each company's CLI".
  const ask = sharing();
  ask.app = "chatgpt";
  ask.screen = "setup";
  let now = status({ installed: ["chatgpt"] });
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askPreview", async () => share);
  const signIns: string[] = [];
  t.mock.method(api, "askSignIn", async (_job: string, app: "claude" | "chatgpt" | "antigravity") => {
    signIns.push(app);
    now = status({ installed: ["chatgpt"], sign_in: { app, failed: null } });
  });
  let sends = 0;
  t.mock.method(api, "askStart", async () => {
    sends += 1;
  });
  const asking = controller(ask, () => "[]");
  await asking.action("ask-recheck", {} as HTMLElement);
  assert.doesNotMatch(renderAskSheet(ask, detail), /Signed in there/);

  await asking.action("ask-sign-in", {} as HTMLElement);
  assert.deepEqual(signIns, ["chatgpt"]);
  assert.match(renderAskSheet(ask, detail), /Waiting for you to sign in[\s\S]*ask-cancel-sign-in/);
  assert.doesNotMatch(renderAskSheet(ask, detail), /ask-use/);

  now = status(PROGRAMS);
  await asking.changed("library");
  assert.equal(ask.screen, "share");
  assert.equal(sends, 0);
  ask.screen = "setup";
  assert.match(renderAskSheet(ask, detail), /Signed in there/);

  now = status({ ...PROGRAMS, sign_in: { app: "chatgpt", failed: { kind: "signed_out" } } });
  await asking.changed("library");
  assert.match(renderAskSheet(ask, detail), /The sign-in did not finish/);
  ask.screen = "share";
  assert.match(
    renderAskSheet(ask, detail),
    /The sign-in did not finish[\s\S]*?data-action="ask-sign-in"[\s\S]*?Exactly what leaves this PC/,
  );
  ask.screen = "findings";
  assert.doesNotMatch(renderAskSheet(ask, detail), /The sign-in did not finish/);
});

test("a sign-in that ends while another interview's news is in view is still known to have worked", async (t) => {
  // Intent: TALA-81, sign-in is one click and nothing else is asked of the
  // student, whatever they look at while it goes on.
  const ask = sharing();
  ask.app = "chatgpt";
  ask.screen = "setup";
  let now = status({ installed: ["chatgpt"] });
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askPreview", async () => share);
  t.mock.method(api, "askSignIn", async (_job: string, app: "claude" | "chatgpt" | "antigravity") => {
    now = status({ installed: ["chatgpt"], sign_in: { app, failed: null } });
  });
  const asking = controller(ask, () => "[]");
  await asking.action("ask-sign-in", {} as HTMLElement);

  now = status(PROGRAMS);
  await asking.changed("the interview it was started from");
  assert.equal(ask.screen, "share");
  ask.screen = "setup";
  assert.match(renderAskSheet(ask, detail), /Signed in there/);
});

test("a sign-in given up is not taken for one that worked", async (t) => {
  // Intent: TALA-81, "Signed in there" only after a sign-in that succeeded.
  const ask = sharing();
  ask.app = "chatgpt";
  ask.screen = "setup";
  let now = status(PROGRAMS);
  t.mock.method(api, "askStatus", async () => now);
  t.mock.method(api, "askSignIn", async (_job: string, app: "claude" | "chatgpt" | "antigravity") => {
    now = status({ ...PROGRAMS, sign_in: { app, failed: null } });
  });
  t.mock.method(api, "askCancelSignIn", async () => status(PROGRAMS));
  const asking = controller(ask, () => "[]");
  await asking.action("ask-sign-in", {} as HTMLElement);
  await asking.action("ask-cancel-sign-in", {} as HTMLElement);
  assert.equal(ask.screen, "setup");
  assert.doesNotMatch(renderAskSheet(ask, detail), /Signed in there/);
});

test("the wait ticks each step only once the answer has come that far", () => {
  // Intent: TALA-81, "Stream live stage updates" without showing unverified words.
  const ask = sharing();
  ask.app = "chatgpt";
  ask.screen = "wait";
  const sent = { terms: [], question: "What did I miss?", id: "one", app: "ChatGPT", at_unix_ms: 1, scope: "locked" as const, passages: 2, hidden: 0, text: TEXT, read: false };
  const ticked = (stage: AskStage) => {
    ask.status = status({
      record: { earlier: [], draft: null, keep_on_pc: false, shares: [sent], answer: null, found: [] },
      active: { app: "ChatGPT", record_id: "one", job_id: "library", stage },
    });
    return renderAskSheet(ask, detail).match(/class="is-done"/g)?.length ?? 0;
  };
  assert.deepEqual([ticked("reading"), ticked("writing"), ticked("checking")], [0, 2, 3]);
});

test("a fourth question at once is refused with the choices kept", async (t) => {
  // Intent: TALA-81, "capped at 3 concurrent in-app runs".
  const ask = sharing();
  ask.app = "chatgpt";
  ask.share = share;
  ask.readToEnd = true;
  ask.hidden = ["Ate Liza"];
  ask.trainingOff.add("chatgpt");
  await tick(ask, "consent", true);
  t.mock.method(api, "askStart", async () => Promise.reject("busy"));
  t.mock.method(api, "askPreview", async () => share);
  await press(ask, "ask-go");
  await settled();
  assert.match(renderAskSheet(ask, detail), /Three interviews are already waiting/);
  assert.deepEqual([ask.screen, ask.hidden], ["share", ["Ate Liza"]]);
});

test("reporting an answer warns that it is public before anything opens, and names only the AI", async (t) => {
  // Intent: TALA-121, a report of an AI answer is a public GitHub issue the
  // person is warned about and sends themselves, with no interview text or names
  // filled in (Store policy 11.16).
  const opened = t.mock.method(api, "askReport", async () => {});
  const ask = sharing();
  ask.screen = "findings";
  const answer = { hidden: [], share_id: null, question: "What did I miss?", app: "ChatGPT", at_unix_ms: 1, findings: [] };
  ask.status = status({ record: { earlier: [], draft: null, keep_on_pc: false, shares: [], answer, found: [] }, viewing: 1 });

  await press(ask, "ask-report");
  assert.match(renderAskSheet(ask, detail), /Your report will be public/);
  await press(ask, "ask-report-cancel");
  assert.doesNotMatch(renderAskSheet(ask, detail), /Your report will be public/);
  assert.equal(opened.mock.callCount(), 0);

  await press(ask, "ask-report");
  await press(ask, "ask-report-open");
  assert.deepEqual(opened.mock.calls.map((call) => call.arguments), [["chatgpt"]]);
  assert.doesNotMatch(renderAskSheet(ask, detail), /Your report will be public/);
});

test("hiding a word asks for a stop even when the sheet knows of no share", async (t) => {
  // Intent: approved comment hygiene plan, hidden words do not leave this PC, so a
  // share this window has not heard of is stopped too.
  const ask = sharing();
  t.mock.method(api, "askPreview", async () => share);
  const stopped: string[] = [];
  t.mock.method(api, "askStop", async (job: string) => {
    stopped.push(job);
    return status();
  });
  await controller(ask, () => "[]").hide({ value: "Ate Liza" } as HTMLInputElement);
  assert.deepEqual(stopped, ["library"]);
});
