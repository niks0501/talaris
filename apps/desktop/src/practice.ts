import { momentsFromMarks } from "./check-quotes.ts";
import type { JobDetailDto, SettingsDto } from "./types.ts";

export const PRACTICE_JOB_ID = "__talaris_practice__";

export const HELP_KEYS: { key: string; label: string }[] = [
  { key: "Ctrl+F", label: "Find in transcript" },
  { key: "Tab", label: "Next one to check, and play it" },
  { key: "Space", label: "Play or stop" },
  { key: "Enter", label: "Sounds right" },
  { key: "Q", label: "Quote it" },
  { key: "3", label: "Can\u2019t tell the word" },
  { key: "Shift+\u2190\u2192", label: "Shorter or longer quote" },
  { key: "F", label: "Fix a misheard word" },
  { key: "L", label: "Add a label" },
  { key: "N", label: "Write a note" },
];

const HELP_PRIVACY = [
  {
    name: "Recording",
    text: "The microphone is on only while you record or test it. Closing the panel does not stop a recording.",
  },
  { name: "Permission", text: "Ask everyone before you record them or share what they said." },
  {
    name: "On this PC",
    text: "Talaris encrypts your recordings and My words. Files you save or copy elsewhere, and anything on the clipboard, are not encrypted.",
  },
  {
    name: "If Windows is reset",
    text: "A reset can erase your recordings or leave them locked. A recovery key, from Storage in Settings, opens locked ones. It cannot bring back erased ones, so keep copies too.",
  },
  {
    name: "Sharing",
    text: "Sound and text leave only when you save, copy or ask an AI app. Proof clips carry real voices.",
  },
  {
    name: "Deleting",
    text: "Delete interview, under More in Review, removes it. Delete your copies, and the name from My words.",
  },
  {
    name: "Liquid glass",
    text: "It reads the screen behind the panel to draw it and never saves it. Turn it off in Settings.",
  },
];

/** The same section closes both Help views, so the two cannot drift apart. */
export function renderHelpPrivacy(): string {
  const rows = HELP_PRIVACY.map(
    (item) => `<div class="row">
      <div class="grow">
        <span class="row-title">${item.name}</span>
        <span class="row-sub">${item.text}</span>
      </div>
    </div>`,
  ).join("");
  return `<p class="section-label">Privacy</p>
    <div class="plate plate-stack">${rows}</div>
    <div class="welcome-actions help-links">
      <button class="btn" data-action="open-web-page" data-page="privacy">Open Privacy page</button>
      <button class="btn" data-action="open-web-page" data-page="support">Open Support page</button>
    </div>`;
}

export const TIP_IDS = {
  setupMic: "setup-mic",
  reviewListen: "review-listen",
  reviewQuote: "review-quote",
  themeMoveQuote: "theme-move-quote",
  themeCombine: "theme-combine",
  reviewGuide: "review-guide",
} as const;

export function isTipVisible(settings: Pick<SettingsDto, "tips_seen">, tipId: string): boolean {
  return !(settings.tips_seen ?? []).includes(tipId);
}

export function withTipSeen(settings: SettingsDto, tipId: string): SettingsDto {
  const seen = settings.tips_seen ?? [];
  if (seen.includes(tipId)) return settings;
  return { ...settings, tips_seen: [...seen, tipId] };
}

/** Two-minute practice interview from TALA-19's approved prototype. Never stored on disk or exported. */
export function createPracticeDetail(): JobDetailDto {
  const detail: JobDetailDto = {
    second_listen_warning: null, words: [], key_moments: [], queue: [], checks: [], heard: [], fixes: [],
    last_word: null, resume_word: null, has_locked_labelled_quote: false, speakers_guessed: false,
    speaker_samples: {}, word_matches: [], applied_word_matches: [], second_listen: null,
    job_id: PRACTICE_JOB_ID,
    interview_id: "P00",
    display_name: "Practice interview",
    duration_ms: 118_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [
      { offset_ms: 12_000, created_unix_ms: 0 },
      { offset_ms: 47_000, created_unix_ms: 0 },
    ],
    turns: [
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 0,
        first_word: 0,
        last_word: 8,
        speaker: "Interviewer",
        participant_code: "INT",
        start_ms: 6_000,
        end_ms: 11_000,
        text: "What do you like about working in the library?",
        boundary_ms_after: 11_500,
      },
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 1,
        first_word: 9,
        last_word: 20,
        speaker: "Participant 1",
        participant_code: "P00",
        start_ms: 12_000,
        end_ms: 22_000,
        text: "It is quiet, and nobody asks me to help with the dishes.",
        boundary_ms_after: 40_000,
      },
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 2,
        first_word: 21,
        last_word: 26,
        speaker: "Interviewer",
        participant_code: "INT",
        start_ms: 41_000,
        end_ms: 46_000,
        text: "Is there anything hard about it?",
        boundary_ms_after: 46_500,
      },
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 3,
        first_word: 27,
        last_word: 39,
        speaker: "Participant 1",
        participant_code: "P00",
        start_ms: 47_000,
        end_ms: 58_000,
        text: "It closes at fine. Um, that is when I finally start to focus.",
        boundary_ms_after: null,
      },
    ],
    highlights: [],
    participant_codes: {
      Interviewer: "INT",
      "Participant 1": "P00",
    },
    speakers: ["Interviewer", "Participant 1"],
    last_export_format: null,
  };
  detail.key_moments = momentsFromMarks(detail);
  return detail;
}
