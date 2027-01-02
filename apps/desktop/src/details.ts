// WHY: A support report goes to a public GitHub issue, so its line is built only from the
// fixed words in this file, a fixed cause and numbers. A run-time string does not type-check.
import { escapeHtml } from "./panel-common.ts";
import type { Detail, Plain } from "./types.ts";

/** Every error heading, with what the person was doing when it showed. */
const ACTIONS = {
  "Ask AI did not open": "open Ask AI",
  "Ask AI did not update": "update Ask AI",
  "Microphone settings did not open": "open microphone settings",
  "Recording did not start": "start recording",
  "Recording did not stop": "stop recording",
  "Review did not open": "open Review",
  "Something went wrong": "use Talaris",
  "Sound settings did not open": "open sound settings",
  "Study cues did not open": "open study cues",
  "Study cues did not update": "update study cues",
  "Study did not close": "close study cues",
  "Talaris did not open": "open Talaris",
  "That did not finish": "finish a step",
  "The audio did not import": "import audio",
  "The change was not undone": "undo a change",
  "The chapter note did not open": "open chapter note",
  "The chapter note was not copied": "copy chapter note",
  "The check was not saved": "save check",
  "The copy was not saved": "save interview copy",
  "The file was not saved": "save file",
  "The folder did not open": "open folder",
  "The folder was not removed": "remove folder",
  "The folder was not renamed": "rename folder",
  "The hidden word was not changed": "change hidden word",
  "The interview was not deleted": "delete interview",
  "The recording was not renamed": "rename interview",
  "The label was not saved": "save label",
  "The line was not saved": "save line",
  "The listening choices did not load": "load listening choices",
  "The moment was not marked": "mark moment",
  "The next passage did not open": "open next passage",
  "The notes folder was not changed": "change notes folder",
  "The original word was not restored": "restore word",
  "The page did not open": "open page",
  "The passage did not open": "open passage",
  "The passage was not marked": "mark passage",
  "The practice interview did not open": "open practice interview",
  "The quote was not copied": "copy quote",
  "The quote was not removed": "remove quote",
  "The quote was not saved": "save quote",
  "The quote was not unlocked": "unlock quote",
  "The quotes were not copied": "copy quotes",
  "The reading was not saved": "save reading",
  "The recording did not play": "play recording",
  "The recording was not moved": "move recording",
  "The recording was not recovered": "recover recording",
  "The recordings were not combined": "combine recordings",
  "The recovery key step did not finish": "use recovery key",
  "The sound file was not linked": "link sound file",
  "The speaker code was not saved": "save speaker code",
  "The speaker codes were not saved": "save speaker codes",
  "The speaker was not changed": "change speaker",
  "The theme table did not open": "open theme table",
  "The theme was not added": "add theme",
  "The theme was not renamed": "rename theme",
  "The themes were not changed": "change themes",
  "The themes were not combined": "combine themes",
  "The tips were not reset": "reset tips",
  "The voice notes were not joined": "join voice notes",
  "The voices were not swapped": "swap voices",
  "The word change was not saved": "save word change",
  "The word was not added": "add word",
  "The words were not moved": "move words",
  "This interview did not open": "open interview",
  "This interview did not update": "update interview",
  "Transcription did not resume": "resume transcription",
  "Transcription did not start": "start transcription",
  "Undo did not finish": "undo",
  "Your place was not saved": "save place",
} as const;

export type Heading = keyof typeof ACTIONS;

/** What was being done where a message shows under no heading of its own. */
type Action =
  | (typeof ACTIONS)[Heading]
  | "ask an AI app"
  | "check microphone"
  | "choose how to listen"
  | "choose shortcut"
  | "listen again"
  | "add speech file"
  | "copy text"
  | "read study cues";

export function actionFor(heading: { plain: Heading }): Action {
  return ACTIONS[heading.plain];
}

function detailLine(action: Action, detail: Detail): string {
  const number = detail.windows === undefined ? "" : `, Windows ${detail.windows}`;
  return `Talaris ${__APP_VERSION__}, ${action}, ${detail.cause}${number}`;
}

/** `Copy details` for a failure with no fix, and nothing for one the person can fix. */
export function detailsButton(action: Action, message: Plain | null | undefined): string {
  if (!message?.detail) return "";
  const line = escapeHtml(detailLine(action, message.detail));
  return `<button class="btn btn-sm" data-action="copy-details" data-line="${line}">Copy details</button>`;
}
