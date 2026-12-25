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
    toast: () => {},
    openPassage: () => {},
  });
}

const settled = () => new Promise((done) => setImmediate(done));

function sharing(): AskState {
  const ask = createAskState();
  forInterview(ask, "library");
  ask.screen = "share";
  return ask;
}

/** The send button as the sheet draws it. */
const button = (ask: AskState) => renderAskSheet(ask, detail).match(/data-action="ask-go"( disabled)?>/)![1] ?? "";

test("the button stays off until the text is there, read to its end and both ticks are given", () => {
  // Intent: TALA-62, the button stays off until the text matches, the written
  // yes and the training tick are given, and a whole interview is read.
  const ask = sharing();
  chooseQuestion(ask, "missed");
  assert.equal(button(ask), " disabled");
  ask.share = share;
  assert.equal(askNeeds(ask)?.words, "Read the text to its end");
  ask.readToEnd = true;
  assert.equal(askNeeds(ask)?.words, "Tick what this person agreed to");
  ask.consented.add("library");
  assert.equal(askNeeds(ask)?.words, "Tick the training setting");
  assert.equal(button(ask), " disabled");
  ask.trainingOff.add("claude");
  assert.equal(button(ask), "");
  ask.app = "other";
  assert.equal(button(ask), " disabled");
});

test("hiding a name in My words rebuilds the text on screen, though the interview did not change", async () => {
  // Intent: the TALA-46 review's fault, not to be carried into Ask AI: a
  // settings-only lock change must never leave the old text to be sent.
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

test("a share ended by a newly hidden name leaves the waiting screen and says why", async () => {
  // Intent: the same fault for a share already on: Rust ends it, and the
  // student is told instead of waiting on an app that can read nothing.
  const ask = sharing();
  ask.screen = "wait";
  let words = "[]";
  const active = { app: "Claude", record_id: "one", ends_unix_ms: 1, job_id: "library" };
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
  for (const action of ["ask-claude", "ask-other"]) {
    assert.match(html, new RegExp(`data-action="${action}"[^>]*disabled`));
  }
});
