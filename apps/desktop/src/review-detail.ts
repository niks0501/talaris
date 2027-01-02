import { detailsButton } from "./details.ts";
import { formatClock } from "./api.ts";
import {
  type OpenPair,
  type Passage,
  coveredWords,
  fixesForTurn,
  isHeard,
  isSettled,
  keyMomentForTurn,
  keyMomentSourceText,
  layoutPins,
  quoteCovering,
  quoteInHand,
  inOrder,
  listenWaitText,
  openPairs,
  studyTarget,
  passageInHand,
  queueTimeText,
  showsWholeLines,
  stillListening,
  turnNeedsSpeaker,
  turnWords,
  wholeLines,
} from "./check-quotes.ts";
import { icon } from "./icons.ts";
import {
  failedTranscription,
  escapeHtml,
  jobDisplayName,
  pluralize,
  voiceRibbonSvg,
} from "./panel-view.ts";
import { renderStudyList, renderStudyPreview, renderWaitingMarks } from "./study-view.ts";
import { TIP_IDS, isTipVisible } from "./practice.ts";
import { findPart, matches, transcriptTurns, type Hit } from "./review-find.ts";
import { highlightPick, highlightsButton } from "./review-highlights.ts";
import type { Part } from "./review-draw.ts";
import { canOpenThemeTable } from "./theme-table.ts";
import type {
  AppSnapshotDto,
  FixDto,
  HighlightDto,
  JobDetailDto,
  JobSummaryDto,
  TurnDto,
} from "./types.ts";
import type { ReviewUiState } from "./review-view.ts";

/** What the button that turns this interview's sound into text says, when it can. */
export function transcribeOffer(
  snapshot: AppSnapshotDto,
  detail: JobDetailDto,
): "Go on" | "Transcribe" | null {
  const summary = snapshot.jobs.find((j) => j.job_id === detail.job_id);
  const failed = snapshot.queue.status === "failed" && snapshot.queue.paused_job_id === detail.job_id;
  const offered =
    detail.has_audio &&
    !detail.has_raw_transcript &&
    !summary?.has_raw_transcript &&
    (failed || (!summary?.transcribing && !summary?.queued && summary?.recording_status !== "recording"));
  if (!offered) return null;
  return failed || summary?.paused ? "Go on" : "Transcribe";
}

export function speakerRoleIndex(turn: TurnDto, speakers: string[]): 0 | 1 | 2 {
  const label = (turn.speaker ?? "").toLowerCase();
  const code = (turn.participant_code ?? "").toLowerCase();
  if (label === "interviewer" || code === "int" || (!label && !code)) return 0;
  const participants = speakers.filter((s) => s.toLowerCase() !== "interviewer");
  const pos = participants.indexOf(turn.speaker ?? "");
  if (pos >= 0) return pos % 2 === 0 ? 1 : 2;
  return 1;
}

export function speakerDisplayCode(turn: TurnDto, isLocked = false): string {
  const base = turn.participant_code || turn.speaker || "Speaker";
  if (turn.speaker_unsure && !isLocked && (turn.participant_code || turn.speaker)) {
    return `${base}?`;
  }
  return base;
}

export function durationWord(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} second${totalSec === 1 ? "" : "s"}`;
  const mins = Math.round(totalSec / 60);
  return `${mins} minute${mins === 1 ? "" : "s"}`;
}

function detailSubtitle(detail: JobDetailDto, summary: JobSummaryDto | undefined): string {
  const parts: string[] = [durationWord(detail.duration_ms)];
  const participants = detail.speakers.filter((s) => s.toLowerCase() !== "interviewer").length;
  if (participants > 0) parts.push(pluralize(participants, "participant"));
  if (detail.marks.length > 0) parts.push(pluralize(detail.marks.length, "mark"));
  if (summary?.has_raw_transcript === false && summary.transcribing) {
    const pct = summary.chunks_total > 0 ? Math.round((summary.chunks_done / summary.chunks_total) * 100) : 0;
    parts.push(`Transcribing, ${pct}%`);
  }
  return parts.join(", ");
}

function highlightTurnText(text: string, highlights: HighlightDto[]): string {
  let out = escapeHtml(text);
  for (const hl of highlights) {
    const needle = escapeHtml(hl.text);
    if (needle && out.includes(needle)) {
      out = out.replace(needle, `<mark>${needle}</mark>`);
    }
  }
  return out;
}

function lastWord(text: string): string {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function firstWord(text: string): string {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts[0] ?? "";
}

function turnOverlapsHighlight(turn: TurnDto, hl: HighlightDto): boolean {
  return hl.first <= turn.last_word && hl.last >= turn.first_word;
}

export function studyMasks(ui: ReviewUiState, jobId: string): string[] {
  return ui.studyHidden?.get(jobId) ?? [];
}

function renderTurnBubble(
  turn: TurnDto,
  nextTurn: TurnDto | undefined,
  detail: JobDetailDto,
  ui: ReviewUiState,
): string {
  const canFixBoundary = Boolean(nextTurn && nextTurn.speaker !== turn.speaker);
  if (ui.fixingBoundary && nextTurn && canFixBoundary) {
    const nextCode = speakerDisplayCode(nextTurn);
    const inHand = passageInHand(detail, turn.index, ui.selectedWordRange)!;
    const covered = coveredWords(detail, inHand);
    const giveWord = lastWord(turn.text);
    const takeWord = firstWord(nextTurn.text);
    const give = covered.has(turn.last_word) ? "the last word" : `\u201c${escapeHtml(giveWord)}\u201d`;
    const nextCovered = coveredWords(detail, passageInHand(detail, nextTurn.index, null)!);
    const take = nextCovered.has(nextTurn.first_word) ? "the first word" : `\u201c${escapeHtml(takeWord)}\u201d`;
    return `<div class="glass bubble rev-bubble" role="group" aria-label="Fix the speaker change">
      <button data-action="move-word-next" data-turn-index="${turn.index}"${giveWord ? "" : " disabled"}>${icon("arrow-down")}<span>Give ${give} to ${escapeHtml(nextCode)}</span></button>
      <button data-action="replay-boundary" data-turn-index="${turn.index}"${detail.has_audio ? "" : " disabled"}>${icon("play")}<span>Hear the change</span></button>
      <button data-action="move-word-prev" data-turn-index="${turn.index}"${takeWord ? "" : " disabled"}>${icon("arrow-up")}<span>Take ${take} back</span></button>
      <button data-action="toggle-fix" aria-label="Done" title="Done">${icon("check")}</button>
    </div>`;
  }

  const passage = passageInHand(detail, turn.index, ui.selectedWordRange)!;
  const target = ui.study ? studyTarget(detail, turn.index, ui.study.highlightId, ui.selectedWordRange) : null;
  const state = target
    ? passageState(detail, passage, target.quote, Boolean(target.refusal))
    : passageState(detail, passage);
  const playing = ui.playingTurn === turn.index;
  const fixWordsEnabled = ui.fixWordsEnabled ?? true;
  const button = (action: string, iconName: Parameters<typeof icon>[0], label: string, key: string, extra = "") =>
    `<button data-action="${action}" data-turn-index="${turn.index}"${extra}>${icon(iconName)}<span>${label}</span><kbd>${key}</kbd></button>`;
  const playBtn = button(
    "play-passage",
    playing ? "pause" : "play",
    playing ? "Stop" : state.heard ? "Replay" : "Play",
    "Space",
    detail.has_audio ? "" : " disabled",
  );
  const rightBtn = detail.has_audio
    ? button(
        "sounds-right",
        state.locked ? "lock" : state.settled ? "circle-check" : "check",
        state.locked ? "Locked" : state.settled ? "Checked" : "Sounds right",
        "Enter",
      )
    : "";
  const quoteBtn = button("quote-passage", "quote", state.quote ? "Quoted" : "Quote", "Q", ` aria-pressed="${Boolean(state.quote)}"`);
  const fixBtn = fixWordsEnabled
    ? button("open-fix-words", "pencil", "Fix", "F", detail.has_audio ? "" : " disabled")
    : "";

  return `<div class="glass bubble rev-bubble" role="group" aria-label="This passage">
    ${playBtn}
    ${rightBtn}
    ${quoteBtn}
    ${fixBtn}
    ${ui.study || ui.isPractice ? "" : `<button data-action="open-study" data-turn-index="${turn.index}">${icon("list")}<span>Study cues</span></button>`}
    ${canFixBoundary ? `<button data-action="toggle-fix">${icon("chevrons-up-down")}<span>Fix the change below</span></button>` : ""}
  </div>`;
}

function voiceCountWords(count: number): string {
  if (count === 1) return "one voice";
  if (count === 2) return "two voices";
  if (count === 3) return "three voices";
  return `${count} voices`;
}

function renderWhoScreen(detail: JobDetailDto): string {
  const speakers =
    detail.speakers.length > 0 ? detail.speakers : ["Interviewer", "Participant 1"];
  const guessed = Boolean(detail.speakers_guessed);
  const title = `Who is in ${jobDisplayName(detail)}?`;
  const subtitle = guessed
    ? `Talaris heard ${voiceCountWords(speakers.length)}. Check them once.`
    : "Give each person a code. You confirm who spoke each time you lock a quote.";

  const rows = speakers
    .map((label, idx) => {
      const isInterviewer = label.toLowerCase() === "interviewer";
      const fallback = isInterviewer ? "INT" : `P${String(idx === 0 ? 1 : idx).padStart(2, "0")}`;
      const code = detail.participant_codes[label] ?? fallback;
      const sample = detail.speaker_samples?.[label];
      const subText = sample?.text
        ? `\u201c${sample.text}\u201d`
        : isInterviewer
          ? "Usually you"
          : "A code, never a real name";
      const trailing =
        guessed && isInterviewer
          ? `<span class="who-badge">INT</span>`
          : `<input class="who-code" type="text" maxlength="12" value="${escapeHtml(code)}" data-who-label="${escapeHtml(label)}" aria-label="Participant code" />`;

      if (guessed) {
        return `<div class="who-row who-row-guessed">
          <button class="round round-sm" data-action="play-voice-sample" data-speaker="${escapeHtml(label)}" aria-label="Hear voice ${idx + 1}" title="Hear voice ${idx + 1}"${detail.has_audio && sample ? "" : " disabled"}>${icon("play")}</button>
          <div class="who-row-meta">
            <span class="row-title">Voice ${idx + 1}</span>
            <span class="who-sample">${escapeHtml(subText)}</span>
          </div>
          ${trailing}
        </div>`;
      }

      return `<div class="who-row">
        <span class="row-title">${escapeHtml(label)}</span>
        <input class="who-code" type="text" maxlength="12" value="${escapeHtml(code)}" data-who-label="${escapeHtml(label)}" aria-label="Code for ${escapeHtml(label)}" />
      </div>`;
    })
    .join("");

  const extraSwap =
    guessed && speakers.length >= 2
      ? `<button class="btn btn-quiet btn-sm" data-action="swap-voices"><span>Swap the voices</span></button>`
      : "";

  return `<div class="rev-page">
    <h1 class="rev-display">${escapeHtml(title)}</h1>
    <p class="rev-subtitle">${escapeHtml(subtitle)}</p>
    <div class="who-form">
      <div class="plate plate-stack">${rows}</div>
      <div class="rev-state-actions">
        <button class="btn btn-primary" data-action="save-who">${guessed ? "Start checking" : "Save"}</button>
        ${extraSwap}
        <button class="btn btn-quiet btn-sm" data-action="close-who">Cancel</button>
      </div>
      <p class="who-foot">Codes go into the table and every saved file.</p>
    </div>
  </div>`;
}

/** Study cues cannot tell which words are meant, so none are asked about. */
function noPassageInHand(detail: JobDetailDto, turnIndex: number, ui: ReviewUiState): boolean {
  if (!ui.study) return false;
  return studyTarget(detail, turnIndex, ui.study.highlightId, ui.selectedWordRange)?.refusal === "ambiguous";
}

/** What the margin says about the second listen of the passage in hand. */
function renderSecondListenCard(
  turn: TurnDto,
  detail: JobDetailDto,
  ui: ReviewUiState,
  passage: Passage,
  inHand: boolean,
  quoted: boolean,
): string {
  const line = (text: string) => `<p class="sl-hint">${escapeHtml(text)}</p>`;
  if (noPassageInHand(detail, turn.index, ui)) return "";
  const pairs = openPairs(detail, passage);
  if (pairs.length === 0) {
    if (stillListening(detail, passage)) {
      if (!inHand && !quoted) return "";
      const waits = listenWaitText(detail);
      return line(waits || "Listening again to this passage. You can go on.");
    }
    const agreed = detail.second_listen?.windows.some(
      (w) => w.status === "done" && w.outcome === "agree" && w.turn_indices.includes(turn.index),
    );
    return agreed ? `<div class="sl-agree">${icon("circle-check")}<span>Both listens agree</span></div>` : "";
  }
  if (!inHand) return "";
  if (!isHeard(detail, passage.first, passage.last)) {
    return line("Listen first. Then both readings appear.");
  }
  if (ui.fixTurnIndex === turn.index) return line("The two readings wait while you fix the words.");
  if (!showsWholeLines(pairs, passage)) {
    const left = pairs.length === 1 ? "1 word" : `${pairs.length} words`;
    return line(`Which did you hear? ${left} left.`);
  }
  const lines = wholeLines(detail, passage, pairs);
  const options = inOrder(lines.first, lines.second)
    .map(
      (r, at) => `<button class="sl-opt" data-action="pick-reading" data-turn-index="${turn.index}" data-side="${r.side}">
      <span class="sl-opt-body"><b>${escapeHtml(r.text)}</b></span>
      <kbd>${at + 1}</kbd>
    </button>`,
    )
    .join("");
  const cantTell = pairs.some((p) => p.words.length > 0)
    ? `<div class="sl-actions"><button class="btn btn-sm btn-quiet" data-action="cant-tell" data-turn-index="${turn.index}">Can\u2019t tell<kbd>3</kbd></button></div>`
    : "";
  return `<div class="sl-card" role="group" aria-label="Which line did you hear?">
    <div class="sl-card-head"><span>Which did you hear?</span></div>
    ${options}
    ${cantTell}
  </div>`;
}

/** Both readings where the word stands. The first open pair takes the keys. */
function renderPair(turn: TurnDto, pair: OpenPair, at: number): string {
  const next = at === 0;
  const key = (n: number) => (next ? `<kbd>${n}</kbd>` : "");
  const readings = inOrder(pair.first, pair.second)
    .map(
      (r, i) =>
        `<button data-action="pick-reading" data-turn-index="${turn.index}" data-pair="${at}" data-side="${r.side}">${escapeHtml(r.text)}${key(i + 1)}</button>`,
    )
    .join("");
  const cantTell =
    pair.words.length > 0
      ? `<button class="rev-pair-none" data-action="cant-tell" data-turn-index="${turn.index}" data-pair="${at}">Can\u2019t tell${key(3)}</button>`
      : "";
  return `<span class="rev-pair${next ? " is-next" : ""}" role="group" aria-label="Which did you hear?">${readings}${cantTell}</span>`;
}

/** What the passage in hand holds back, and what it asks. */
interface Asking {
  covered: Map<number, number>;
  pairs: OpenPair[];
}

function renderTurnTextContent(
  turn: TurnDto,
  detail: JobDetailDto,
  ui: ReviewUiState,
  turnHighlights: HighlightDto[],
  asking: Asking,
  hit?: Hit,
): string {
  const words = turnWords(detail, turn);
  const activeSel = ui.selectedWordRange;
  const activeWord = ui.isListening ? (ui.activeWordIndex ?? null) : null;
  if (words.length === 0) return highlightTurnText(turn.text, turnHighlights);

  return words
    .map((w) => {
      const added = asking.pairs
        .map((p, at) => (p.words.length === 0 && p.anchor === w.index ? ` ${renderPair(turn, p, at)}` : ""))
        .join("");
      const at = asking.pairs.findIndex((p) => p.words.includes(w.index));
      const pair = asking.pairs[at];
      if (pair) {
        return pair.words[0] === w.index ? renderPair(turn, pair, at) + added : added;
      }
      const classes = ["rev-word"];
      if (hit && w.index >= hit.first && w.index <= hit.last) classes.push("is-found");
      if (w.unclear) classes.push("is-unclear");
      if (w.fixed) classes.push("is-fixed");
      if (w.hidden) classes.push("is-hidden");
      if (activeWord === w.index) classes.push("is-now");
      const inQuote = turnHighlights.some((h) => w.index >= h.first && w.index <= h.last);
      const inSel = activeSel && w.index >= activeSel.first && w.index <= activeSel.last;
      if (inQuote || inSel) classes.push("is-sel");
      const where = `data-word-index="${w.index}" data-turn-index="${turn.index}"`;
      const width = asking.covered.get(w.index);
      if (width !== undefined) {
        const covered = classes.filter((c) => c !== "is-unclear" && c !== "is-fixed").join(" ");
        return `<span class="${covered} rev-cover" ${where} style="width:${width}ch"><span class="sr-only">covered until heard</span></span>${added}`;
      }
      const quote = turnHighlights.find((h) => w.index >= h.first && w.index <= h.last) ?? turnHighlights[0];
      if (quote && isHidingNames(ui, turn, turnHighlights) && (inQuote || w.hidden)) {
        return `<button type="button" class="${classes.join(" ")}" data-action="toggle-hidden-word" ${where} data-highlight-index="${quote.index}" aria-pressed="${w.hidden}">${escapeHtml(w.text)}</button>${added}`;
      }
      return `<span class="${classes.join(" ")}" ${where}>${escapeHtml(w.text)}</span>${added}`;
    })
    .filter(Boolean)
    .join(" ");
}

function isHidingNames(ui: ReviewUiState, turn: TurnDto, turnHighlights: HighlightDto[]): boolean {
  return ui.hidingTurn === turn.index && ui.selectedTurnIndex === turn.index && turnHighlights.length > 0;
}

/** The six states of a passage, each with its own words, icon and colour. */
function passageState(
  detail: JobDetailDto,
  passage: Passage,
  quote = quoteCovering(detail, passage),
  refused = false,
) {
  const reopened = Boolean(quote?.checked) && openPairs(detail, passage).length > 0;
  const locked = Boolean(quote?.checked) && !reopened;
  const heard = isHeard(detail, passage.first, passage.last);
  const settled = locked || (!quote && !refused && isSettled(detail, passage.first, passage.last));
  const [kind, iconName, label]: [string, Parameters<typeof icon>[0], string] = reopened
    ? ["is-waiting", "quote", "Quote, one word to hear"]
    : quote
    ? locked
      ? ["is-locked", "lock", "Quote, locked"]
      : heard
        ? ["is-quoted", "quote", "Quote, not locked yet"]
        : ["is-waiting", "quote", "Quote, listen to lock"]
    : settled
      ? ["is-locked", "circle-check", "Checked, not a quote"]
      : heard
        ? ["is-heard", "check", "Heard. Do the words match?"]
        : ["", "play", "Not heard yet"];
  return { quote, locked, heard, settled, kind, iconName, label };
}

/** Why a passage is waiting; nothing once it has been dealt with. */
function waitingReason(detail: JobDetailDto, turn: TurnDto, passage: Passage, settled: boolean) {
  if (settled) return "";
  const moment = keyMomentForTurn(detail, turn.index);
  const queued = detail.queue?.find(
    (q) => q.turn_index === turn.index && q.first <= passage.last && q.last >= passage.first,
  );
  const [kind, iconName, text]: [string, Parameters<typeof icon>[0], string] | ["", "quote", ""] =
    moment && !moment.locked
      ? [moment.source, moment.source === "marked" ? "bookmark" : "audio-lines", keyMomentSourceText(moment.source)]
      : queued?.kind === "quote"
        ? ["quote", "quote", "You are quoting this"]
        : ["", "quote", ""];
  return text ? `<p class="km-why is-${kind}">${icon(iconName)}<span>${text}</span></p>` : "";
}

function renderMarginCard(
  turn: TurnDto,
  detail: JobDetailDto,
  ui: ReviewUiState,
  isSelected: boolean,
): string {
  const moment = keyMomentForTurn(detail, turn.index);
  const passage = passageInHand(detail, turn.index, isSelected ? ui.selectedWordRange : null)!;
  const target = ui.study ? studyTarget(detail, turn.index, ui.study.highlightId, ui.selectedWordRange) : null;
  const hl = target ? target.quote : quoteInHand(detail, passage);
  const slHtml = renderSecondListenCard(turn, detail, ui, passage, isSelected, Boolean(hl));
  if (target?.refusal) return slHtml ? `<div class="rev-card is-cur">${slHtml}</div>` : "";
  const state = target ? passageState(detail, passage, hl) : passageState(detail, passage);
  const found = detail.words?.length
    ? ui.ask.status?.record.found.find(
        (f) =>
          ui.ask.jobId === detail.job_id &&
          f.start_ms >= turn.start_ms &&
          f.end_ms <= turn.end_ms,
      )
    : undefined;
  if (!hl && !moment && !isSelected && !slHtml && !state.settled && !found) return "";
  const foundHtml = found
    ? `<p class="km-why">${icon("message-square-text")}<span>Found with ${found.app === "Claude" ? "Claude" : "AI"}</span></p>`
    : "";

  const isLocked = Boolean(hl?.checked);
  const askingWho = ui.askingWhoForTurn === turn.index && turnNeedsSpeaker(turn);
  const labels = hl?.labels ?? [];
  const suggestions = (isSelected ? (ui.suggestedLabels ?? []) : []).filter(
    (s) => !labels.some((l) => l.toLowerCase() === s.toLowerCase()),
  );

  const lockState = `<span class="rev-card-lock ${state.kind}">${icon(state.iconName)}<span>${state.label}</span></span>`;

  const uncertain =
    turn.speaker_unsure && !isLocked
      ? `<p class="km-why is-unclear">${icon("triangle-alert")}<span>Speaker not certain</span></p>`
      : "";
  const sourceHint = waitingReason(detail, turn, passage, state.settled) + uncertain;

  const whoPrompt = askingWho
    ? `<div class="rev-who-ask" role="group" aria-label="Who said this?">
        <b>Who said this?</b>
        <div class="rev-who-ask-actions">
          ${[...new Set(["Interviewer", "Participant 1", "Participant 2", ...detail.speakers])]
            .map(
              (sp) =>
                `<button class="btn btn-sm" data-action="assign-speaker" data-turn-index="${turn.index}" data-speaker="${escapeHtml(sp)}">${escapeHtml(detail.participant_codes[sp] || sp)}</button>`,
            )
            .join("")}
        </div>
      </div>`
    : "";

  const chipsHtml = labels
    .map(
      (lbl) =>
        `<button class="rev-chip is-on" data-action="remove-label" data-highlight-index="${hl!.index}" data-label="${escapeHtml(lbl)}" aria-label="Remove label ${escapeHtml(lbl)}">${escapeHtml(lbl)}${icon("x")}</button>`,
    )
    .join("");

  const suggestHtml = suggestions
    .slice(0, 2)
    .map(
      (lbl) =>
        `<button class="rev-chip is-suggest" data-action="add-label" data-turn-index="${turn.index}" data-label="${escapeHtml(lbl)}">+ ${escapeHtml(lbl)}</button>`,
    )
    .join("");

  const labelInputHtml = isSelected
    ? `<input class="rev-chip-input" id="rev-label-input-${turn.index}" data-label-turn="${turn.index}" type="text" placeholder="Add label" aria-label="Add label" />`
    : "";

  const noteHtml =
    hl && isSelected
      ? `<input class="rev-note-input" id="rev-note-input-${hl.index}" data-note-highlight="${hl.index}" type="text" value="${escapeHtml(hl.note ?? "")}" placeholder="Add a note" aria-label="Quote note" />`
      : hl?.note
        ? `<p class="rev-note-text">${escapeHtml(hl.note)}</p>`
        : "";

  const hiding = Boolean(hl) && isSelected && ui.hidingTurn === turn.index && ui.fixTurnIndex !== turn.index;
  const hideHint = hiding
    ? `<p class="rev-note-text" role="status">Press a word to hide it in saved files and clips. Press [name] to show it again.</p>`
    : "";
  const hideBtn =
    hl && isSelected && !ui.isPractice
      ? `<button class="btn btn-sm btn-quiet" data-action="toggle-hiding" data-turn-index="${turn.index}" aria-pressed="${hiding}">${icon("lock")}<span>Hide a name</span></button>`
      : "";

  const refusal =
    isLocked && ui.copyRefusal?.jobId === detail.job_id && ui.copyRefusal.highlightIndex === hl!.index
      ? ui.copyRefusal
      : null;
  const refusalHtml = refusal
    ? `<div class="rev-copy-refusal">
        <p class="km-why is-unclear" role="alert">${icon("triangle-alert")}<span>${escapeHtml(refusal.message.plain)}</span></p>
        ${detailsButton("copy quote", refusal.message)}
        ${
          refusal.text
            ? `<textarea readonly rows="4" aria-label="Text kept visible after copy failure">${escapeHtml(refusal.text)}</textarea>`
            : ""
        }
      </div>`
    : "";

  const actionsHtml = hl
    ? `<div class="rev-margin-actions">
        ${isLocked ? `<button class="btn btn-sm btn-quiet rev-margin-copy" data-action="copy-quote" data-highlight-index="${hl.index}">${icon("copy")}<span>Copy</span></button>` : ""}
        ${isLocked ? `<button class="btn btn-sm btn-quiet" data-action="unlock-highlight" data-highlight-index="${hl.index}">Unlock</button>` : ""}
        <button class="btn btn-sm btn-quiet" data-action="remove-highlight" data-highlight-index="${hl.index}">${icon("rotate-ccw")}<span>Take back</span></button>
      </div>`
    : "";

  return `<div class="rev-card${isSelected ? " is-cur" : ""}">
    <div class="rev-card-head">${lockState}</div>
    ${sourceHint}
    ${foundHtml}
    ${slHtml}
    ${whoPrompt}
    ${chipsHtml || suggestHtml || labelInputHtml ? `<div class="rev-card-chips">${chipsHtml}${suggestHtml}${labelInputHtml}</div>` : ""}
    ${noteHtml}
    ${hideBtn ? `<div class="rev-margin-actions">${hideBtn}</div>` : ""}
    ${hideHint}
    ${actionsHtml}
    ${refusalHtml}
  </div>`;
}

function renderTurn(turn: TurnDto, d: JobDetailDto, ui: ReviewUiState, hit?: Hit): string {
  const role = speakerRoleIndex(turn, d.speakers);
  const isQuestion = role === 0;
  const isSelected = ui.selectedTurnIndex === turn.index;
  const isNow = ui.isListening && ui.activeTurnIndex === turn.index;
  const isFixingWords = ui.fixTurnIndex === turn.index;
  const nextTurn = d.turns.find((t) => t.index === turn.index + 1);
  const turnHighlights = d.highlights.filter((h) => turnOverlapsHighlight(turn, h));
  const primaryHl = turnHighlights[0] ?? null;
  const turnFixes = fixesForTurn(d, turn);

  const inHand = isSelected ? passageInHand(d, turn.index, ui.selectedWordRange) : null;
  const covered = inHand ? coveredWords(d, inHand) : new Map<number, number>();
  const open =
    inHand && !isFixingWords && !noPassageInHand(d, turn.index, ui) && isHeard(d, inHand.first, inHand.last)
      ? openPairs(d, inHand)
      : [];
  const pairs = inHand && !showsWholeLines(open, inHand) ? open : [];
  const bodyHtml = isFixingWords
    ? `<textarea class="rev-fix-editor ${isQuestion ? "question" : "answer"}" id="rev-fix-input" data-fix-turn="${turn.index}" spellcheck="false" aria-label="Fix the words">${escapeHtml(ui.fixDraftText ?? turn.text)}</textarea>
      <div class="rev-fix-actions">
        <button class="btn btn-primary btn-sm" data-action="save-fix" data-turn-index="${turn.index}">Save</button>
        <button class="btn btn-sm" data-action="cancel-fix">Cancel</button>
        <button class="btn btn-sm btn-quiet" data-action="cant-tell-selection" data-turn-index="${turn.index}">Can\u2019t tell</button>
        <span class="rev-note-text">Enter saves and replays. Ctrl+Space plays.</span>
      </div>`
    : `<div class="rev-text ${isQuestion ? "question" : "answer"} rev-turn-words" ${
        isHidingNames(ui, turn, turnHighlights)
          ? `role="group" aria-label="Words to hide"`
          : `data-action="select-turn"${pairs.length > 0 ? "" : ` role="button" tabindex="0" aria-expanded="${isSelected}"`}`
      } data-turn-index="${turn.index}">${renderTurnTextContent(turn, d, ui, turnHighlights, { covered, pairs }, hit)}</div>`;

  const fixDiffHtml = turnFixes
    .filter((fx) => ![...covered.keys()].some((i) => i >= fx.first && i <= fx.last))
    .map(
      (fx) => `<div class="rev-fix-diff">
        ${icon("rotate-ccw")}
        <span>${fixLine(fx)}</span>
        <button class="btn btn-sm btn-quiet" data-action="undo-fix" data-fix-index="${fx.index}">Put back</button>
      </div>`,
    )
    .join("");

  const marginHtml = renderMarginCard(turn, d, ui, isSelected);

  const picking = ui.aiOpen && ui.ask.jobId === ui.detail?.job_id && ui.ask.screen === "share" && ui.ask.scope === "picked";
  const pickKey = `${turn.start_ms}-${turn.end_ms}`;
  const pickHtml = picking
    ? `<label class="ask-pick"><input type="checkbox" data-ask="pick" id="ask-pick-${turn.index}" data-turn="${pickKey}"${ui.ask.picked.has(pickKey) ? " checked" : ""} /><span>Share</span><span class="sr-only"> the passage at ${formatClock(turn.start_ms)}</span></label>`
    : "";

  return `<div class="rev-turn${isQuestion ? " is-ask" : ""}${isSelected ? " is-sel" : ""}${isNow ? " is-now" : ""}" data-turn-index="${turn.index}">
    <div class="rev-turn-main">
      <button class="who who-${role} rev-who" data-action="menu-speaker" data-turn-index="${turn.index}" title="${turn.speaker_unsure && !primaryHl?.checked ? "Speaker not certain. Click to change" : "Change speaker"}">
        <span>${escapeHtml(speakerDisplayCode(turn, Boolean(primaryHl?.checked)))}</span>
        <time class="mono">${formatClock(turn.start_ms)}</time>
      </button>
      ${pickHtml}
      ${highlightPick(turn, ui)}
      ${bodyHtml}
      ${fixDiffHtml}
      ${isSelected && !isFixingWords ? renderTurnBubble(turn, nextTurn, d, ui) : ""}
      ${isSelected && ui.hint ? `<p class="rev-hint" role="status">${escapeHtml(ui.hint)}</p>` : ""}
    </div>
    <div class="rev-margin">${marginHtml}</div>
  </div>`;
}

/** A transcript being read is one part for each passage; every other screen of an interview is one part. */
export function detailPart(snapshot: AppSnapshotDto, ui: ReviewUiState, d: JobDetailDto): Part {
  const key = `page:${d.job_id}`;
  if (ui.whoOpen) return { key, html: renderWhoScreen(d) };
  if (ui.study && ui.studyData && (ui.study.mode !== "list" || d.has_raw_transcript)) {
    return { key, html: renderStudyScreen(ui, ui.study, ui.studyData, d) };
  }
  if (!d.has_raw_transcript) return { key, html: renderWaitingScreen(snapshot, ui, d) };
  return { key, className: "rev-page", parts: transcriptParts(snapshot, ui, d) };
}

function renderStudyScreen(
  ui: ReviewUiState,
  study: NonNullable<ReviewUiState["study"]>,
  data: NonNullable<ReviewUiState["studyData"]>,
  d: JobDetailDto,
): string {
  if (study.mode !== "list") return renderStudyPreview(study, data, d, studyMasks(ui, d.job_id));
  const turn = d.turns.find((t) => t.index === ui.selectedTurnIndex) ?? d.turns[0] ?? null;
  return renderStudyList(study, data, d, turn, turn ? renderTurn(turn, d, ui) : "", {
    secondListenOpen: Boolean(
      turn &&
        !noPassageInHand(d, turn.index, ui) &&
        openPairs(d, passageInHand(d, turn.index, ui.selectedWordRange)!).length > 0,
    ),
    fixing: ui.fixTurnIndex != null,
    hinted: Boolean(ui.hint),
    selectedWordRange: ui.selectedWordRange ?? null,
  });
}

function renderDetailTitle(d: JobDetailDto, ui: ReviewUiState): string {
  const title = jobDisplayName(d);
  if (ui.isPractice) return `<h1 class="rev-display">${escapeHtml(title)}</h1>`;
  if (ui.renamingJobId === d.job_id) {
    const draft = ui.renameDraft ?? title;
    return `<div class="rev-title-row rev-title-editing" role="group" aria-label="Rename recording">
      <input id="rev-title-rename-input" class="rev-title-rename-input" type="text" maxlength="80" value="${escapeHtml(draft)}" aria-label="Recording name" />
      <button type="button" class="btn btn-sm btn-primary" data-action="review-rename-save"${draft.trim() ? "" : " disabled"}>Save</button>
      <button type="button" class="btn btn-sm btn-quiet" data-action="review-rename-cancel">Cancel</button>
    </div>`;
  }
  return `<div class="rev-title-row"><h1 class="rev-display">${escapeHtml(title)}</h1><button type="button" class="round round-sm rev-title-rename" data-action="review-rename-start" aria-label="Rename recording" title="Rename recording">${icon("pencil")}</button></div>`;
}

function renderWaitingScreen(snapshot: AppSnapshotDto, ui: ReviewUiState, d: JobDetailDto): string {
  const summary = snapshot.jobs.find((j) => j.job_id === d.job_id);
  const isFailed = snapshot.queue.status === "failed" && snapshot.queue.paused_job_id === d.job_id;
  let statusLine = "No transcript yet. Transcribe it on this PC to read and quote it.";
  if (isFailed) {
    statusLine = failedTranscription(snapshot).reason;
  } else if (summary?.transcribing) {
    const pct = summary.chunks_total > 0 ? Math.round((summary.chunks_done / summary.chunks_total) * 100) : 0;
    const mins =
      snapshot.queue.active_job_id === d.job_id && snapshot.queue.done_chunks > 0
        ? snapshot.queue.estimated_minutes_left
        : null;
    statusLine =
      mins != null && mins > 0
        ? `Transcribing, ${pct}%, about ${mins} minute${mins === 1 ? "" : "s"} left. The text appears here when it is ready.`
        : `Transcribing, ${pct}%. The text appears here when it is ready.`;
  } else if (summary?.paused) {
    const pct = summary.chunks_total > 0 ? Math.round((summary.chunks_done / summary.chunks_total) * 100) : 0;
    statusLine = `Paused at ${pct}%. Resume transcription to finish the text.`;
  } else if (summary?.queued) {
    statusLine = "Waiting to transcribe. The text appears here when it is ready.";
  }

  const waitAction = d.has_audio
    ? `<div class="rev-wait-actions">
        <button class="btn" data-action="play-start">${icon("play")}<span>Listen while you wait</span></button>
      </div>`
    : "";

  return `<div class="rev-page">
    ${renderDetailTitle(d, ui)}
    <p class="rev-subtitle">${escapeHtml(statusLine)}</p>
    ${waitAction}
    ${ui.isPractice ? "" : renderWaitingMarks(ui.studyData ?? null, d)}
  </div>`;
}

function transcriptParts(snapshot: AppSnapshotDto, ui: ReviewUiState, d: JobDetailDto): Part[] {
  const summary = snapshot.jobs.find((j) => j.job_id === d.job_id);
  const visibleTurns = transcriptTurns(d, ui.showMarkedOnly);
  const hits = matches(snapshot, ui, d);
  const hit = hits[Math.min(ui.find?.index ?? 0, hits.length - 1)];
  const find = findPart(ui.showMarkedOnly && d.marks.length > 0, hits.length, ui.find, highlightsButton(ui));
  const missingAudioBanner = !d.has_audio
    ? `<div class="rev-state-card" role="alert">
        <h2>Sound file missing</h2>
        <p>Quotes cannot be replayed or fixed until the sound file is found.</p>
        ${ui.audioLengthWarning ? `<p class="km-why is-unclear">${icon("triangle-alert")}<span>${escapeHtml(ui.audioLengthWarning)}</span></p>` : ""}
        <div class="rev-state-actions">
          <button class="btn btn-primary" data-action="find-audio">Find sound file</button>
        </div>
      </div>`
    : ui.audioLengthWarning
      ? `<div class="rev-state-card" role="status">
          <p class="km-why is-unclear">${icon("triangle-alert")}<span>${escapeHtml(ui.audioLengthWarning)}</span></p>
        </div>`
      : "";

  const needed = (d.queue ?? []).filter((q) => q.kind !== "spot");
  const spots = (d.queue ?? []).filter((q) => q.kind === "spot");
  const queueHtml =
    needed.length === 0
      ? renderFinishCard(snapshot, ui, d, spots)
      : spots.length > 0
        ? `<p class="rev-spots">Then ${pluralize(spots.length, "hard-to-hear spot")}, if you have time</p>`
        : "";
  const passages: Part[] =
    visibleTurns.length === 0
      ? [{ key: "empty", html: `<div class="empty-state"><b>No passages match</b>${
          ui.showMarkedOnly
            ? "No passages overlap the marked moments. Show the full transcript to read everything."
            : "This transcript has no words yet."
        }</div>` }]
      : visibleTurns.map((turn) => ({ key: `passage:${turn.index}`, html: renderTurn(turn, d, ui, hit?.turn === turn.index ? hit : undefined) }));

  const practiceBanner = ui.isPractice
    ? `<div class="glass notice practice-notice" role="status">
        <div class="notice-title">${icon("circle-help")}Practice interview</div>
        <p class="notice-copy">Two minutes, only for practice. It never enters your table. Tab plays the next one, Enter when it sounds right, Q to quote it.</p>
      </div>`
    : "";
  const quoteTip =
    ui.selectedTurnIndex === null && isTipVisible(snapshot.settings, TIP_IDS.reviewQuote)
      ? `<p class="tip-pill" style="margin-bottom:18px">${icon("quote")}<span>Select a passage to hear it or quote it.</span></p>`
      : "";

  const head = `${practiceBanner}
    ${renderDetailTitle(d, ui)}
    <p class="rev-subtitle">${escapeHtml(detailSubtitle(d, summary))}</p>
    ${missingAudioBanner}
    ${queueHtml}
    ${quoteTip}`;
  return [{ key: "head", html: head }, find, ...passages];
}

function fixLine(fx: FixDto): string {
  const was = `\u201c${escapeHtml(fx.was_text)}\u201d`;
  const now = `\u201c${escapeHtml(fx.now_text)}\u201d`;
  if (fx.by_talaris) return `Talaris heard ${was} and changed it to ${now} from My words.`;
  return `Talaris heard ${was}. You ${fx.picked ? "picked" : "typed"} ${now}.`;
}

function renderFinishCard(
  snapshot: AppSnapshotDto,
  ui: ReviewUiState,
  d: JobDetailDto,
  spots: NonNullable<JobDetailDto["queue"]>,
): string {
  const quotes = d.highlights.filter((h) => h.checked);
  const quoted = (d.words ?? []).filter((w) => quotes.some((h) => w.index >= h.first && w.index <= h.last));
  const unclear = quoted.filter((w) => w.text.includes("[unclear]")).length;
  const fixed = quoted.filter((w) => w.fixed && !w.swapped_by_talaris && !w.text.includes("[unclear]")).length;

  const heading =
    quotes.length === 0
      ? "Nothing left to check"
      : quotes.length === 1
        ? "The quote from this interview is ready"
        : `All ${quotes.length} quotes from this interview are ready`;
  const line =
    quotes.length === 0
      ? "Quote a line with Q when you find one."
      : [
          quotes.every((h) => isHeard(d, h.first, h.last))
            ? `You heard ${quotes.length === 1 ? "it" : "each one"} to the end.`
            : "",
          fixed ? `You corrected ${pluralize(fixed, "word")}.` : "",
          unclear ? `${pluralize(unclear, "word")} ${unclear === 1 ? "stays" : "stay"} as [unclear].` : "",
        ]
          .filter(Boolean)
          .join(" ");
  const spotsLine = spots.length
    ? `<p>${pluralize(spots.length, "hard-to-hear spot")} left, ${queueTimeText(spots, snapshot.passage_extra_ms)}. ${spots.length === 1 ? "It matters" : "They matter"} only if you quote ${spots.length === 1 ? "it" : "them"}.</p>`
    : "";

  const next = snapshot.jobs.filter((j) => j.job_id !== d.job_id && (j.to_check ?? 0) > 0).pop();
  const primary =
    quotes.length === 0 || ui.isPractice
      ? ""
      : next
        ? `<button class="btn btn-primary" data-action="continue-job" data-job-id="${escapeHtml(next.job_id)}">Next interview</button>`
        : canOpenThemeTable(snapshot, d)
          ? `<button class="btn btn-primary" data-action="open-theme-table">Open theme table</button>`
          : "";
  const spotsButton =
    spots.length && !ui.checkingSpots
      ? `<button class="btn" data-action="check-spots">Check ${spots.length === 1 ? "it" : "them"} too<kbd>Tab</kbd></button>`
      : "";
  const noteButton =
    quotes.length && !ui.isPractice
      ? `<button class="btn btn-quiet" data-action="open-chapter-note">Note for Chapter 3</button>`
      : "";
  const buttons = primary + spotsButton + noteButton;
  const actions = buttons ? `<div class="rev-done-actions">${buttons}</div>` : "";

  return `<section class="rev-done${quotes.length ? " is-ready" : ""}" aria-label="Finished">
    ${icon(quotes.length ? "circle-check" : "quote")}
    <div><h2>${heading}</h2><p>${line}</p>${spotsLine}${actions}</div>
  </section>`;
}

export function renderPlayer(ui: ReviewUiState): string {
  const d = ui.detail;
  if (ui.view !== "detail" || !d) return "";
  const duration = Math.max(1, d.duration_ms);
  const progressPct = Math.max(0, Math.min(100, (ui.activePlayMs / duration) * 100));

  const pinsHtml = d.has_raw_transcript
    ? layoutPins(d)
        .map((pin) => {
          const isActive = ui.selectedTurnIndex === pin.turnIndex;
          const pinClass = pin.locked
            ? "is-locked"
            : pin.source === "marked"
              ? "is-marked"
              : "is-unclear";
          const pinIcon = pin.locked ? "check" : pin.source === "marked" ? "bookmark" : "audio-lines";
          return `<button class="pin rev-pin ${pinClass}${isActive ? " is-active" : ""}" data-action="jump-pin" data-turn-index="${pin.turnIndex}" data-offset-ms="${pin.timeMs}" style="left:${pin.displayLeftPct.toFixed(2)}%" aria-label="${escapeHtml(`${pin.label}, ${formatClock(pin.timeMs)}`)}" title="${escapeHtml(`${pin.label}, ${formatClock(pin.timeMs)}`)}"${d.has_audio ? "" : " disabled"}>${icon(pinIcon)}</button>`;
        })
        .join("")
    : "";

  return `<div class="glass player rev-player" role="group" aria-label="Player">
    <button class="play" data-action="player-toggle" aria-label="${ui.isListening ? "Pause" : "Play"}" title="${ui.isListening ? "Pause" : "Play"}"${d.has_audio ? "" : " disabled"}>${icon(ui.isListening ? "pause" : "play")}</button>
    <div class="track rev-track">
      <button class="rev-seek" data-action="player-seek" aria-label="Recording timeline, click to jump"${d.has_audio ? "" : " disabled"}>
        ${voiceRibbonSvg(d.job_id, 110, "ribbon")}
      </button>
      ${pinsHtml}
      <i class="playhead rev-playhead" style="left:${progressPct.toFixed(2)}%"></i>
    </div>
    <time class="mono">${formatClock(ui.activePlayMs)} / ${formatClock(d.duration_ms)}</time>
  </div>`;
}
