import type { ChapterNoteCounts, UnreadableInterview } from "./types.ts";

/** Which AI apps read any text, said once; nothing when none did. */
function askedSentence(counts: ChapterNoteCounts): string {
  const { ai_interviews } = counts;
  if (ai_interviews === 0) return "";
  const apps = [
    counts.ai_claude && "Claude",
    counts.ai_chatgpt && "ChatGPT",
    counts.ai_antigravity && "Antigravity",
    counts.ai_other && "another AI app",
  ].filter((app): app is string => Boolean(app));
  const last = apps.pop() ?? "another AI app";
  const named = apps.length ? `${apps.join(", ")} and ${last} were` : `${last} was`;
  const who = named.charAt(0).toUpperCase() + named.slice(1);
  const from = ai_interviews === 1 ? "one interview" : `${ai_interviews} interviews`;
  return `${who} also asked about text from ${from}, and the researcher heard every quotation used.`;
}

/**
 * The methods note, or null when no quote is in the theme table. It states only
 * what was counted: nothing about accuracy and no participant.
 */
export function chapterNoteText(counts: ChapterNoteCounts): string | null {
  const { transcribed, quotes, interviews, corrected, unclear } = counts;
  if (quotes === 0) return null;
  const several = transcribed > 1;
  const one = quotes === 1;
  const used = one ? "the one quotation used" : `each of the ${quotes} quotations used`;
  const from = interviews === 1 ? "one interview" : `${interviews} interviews`;
  const changed = one
    ? corrected ? "corrected its wording" : "did not change its wording"
    : `corrected the wording of ${corrected === 0 ? "none of them" : corrected === 1 ? "one of them" : corrected}`;
  return [
    `${several ? "The interviews were" : "The interview was"} turned into text on the researcher’s computer with Talaris, which uses the Whisper speech recognition model without an internet connection.`,
    `The researcher replayed the recording of ${used}, from ${from}, and ${changed}.`,
    unclear === 0
      ? ""
      : unclear === 1
        ? "One word that could not be heard is marked [unclear]."
        : `${unclear} words that could not be heard are marked [unclear].`,
    askedSentence(counts),
    several
      ? "The rest of the transcripts was not compared word by word with the recordings."
      : "The rest of the transcript was not compared word by word with the recording.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function unreadableLines(interviews: UnreadableInterview[] = []): string[] {
  return interviews.map(({ name, reason }) => `Not counted: ${name}. ${reason.plain}`);
}

export function chapterNoteLeftOut({ unlocked, outside_table, unreadable }: ChapterNoteCounts): string[] {
  const lines = unreadableLines(unreadable);
  if (unlocked) {
    lines.push(
      unlocked === 1
        ? "1 quote is not locked yet, so it is not counted."
        : `${unlocked} quotes are not locked yet, so they are not counted.`,
    );
  }
  if (outside_table) {
    const subject =
      outside_table === 1
        ? "1 locked quote is not in the theme table, so it is"
        : `${outside_table} locked quotes are not in the theme table, so they are`;
    lines.push(`${subject} not counted. A quote needs a label, one speaker and a participant code.`);
  }
  return lines;
}
