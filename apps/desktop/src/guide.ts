// What Review's ? says about the screen in view. Every step names only controls that screen
// draws, so the conditions here mirror review-view.ts, study-view.ts and theme-table-view.ts.
import type { icon } from "./icons.ts";
import type { ReviewUiState } from "./review-view.ts";
import type { AppSnapshotDto, JobDetailDto } from "./types.ts";

type IconName = Parameters<typeof icon>[0];

export interface GuideStep {
  icon: IconName;
  /** The words on the control the step is about. */
  sample: string;
  title: string;
  text: string;
  /** Draws sound beside the control. */
  sound?: boolean;
}

export interface Guide {
  title: string;
  steps: [GuideStep, GuideStep, GuideStep];
}

const step = (
  iconName: IconName,
  sample: string,
  title: string,
  text: string,
  sound = false,
): GuideStep => ({ icon: iconName, sample, title, text, sound });

function themeGuide(ui: ReviewUiState): Guide {
  const table = ui.themeTable?.table;
  const title = "Theme table";
  if (!table || table.rows.length === 0) {
    const last =
      table && table.left_out_count > 0
        ? step("triangle-alert", "Go to them", "Finish what is left out", "Some locked quotes are not in the table yet. Choose Go to them to finish them.")
        : step("table", "Theme table", "Come back to the table", "A labeled, locked quote appears here by itself. Choose Interviews to go and find one.");
    return {
      title,
      steps: [
        step("plus", "Add label", "Label a quote", "In an interview, select a quoted passage and type a label. The label becomes its theme."),
        step("lock", "Sounds right", "Lock the quote", "Play the passage to the end, then choose Sounds right. Only locked quotes reach the table."),
        last,
      ],
    };
  }
  return {
    title,
    steps: [
      step("table", "Theme table", "Compare what people said", "Each theme groups labeled, locked quotes. Compare the words from different speakers."),
      step("grip-vertical", "Move to another theme", "Group related quotes", "Drag a quote by its handle, or open its menu and choose Move to another theme."),
      step("chevron-down", "Save as Word", "Take the table with you", "Choose Save as Word for a document. The arrow beside it offers other formats and supporting files."),
    ],
  };
}

function listGuide(snapshot: AppSnapshotDto): Guide {
  const title = "Interviews";
  const jobs = snapshot.jobs;
  if (jobs.length === 0) {
    return {
      title,
      steps: [
        step("mic", "Start recording", "Record an interview", "Ask everyone first, then choose Start recording. Talaris turns the sound into text by itself.", true),
        step("import", "Choose audio", "Or bring in audio", "Choose audio adds a recording from your phone or a groupmate."),
        step("circle-help", "Practice", "Try it without an interview", "Practice opens a two-minute sample. Nothing in it is saved."),
      ],
    };
  }
  const written = jobs.filter((j) => j.has_raw_transcript);
  const busy = jobs.some((j) => !j.has_raw_transcript && (j.transcribing || j.queued || j.paused));
  const open =
    written.length === 0
      ? step("chevron-right", "Open", "Open one early", "You can open an interview before its text is ready. The page says what it is waiting for.")
      : written.some((j) => (j.to_check ?? 0) > 0)
        ? step("chevron-right", "Continue", "Pick up where you left off", "Choose an interview to read it. Continue goes to what still needs checking.")
        : step("chevron-right", "Open", "Pick up where you left off", "Choose an interview to read it, check its passages and keep quotes.");
  return {
    title,
    steps: [
      step("mic", "Record", "Bring in an interview", "Open the Talaris panel from the tray to record or import audio. Ask everyone before you record.", true),
      step(
        "audio-lines",
        "Interviews",
        "Follow the recording",
        busy
          ? "Each row is one interview. While Talaris turns sound into text, the row shows how far it is."
          : "Each row is one interview. The line under its name says where it stands.",
      ),
      open,
    ],
  };
}

function whoGuide(detail: JobDetailDto): Guide {
  const guessed = Boolean(detail.speakers_guessed);
  const hearable = guessed && detail.has_audio && Object.values(detail.speaker_samples ?? {}).some(Boolean);
  const save = guessed ? "Start checking" : "Save";
  return {
    title: "Who is speaking",
    steps: [
      hearable
        ? step("play", "Hear voice", "Listen to each voice", "Play a voice to hear who it is.", true)
        : step("message-square-text", "Interviewer", "See who is listed", "Each row is one person Talaris found in this interview."),
      step("pencil", "P01", "Use a code, not a name", "Codes go into the table and every saved file."),
      step("check", save, "Save and go on", `Choose ${save} to keep the codes. Cancel leaves them as they were.`),
    ],
  };
}

function waitingGuide(snapshot: AppSnapshotDto, detail: JobDetailDto): Guide {
  const summary = snapshot.jobs.find((j) => j.job_id === detail.job_id);
  const failed = snapshot.queue.status === "failed" && snapshot.queue.paused_job_id === detail.job_id;
  // The toolbar's rule for offering Go on or Transcribe.
  const canStart =
    detail.has_audio &&
    !summary?.has_raw_transcript &&
    (failed || (!summary?.transcribing && !summary?.queued && summary?.recording_status !== "recording"));
  const resume = failed || Boolean(summary?.paused);
  const status = canStart
    ? resume
      ? step("rotate-ccw", "Go on", "The text stopped part way", "The recording is safe. Choose Go on to finish turning it into text.")
      : step("audio-lines", "Transcribe", "Turn the sound into text", "Choose Transcribe. It is done on this PC.")
    : step("circle-dashed", "Transcribing", "The text is not ready yet", "The line under the interview's name says where it stands.");
  const rest: [GuideStep, GuideStep] = detail.has_audio
    ? [
        step("play", "Listen while you wait", "Hear it meanwhile", "Listen while you wait plays the recording. The player at the bottom moves through it.", true),
        step("quote", "Quote", "Then check and quote", "When the text appears, select a passage to hear it, fix it or keep it as a quote."),
      ]
    : [
        step("triangle-alert", "No sound", "The sound file is missing", "There is nothing to play or turn into text until the file is back."),
        step("folder", "Open interview folder", "See what is kept", "Under More, Open interview folder shows what is still there."),
      ];
  return { title: "Reading a transcript", steps: [status, ...rest] };
}

function studyGuide(ui: ReviewUiState, detail: JobDetailDto): Guide {
  const title = "Study cues";
  const study = ui.study!;
  if (study.mode !== "list") {
    const times = study.mode === "times";
    return {
      title,
      steps: [
        step("list", times ? "Mark times" : "Preview", "Read what will be copied", "These lines are exactly what goes to the clipboard."),
        times
          ? step("bookmark", "Times", "Only times, no words", "The list holds the moments you marked, never what was said.")
          : step("lock", "Add a name", "Hide a name first", "Type a word or name in the box to leave it out of these lines."),
        times
          ? step("copy", "Copy times", "Take the times with you", "Choose Copy times. If the lines are out of date, Refresh preview comes first.")
          : step("copy", "Copy study cues", "Take the cues with you", "Choose Copy study cues. If the lines are out of date, Refresh preview comes first."),
      ],
    };
  }
  return {
    title,
    steps: [
      detail.has_audio
        ? step("play", "Play", "Hear a passage", "Select a marked time or a passage and play it to the end.", true)
        : step("triangle-alert", "Transcript", "The sound file is missing", "Choose Transcript, then Find sound file. A passage cannot be added without its sound."),
      step("check", "Sounds right", "Check, then quote", "When the words match, choose Sounds right. Press Q to quote the passage."),
      step("list", "Revisit", "Add it to your list", "Choose Revisit or Exam hint for a locked quote, then preview the list before you copy it."),
    ],
  };
}

function transcriptGuide(ui: ReviewUiState, detail: JobDetailDto): Guide {
  const title = "Reading a transcript";
  const fix = ui.fixWordsEnabled ?? true;
  if (detail.turns.length === 0) {
    return {
      title,
      steps: [
        step("message-square-text", "No words", "This interview has no words", "Talaris found no speech to write down."),
        detail.has_audio
          ? step("play", "Play", "Hear the recording", "The player at the bottom plays the whole interview.", true)
          : step("triangle-alert", "Find sound file", "Find the sound", "Choose Find sound file to bring the recording back."),
        step("chevron-left", "Interviews", "Go back", "Choose Interviews to open another one."),
      ],
    };
  }
  if (!detail.has_audio) {
    return {
      title,
      steps: [
        step("triangle-alert", "Find sound file", "Find the sound first", "Choose Find sound file. Passages cannot be played, checked or fixed without it."),
        step("message-square-text", "Passage", "Read the text", "Select a passage to read it closely and add a label or a note to a quote."),
        step("quote", "Quote", "Keep a useful line", "Choose Quote to keep the passage. It can lock only after you find the sound and hear it."),
      ],
    };
  }
  const hear = ui.isPractice
    ? step("play", "Play", "Hear a passage", "Press Tab, or select a passage and choose Play. Listen to the end.", true)
    : step("play", "Play", "Hear a passage", "Select a passage and choose Play. Listen to the end before you check the words.", true);
  const check = step(
    "check",
    "Sounds right",
    "Check what you heard",
    fix
      ? "If the words match, choose Sounds right. If a word is wrong, choose Fix."
      : "If the words match, choose Sounds right.",
  );
  const quote = ui.isPractice
    ? step("quote", "Quote", "Keep a line, then finish", "Press Q to quote a passage. Nothing here is saved. Choose Done to leave practice.")
    : step("quote", "Quote", "Keep a useful line", "Choose Quote to keep the passage. A check means the words match. A quote means you want to use them.");
  return { title, steps: [hear, check, quote] };
}

export function guideFor(snapshot: AppSnapshotDto, ui: ReviewUiState): Guide {
  if (ui.view === "themes") return themeGuide(ui);
  const detail = ui.detail;
  if (ui.view === "list" || !detail) return listGuide(snapshot);
  if (ui.whoOpen) return whoGuide(detail);
  if (ui.study && ui.studyData) return studyGuide(ui, detail);
  if (!detail.has_raw_transcript) return waitingGuide(snapshot, detail);
  return transcriptGuide(ui, detail);
}
