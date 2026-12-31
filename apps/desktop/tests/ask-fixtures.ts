import { askController, type AskHost } from "../src/ask-ai-control.ts";
import type { AskState } from "../src/ask-ai.ts";
import type { AskShareDto, AskStatusDto, JobDetailDto } from "../src/types.ts";

export const TEXT = "Question: What did I miss?\n\nP02 0:04  It is quiet, and Ate Liza lets me use her wifi.";
export const share: AskShareDto = { text: TEXT, question: "What did I miss?", passages: 1, hidden: 0 };
export const detail: JobDetailDto = {
  second_listen_warning: null, display_name: null, key_moments: [], queue: [], checks: [], heard: [],
  fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
  speakers_guessed: false, speaker_samples: {}, word_matches: [], applied_word_matches: [],
  second_listen: null,
  job_id: "library", interview_id: "Library", duration_ms: 12_000,
  has_audio: true, has_raw_transcript: true, marks: [], turns: [], words: [], highlights: [],
  participant_codes: {}, speakers: [], last_export_format: null,
};

export function activeShare(app: string, record_id: string, job_id = "library"): NonNullable<AskStatusDto["active"]> {
  return { app, record_id, job_id, stage: "reading" };
}

export function status(over: Partial<AskStatusDto> = {}): AskStatusDto {
  return {
    record: { earlier: [], draft: null, keep_on_pc: false, shares: [], answer: null, found: [] },
    findings: [],
    active: null,
    viewing: null,
    set_up: [],
    installed: [],
    unanswered: null,
    draft: null,
    sign_in: null,
    last_app: null,
    online: true,
    ...over,
  };
}

export function controller(
  ask: AskState,
  words: () => string,
  handlers: Partial<Pick<AskHost, "openPassage" | "showProblem" | "showTranscript">> = {},
) {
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
    showing: () => true,
    ...handlers,
  });
}
