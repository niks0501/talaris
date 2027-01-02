/**
 * The messages Talaris shows, and what to do about each. Every title, and every word marked
 * `app()`, is one the app itself puts on screen; a check fails when the app no longer does.
 */
const app = (words: string) => `<b class="app">${words}</b>`;

export interface Message {
  /** The heading the app shows. */
  title: string;
  fix: string;
}

export const messages: Message[] = [
  { title: "No microphone was found", fix: `Plug one in, then choose ${app("Record again")}. You can pick which microphone to use in ${app("Settings")}.` },
  { title: "The microphone stopped", fix: `Everything until then is saved. Choose ${app("Record part 2")} to carry on.` },
  { title: "No sound yet", fix: `Check that the microphone is not muted, or choose another. ${app("Open Windows sound settings")}, then ${app("Test again")}.` },
  { title: "The speech engine is missing", fix: `The recording is safe. Install Talaris again, or pick ${app("whisper-cli.exe")} under ${app("Transcription engine")} in ${app("Settings")}, then choose ${app("Go on")}.` },
  { title: "The speech model is missing", fix: `The recording is safe. Add it under ${app("Speech files")} in ${app("Settings")}, or under ${app("Speech model")} there for another model, then choose ${app("Go on")}.` },
  { title: "This PC ran out of memory", fix: `The recording is safe. Close other apps, then choose ${app("Go on")}.` },
  { title: "This PC ran out of disk space", fix: `The recording is safe. Free some space, then choose ${app("Go on")}. An hour of recording takes about 115 MB.` },
  { title: "The audio could not be read", fix: `The recording is safe. Choose ${app("Go on")} to try again, or bring in another copy of the file.` },
  { title: "Sound file missing", fix: `You can still read the text, but you cannot replay or fix quotes. Choose ${app("Find sound file")}.` },
  { title: "Windows did not accept the copy", fix: `The text stays on screen. Press ${app("Try again")}, or select it and copy it yourself. A copy you make yourself can show in clipboard history.` },
  { title: "Your interviews are locked", fix: `Windows can no longer open them, often after a reset. Nothing is deleted. Type your recovery key and choose ${app("Unlock")}. Without a key, ${app("Start fresh")} moves them aside and keeps them. Copies you saved elsewhere still open.` },
  { title: "Could not save", fix: `Check that there is room on the disk, then save again, or choose another folder. If Talaris says a file ${app("is open in Word")}, close it there and choose ${app("Try again")}.` },
  { title: "A recording was interrupted", fix: `Choose ${app("Recover it")}. Earlier versions (such as 1.0.2) say an interview was interrupted.` },
];
