import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../src/api.ts";
import { askController } from "../src/ask-ai-control.ts";
import {
  askNeeds,
  chooseQuestion,
  createAskState,
  forInterview,
  renderAskSheet,
} from "../src/ask-ai.ts";
import type { AskState } from "../src/ask-ai.ts";
import type {
  AskShareDto,
  AskStatusDto,
  JobDetailDto,
} from "../src/types.ts";

function makeDetail(jobId: string): JobDetailDto {
  return {
    job_id: jobId,
    interview_id: jobId,
    display_name: null,
    duration_ms: 10_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [],
    speakers: ["1"],
    participant_codes: { "1": "P01" },
    turns: [],
    words: [],
    highlights: [],
    key_moments: [],
    queue: [],
    checks: [],
    heard: [],
    fixes: [],
    last_word: null,
    resume_word: null,
    has_locked_labelled_quote: false,
    word_matches: [],
    applied_word_matches: [],
    speakers_guessed: false,
    speaker_samples: {},
    last_export_format: null,
    second_listen: null,
  };
}

function makeStatus(over: Partial<AskStatusDto> = {}): AskStatusDto {
  return {
    record: { keep_on_pc: false, shares: [], answer: null, found: [] },
    findings: [],
    active: null,
    viewing: null,
    set_up: ["claude"],
    installed: ["claude"],
    unanswered: null,
    draft: null,
    sign_in: null,
    last_app: "claude",
    online: true,
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withSavedApi<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    askPreview: api.askPreview,
    askStatus: api.askStatus,
    askStop: api.askStop,
    askStart: api.askStart,
    askSendDraft: api.askSendDraft,
    askSeen: api.askSeen,
  };
  return fn().finally(() => {
    api.askPreview = saved.askPreview;
    api.askStatus = saved.askStatus;
    api.askStop = saved.askStop;
    api.askStart = saved.askStart;
    api.askSendDraft = saved.askSendDraft;
    api.askSeen = saved.askSeen;
  });
}

function makeController(
  ask: AskState,
  currentDetail: () => JobDetailDto,
) {
  return askController({
    ask,
    detail: currentDetail,
    myWords: () => "[]",
    render: () => {},
    focusStep: () => {},
    showProblem: () => {},
    toast: () => {},
    openPassage: () => {},
    showTranscript: () => {},
    showing: () => true,
  });
}

const sendButton = (ask: AskState, detail: JobDetailDto) =>
  renderAskSheet(ask, detail).match(/data-action="ask-go"( disabled)?>/)?.[1] ?? "";

const settle = () => new Promise<void>((done) => setImmediate(done));

test("switching interviews during hide keeps hidden words and stop calls bound to their own interview", async () => {
  await withSavedApi(async () => {
    let activeDetail = makeDetail("interview-a");
    const ask = createAskState();
    forInterview(ask, activeDetail.job_id);
    ask.screen = "share";
    ask.status = makeStatus({
      active: {
        app: "Claude",
        record_id: "rec-a",
        job_id: "interview-a",
        stage: "reading",
      },
    });

    const stopWait = deferred<AskStatusDto>();
    const stoppedJobs: string[] = [];
    api.askPreview = async () => ({
      text: "Preview text",
      question: "What did I miss?",
      passages: 1,
      hidden: 0,
    });
    api.askStop = (jobId: string) => {
      stoppedJobs.push(jobId);
      return stopWait.promise;
    };

    const ctrl = makeController(ask, () => activeDetail);
    const hidePromise = ctrl.hide({ value: "Ate Liza" } as HTMLInputElement);

    // Switch to interview-b before interview-a's stop completes.
    activeDetail = makeDetail("interview-b");
    forInterview(ask, activeDetail.job_id);
    ask.screen = "share";
    ask.error = "";

    stopWait.resolve(makeStatus({ active: null }));
    await hidePromise;
    await settle();

    assert.deepEqual(stoppedJobs, ["interview-a"]);
    assert.deepEqual(ask.hidden, [], "interview-b must not inherit interview-a's hidden word");
    assert.equal(ask.error, "", "interview-a's stop notice must not land on interview-b");

    // Switching back keeps interview-a's hidden word.
    forInterview(ask, "interview-a");
    assert.deepEqual(ask.hidden, ["Ate Liza"]);
  });
});

test("late preview from another interview cannot overwrite active view or authorize send", async () => {
  await withSavedApi(async () => {
    let activeDetail = makeDetail("interview-a");
    const ask = createAskState();
    forInterview(ask, activeDetail.job_id);
    ask.screen = "share";
    chooseQuestion(ask, "test");
    ask.consented.add("interview:interview-b");
    ask.trainingOff.add("claude");

    const previewA = deferred<AskShareDto>();
    const previewB = deferred<AskShareDto>();
    api.askPreview = (jobId: string) =>
      jobId === "interview-a" ? previewA.promise : previewB.promise;

    const ctrl = makeController(ask, () => activeDetail);
    const pA = ctrl.preview();

    // Switch to interview-b and start its own preview.
    activeDetail = makeDetail("interview-b");
    forInterview(ask, activeDetail.job_id);
    ask.screen = "share";
    chooseQuestion(ask, "test");
    const pB = ctrl.preview();

    // Late answer for interview-a arrives first with unmasked text.
    previewA.resolve({
      text: "UNMASKED_INTERVIEW_A_TEXT",
      question: "Test",
      passages: 1,
      hidden: 0,
    });
    await pA;
    await settle();

    const currentShare = (): AskShareDto | null => ask.share;
    assert.equal(currentShare(), null, "late preview from interview-a must be ignored");
    assert.equal(ask.stale, true, "interview-b must remain stale until its own preview returns");
    assert.equal(sendButton(ask, activeDetail), " disabled");

    // Resolve interview-b preview.
    previewB.resolve({
      text: "CLEAN_INTERVIEW_B_TEXT",
      question: "Test",
      passages: 1,
      hidden: 0,
    });
    await pB;
    await settle();

    assert.equal(currentShare()?.text, "CLEAN_INTERVIEW_B_TEXT");
    assert.equal(ask.stale, false);
    assert.equal(sendButton(ask, activeDetail), "");
  });
});

test("draft send rejected as changed or resolving after switch cannot authorize wrong interview", async () => {
  await withSavedApi(async () => {
    let activeDetail = makeDetail("interview-a");
    const ask = createAskState();
    forInterview(ask, activeDetail.job_id);
    ask.screen = "share";
    ask.status = makeStatus({
      draft: {
        app: "claude",
        at_unix_ms: 1000,
        text: "Draft A text",
        hidden: ["Ate Liza"],
        changed: false,
        outdated: false,
      },
    });

    const sendWait = deferred<void>();
    api.askSendDraft = () => sendWait.promise;
    api.askStatus = async () => makeStatus();
    api.askPreview = async () => ({
      text: "Fresh text",
      question: "Test",
      passages: 1,
      hidden: 0,
    });

    const ctrl = makeController(ask, () => activeDetail);
    const sendPromise = ctrl.action("ask-send-draft", {
      dataset: {},
    } as HTMLElement);

    // Switch to interview-b while draft send for interview-a is in flight.
    activeDetail = makeDetail("interview-b");
    forInterview(ask, activeDetail.job_id);
    ask.screen = "share";

    sendWait.resolve(undefined);
    await sendPromise;
    await settle();

    assert.equal(ask.jobId, "interview-b");
    assert.equal(ask.screen, "share", "late draft send for interview-a must not move interview-b to wait");

    // Stale draft rejected with "changed" refreshes instead of entering wait.
    ask.status = makeStatus({
      draft: {
        app: "claude",
        at_unix_ms: 2000,
        text: "Stale Draft B text",
        hidden: [],
        changed: true,
        outdated: false,
      },
    });
    api.askSendDraft = async () => Promise.reject("changed");
    let refreshed = 0;
    api.askStatus = async () => {
      refreshed += 1;
      return makeStatus({ draft: null });
    };
    await ctrl.action("ask-send-draft", { dataset: {} } as HTMLElement);
    await settle();

    assert.equal(refreshed, 1);
    assert.equal(ask.screen, "share");
  });
});

test("stale preview and uncommitted hide draft block send and keep warning text", async () => {
  await withSavedApi(async () => {
    const detail = makeDetail("interview-a");
    const ask = createAskState();
    forInterview(ask, detail.job_id);
    ask.screen = "share";
    chooseQuestion(ask, "test");
    ask.share = {
      text: "Locked quote text",
      question: "Test",
      passages: 1,
      hidden: 0,
    };
    ask.consented.add("interview:interview-a");
    ask.trainingOff.add("claude");

    const ctrl = makeController(ask, () => detail);
    assert.equal(sendButton(ask, detail), "");

    // Typing a word to hide without pressing Enter blocks send immediately.
    ctrl.typed({
      dataset: { ask: "hide" },
      value: "Ate Maria",
    } as unknown as HTMLInputElement);
    assert.equal(askNeeds(ask)?.words, "Press Enter to hide that word");
    assert.equal(sendButton(ask, detail), " disabled");

    // Clearing the draft restores send, then a pending preview blocks it again.
    ctrl.typed({
      dataset: { ask: "hide" },
      value: "",
    } as unknown as HTMLInputElement);
    assert.equal(sendButton(ask, detail), "");

    const hang = deferred<AskShareDto>();
    api.askPreview = () => hang.promise;
    void ctrl.preview();
    assert.equal(ask.stale, true);
    assert.equal(sendButton(ask, detail), " disabled");
  });
});
