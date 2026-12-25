import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../src/api.ts";
import { askController } from "../src/ask-ai-control.ts";
import { askNeeds, chooseQuestion, createAskState, forInterview, renderAskSheet } from "../src/ask-ai.ts";
import type { AskState } from "../src/ask-ai.ts";
import type { AskShareDto, AskStatusDto, JobDetailDto } from "../src/types.ts";

// The made-up library interview of the approved prototype.
const TEXT = "Question: What did I miss?\n\nP02 0:04  It is quiet, and Ate Liza lets me use her wifi.";
const share: AskShareDto = { text: TEXT, question: "What did I miss?", passages: 1, hidden: 0 };
const detail = { job_id: "library", turns: [], words: [], highlights: [] } as unknown as JobDetailDto;

function status(over: Partial<AskStatusDto> = {}): AskStatusDto {
  return {
    record: { keep_on_pc: false, shares: [], answer: null, found: [] },
    findings: [],
    active: null,
    reader_added: true,
    ...over,
  };
}

function controller(ask: AskState, words: () => string) {
  return askController({
    ask,
    detail: () => detail,
    myWords: words,
    render: () => {},
    focusStep: () => {},
    showProblem: () => {},
    toast: () => {},
    openPassage: () => {},
    showTranscript: () => {},
  });
}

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

test("a lecture needs its own permission tick, which keeping it on this PC takes back", async () => {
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

  api.askKeep = async () => status();
  await tick(ask, "keep", true);
  assert.equal(button(ask), " disabled");
  await press(ask, "ask-kind", { kind: "interview" });
  assert.equal(button(ask), " disabled");
});

test("the button is off while the text is being built again", async () => {
  // Intent: TALA-62, the button stays off until the text matches.
  const ask = sharing();
  api.askPreview = async () => share;
  const asking = controller(ask, () => "[]");
  await asking.preview();
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  assert.equal(button(ask), "");

  api.askPreview = () => new Promise<AskShareDto>(() => {});
  void asking.preview();
  assert.equal(button(ask), " disabled");
});

test("hiding one more word stops a share that is already on", async () => {
  // Intent: TALA-62, the student hides words and they do not leave this PC;
  // a share made before the word was hidden still holds it.
  const ask = sharing();
  const active = { app: "Claude", record_id: "one", ends_unix_ms: 1, job_id: "library" };
  ask.status = status({ active });
  api.askPreview = async () => share;
  const stopped: string[] = [];
  api.askStop = async (job) => {
    stopped.push(job);
    return status();
  };
  const input = { value: " Ate Liza " } as HTMLInputElement;
  await controller(ask, () => "[]").hide(input);
  assert.deepEqual(stopped, ["library"]);
  assert.deepEqual(ask.hidden, ["Ate Liza"]);
});

test("a missing Claude or no internet says so, keeps every choice and sends on the next press", async () => {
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
  api.askPreview = async () => share;
  api.askStatus = async () => status();
  const sent: unknown[] = [];
  const reopened: string[] = [];
  api.askReopen = async (job) => {
    reopened.push(job);
  };
  for (const [failure, says] of [["no_app", "Claude is not on this PC"], ["offline", "There is no internet"]]) {
    api.askStart = async () => Promise.reject(failure);
    await press(ask, "ask-go");
    await settled();
    assert.ok(renderAskSheet(ask, detail).includes(says), failure);
    assert.deepEqual(ask.hidden, ["Ate Liza"]);
    assert.equal(ask.question, "test");
    assert.equal(button(ask), "");
  }
  api.askStart = async (_job, app, request) => {
    sent.push({ app, question: request.question, scope: request.scope, hidden: request.hidden });
  };
  await press(ask, "ask-go");
  assert.deepEqual(sent, [{ app: "claude", question: "test", scope, hidden: ["Ate Liza"] }]);
  assert.equal(ask.screen, "wait");
  await press(ask, "ask-reopen");
  assert.deepEqual(reopened, ["library"]);
  assert.equal(sent.length, 1, "opening Claude again shares nothing more");
});

test("Antigravity is offered the locked quotes only, and leaving it restores the question's own choice", async () => {
  // Intent: TALA-62, the captain's choice that Antigravity reads only quotes
  // already locked for the chapter.
  const ask = sharing();
  ask.status = status({ set_up: ["antigravity"], installed: ["antigravity"] });
  api.askPreview = async () => share;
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

test("an answer asked for inside Talaris opens the findings, or says why there is none and keeps the choices", async () => {
  // Intent: TALA-64, program missing, not signed in, plan used up and no
  // internet each say what happened and keep the student's choices.
  const ask = sharing();
  chooseQuestion(ask, "test");
  ask.app = "chatgpt";
  ask.hidden = ["Ate Liza"];
  const active = { app: "ChatGPT", record_id: "one", ends_unix_ms: Date.now() + 60_000, job_id: "library" };
  let now = status({ active });
  api.askStatus = async () => now;
  api.askPreview = async () => share;
  const asking = controller(ask, () => "[]");
  const cases = [
    ["no_app", "Codex is not on this PC"],
    ["signed_out", "You are not signed in to Codex"],
    ["limit", "Your ChatGPT plan is used up for now"],
    ["offline", "There is no internet"],
  ] as const;
  for (const [kind, says] of cases) {
    now = status({ active });
    ask.screen = "wait";
    await asking.changed("library");
    now = status({ unanswered: { app: "ChatGPT", kind } });
    await asking.changed("library");
    assert.equal(ask.screen, "share", kind);
    assert.ok(renderAskSheet(ask, detail).includes(says), kind);
    assert.deepEqual([ask.question, ask.scope, ask.hidden], ["test", "locked", ["Ate Liza"]], kind);
  }

  ask.screen = "wait";
  now = status({ active });
  await asking.changed("library");
  const sent = { id: "one", app: "ChatGPT", at_unix_ms: 1, scope: "locked" as const, passages: 1, hidden: 0, text: TEXT, read: true };
  const answer = { app: "ChatGPT", at_unix_ms: 2, findings: [], hidden: [], share_id: "one" };
  now = status({ record: { keep_on_pc: false, shares: [sent], answer, found: [] } });
  await asking.changed("library");
  assert.equal(ask.screen, "findings");
  assert.doesNotMatch(renderAskSheet(ask, detail), /Sharing stopped|sharing stopped/);
});

test("a share still being answered is returned to under its own app's name", async () => {
  // Intent: TALA-64, the sheet shows ChatGPT's own wait, and why it failed.
  const ask = sharing();
  const active = { app: "ChatGPT", record_id: "two", ends_unix_ms: Date.now() + 60_000, job_id: "library" };
  let now = status({ active });
  api.askStatus = async () => now;
  api.askPreview = async () => share;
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

test("a failure seen from the app list is not blamed on hidden words, and Stop never opens older findings", async () => {
  // Intent: TALA-64, each failure says what happened.
  const ask = sharing();
  ask.app = "chatgpt";
  const old = { id: "one", app: "ChatGPT", at_unix_ms: 1, scope: "locked" as const, passages: 1, hidden: 0, text: TEXT, read: true };
  const record = {
    keep_on_pc: false,
    shares: [old],
    answer: { app: "ChatGPT", at_unix_ms: 2, findings: [], hidden: [], share_id: "one" },
    found: [],
  };
  const active = { app: "ChatGPT", record_id: "two", ends_unix_ms: Date.now() + 60_000, job_id: "library" };
  let now = status({ record, active });
  api.askStatus = async () => now;
  api.askStop = async () => status({ record });
  api.askPreview = async () => share;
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

test("a lecture stays a lecture, with its permission, until a company's program has answered", async () => {
  // Intent: TALA-64, failures keep the student's choices.
  const ask = sharing();
  ask.app = "chatgpt";
  ask.kind = "lecture";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("chatgpt");
  await tick(ask, "consent", true);
  const active = { app: "ChatGPT", record_id: "one", ends_unix_ms: Date.now() + 60_000, job_id: "library" };
  let now = status({ active });
  api.askStart = async () => {};
  api.askPreview = async () => share;
  api.askStatus = async () => now;
  const asking = controller(ask, () => "[]");
  await asking.action("ask-go", {} as HTMLElement);
  now = status({ unanswered: { app: "ChatGPT", kind: "offline" } });
  await asking.changed("library");
  assert.equal(ask.kind, "lecture");
  assert.equal(button(ask), "");

  now = status({ active });
  await asking.action("ask-go", {} as HTMLElement);
  const answer = { app: "ChatGPT", at_unix_ms: 2, findings: [], hidden: [], share_id: "one" };
  now = status({ record: { keep_on_pc: false, shares: [], answer, found: [] } });
  await asking.changed("library");
  assert.equal(ask.screen, "findings");
  assert.equal(ask.kind, "interview");
});

test("Claude's wait screen leads back to the list of AI apps", () => {
  // Intent: TALA-62, the approved prototype's "Ask another AI app".
  const ask = sharing();
  ask.screen = "wait";
  assert.match(renderAskSheet(ask, detail), /data-action="ask-back">Ask another AI app/);
});

test("a word typed under Words to hide keeps the button off until it is entered", async () => {
  // Intent: TALA-62, the student hides words and they do not leave this PC.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  api.askPreview = async () => share;
  api.askStop = async () => status();
  const input = { dataset: { ask: "hide" }, value: "Liza" } as unknown as HTMLInputElement;
  controller(ask, () => "[]").typed(input);
  assert.equal(button(ask), " disabled");
  assert.match(renderAskSheet(ask, detail), /data-ask="hide" value="Liza"/);
  await controller(ask, () => "[]").hide(input);
  await settled();
  assert.deepEqual(ask.hidden, ["Liza"]);
  assert.equal(ask.hideDraft, "");
});

test("a status asked for earlier does not undo a later one", async () => {
  // Intent: TALA-63, the sheet shows what stands now.
  const ask = sharing();
  const answers: Array<(value: AskStatusDto) => void> = [];
  api.askStatus = () => new Promise((done) => answers.push(done));
  const asking = controller(ask, () => "[]");
  const first = asking.changed("library");
  const second = asking.changed("library");
  answers[1](status({ reader_added: false }));
  answers[0](status({ reader_added: true }));
  await Promise.all([first, second]);
  assert.equal(ask.status?.reader_added, false);
});

test("a share that reaches its time limit leaves the waiting screen and says so", async (t) => {
  // Intent: TALA-62, the time limit ends access, and the sheet says it has.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const ask = sharing();
  ask.screen = "wait";
  const active = { app: "Claude", record_id: "one", ends_unix_ms: 5_000, job_id: "library" };
  let now = status({ active });
  api.askStatus = async () => now;
  await controller(ask, () => "[]").changed("library");
  now = status();
  t.mock.timers.tick(4_000);
  await settled();
  assert.equal(ask.screen, "apps");
  assert.match(renderAskSheet(ask, detail), /Sharing stopped after 24 hours\./);
});

test("a pressed quote opens its passage only if it is still the one that was checked", async () => {
  // Intent: TALA-62, only a matching quote can be used.
  const ask = sharing();
  ask.screen = "findings";
  const quoted = { text: "It is quiet", kind: "exact" as const, first: 3, last: 5, turn: 0 };
  const answered = status({
    record: {
      keep_on_pc: false,
      shares: [],
      answer: { share_id: "one", app: "Claude", at_unix_ms: 7, hidden: [], findings: [] },
      found: [],
    } as unknown as AskStatusDto["record"],
    findings: [{ finding: "Quiet.", quotes: [quoted] }],
  });
  ask.status = answered;
  api.askStatus = async () => answered;
  const opened: number[][] = [];
  const asking = askController({
    ask,
    detail: () => detail,
    myWords: () => "[]",
    render: () => {},
    focusStep: () => {},
    showProblem: () => {},
    toast: () => {},
    openPassage: (first, last) => opened.push([first, last]),
    showTranscript: () => {},
  });
  const quote = () =>
    asking.action("ask-quote", { dataset: { finding: "0", quote: "0" } } as unknown as HTMLElement);

  const pressed: unknown[] = [];
  api.askFound = async (_job, shown) => {
    pressed.push(shown);
    return Promise.reject("Those words changed. Read the results again.");
  };
  await quote();
  assert.deepEqual(pressed, [
    { finding: 0, quote: 0, answered_at_unix_ms: 7, text: "It is quiet", first: 3, last: 5 },
  ]);
  assert.deepEqual(opened, []);
  assert.match(renderAskSheet(ask, detail), /Those words changed\./);

  api.askFound = async () => answered;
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

test("a word hidden before the sheet has heard of the share still ends it", async () => {
  // Intent: TALA-62, hiding more ends sharing.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  api.askPreview = async () => share;
  api.askStart = async () => {};
  api.askStatus = () => new Promise<AskStatusDto>(() => {});
  const stopped: string[] = [];
  api.askStop = async (job) => {
    stopped.push(job);
    return status();
  };
  const asking = controller(ask, () => "[]");
  const press = (action: string) => asking.action(action, { dataset: {} } as unknown as HTMLElement);
  void press("ask-go");
  await settled();
  await press("ask-other");
  await asking.hide({ value: "Liza" } as HTMLInputElement);
  assert.deepEqual(stopped, ["library"]);
  assert.match(renderAskSheet(ask, detail), /You hid more words, so sharing stopped\./);
});

test("findings saved while another interview was in view show on the way back", async () => {
  // Intent: TALA-63, a late reply stays with its own share.
  const ask = createAskState();
  api.askPreview = async () => share;
  api.askStatus = async () =>
    status({
      active: { app: "Claude", record_id: "one", ends_unix_ms: 1, job_id: "library" },
      record: {
        keep_on_pc: false,
        shares: [],
        answer: { app: "Claude", share_id: "one", at_unix_ms: 1, findings: [], hidden: [] },
        found: [],
      },
    });
  await controller(ask, () => "[]").open();
  assert.equal(ask.screen, "findings");
});

test("a send that fails brings its warning into view", async () => {
  // Intent: TALA-63, a student sees why nothing was sent.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  api.askPreview = async () => share;
  api.askStart = async () => {
    throw "offline";
  };
  const seen: string[] = [];
  const asking = askController({
    ask,
    detail: () => detail,
    myWords: () => "[]",
    render: () => {},
    focusStep: () => {},
    showProblem: () => seen.push(renderAskSheet(ask, detail)),
    toast: () => {},
    openPassage: () => {},
    showTranscript: () => {},
  });
  await asking.action("ask-go", { dataset: {} } as unknown as HTMLElement);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /role="alert"[\s\S]*There is no internet/);
});

test("hiding a word after a copy never says sharing stopped", async () => {
  // Intent: TALA-63, the sheet says sharing stopped only when a share did.
  const ask = sharing();
  ask.app = "other";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("other");
  await tick(ask, "consent", true);
  api.askPreview = async () => share;
  api.askStart = async () => {};
  // Another interview's share with Claude stays on beside the copy.
  const elsewhere = { app: "Claude", record_id: "two", ends_unix_ms: 1, job_id: "market" };
  api.askStatus = async () => status({ active: elsewhere });
  api.askStop = async () => status({ active: elsewhere });
  const asking = controller(ask, () => "[]");
  const press = (action: string) => asking.action(action, { dataset: {} } as unknown as HTMLElement);
  await press("ask-go");
  await press("ask-other");
  await asking.hide({ value: "Liza" } as HTMLInputElement);
  assert.doesNotMatch(renderAskSheet(ask, detail), /sharing stopped/);
});

test("a word hidden while the share is being sent does not end on the waiting screen", async () => {
  // Intent: TALA-62, hiding more ends sharing, and the sheet says so.
  const ask = sharing();
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  api.askPreview = async () => share;
  let arrive = () => {};
  api.askStart = () => new Promise<void>((done) => (arrive = done));
  api.askStop = async () => status();
  api.askStatus = async () => status();
  const asking = controller(ask, () => "[]");
  const going = asking.action("ask-go", { dataset: {} } as unknown as HTMLElement);
  const hiding = asking.hide({ value: "Liza" } as HTMLInputElement);
  arrive();
  await Promise.all([going, hiding]);
  assert.equal(ask.screen, "share");
  assert.match(renderAskSheet(ask, detail), /You hid more words, so sharing stopped\./);
});

test("only the quote pressed last opens, or says it cannot, however the checks come back", async () => {
  // Intent: TALA-62, the passage of the chosen quote opens.
  const ask = sharing();
  ask.screen = "findings";
  const quoted = (first: number) => ({ text: "q" + first, kind: "exact" as const, first, last: first, turn: 0 });
  const answered = status({
    record: {
      keep_on_pc: false,
      shares: [],
      answer: { share_id: "one", app: "Claude", at_unix_ms: 7, hidden: [], findings: [] },
      found: [],
    } as unknown as AskStatusDto["record"],
    findings: [{ finding: "Quiet.", quotes: [quoted(1), quoted(2)] }],
  });
  ask.status = answered;
  api.askStatus = async () => answered;
  const opened: number[] = [];
  const asking = askController({
    ask,
    detail: () => detail,
    myWords: () => "[]",
    render: () => {},
    focusStep: () => {},
    showProblem: () => {},
    toast: () => {},
    openPassage: (first) => opened.push(first),
    showTranscript: () => {},
  });
  const checks: Array<{ pass: () => void; fail: () => void }> = [];
  api.askFound = () =>
    new Promise<AskStatusDto>((done, reject) =>
      checks.push({ pass: () => done(answered), fail: () => reject("Those words changed.") }),
    );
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

  // The later press has said it cannot; an older failure must not wipe that.
  presses = [quote(0), quote(1)];
  checks[5].fail();
  await presses[1];
  checks[4].fail();
  await presses[0];
  assert.match(renderAskSheet(ask, detail), /Those words changed\./);
});

test("a sheet drawn for one interview does nothing while another is shown", async () => {
  // Intent: TALA-62, only the interview the student is looking at is shared.
  const ask = sharing();
  forInterview(ask, "market");
  ask.screen = "share";
  ask.share = share;
  ask.readToEnd = true;
  ask.trainingOff.add("claude");
  await tick(ask, "consent", true);
  const sent: string[] = [];
  api.askStart = async (job) => {
    sent.push(job);
    return status();
  };
  await press(ask, "ask-go");
  assert.deepEqual(sent, []);
});

test("hiding a name in My words rebuilds the text on screen, though the interview did not change", async () => {
  // Intent: hiding a name in My words changes settings only, and the text on
  // screen must not stay as it was and then be sent.
  const ask = sharing();
  let words = "[]";
  let text = TEXT;
  api.askPreview = async () => ({ ...share, text });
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
  // The share still has time left, which is what tells hiding from expiry.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const ask = sharing();
  ask.screen = "wait";
  let words = "[]";
  const active = { app: "Claude", record_id: "one", ends_unix_ms: 5_000, job_id: "library" };
  ask.status = status({ active });
  api.askStatus = async () => status(words === "[]" ? { active } : {});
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
  ask.status = status({ record: { keep_on_pc: true, shares: [], answer: null, found: [] } });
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
    const asking = askController({
      ask: sharing(),
      detail: () => detail,
      myWords: () => "[]",
      render: () => {},
      focusStep: () => {},
      showProblem: () => {},
      toast: () => {},
      openPassage: () => {},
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
