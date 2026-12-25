import { formatClock } from "./api.ts";
import { isSettled, resolveKeyMoments, studyTarget, turnNeedsSpeaker, type StudyTarget } from "./check-quotes.ts";
import { icon } from "./icons.ts";
import { escapeHtml, jobDisplayName } from "./panel-view.ts";
import type {
  CueKind,
  JobDetailDto,
  MarkContextDto,
  StudyDto,
  TurnDto,
} from "./types.ts";

export interface StudyUiState {
  mode: "list" | "preview" | "times";
  /** The lines the open preview shows, which are the only lines it may copy. */
  shown: string;
  /** What those lines were made from. */
  stamp: string;
  copyFailed: string | null;
  /** The transcript arrived while the times preview was open. */
  textReady: boolean;
  /** The cue's own quote, for a passage that holds more than one. */
  highlightId: string | null;
  /** The turn that quote was opened in. */
  highlightTurn?: number;
  /** The shown lines may no longer match, and could not be or were not compared. */
  unchecked?: boolean;
  /** Where Transcript and Escape put the reader again. */
  back: {
    selectedTurnIndex: number | null;
    selectedWordRange: { first: number; last: number } | null;
    showMarkedOnly: boolean;
    scrollTop: number;
    playMs: number;
  };
}

export const STUDY_REFUSAL = {
  ambiguous: "Select the words you mean first. If two quotes have the same words, take one out in the transcript.",
  covered: "These words cross a quote. Select the whole quote first.",
};

/** Why Sounds right has nothing to do here; it offers Q only where Q works. */
export function studyDoneHint({ quote, refusal }: StudyTarget): string {
  if (quote) return "Already locked.";
  return refusal ? STUDY_REFUSAL[refusal] : "Already checked. Press Q to quote it.";
}

export const CUE_LABEL: Record<CueKind, string> = {
  revisit: "Revisit",
  exam_hint: "Exam hint",
};

/** The passage a mark points at, by the same rule the key moments use. */
export function turnForMark(detail: JobDetailDto, markMs: number): number | null {
  const key = detail.key_moments?.find((m) => m.source === "marked" && m.time_ms === markMs);
  if (key) return key.turn_index;
  const [found] = resolveKeyMoments({
    ...detail,
    key_moments: undefined,
    marks: [{ offset_ms: markMs, created_unix_ms: 0 }],
  });
  return found?.turn_index ?? null;
}

function contextRows(contexts: MarkContextDto[], detail: JobDetailDto): string {
  return contexts
    .map((c) => {
      const turn = turnForMark(detail, c.mark_ms);
      const silent = c.end_ms <= c.start_ms;
      const past = c.past_sound ? ". The sound stops before this mark" : "";
      return `<div class="study-row">
        <button class="btn btn-sm" data-action="study-context" data-start-ms="${c.start_ms}" data-end-ms="${c.end_ms}"${turn === null ? "" : ` data-turn-index="${turn}"`}${silent ? " disabled" : ""}>${icon("play")}<span>From ${formatClock(c.start_ms)}</span></button>
        <span class="study-meta">${icon("bookmark")}<span>Marked at ${formatClock(c.mark_ms)}${past}</span></span>
      </div>`;
    })
    .join("");
}

/** The mark times offered while the text is still being made. */
export function renderWaitingMarks(study: StudyDto | null, detail: JobDetailDto): string {
  if (!study || study.contexts.length === 0 || !detail.has_audio) return "";
  return `<section class="study-waiting" aria-label="Your marks">
    <div class="plate plate-stack">${contextRows(study.contexts, detail)}</div>
    <div class="rev-wait-actions">
      <button class="btn btn-primary" data-action="study-times">Preview times</button>
    </div>
  </section>`;
}

export function renderStudyPreview(
  ui: StudyUiState,
  study: StudyDto,
  detail: JobDetailDto,
  redactions: string[],
): string {
  const times = ui.mode === "times";
  const current = times ? study.times_text : study.text;
  // Lines that could not be read again cannot be compared with what is shown.
  const unread = Boolean(ui.unchecked || study.stale || (!times && study.error));
  const stale = unread || current !== ui.shown || ((times ? study.times_stamp : study.stamp) ?? "") !== ui.stamp;
  const hidden = redactions
    .map(
      (term, index) =>
        `<button class="tag" data-action="study-unhide" data-index="${index}" data-term="${escapeHtml(term)}" aria-label="Stop hiding ${escapeHtml(term)}">${escapeHtml(term)}${icon("x")}</button>`,
    )
    .join("");
  const hideField = times
    ? ""
    : `<p class="section-label">Hide a word or name</p>
      <div class="plate plate-stack">
        <div class="tags">${hidden}<input id="rev-study-redaction" type="text" placeholder="Add a name" aria-label="Hide a word or name" /></div>
      </div>`;
  const staleNote = stale
    ? `<p class="km-why is-unclear" role="alert">${icon("triangle-alert")}<span>${unread ? "These lines need checking again. Refresh the preview before you copy." : `${times ? "Your marks changed." : "A passage changed or was taken out."} Refresh the preview to see the current lines.`}</span></p>`
    : "";
  // Copying by hand is safe only for lines that still match.
  const failed = ui.copyFailed && !stale
    ? `<p class="km-why is-unclear" role="alert">${icon("triangle-alert")}<span>${escapeHtml(ui.copyFailed)} Select the lines above to copy them yourself.</span></p>`
    : "";
  const primary = stale
    ? `<button class="btn btn-primary" data-action="study-refresh">Refresh preview</button>`
    : ui.shown
      ? `<button class="btn btn-primary" data-action="study-copy">${icon("copy")}<span>${times ? "Copy times" : "Copy study cues"}</span></button>`
      : "";
  // Review may reload the interview before it hears that the text arrived.
  const ready = ui.textReady || (times && detail.has_raw_transcript)
    ? `<div class="rev-state-card" role="status">
        <p>The transcript is ready.</p>
        <div class="rev-state-actions"><button class="btn" data-action="study-open-transcript">Open transcript</button></div>
      </div>`
    : "";

  return `<div class="rev-page study-page">
    <button class="btn btn-quiet btn-sm study-back" data-action="study-back">${icon("chevron-left")}<span>${times ? "Back" : "Study cues"}</span></button>
    <h1 class="rev-display">${times ? "Your mark times" : "Preview study cues"}</h1>
    <p class="rev-subtitle">${escapeHtml(jobDisplayName(detail))}</p>
    ${ready}
    ${staleNote}
    ${
      // Outdated lines could still name someone just hidden, and can be selected.
      stale
        ? ""
        : `<div class="plate study-preview"><pre class="study-lines" tabindex="0" aria-label="Lines that will be copied">${escapeHtml(ui.shown || "Nothing to copy.")}</pre></div>`
    }
    <p class="study-warning">${icon("triangle-alert")}<span>${times ? "Only times are copied, no words. Other apps can read the clipboard." : "Check for names before pasting. Other apps can read the clipboard."}</span></p>
    ${hideField}
    ${failed}
    <div class="study-actions">${primary}</div>
  </div>`;
}

function renderChoice(
  ui: StudyUiState & { selectedWordRange: { first: number; last: number } | null },
  study: StudyDto,
  detail: JobDetailDto,
  turn: TurnDto,
  secondListenOpen: boolean,
  hinted: boolean,
): string {
  if (study.error || study.stale) return "";
  const target = studyTarget(detail, turn.index, ui.highlightId, ui.selectedWordRange)!;
  const highlight = target.quote;
  const locked = Boolean(highlight?.checked);
  const cue = study.cues.find((c) => c.highlight === highlight?.id);
  // The passage's hint answers the last key, often in these same words.
  const note = (text: string) => (hinted ? "" : `<p class="study-note">${escapeHtml(text)}</p>`);

  if (!detail.has_audio) return note("Find the sound file before adding a passage.");
  if (turnNeedsSpeaker(turn)) return note("Check who is speaking first.");
  if (secondListenOpen) return note("Choose between the two listens first.");
  if (target.refusal) return note(STUDY_REFUSAL[target.refusal]);
  if (!highlight) {
    const settled = isSettled(detail, target.passage.first, target.passage.last);
    return note(
      settled
        ? "This passage is already checked. Press Q to quote it."
        : "Play the passage to the end, choose Sounds right, and quote it with Q.",
    );
  }
  // Q would take this quote out, so it is not offered here.
  if (!highlight.id || !locked) return note("Play the passage to the end, then choose Sounds right.");
  const choice = (kind: CueKind) =>
    `<button class="btn btn-sm study-kind" data-action="study-choose" data-highlight-id="${escapeHtml(highlight.id!)}" data-kind="${kind}" aria-pressed="${Boolean(cue?.current && cue.kind === kind)}">${cue?.current && cue.kind === kind ? icon("check") : ""}<span>${CUE_LABEL[kind]}</span></button>`;
  const changed = cue && !cue.current ? note("This passage changed. Play it to the end, then choose again.") : "";
  return `${changed}<div class="study-choice" role="group" aria-label="Add this passage as">
    <span class="section-label">Add as</span>
    ${choice("revisit")}
    ${choice("exam_hint")}
  </div>`;
}

export function renderStudyList(
  ui: StudyUiState,
  study: StudyDto,
  detail: JobDetailDto,
  turn: TurnDto | null,
  turnHtml: string,
  options: {
    secondListenOpen: boolean;
    fixing: boolean;
    hinted?: boolean;
    selectedWordRange?: { first: number; last: number } | null;
  },
): string {
  const current = study.stale ? [] : study.cues.filter((c) => c.current);
  const rows = study.cues
    .map((cue) => {
      const time = formatClock(cue.start_ms);
      const state = cue.current
        ? `<span class="study-meta">${escapeHtml(CUE_LABEL[cue.kind])}</span>`
        : `<span class="study-meta is-changed">${icon("triangle-alert")}<span>${escapeHtml(CUE_LABEL[cue.kind])}. Changed. Check it again</span></span>`;
      return `<div class="study-row">
        <button class="btn-link mono" data-action="study-open-cue" data-highlight-id="${escapeHtml(cue.highlight)}" data-first="${cue.first}" aria-label="Show passage at ${time}">${time}</button>
        ${state}
        <button class="btn btn-sm btn-quiet study-remove" data-action="study-remove" data-highlight-id="${escapeHtml(cue.highlight)}" aria-label="Remove the cue at ${time}">Remove</button>
      </div>`;
    })
    .join("");
  const list = study.stale
    ? `<div class="rev-state-card" role="alert">
        <h2>The list needs refreshing</h2>
        <p>Your change was saved, but the list could not be read again.</p>
        <div class="rev-state-actions"><button class="btn" data-action="study-reload">Refresh list</button></div>
      </div>`
    : study.error
    ? `<div class="rev-state-card" role="alert">
        <h2>The Study cues list cannot be read</h2>
        <p>Your recording and transcript are not affected.</p>
      </div>`
    : rows
      ? `<div class="plate plate-stack">${rows}</div>`
      : `<p class="study-note">Nothing included yet. Check and quote a passage, then choose Revisit or Exam hint.</p>`;
  const marks = study.contexts.length
    ? `<p class="section-label">Your marks</p>
      <div class="plate plate-stack">${contextRows(study.contexts, detail)}</div>`
    : `<p class="study-note">No marks here. Select any passage.</p>`;
  const position = turn ? detail.turns.findIndex((t) => t.index === turn.index) : -1;
  const passage = turn
    ? `<div class="study-nav">
        <span class="section-label grow">Passage</span>
        <button class="btn btn-sm btn-quiet" data-action="study-step" data-step="-1"${position <= 0 ? " disabled" : ""}>Previous passage</button>
        <button class="btn btn-sm btn-quiet" data-action="study-step" data-step="1"${position >= detail.turns.length - 1 ? " disabled" : ""}>Next passage</button>
      </div>
      ${turnHtml}
      ${renderChoice(
        { ...ui, selectedWordRange: options.selectedWordRange ?? null },
        study,
        detail,
        turn,
        options.secondListenOpen,
        Boolean(options.hinted),
      )}`
    : `<p class="study-note">This transcript has no words yet.</p>`;
  const preview =
    current.length > 0 && !options.fixing
      ? `<div class="study-actions"><button class="btn btn-primary" data-action="study-preview">Preview study cues</button></div>`
      : "";

  return `<div class="rev-page study-page">
    <button class="btn btn-quiet btn-sm study-back" data-action="study-back">${icon("chevron-left")}<span>Transcript</span></button>
    <h1 class="rev-display">Study cues</h1>
    <p class="rev-subtitle" role="status">${study.stale ? "" : `${current.length} included, `}${escapeHtml(jobDisplayName(detail))}</p>
    ${list}
    ${marks}
    ${passage}
    ${preview}
  </div>`;
}
