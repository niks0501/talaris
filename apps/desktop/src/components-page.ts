import { findPart } from "./review-find.ts";
import { renderFolderModal, renderFolderSelect } from "./folders.ts";
import { highlightsButton, newPicks, passageKey, renderHighlightsSheet } from "./review-highlights.ts";
import { createPracticeDetail } from "./practice.ts";
import { partsHtml } from "./review-draw.ts";
import { GENERAL, plain } from "./plain.ts";
import { detailsButton } from "./details.ts";
import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import { chooseApp, createAskState, forInterview, markRow, renderAskSheet, type AskState } from "./ask-ai.ts";
import { chapterNoteLeftOut, chapterNoteText } from "./chapter-note.ts";
import { bendGlass } from "./glass";
import { icon, iconNames } from "./icons";
import {
  createLibrarySearchState,
  renderReviewSearchResultsHtml,
  renderSearchBarHtml,
} from "./library-search.ts";
import { renderListenRows, renderPanelControls } from "./panel-view.ts";
import {
  NO_PROTECTION,
  createProtectionUi,
  renderEncryptionStatus,
  renderLocked,
  renderPreparing,
  renderRecoveryKey,
  renderRecoveryReminder,
} from "./protection-view.ts";
import { askButton, renderCopySheet, renderGuideHint, renderGuideSheet, type ReviewUiState } from "./review-view.ts";
import { type StudyUiState, renderStudyList, renderStudyPreview, renderWaitingMarks } from "./study-view";
import type { AppSnapshotDto, JobDetailDto, StudyDto } from "./types.ts";

const states = ["rest", "hover", "pressed", "focus", "disabled"] as const;

const SAMPLE_NOTE = { unreadable: [], transcribed: 5, quotes: 24, interviews: 4, corrected: 6, unclear: 2, unlocked: 2, outside_table: 1, ai_interviews: 1, ai_claude: true, ai_chatgpt: false, ai_antigravity: false, ai_other: false };

/** `make` gets the class that holds a state still and the attribute that disables. */
function everyState(make: (cls: string, off: string) => string): string {
  return `<div class="states">${states
    .map((s) => {
      const cls = s === "rest" || s === "disabled" ? "" : `is-${s}`;
      return `<div class="state">${make(cls, s === "disabled" ? "disabled" : "")}<small>${s}</small></div>`;
    })
    .join("")}</div>`;
}

/** A reading page is solid: words that are not on glass need it behind them. */
function onPage(body: string): string {
  return `<div class="page">${body}</div>`;
}

/** The Study cues renderers with a sample lecture: list, changed cue, preview and waiting marks. */
function studyStates(): string {
  const turn = { speaker_unsure: false, speaker_guessed: false,
    index: 0, first_word: 0, last_word: 3, speaker: "Participant 1", participant_code: "P01",
    start_ms: 18_000, end_ms: 24_000, text: "Cold water holds oxygen", boundary_ms_after: null,
  };
  const detail: JobDetailDto = {
    job_id: "sample", interview_id: "Lecture 4", duration_ms: 3_000_000, has_audio: true,
    has_raw_transcript: true, marks: [], turns: [turn], participant_codes: {},
    highlights: [{ index: 0, id: "q-1", first: 0, last: 3, checked: true, text: turn.text,
      speaker: "Participant 1", participant_code: "P01", time_range: "0:18-0:24" }],
  } as unknown as JobDetailDto;
  const study: StudyDto = {
    times_stamp: "", stamp: "",
    contexts: [{ past_sound: false, mark_ms: 1_122_000, start_ms: 1_112_000, end_ms: 1_127_000 }],
    times_text: "\u2022 18:32 \u2014 Marked at 18:42",
    cues: [
      { highlight: "q-1", kind: "exam_hint", current: true, first: 0, start_ms: 18_000 },
      { highlight: "q-2", kind: "revisit", current: false, first: 0, start_ms: 95_000 },
    ],
    text: "\u2022 0:18 \u00b7 Exam hint \u2014 Cold water holds oxygen",
    error: null,
  };
  const ui: StudyUiState = {
    mode: "list", shown: study.text, stamp: "", copyFailed: null, textReady: false, highlightId: null,
    back: { selectedTurnIndex: null, selectedWordRange: null, showMarkedOnly: false, scrollTop: 0, playMs: 0 },
  };
  const options = { secondListenOpen: false, fixing: false };
  const passage = `<p class="rev-text answer">${turn.text}</p>`;
  return [
    renderStudyList(ui, study, detail, turn, passage, options),
    renderStudyList(ui, { ...study, contexts: [], cues: [], error: plain("Study cues could not be opened.") }, detail, turn, passage, options),
    renderStudyList(ui, { ...study, contexts: [], stale: true }, detail, turn, passage, options),
    renderStudyPreview({ ...ui, mode: "preview", copyFailed: plain("Copy did not work.") }, study, detail, ["Maria"]),
    renderStudyPreview({ ...ui, mode: "times", shown: "older", textReady: true }, study, detail, []),
    renderWaitingMarks(study, detail),
    renderWaitingMarks({ ...study, contexts: [{ mark_ms: 1_122_000, start_ms: 900_000, end_ms: 900_000, past_sound: true }] }, detail),
  ].join("");
}

/** A notice and a banner for a failure with no fix. */
function copyDetailsDemos(): string {
  return `<div class="glass notice"><div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}The file was not saved</div><p>${GENERAL.plain}</p>
      <div class="actions">${detailsButton("save file", GENERAL)}<button class="btn btn-sm">Dismiss</button></div></div>
    <div class="banner banner-danger" role="alert"><span class="banner-title">This interview did not open</span><span>${GENERAL.plain}</span>${detailsButton("open interview", GENERAL)}</div>`;
}

function group(title: string, body: string): string {
  return `<section class="group"><h2>${title}</h2>${body}</section>`;
}

/** Just enough of an interview for the listen rows of its sheet. */
const listens = (status: "done" | "pending", paused_reason?: string) =>
  ({
    has_audio: true,
    words: [{ index: 0, start_ms: 0 }],
    key_moments: [{ first_word: 0 }],
    highlights: [],
    second_listen: { paused_reason, windows: [{ id: 0, status, start_ms: 0, end_ms: 1_000 }] },
  }) as unknown as JobDetailDto;

const SAMPLE_PASSAGE = "It is quiet, and nobody asks me to help with the dishes.";

const sampleDetail = {
  job_id: "sample",
  turns: [{ index: 0, first_word: 0, last_word: 11, start_ms: 4000, speaker: "Participant 1", participant_code: "P02" }],
  words: [{ start_ms: 4000 }],
  highlights: [],
} as unknown as JobDetailDto;

/** The Ask AI sheet on each of its screens, held beside each other. */
function askSheets(theme: string): string {
  let sheets = 0;
  const show = (change: (ask: AskState) => void) => {
    const ask = createAskState();
    forInterview(ask, "sample");
    ask.status = {
      record: {
        draft: null,
        keep_on_pc: false,
        shares: [
          { terms: [], question: "What did I miss?", id: "one", app: "Claude", at_unix_ms: 0, scope: "whole", passages: 4, hidden: 1, text: SAMPLE_PASSAGE, read: true },
        ],
        answer: { hidden: [], share_id: null, app: "Claude", at_unix_ms: 0, question: "What did I miss?", findings: [{ finding: "Home is too loud to study in.", quotes: [SAMPLE_PASSAGE] }, { finding: "The library is quiet.", quotes: [] }, { finding: "Few interruptions.", quotes: [] }] },
        earlier: [{ hidden: [], share_id: null, app: "ChatGPT", at_unix_ms: -1, question: "Do my quotes hold up?", findings: [{ finding: "The library is quiet.", quotes: [SAMPLE_PASSAGE] }] }],
        found: [],
      },
      findings: [
        {
          finding: "Home is too loud to study in.",
          quotes: [
            { text: "nobody asks me to help with the dishes", kind: "exact", first: 0, last: 7, turn: 0 },
            { text: "nobody ever asks me to do the dishes", kind: "differs", first: 0, turn: 0, said: SAMPLE_PASSAGE },
            { text: "I am scared to walk home", kind: "missing" },
          ],
        },
      ],
      viewing: 0,
      active: { app: "Claude", record_id: "one", job_id: "sample", stage: "reading" },
      set_up: ["claude", "chatgpt", "antigravity"],
      installed: ["claude", "chatgpt", "antigravity"],
      unanswered: null,
      draft: null,
      sign_in: null,
      last_app: null,
      online: true,
    };
    change(ask);
    return renderAskSheet(ask, sampleDetail)
      .replaceAll('name="ask-question"', `name="ask-question-${theme}-${++sheets}"`)
      .replace('class="glass thick rev-side ask-sheet"', 'class="glass thick rev-side ask-sheet" style="position:relative;inset:auto;width:372px;max-width:100%;height:680px"');
  };
  return [
    show(() => {}),
    show((ask) => {
      ask.screen = "setup";
    }),
    show((ask) => {
      ask.screen = "share";
      ask.hidden = ["Ate Liza"];
      ask.share = { text: `Question: What did I miss?\n\nP02 0:04  ${SAMPLE_PASSAGE}`, question: "What did I miss?", passages: 1, hidden: 1 };
    }),
    show((ask) => {
      ask.screen = "share";
      ask.kind = "lecture";
    }),
    show((ask) => {
      ask.screen = "wait";
    }),
    show((ask) => {
      ask.screen = "paste";
      ask.app = "other";
    }),
    show((ask) => {
      ask.screen = "findings";
    }),
    show((ask) => {
      ask.screen = "findings";
      ask.reporting = true;
    }),
    show((ask) => {
      ask.screen = "record";
      ask.shownTexts.add("one");
    }),
    show((ask) => {
      ask.problem = "offline";
    }),
    show((ask) => {
      ask.screen = "setup";
      ask.app = "chatgpt";
    }),
    show((ask) => {
      ask.screen = "setup";
      ask.app = "antigravity";
      ask.status!.installed = [];
    }),
    show((ask) => {
      ask.screen = "share";
      chooseApp(ask, "antigravity");
      ask.share = { text: `Question: Do my quotes hold up?\n\nP02 0:04  ${SAMPLE_PASSAGE}`, question: "Do my quotes hold up?", passages: 1, hidden: 0 };
    }),
    show((ask) => {
      ask.screen = "wait";
      ask.app = "chatgpt";
    }),
    show((ask) => {
      ask.screen = "share";
      ask.app = "chatgpt";
      ask.problem = "signed_out";
    }),
    show((ask) => {
      ask.screen = "share";
      ask.app = "chatgpt";
      ask.problem = "limit";
    }),
    show((ask) => {
      ask.screen = "setup";
      ask.app = "chatgpt";
      ask.status!.sign_in = { app: "chatgpt", failed: null };
    }),
    show((ask) => {
      ask.screen = "wait";
      ask.app = "chatgpt";
      ask.status!.active = { ...ask.status!.active!, app: "ChatGPT", stage: "writing" };
    }),
    show((ask) => {
      ask.screen = "share";
      ask.app = "chatgpt";
      ask.status!.active = null;
      ask.status!.draft = { app: "chatgpt", at_unix_ms: 0, text: SAMPLE_PASSAGE, hidden: [], changed: false, outdated: false };
    }),
    show((ask) => {
      ask.screen = "share";
      ask.app = "chatgpt";
      ask.status!.active = null;
      ask.status!.draft = { app: "chatgpt", at_unix_ms: 0, text: SAMPLE_PASSAGE, hidden: [], changed: true, outdated: false };
    }),
    show((ask) => {
      ask.screen = "share";
      ask.app = "chatgpt";
      ask.problem = "busy";
    }),
    show((ask) => {
      ask.screen = "share";
      ask.status!.active = null;
      ask.status!.draft = { app: "claude", at_unix_ms: 0, text: SAMPLE_PASSAGE, hidden: [], changed: false, outdated: true };
    }),
    ...(["managed", "outdated", "unverified", "too_long"] as const).map((problem) =>
      show((ask) => {
        ask.screen = "share";
        ask.problem = problem;
      }),
    ),
  ].join("");
}

const ribbon = `<svg class="ribbon" viewBox="0 0 120 44" preserveAspectRatio="none" aria-label="Interview drawn as sound">
  <path class="voice-0" d="M2 18v8M8 14v16M14 17v10"/>
  <path class="voice-1" d="M22 8v28M28 14v16M34 4v36M40 12v20M46 16v12M52 10v24"/>
  <path class="voice-0" d="M60 19v6M66 15v14"/>
  <path class="voice-2" d="M74 12v20M80 6v32M86 15v14M92 9v26M98 17v10"/>
  <path class="voice-1" d="M106 13v18M112 18v8M118 16v12"/></svg>`;

/** Review's screen guide on each screen, each step shown once. */
function guides(): string {
  const snapshot = { jobs: [], queue: { status: "idle" } } as unknown as AppSnapshotDto;
  const sheet = (step: number, ui: Partial<ReviewUiState>) =>
    renderGuideSheet(snapshot, { ...ui, guide: { step, all: false } } as ReviewUiState)
      .replace('class="glass thick rev-side rev-guide"', 'class="glass thick rev-side rev-guide" style="position:relative;inset:auto;width:372px;max-width:100%;height:430px"')
      .replaceAll('id="guide-', `id="guide-${step}-${ui.view}-`);
  const table = { rows: [{}], left_out_count: 0 };
  return [
    sheet(0, { view: "detail", detail: { ...sampleDetail, has_raw_transcript: true, has_audio: true } }),
    sheet(1, { view: "list" }),
    sheet(2, { view: "themes", themeTable: { table } as NonNullable<ReviewUiState["themeTable"]> }),
    sheet(0, { view: "detail", detail: { ...sampleDetail, has_audio: false } }),
  ].join("");
}

function micTestBars(): string {
  return `<div class="mic-meter" aria-label="Microphone listening level"><i style="transform:scaleX(0.48)"></i></div>
        <div class="mic-meter is-ok" aria-label="Microphone heard voice"><i style="transform:scaleX(0.76)"></i></div>
        <div class="mic-meter is-warn" aria-label="No sound detected"><i style="transform:scaleX(0)"></i></div>
        <div class="plate plate-stack"><div class="row"><div class="grow"><span class="row-title">Microphone level</span><div class="mic-meter is-ok" aria-hidden="true"><i style="transform:scaleX(0.6)"></i></div></div><button class="btn btn-sm">Stop</button></div></div>`;
}

function recordingIslandDemos(): string {
  const bars = [0.3, 0.6, 0.9, 0.5, 0.8, 0.4, 0.7, 1, 0.5, 0.3, 0.6, 0.2, 0.4, 0.7, 0.5, 0.3, 0.2]
    .map((v) => `<i style="transform:scaleY(${v})"></i>`)
    .join("");
  const island = (slot: string, extra: string, timer: string, mark: string, closeLabel: string, meter: string, disabled = "") =>
    `<div class="island-slot ${slot}"><div class="glass island${extra}" data-panel-drag="true">
      <div class="island-top" data-panel-drag="true">
        <span class="panel-drag-grip island-grip" data-panel-drag="true" title="Drag to move panel" aria-hidden="true">${icon("grip-vertical")}</span>
        <div class="island-status"><div class="timer">${timer}</div><div class="level island-meter" aria-hidden="true">${meter}</div></div>
        <button type="button" class="round round-sm panel-close island-close" aria-label="${closeLabel}" title="${closeLabel}">${icon("x")}</button>
      </div>
      <div class="island-actions" data-panel-drag="true"><button class="btn mark"${disabled}>${icon("bookmark")}${mark}</button><button class="stop" aria-label="Stop and save"><i></i></button></div>
    </div></div>`;
  return (
    island("island-long-demo", "", "12:04", "Mark", "Close panel, recording continues", bars) +
    island("island-long-demo", "", "100:00:00", "<span>9999</span>", "Close panel, recording continues", bars) +
    island("island-wrap-demo", "", "1:02:34", "Mark", "Close panel, recording continues", bars) +
    island("island-long-demo", " is-stopped", "12:04", "Mark", "Close panel", "<i></i>".repeat(17), " disabled") +
    everyState((c, off) => `<button class="stop ${c}" aria-label="Stop" ${off}><i></i></button>`)
  );
}

function sheetHeadingDemos(): string {
  return (
    `<div class="glass sheet sheet-demo"><div class="sheet-head sheet-head-fixed" data-panel-drag="true"><h1>How should Talaris listen, and where should it keep the text?</h1>${renderPanelControls(false)}</div></div>` +
    `<div class="glass sheet sheet-demo"><div class="sheet-head sheet-head-fixed" data-panel-drag="true"><button class="round" aria-label="Back" title="Back">${icon("chevron-left")}</button><h1 class="is-name">Interview with the market vendors, second visit</h1><button type="button" class="round round-sm" aria-label="Rename recording" title="Rename recording">${icon("pencil")}</button>${renderPanelControls(false)}</div></div>` +
    `<div class="glass sheet sheet-demo"><div class="panel-rename-bar" role="group" aria-label="Rename recording"><input type="text" maxlength="80" value="Recording 04" aria-label="Recording name" /><div class="actions"><button type="button" class="btn btn-sm btn-primary">Save</button><button type="button" class="btn btn-sm btn-quiet">Cancel</button></div></div></div>` +
    `<div class="glass sheet sheet-demo"><div class="controls-demo-row">
      <div class="controls-demo-item">${renderPanelControls(false)}<small>rest</small></div>
      <div class="controls-demo-item"><button type="button" class="round round-sm panel-close is-hover" aria-label="Close panel" title="Close panel">${icon("x")}</button><small>hover</small></div>
      <div class="controls-demo-item"><button type="button" class="round round-sm panel-close is-pressed" aria-label="Close panel" title="Close panel">${icon("x")}</button><small>pressed</small></div>
      <div class="controls-demo-item"><button type="button" class="round round-sm panel-close is-focus" aria-label="Close panel" title="Close panel">${icon("x")}</button><small>focus</small></div>
      <div class="controls-demo-item"><button type="button" class="round round-sm panel-close" aria-label="Close panel, recording continues" title="Close panel, recording continues">${icon("x")}</button><small>recording</small></div>
    </div></div>`
  );
}

function highlightsDemo(): string {
  const detail = createPracticeDetail();
  const picks = newPicks(detail.job_id);
  const first = detail.turns[0];
  if (first) picks.picked.add(passageKey(first));
  picks.preview = { text: "Transcript excerpts, not verified minutes\n\n\u2022 0:04 \u2014 Meet at the library.", stamp: "" };
  return renderHighlightsSheet({ view: "detail", detail, picks } as ReviewUiState)
    .replace('class="glass thick rev-side hl-sheet"', 'class="glass thick rev-side hl-sheet" style="position:relative;inset:auto;width:372px;max-width:100%"');
}

function findDemo(): string {
  return onPage(partsHtml([
    findPart(false, 0, undefined, highlightsButton({} as ReviewUiState)),
    findPart(false, 3, { jobId: "example", query: "library", index: 1 }),
  ]) + '<p class="answer">Meet at the <span class="rev-word is-found">library</span>.</p>') + librarySearchDemo();
}

function librarySearchDemo(): string {
  const idle = createLibrarySearchState();
  const active = createLibrarySearchState();
  active.query = "budget";
  active.scopeFolderId = "fld-1";
  active.scopeFolderName = "Clinic interviews";
  active.scopeOnlyFolder = true;
  active.results = {
    total: 1,
    hits: [
      {
        job_id: "demo-1",
        interview_id: "INT-01",
        display_name: "Clinic intake",
        folder_id: "fld-1",
        folder_name: "Clinic interviews",
        score: 4.2,
        snippet: "\u2026we reviewed the quarterly budget with the team\u2026",
        snippet_terms: ["budget"],
        matched_field: "transcript",
        first_word: 14,
        start_ms: 42_000,
        duration_ms: 300_000,
      },
    ],
  };
  const empty = createLibrarySearchState();
  empty.query = "missingterm";
  empty.results = { total: 0, hits: [] };
  return onPage(
    renderSearchBarHtml({
      inputId: "demo-search-idle",
      countId: "demo-count-idle",
      clearAttr: 'data-action="rev-search-clear"',
      search: idle,
      placeholder: "Search recordings",
      shortcut: "Control+k",
    }) +
      renderSearchBarHtml({
        inputId: "demo-search-active",
        countId: "demo-count-active",
        clearAttr: 'data-action="rev-search-clear"',
        scopeAttr: 'data-action="rev-search-scope"',
        search: active,
        placeholder: "Search recordings",
        shortcut: "Control+k",
      }) +
      renderReviewSearchResultsHtml(active.results, active.query) +
      renderSearchBarHtml({
        inputId: "demo-search-empty",
        countId: "demo-count-empty",
        clearAttr: 'data-action="rev-search-clear"',
        search: empty,
        placeholder: "Search recordings",
      }) +
      renderReviewSearchResultsHtml(empty.results, empty.query),
  );
}

function noticeDemos(): string {
  return `<div class="glass notice"><div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}The microphone stopped at 12:04</div><p>Nothing is being recorded now. Everything up to then is saved. Stop and save, then record part 2.</p>
        <div class="actions"><button class="btn btn-sm btn-primary">Stop and save</button></div></div>
      <div class="glass notice"><div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}The microphone stopped at 12:40</div><p>Everything up to then is saved. The rest becomes Interview 02, part 2.</p>
        <div class="actions"><button class="btn btn-sm btn-primary">Record part 2</button><button class="btn btn-sm">Change microphone</button></div></div>
      <div class="glass notice"><div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}Saving stopped at 12:40</div><p>What was saved before then is kept. Check the free space on this PC. The rest becomes Interview 02, part 2.</p>
        <div class="actions"><button class="btn btn-sm btn-primary">Record part 2</button></div></div>
      <div class="glass notice"><div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}This PC ran out of memory</div><p>The recording is safe. Close other apps, then go on.</p>
        <div class="actions"><button class="btn btn-sm btn-primary">Go on</button></div></div>${copyDetailsDemos()}
      <div class="glass notice" role="status"><div class="notice-title">${icon("circle-check").replace('class="icon"', 'class="icon ok-icon"')}<span class="grow">Imported as Recording 05</span><span class="badge">12:04</span></div><p class="notice-copy">Transcribing in the background. Name it now or later.</p>
        <div class="name-chip-row"><button type="button" class="tag name-chip">Use Biology lecture week 4</button></div>
        <div class="saved-name-field"><input type="text" maxlength="80" placeholder="Recording 05" aria-label="Recording name" /></div>
        <div class="actions notice-actions"><button type="button" class="btn btn-sm btn-primary" disabled>Save</button><button type="button" class="btn btn-sm btn-quiet">Keep Recording 05</button></div></div>
      <div class="glass toast">${icon("circle-check").replace('class="icon"', 'class="icon ok-icon"')}<span class="grow">Quote removed</span><button class="btn btn-sm btn-quiet">${icon("rotate-ccw")}Undo</button></div>
      <div class="glass toast">${icon("rotate-ccw")}<span class="grow">Words saved. Listen again before locking.</span><button class="btn btn-sm">Add “Ate Lorna” to My words</button><button class="btn btn-sm btn-quiet">Undo</button></div>
      <div class="glass thick modal-card"><h2>Delete “Interview 01”?</h2><p>This removes its audio and transcript. It cannot be undone.</p>
        <div class="modal-actions"><button class="btn btn-primary">Cancel</button><button class="btn btn-danger-ghost">Delete</button></div></div>`;
}

function foldersDemo(): string {
  const sampleFolders = [
    { id: "fld-1-1", name: "Clinic interviews", created_unix_ms: 1 },
    { id: "fld-1-2", name: "Biology 101 — Long semester lectures", created_unix_ms: 2 },
  ];
  return onPage(`<div class="rev-folders" aria-label="Folders">
      <button type="button" class="rev-folder-card" title="Clinic interviews">${icon("folder")}<span class="rev-folder-meta"><span class="rev-folder-name">Clinic interviews</span><span class="rev-folder-count">2 recordings</span></span><span class="row-chevron">${icon("chevron-right")}</span></button>
      <button type="button" class="rev-folder-card" title="Biology 101 — Long semester lectures">${icon("folder")}<span class="rev-folder-meta"><span class="rev-folder-name">Biology 101 — Long semester lectures</span><span class="rev-folder-count">1 recording</span></span><span class="row-chevron">${icon("chevron-right")}</span></button>
    </div>`) +
    `<div class="glass sheet sheet-demo">${renderFolderSelect(sampleFolders, "fld-1-2", {
      ariaLabel: "Folder",
      inRow: true,
    })}</div>` +
    renderFolderModal(
      { draft: "Field visits", error: null },
      {
        inputId: "demo-folder-input",
        titleId: "demo-folder-title",
        cancelAction: "demo-cancel",
        submitAction: "demo-create",
        backdropAction: "demo-backdrop",
      },
    )
      .replace('class="modal-backdrop folder-modal-backdrop"', 'class="modal-backdrop folder-modal-backdrop" style="position:relative;inset:auto;padding:18px;border-radius:var(--radius-plate)"');
}

function voiceNotesDemo(): string {
  return `<div class="glass sheet sheet-demo">
        <div class="sheet-head"><h1>2 voice notes</h1><span class="badge">2:00</span></div>
        <p class="voice-notes-ordered">${icon("circle-check")}In order, by the time in each file name</p>
        <div class="plate plate-stack">
          <div class="voice-note-row"><div class="voice-note-meta"><b>Dec 20</b> · 0:42<small>WhatsApp</small></div><div class="mode-toggle" role="group" aria-label="Who sent note 1"><button class="seg-btn seg-active" aria-pressed="true">P04</button><button class="seg-btn" aria-pressed="false">Me</button></div></div>
          <div class="voice-note-row"><div class="voice-note-meta"><b>Dec 20</b> · 1:18<small>WhatsApp</small></div><div class="mode-toggle" role="group" aria-label="Who sent note 2"><button class="seg-btn" aria-pressed="false">P04</button><button class="seg-btn seg-active" aria-pressed="true">Me</button></div></div>
        </div>
        <p class="voice-notes-ordered is-check">${icon("triangle-alert")}Check the order</p>
        <div class="voice-notes-name-wrap"><input type="text" maxlength="80" placeholder="Recording name (optional)" aria-label="Recording name" /></div>
        <div class="voice-note-actions"><button class="btn btn-primary">Make one interview</button></div>
        <div class="voice-note-separate"><button class="btn btn-sm btn-quiet">Keep 2 separate</button></div>
      </div>` +
    `<div class="glass rev-select-bar" role="region" aria-label="Combine selected recordings">
        <span class="rev-select-count">2 selected</span>
        <input type="text" maxlength="80" placeholder="Recording name (optional)" aria-label="Combined recording name" />
        <button type="button" class="btn btn-primary btn-sm">Combine 2 into one</button>
      </div>` +
    onPage(`<div class="note-break">Dec 21, 4:00 PM</div>`);
}

function page(theme: "light" | "dark"): string {
  const logo = theme === "light" ? logoLight : logoDark;
  return [
    group("Logo", onPage(`<img class="logo" src="${logo}" alt="Talaris" />`)),
    group(
      "Buttons",
      everyState((c, off) => `<button class="btn btn-primary ${c}" ${off}>Save as Word</button>`) +
        `<div class="glass sheet sheet-demo">` +
        everyState((c, off) => `<button class="btn ${c}" ${off}>Mark</button>`) +
        everyState((c, off) => `<button class="btn btn-sm btn-quiet ${c}" ${off}>Listen</button>`) +
        everyState((c, off) => `<button class="btn btn-sm btn-danger-ghost ${c}" ${off}>${icon("trash-2")}Delete</button>`) +
        everyState((c, off) => `<button class="btn-link ${c}" ${off}>Show more</button>`) +
        `</div>`,
    ),
    group(
      "Icon buttons",
      everyState((c, off) => `<button class="glass round ${c}" title="Settings" aria-label="Settings" ${off}>${icon("settings")}</button>`) +
        everyState((c, off) => `<button class="glass round round-sm ${c}" title="Back" aria-label="Back" ${off}>${icon("chevron-left")}</button>`) +
        everyState((c, off) => `<button class="glass round ${c}" title="Pinned" aria-label="Pinned" aria-pressed="true" ${off}>${icon("bookmark")}</button>`),
    ),
    group(
      "Split button",
      everyState((c, off) => `<div class="split"><button class="btn btn-primary ${c}" ${off}>Save as Word</button><button class="btn btn-primary ${c}" title="Other formats" aria-label="Other formats" ${off}>${icon("chevron-down")}</button></div>`),
    ),
    group("Record button", everyState((c, off) => `<button class="record ${c}" aria-label="Start recording" ${off}><i></i></button>`)),
    group("Recording island", recordingIslandDemos()),
    group(
      "Dock",
      `<div class="dock"><div class="glass tabs" role="tablist">
        <button class="tab" role="tab" aria-selected="true">${icon("mic")}Record</button>
        <button class="tab" role="tab">${icon("audio-lines")}Recordings</button>
        <button class="tab" role="tab">${icon("settings")}Settings</button></div>
        <button class="glass round round-lg" title="Open Review" aria-label="Open Review">${icon("app-window")}</button></div>` +
        everyState((c, off) => `<div class="glass tabs"><button class="tab ${c}" ${off}>${icon("audio-lines")}Recordings</button></div>`) +
        everyState((c, off) => `<div class="glass tabs"><button class="tab ${c}" aria-selected="true" ${off}>${icon("mic")}Record</button></div>`),
    ),
    group(
      "Segmented control",
      `<div class="glass sheet sheet-demo">` +
        everyState((c, off) => `<div class="mode-toggle"><button class="seg-btn seg-active">Quiet</button><button class="seg-btn ${c}" ${off}>Fast</button></div>`) +
        `</div>`,
    ),
    group(
      "Glass sheet, plates and rows",
      `<div class="glass sheet sheet-demo"><div class="plate">
        <button class="row">${icon("audio-lines")}<span class="grow"><span class="job-title">Ferry interview</span><span class="job-sub">32 minutes, ready</span></span>${icon("chevron-right")}</button></div>` +
        everyState((c, off) => `<button class="row ${c}" ${off}><span class="job-title">Pilot</span>${icon("chevron-right")}</button>`) +
        `</div>`,
    ),
    group(
      "Settings rows in a narrow panel",
      `<div class="glass sheet sheet-demo narrow-demo"><div class="plate plate-stack">
        <button class="row"><div class="grow">Input device</div><span class="row-value">Microphone Array (Intel® Smart Sound Technology)</span><span class="row-chevron">${icon("chevron-down")}</span></button>
        <div class="row shortcut-row"><div class="grow"><span class="row-title">Show or hide Talaris</span></div><button class="btn btn-sm">Ctrl+Alt+Shift+Space</button></div>
        <div class="row shortcut-row"><div class="grow"><span class="row-title">Mark a moment</span><span class="row-error">${icon("triangle-alert")}Another action uses that shortcut.</span></div><button class="btn btn-sm">Ctrl+Shift+M</button></div>
      </div></div>`,
    ),
    group("Latest interview chip", `<div class="glass chip"><div class="grow"><div class="job-title">Ferry interview</div><div class="detail">Ready to read</div></div><button class="btn btn-sm">Open</button></div>`),
    group(
      "Tiles",
      `<div class="glass sheet sheet-demo"><div class="tiles">${["copy:Copy a quote", "folder:Export folder", "message-square-text:Ask AI"]
        .map((t) => {
          const [name, label] = t.split(":");
          return `<button class="tile">${icon(name as "copy")}${label}</button>`;
        })
        .join("")}</div>` + everyState((c, off) => `<button class="tile ${c}" ${off}>${icon("copy")}Copy a quote</button>`) + `</div>`,
    ),
    group(
      "Fields, checks and tags",
      `<div class="glass sheet sheet-demo">` +
        everyState((c, off) => `<input type="text" class="${c}" value="P01" size="4" aria-label="Code" ${off} />`) +
        everyState((c, off) => `<input type="checkbox" class="${c}" aria-label="Unchecked" ${off} />`) +
        everyState((c, off) => `<input type="checkbox" class="${c}" aria-label="Checked" checked ${off} />`) +
        everyState((c, off) => `<button class="tag ${c}" ${off}>Maria Santos${icon("x")}</button>`) +
        everyState((c, off) => `<select class="${c}" aria-label="Model" ${off}><option>Small</option><option>Base</option></select>`) +
        everyState((c, off) => `<textarea class="${c}" rows="2" cols="12" aria-label="Preview" placeholder="Nothing yet" ${off}></textarea>`) +
        `</div>`,
    ),
    group(
      "Text leaving the PC, speech model memory",
      `<div class="glass sheet sheet-demo"><div class="plate warning">${icon("triangle-alert")}<div><b>This text will leave your PC.</b><br />Read it before you copy.</div></div>
        <div class="plate preview">P01: The morning trip moved an hour later.</div>
        <div class="memory" aria-label="Memory needed"><i style="width:40%"></i></div>
        ${micTestBars()}</div>`,
    ),
    group("Notice, toast and alert", noticeDemos()),
    group(
      "Banners and badges",
      `<div class="banner banner-danger" role="alert">The recording could not be saved.</div>
       <div class="banner banner-warn">Do not paste restricted interviews into unapproved chats.</div>
       <div class="banner banner-ok">Saved participant code for P01.</div>
      ` + onPage(`<div class="states"><span class="badge badge-muted">Mic off</span><span class="badge badge-danger">Mic live</span><span class="badge badge-ok">Saved</span><kbd>Ctrl+Shift+M</kbd></div>`),
    ),
    group(
      "Menu",
      `<div class="glass menu" role="menu"><button role="menuitem">${icon("copy")}Copy</button><button role="menuitem" class="is-hover">Hover</button><button role="menuitem" class="is-pressed">Pressed</button><button role="menuitem" class="is-focus">Focus</button><button role="menuitem" disabled>Disabled</button><hr /><button role="menuitem">${icon("trash-2")}Delete</button></div>`,
    ),
    group("Recovery key reminder", onPage(renderRecoveryReminder())),
    group(
      "Encryption status",
      onPage(
        renderEncryptionStatus({ ...NO_PROTECTION, recovery_key: true }) +
          renderEncryptionStatus({ ...NO_PROTECTION, unsealed: 1, locked_interviews: 2, set_aside_interviews: 1 }),
      ),
    ),
    group(
      "Recovery key page",
      [
        renderRecoveryKey(NO_PROTECTION, createProtectionUi()),
        renderRecoveryKey({ ...NO_PROTECTION, recovery_key: true }, createProtectionUi()),
        renderRecoveryKey(
          { ...NO_PROTECTION, recovery_key: true },
          { ...createProtectionUi(), shownKey: "0000-EXAM-PLE0-NOTA-REAL-KEY0-0000-0000-00" },
        ),
        renderRecoveryKey(
          { ...NO_PROTECTION, set_aside_interviews: 2 },
          { ...createProtectionUi(), code: "0000", error: plain("That recovery key is not right; check it and try again.") },
        ),
      ]
        .map((page) => `<div class="glass sheet"><div class="sheet-inner">${page}</div></div>`)
        .join(""),
    ),
    group(
      "Preparing sheet and locked screen",
      [
        renderPreparing({ ...NO_PROTECTION, preparing: { done: 3, total: 8, percent: 40 } }),
        renderLocked({ ...NO_PROTECTION, locked: true, can_unlock: true }, createProtectionUi()),
        renderLocked({ ...NO_PROTECTION, locked: true }, createProtectionUi()),
        renderLocked({ ...NO_PROTECTION, locked: true }, { ...createProtectionUi(), confirmFresh: true }),
      ]
        .map((page) => `<div class="glass sheet"><div class="sheet-inner">${page}</div></div>`)
        .join(""),
    ),
    group(
      "Copy interview sheet",
      renderCopySheet({ view: "detail", detail: { job_id: "a" }, copyingJobId: "a" } as ReviewUiState)
        .replace('class="glass thick rev-side"', 'class="glass thick rev-side" style="position:relative;inset:auto;width:372px;max-width:100%"') + highlightsDemo(),
    ),
    group(
      "Panel menu longer than its room",
      `<div class="glass thick menu panel-menu menu-long-demo" role="menu"><div class="panel-menu-list">
        <button role="menuitem">${icon("check")}Windows default</button>
        <button role="menuitem"><span class="panel-menu-icon-spacer"></span>Headset Microphone (EDIFIER MG250 Hands-Free AG Audio)</button>
        <button role="menuitem"><span class="panel-menu-icon-spacer"></span>Microphone Array (Intel® Smart Sound Technology for Digital Microphones)</button>
        <button role="menuitem"><span class="panel-menu-icon-spacer"></span>Microphone (fifine Microphone)</button>
      </div></div>`,
    ),
    group("Drop target", `<div class="glass drop-target">${icon("import")}Drop audio to import</div>`),
    group("Sheet heading", sheetHeadingDemos() + foldersDemo()),
    group("Voice notes sheet", voiceNotesDemo()),
    group(
      "Progress ring",
      onPage(`<div class="plate row"><span class="grow"><span class="job-title">Transcribing, 40%</span></span><svg class="ring" viewBox="0 0 26 26" role="img" aria-label="40 percent"><circle cx="13" cy="13" r="11"/><circle cx="13" cy="13" r="11" stroke-dasharray="69.1" stroke-dashoffset="41.5"/></svg><button class="round round-sm" title="Pause" aria-label="Pause">${icon("pause")}</button></div>`),
    ),
    group("Voice ribbon", onPage(ribbon)),
    group(
      "Player",
      `<div class="glass player"><button class="play" aria-label="Play">${icon("play")}</button><div class="track">${ribbon}<span class="playhead" style="left:34%"></span><button class="pin" style="left:62%" aria-label="Marked moment">${icon("bookmark")}</button></div><time>11:02 / 32:14</time></div>` +
        everyState((c, off) => `<button class="play ${c}" aria-label="Play" ${off}>${icon("play")}</button>`) +
        everyState((c, off) => `<button class="pin ${c}" aria-label="Marked moment" ${off}>${icon("bookmark")}</button>`),
    ),
    group(
      "Transcript, speaker code and passage bubble",
      onPage(`<div>
        <button class="who who-0">Interviewer</button><p class="question">What did you do after that?</p>
        <button class="who who-1">P01</button><p class="answer">We started <mark>sharing one boat</mark> with two other families.</p>
        <button class="who who-2">P02</button>
        <button class="who who-2" title="Speaker not certain">P02?</button></div>` + ["Interviewer", "P01", "P02"]
          .map((code, role) => everyState((c, off) => `<button class="who who-${role} ${c}" ${off}>${code}${icon("chevrons-up-down")}</button>`))
          .join("") +
        `<div class="who-form"><div class="plate plate-stack">
          <div class="who-row who-row-guessed"><button class="round round-sm" aria-label="Hear voice 1">${icon("play")}</button><div class="who-row-meta"><span class="row-title">Voice 1</span><span class="who-sample">\u201cWhat made transcribing hard?\u201d</span></div><span class="who-badge">INT</span></div>
          <div class="who-row who-row-guessed"><button class="round round-sm" aria-label="Hear voice 2">${icon("play")}</button><div class="who-row-meta"><span class="row-title">Voice 2</span><span class="who-sample">\u201cCampus Wi-Fi kept dropping\u2026\u201d</span></div><input class="who-code" type="text" maxlength="12" value="P02" aria-label="Participant code" /></div>
        </div><div class="rev-state-actions"><button class="btn btn-primary">Start checking</button><button class="btn btn-quiet btn-sm">Swap the voices</button></div><p class="who-foot">Codes go into the table and every saved file.</p></div>`) +
        `<div class="glass bubble"><button class="btn btn-sm btn-quiet">${icon("play")}Listen</button><button class="btn btn-sm btn-quiet">${icon("quote")}Quote</button><button class="btn btn-sm btn-quiet">${icon("chevrons-up-down")}Fix the change below</button></div>
      <div class="glass bubble"><button class="btn btn-sm btn-quiet">${icon("arrow-down")}Give “families” to P02</button><button class="btn btn-sm btn-quiet">${icon("play")}Hear the change</button><button class="btn btn-sm btn-quiet">${icon("arrow-up")}Take “It” back</button><button class="round round-sm" title="Done" aria-label="Done">${icon("check")}</button></div>` + findDemo(),
    ),
    group("Empty", onPage(`<div class="empty-state"><b>No recordings yet</b>Record one, or drop an audio file here.</div>` +
      `<div class="empty-ways">
        <div class="plate empty-way">${icon("mic")}<b>Record audio</b><p>Talaris turns it into text by itself.</p><button class="btn btn-primary">Start recording</button></div>
        <div class="plate empty-way">${icon("import")}<b>Bring in audio</b><p>Choose a recording from your PC.</p><button class="btn">Choose audio</button></div>
        <div class="plate empty-way">${icon("circle-help")}<b>Practice first</b><p>Two minutes, with a sample interview.</p><button class="btn">Practice</button></div>
      </div>`)),
    group("Tip and help", onPage(`<p class="tip-pill">${icon("mic")}Press Test and say a few words.</p>
      <div class="welcome-big-mic">${icon("mic")}</div>
      <div class="welcome-big-mic is-warn">${icon("triangle-alert")}</div>`)),
    group(
      "Check quotes",
      onPage(
        `<div class="glass rev-cap rev-queue"><button class="rev-cap-btn"><span>2 to check, about 30 seconds</span><kbd>Tab</kbd></button></div>
        <div style="position:relative;width:560px;height:46px"><div class="rev-bar is-reading" style="inset:0">
          <div class="glass rev-cap"><button class="rev-cap-btn" aria-label="Recordings">${icon("chevron-left")}<span>Recordings</span></button></div>
          <span class="grow"></span>
          <div class="glass rev-cap rev-queue"><button class="rev-cap-btn"><span>2 to check, about 30 seconds</span><kbd>Tab</kbd></button></div>
          <span class="grow"></span>
          <div class="glass rev-cap"><button class="rev-cap-btn" aria-label="Ask AI">${icon("message-square-text")}<span>Ask AI</span></button></div>
        </div></div>
        <p class="rev-spots">Then 2 hard-to-hear spots, if you have time</p>
        <p class="km-why is-marked">${icon("bookmark")}<span>You marked this</span></p>
        <p class="km-why is-unclear">${icon("audio-lines")}<span>Talaris found this hard to hear</span></p>
        <p class="km-why is-quote">${icon("quote")}<span>You are quoting this</span></p>
        <section class="rev-done is-ready" aria-label="Finished">${icon("circle-check")}
          <div><h2>All 3 quotes from this interview are ready</h2><p>You heard each one to the end. You corrected 2 words.</p><p>2 hard-to-hear spots left, about 20 seconds. They matter only if you quote them.</p>
          <div class="rev-done-actions"><button class="btn btn-primary">Next interview</button><button class="btn">Check them too<kbd>Tab</kbd></button><button class="btn btn-quiet">Note for Chapter 3</button></div></div>
        </section>
        <section class="rev-done" aria-label="Finished">${icon("quote")}<div><h2>Nothing left to check</h2><p>Quote a line with Q when you find one.</p></div></section>
        <span class="rev-lib-sub rev-lib-state">3 to check, about 1 min</span>
        <span class="rev-lib-sub rev-lib-state">${icon("circle-check")}<span>9 quotes ready</span></span>
        ${markRow({ app: "ChatGPT", state: "asking" }, "rev-lib-sub")}
        ${markRow({ app: "ChatGPT", state: "ready", count: 3 }, "rev-lib-sub")}
        ${markRow({ app: "ChatGPT", state: "failed" }, "rev-lib-sub")}` +
        `<div class="glass bubble rev-bubble" role="group" aria-label="This passage">
          <button>${icon("play")}<span>Play</span><kbd>Space</kbd></button>
          <button>${icon("check")}<span>Sounds right</span><kbd>Enter</kbd></button>
          <button aria-pressed="false">${icon("quote")}<span>Quote</span><kbd>Q</kbd></button>
          <button>${icon("pencil")}<span>Fix</span><kbd>F</kbd></button>
        </div>
        <div class="glass bubble rev-bubble" role="group" aria-label="This passage, checked and quoted">
          <button>${icon("pause")}<span>Stop</span><kbd>Space</kbd></button>
          <button>${icon("lock")}<span>Locked</span><kbd>Enter</kbd></button>
          <button aria-pressed="true">${icon("quote")}<span>Quoted</span><kbd>Q</kbd></button>
          <button disabled>${icon("pencil")}<span>Fix</span><kbd>F</kbd></button>
        </div>
        <p class="rev-hint" role="status">Listen to the end first.</p>` +
        `<p class="answer"><span class="rev-word is-now">Water</span> <span class="rev-word is-unclear">top us</span> <span class="rev-word is-fixed">tapos</span> <span class="rev-word is-sel">went up</span> <span class="rev-word is-hidden">[name]</span></p>` +
        `<div class="rev-fix-actions"><button class="btn btn-primary btn-sm">Save</button><button class="btn btn-sm">Cancel</button><button class="btn btn-sm btn-quiet">Can’t tell</button></div>` +
        `<div class="rev-fix-diff">${icon("rotate-ccw")}<span>Talaris heard “top us”. You typed “tapos”.</span><button class="btn btn-sm btn-quiet">Put back</button></div>` +
        `<div class="rev-fix-diff">${icon("rotate-ccw")}<span>Talaris heard “ji kash” and changed it to “GCash” from My words.</span><button class="btn btn-sm btn-quiet">Put back</button></div>` +
        `<div class="rev-card is-cur">
          <div class="rev-card-head"><span class="rev-card-lock is-locked">${icon("lock")}<span>Quote, locked</span></span></div>
          <span class="rev-card-lock">${icon("play")}<span>Not heard yet</span></span>
          <span class="rev-card-lock is-heard">${icon("check")}<span>Heard. Do the words match?</span></span>
          <span class="rev-card-lock is-locked">${icon("circle-check")}<span>Checked, not a quote</span></span>
          <span class="rev-card-lock is-waiting">${icon("quote")}<span>Quote, listen to lock</span></span>
          <span class="rev-card-lock is-quoted">${icon("quote")}<span>Quote, not locked yet</span></span>
          <p class="km-why is-marked">${icon("bookmark")}<span>You marked this</span></p>
          <div class="rev-card-chips">
            <button class="rev-chip is-on">Cost ${icon("x")}</button>
            <button class="rev-chip is-suggest">+ Time lost</button>
            <input class="rev-chip-input" placeholder="Add label" />
          </div>
          <input class="rev-note-input" placeholder="Add a note" />
          <div class="rev-margin-actions"><button class="btn btn-sm btn-quiet" aria-pressed="true">${icon("lock")}<span>Hide a name</span></button></div>
          <p class="rev-note-text" role="status">Press a word to hide it in saved files and clips. Press [name] to show it again.</p>
        </div>` +
        `<p class="answer"><button type="button" class="rev-word is-sel" aria-pressed="false">asked</button> <button type="button" class="rev-word is-sel is-hidden" aria-pressed="true">[name]</button> <button type="button" class="rev-word is-sel" aria-pressed="false">today</button></p>` +
        `<div class="states">
          <div class="state"><button class="pin rev-pin is-marked" aria-label="You marked this">${icon("bookmark")}</button><small>Marked</small></div>
          <div class="state"><button class="pin rev-pin is-unclear" aria-label="Talaris found this hard to hear">${icon("audio-lines")}</button><small>Unclear</small></div>
          <div class="state"><button class="pin rev-pin is-locked" aria-label="Locked quote">${icon("check")}</button><small>Locked</small></div>
        </div>` +
        `<div class="rev-state-card">
          <h2>Sound file missing</h2>
          <p>Quotes cannot be replayed or fixed until the sound file is found.</p>
          <div class="rev-state-actions"><button class="btn btn-primary">Find sound file</button></div>
        </div>`,
      ),
    ),
    group(
      "Second listen",
      `<div class="glass sheet sheet-demo">` +
        renderListenRows(listens("done")) +
        renderListenRows(listens("pending")) +
        renderListenRows(listens("pending", "low_battery")) +
        `</div>` +
      onPage(
        `<p class="answer">Minsan <span class="rev-word rev-cover" style="width:11ch"><span class="sr-only">covered until heard</span></span> kasi inuuna ko yung <span class="rev-word rev-cover is-now" style="width:6ch"><span class="sr-only">covered until heard</span></span> orders.</p>` +
          `<p class="answer">Minsan <span class="rev-pair is-next" role="group" aria-label="Which did you hear?"><button>nakaka-guilty<kbd>1</kbd></button><button>nakakapagod<kbd>2</kbd></button><button class="rev-pair-none">Can’t tell<kbd>3</kbd></button></span> kasi <span class="rev-pair" role="group" aria-label="Which did you hear?"><button>inuuna</button><button>no word</button><button class="rev-pair-none">Can’t tell</button></span> ko.</p>` +
          everyState((c, off) => `<span class="rev-pair"><button class="${c}" ${off}>fifteen</button><button class="rev-pair-none ${c}" ${off}>Can’t tell</button></span>`) +
          `<p class="sl-hint">Listening again to this passage. You can go on.</p>` +
          `<p class="sl-hint">Listen first. Then both readings appear.</p>` +
          `<div class="sl-agree">${icon("circle-check")}<span>Both listens agree</span></div>` +
          `<div class="sl-card" role="group" aria-label="Which line did you hear?">
            <div class="sl-card-head"><span>Which did you hear?</span></div>
            <button class="sl-opt"><span class="sl-opt-body"><b>Hindi ako nakatulog nang tatlong gabi.</b></span><kbd>1</kbd></button>
            <button class="sl-opt"><span class="sl-opt-body"><b>Ako nakatulog nang dalawang gabi.</b></span><kbd>2</kbd></button>
            <div class="sl-actions"><button class="btn btn-sm btn-quiet">Can’t tell<kbd>3</kbd></button></div>
          </div>` +
          everyState((c, off) => `<button class="sl-opt ${c}" ${off}><span class="sl-opt-body"><b>Whole line</b></span><kbd>1</kbd></button>`),
      ),
    ),
    group(
      "Listening choice",
      `<div class="glass sheet sheet-demo">` +
        everyState((c, off) => `<button class="listen-way ${c === "is-hover" ? "is-rec " : ""}${c}" ${off}><b>Fast</b><span class="listen-way-min">30 min</span><span class="listen-way-desc">For regular laptops. Text comes soon.</span>${c === "is-hover" ? '<span class="listen-way-tag">Suggested for this PC</span>' : ""}</button>`) +
        `<button class="listen-way"><b>Fast</b><span class="listen-way-min">Timing this PC</span><span class="listen-way-desc">While Talaris tries it.</span></button>` +
        `<button class="listen-way"><b>Fast</b><span class="listen-way-min">Not timed</span><span class="listen-way-desc">When Talaris could not time this PC.</span></button>` +
        `</div>`,
    ),
    group(
      "My words",
      `<div class="glass sheet sheet-demo">
        <div class="sheet-head"><h1>My words</h1></div>
        <div class="plate my-words-card">
        <p class="my-words-sub">Paste your thesis title, places and names once.</p>
        <label class="my-words-label">Separate with commas or new lines</label>
        <textarea class="my-words-input" spellcheck="false">GCash, Ate Liwayway, Brgy. San Roque</textarea>
        <div class="my-words-tags">
          <button class="tag" aria-pressed="false">GCash</button>
          <button class="tag" aria-pressed="true">${icon("lock")}Ate Liwayway</button>
          <button class="tag is-focus" aria-pressed="false">Brgy. San Roque</button>
        </div>
        </div>
        <div class="my-words-actions">
          <button class="btn btn-primary">Save 3 words</button>
          <button class="btn">Later</button>
        </div>
      </div>`,
    ),
    group(
      "Word match aside",
      `<div class="glass thick sheet sheet-demo">
        <div class="rev-side-head"><h2>Is this GCash?</h2><span class="my-words-quiet">1 of 4</span></div>
        <div class="match-bar"><i style="width:25%"></i></div>
        <p class="match-ctx">pwede pala <span class="match-word">ji kash</span> yung bayad<small>P04, 0:12</small></p>
        <div class="match-play-row"><button class="btn btn-sm">${icon("play")}Play</button><span class="my-words-quiet">2 seconds of sound</span></div>
        <div class="match-aside-actions">
          <button class="btn btn-primary" disabled>Yes, use GCash</button>
          <button class="btn btn-sm btn-quiet" disabled>No, leave it</button>
        </div>
        <p class="match-note">Hear it first. Press Space.</p>
      </div>`,
    ),
    group(
      "Theme table",
      onPage(
        `<div class="tt-left-out">${icon("triangle-alert")}<span class="grow">2 labeled quotes left out. Listen and lock them first.</span><button class="btn btn-sm">Go to them</button></div>` +
        `<div class="tt-controls">
          <div class="mode-toggle"><button class="seg-btn seg-active">Overview</button><button class="seg-btn">Detailed</button></div>
          <div class="mode-toggle"><button class="seg-btn seg-active">As spoken</button><button class="seg-btn">Trimmed</button></div>
          <button class="btn btn-sm">Put most people first</button>
        </div>` +
        `<div class="states">
          <div class="state"><button class="tt-handle" aria-label="Move theme">${icon("grip-vertical")}</button><small>Handle rest</small></div>
          <div class="state"><button class="tt-handle is-hover" aria-label="Move theme">${icon("grip-vertical")}</button><small>hover</small></div>
          <div class="state"><button class="tt-handle is-pressed" aria-label="Move theme">${icon("grip-vertical")}</button><small>pressed</small></div>
          <div class="state"><button class="tt-handle is-focus" aria-label="Move theme">${icon("grip-vertical")}</button><small>focus</small></div>
          <div class="state"><button class="tt-handle" disabled aria-label="Move theme">${icon("grip-vertical")}</button><small>disabled</small></div>
        </div>` +
        `<div class="tt-stack">
          <div class="tt-stack-row">
            <div class="tt-row-head">
              <button class="tt-handle" aria-label="Combine or reorder Cost">${icon("grip-vertical")}</button>
              <div class="tt-theme-meta">
                <button class="tt-theme-name-btn">Cost</button>
                <span class="tt-theme-count">2 people, 2 quotes</span>
              </div>
            </div>
            <div class="tt-stack-cell">
              <span class="tt-stack-person">P01</span>
              <div class="tt-quote">
                <div class="tt-quote-side">
                  <button class="tt-play" aria-label="Play quote">${icon("play")}</button>
                  <button class="tt-handle" aria-label="Move quote">${icon("grip-vertical")}</button>
                </div>
                <div class="tt-quote-body">
                  <p class="tt-quote-text">Um, the bus fare is too high every morning.</p>
                  <div class="tt-quote-meta"><span>INT-01</span><span class="mono">0:12–0:18</span></div>
                  <div class="tt-quote-foot">
                    <span class="tt-more-count">1 more</span>
                    <button class="btn btn-sm btn-quiet">Show another quote</button>
                    <button class="tt-quote-menu-btn" aria-label="Quote actions">${icon("ellipsis")}</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="tt-new-theme-drop is-drop-active">${icon("plus")}<span>New theme</span></div>
        </div>`,
      ),
    ),
    group(
      "Theme table saving and defense proof pack",
      onPage(
        `<div class="tt-controls">
          <div class="split rev-split">
            <button class="btn btn-primary">Save as Word</button>
            <button class="btn btn-primary" aria-label="Other ways to save" title="Other ways to save">${icon("chevron-down")}</button>
          </div>
          <div class="glass menu rev-menu" style="position:relative;left:0;top:0;">
            <button>${icon("message-square-text")}<span>Save as Excel (.csv)</span></button>
            <button>${icon("audio-lines")}<span>Save defense proof pack</span></button>
            <button>${icon("copy")}<span>Note for Chapter 3</span></button>
          </div>
        </div>
        <div class="glass thick rev-side" style="position:relative;inset:auto;width:360px;max-width:100%;" aria-label="Note for Chapter 3">
          <div class="rev-side-head">
            <h2>Note for Chapter 3</h2>
            <button class="round round-sm" aria-label="Close" title="Close">${icon("x")}</button>
          </div>
          <div class="rev-side-body">
            <p class="rev-ch3-text">${chapterNoteText(SAMPLE_NOTE)}</p>
            ${chapterNoteLeftOut(SAMPLE_NOTE).map((line) => `<p class="rev-ch3-line">${line}</p>`).join("")}
            <p class="rev-ch3-line" role="alert">Copy failed. Select the note and press Ctrl+C.</p>
            <p class="rev-ch3-line">Talaris counts these from what you did. Change the words to fit your paper.</p>
          </div>
          <div class="rev-side-footer">
            <span>4 interviews</span>
            <button class="btn btn-primary btn-sm">${icon("copy")}Copy</button>
          </div>
        </div>
        <div class="glass thick rev-side" style="position:relative;inset:auto;width:360px;max-width:100%;" aria-label="Note for Chapter 3 with nothing to count">
          <div class="rev-side-head">
            <h2>Note for Chapter 3</h2>
            <button class="round round-sm" aria-label="Close" title="Close">${icon("x")}</button>
          </div>
          <div class="rev-side-body">
            <p class="rev-ch3-line">Nothing to count yet. Label and lock a quote to write the note.</p>
          </div>
        </div>
        <div class="glass thick rev-side" style="position:relative;inset:auto;width:360px;max-width:100%;" aria-label="Defense proof pack">
          <div class="rev-side-head">
            <h2>${icon("audio-lines")} <span>Defense proof pack</span></h2>
            <button class="round round-sm" aria-label="Close" title="Close">${icon("x")}</button>
          </div>
          <div class="rev-side-body">
            <div class="plate plate-stack">
              <div class="warning">
                ${icon("triangle-alert")}
                <div class="grow">
                  <span class="row-title">The clips are your participants\u2019 real voices</span>
                  <span class="row-sub">Give them only to your panel, and check that your consent form allows it.</span>
                </div>
              </div>
            </div>
            <p class="section-label">In the folder</p>
            <div class="plate plate-stack">
              <div class="row">${icon("message-square-text")}<div class="grow"><span class="row-title">Theme table.docx</span><span class="row-sub">Each quote names its clip</span></div></div>
              <div class="row">${icon("audio-lines")}<div class="grow"><span class="row-title">4 sound clips</span><span class="row-sub">0:42 of sound, hidden names silenced</span></div></div>
            </div>
          </div>
          <div class="rev-side-footer">
            <span class="grow"></span>
            <button class="btn btn-primary">Save proof pack</button>
          </div>
        </div>
        <div class="glass notice" role="alert">
          <div class="notice-title"><span class="danger-icon">${icon("triangle-alert")}</span>Theme table.docx is open in Word</div>
          <p class="notice-copy">Close it there, then try again. Nothing in Talaris changed.</p>
          <div class="notice-actions">
            <button class="btn btn-sm btn-primary">Try again</button>
            <button class="btn btn-sm">Save a copy</button>
          </div>
        </div>`,
      ),
    ),
    group("Study cues", onPage(studyStates())),
    group("Screen guide", onPage(guides())),
    group("Screen guide tip", onPage(`<span class="guide-anchor" style="margin:0 0 60px 200px"><span class="glass rev-cap"><button class="round rev-cap-icon" title="Help and guide" aria-label="Help">${icon("circle-help")}</button></span>${renderGuideHint()}</span>`)),
    group("Ask AI", onPage(askSheets(theme))),
    group(
      "Ask AI status",
      `<div class="glass rev-cap">${askButton(false, undefined)}${askButton(false, { app: "ChatGPT", state: "asking" })}${askButton(false, { app: "ChatGPT", state: "ready", count: 3 })}</div>`,
    ),
    group("Icons", onPage(`<div class="tags">${iconNames.map((n) => `<span title="${n}">${icon(n)}</span>`).join("")}</div>`)),
  ].join("");
}

for (const column of document.querySelectorAll<HTMLElement>(".column")) {
  column.innerHTML = page(column.dataset.theme as "light" | "dark");
  const query = column.querySelector<HTMLInputElement>(".rev-find input");
  if (query) query.value = "library";
  bendGlass(column, { overText: false });
}

const body = document.body;
document.getElementById("wall")!.onchange = (e) => {
  body.classList.remove("wall-art", "wall-plain", "wall-worst");
  body.classList.add(`wall-${(e.target as HTMLSelectElement).value}`);
};
for (const [id, cls] of [["clearest", "clearest"], ["solid", "solid"], ["reduced", "reduced-motion"]] as const) {
  document.getElementById(id)!.onchange = (e) => {
    for (const column of document.querySelectorAll(".column")) column.classList.toggle(cls, (e.target as HTMLInputElement).checked);
  };
}
