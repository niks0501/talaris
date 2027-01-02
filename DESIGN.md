---
version: alpha
name: Talaris
description: Offline transcription for Windows 11. Separate pieces of liquid glass float over the desktop, one task at a time, and a recording opens as a page to read.
colors:
  primary: "#1D2939"
  brand:
    navy: "#1D2939"
    orange: "#DA7A0A"
    orange-dark: "#F08C1C"
    paper: "#F4F3EF"
  light:
    canvas: "#F6F7F9"
    text: "#111317"
    text-secondary: "#4A4F58"
    action: "#1D2939"
    on-action: "#FFFFFF"
    selected: "#9A4D00"
    on-selected: "#FFFFFF"
    record: "#E8182F"
    on-record: "#FFFFFF"
    lens-shine: "rgba(255, 255, 255, 0.55)"
    lens-glow: "rgba(255, 255, 255, 0.35)"
    danger: "#C9152A"
    ok: "#0B7A3B"
    warn: "#8F5200"
    speaker-0: "#8A8F9A"
    speaker-1: "#2B5C9E"
    speaker-2: "#12776C"
    highlight: "#FFD59A"
    glass: "#FFFFFF"
    fill: "rgba(17, 19, 23, 0.075)"
    plate: "rgba(255, 255, 255, 0.52)"
    line: "rgba(17, 19, 23, 0.1)"
    rim-light: "rgba(255, 255, 255, 0.95)"
    rim-low: "rgba(255, 255, 255, 0.35)"
    edge: "rgba(10, 16, 32, 0.16)"
    shade: "rgba(14, 22, 48, 0.2)"
    scrim: "rgba(0, 0, 0, 0.4)"
  dark:
    canvas: "#16171A"
    text: "#F4F5F7"
    text-secondary: "#BCC1CA"
    action: "#F4F3EF"
    on-action: "#1D2939"
    selected: "#FFAE4D"
    on-selected: "#23160A"
    record: "#FF4A40"
    on-record: "#FFFFFF"
    lens-shine: "rgba(255, 255, 255, 0.55)"
    lens-glow: "rgba(255, 255, 255, 0.35)"
    danger: "#FF8589"
    ok: "#5DD585"
    warn: "#F5B94A"
    speaker-0: "#8B909B"
    speaker-1: "#86B4F0"
    speaker-2: "#5CCFBF"
    highlight: "#70450F"
    glass: "#181A1F"
    fill: "rgba(255, 255, 255, 0.12)"
    plate: "rgba(8, 9, 12, 0.36)"
    line: "rgba(255, 255, 255, 0.12)"
    rim-light: "rgba(255, 255, 255, 0.42)"
    rim-low: "rgba(255, 255, 255, 0.12)"
    edge: "rgba(0, 0, 0, 0.5)"
    shade: "rgba(0, 0, 0, 0.42)"
    scrim: "rgba(0, 0, 0, 0.4)"
glass:
  setting: 25
  tint-light: 0.62
  tint-dark: 0.72
  tint-light-clearest: 0.50
  tint-dark-clearest: 0.64
  tint-notice: 0.86
  tint-thick-light: 0.9
  tint-thick-dark: 0.93
  blur-sheet: 9px
  blur-control: 4px
  blur-frost: 14px
  blur-lens: 1px
  lens-tint: 17%
  saturation: 1.5
  bend: 46px
  rim: 26px
typography:
  display:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 44px
    fontWeight: 700
    lineHeight: 50px
    letterSpacing: -0.025em
  timer:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 34px
    fontWeight: 600
    lineHeight: 38px
    fontFeature: '"tnum"'
  title:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 24px
    fontWeight: 700
    lineHeight: 30px
  heading:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 18px
    fontWeight: 700
    lineHeight: 24px
  answer:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 20px
    fontWeight: 400
    lineHeight: 32px
  question:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 16px
    fontWeight: 400
    lineHeight: 26px
  body:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
  body-strong:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
  detail:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 13px
    fontWeight: 400
    lineHeight: 18px
  question-strong:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 16px
    fontWeight: 600
    lineHeight: 24px
  detail-strong:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 13px
    fontWeight: 600
    lineHeight: 18px
  tab:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 11px
    fontWeight: 600
    lineHeight: 14px
rounded:
  check: 7px
  field: 10px
  plate: 20px
  menu: 22px
  chip: 26px
  notice: 28px
  sheet: 32px
  full: 999px
panel:
  right-gap: 16px
spacing:
  xs: 4px
  sm: 8px
  gap: 10px
  md: 14px
  lg: 20px
  xl: 32px
motion:
  press:
    duration: 120ms
    timingFunction: ease-out
  move:
    duration: 260ms
    timingFunction: cubic-bezier(0.2, 0.8, 0.2, 1)
  arrive:
    duration: 440ms
    timingFunction: cubic-bezier(0.3, 1.35, 0.5, 1)
  sweep:
    duration: 2400ms
    timingFunction: cubic-bezier(0.25, 1, 0.5, 1)
website:
  display-face: '"Segoe UI Variable Display", var(--font)'
  type:
    launch: 700 clamp(44px, min(11vw, 12.6vh), 128px)/0.98
    chapter: 700 clamp(34px, min(6.2vw, 9vh), 72px)/1.04
    beside: 700 clamp(34px, min(5.6vw, 9vh), 62px)/1.04
    spoken: 400 clamp(30px, 6vw, 64px)/1.3
    band: 400 30px/40px
    numeral: 700 clamp(150px, min(32vw, 30vh), 320px)/0.8
  wash:
    wing: 24%
    speaker-1: 30%
    speaker-2: 16%
  scene-tone: 26%
components:
  button:
    textColor: "{colors.light.text}"
    typography: "{typography.body-strong}"
    rounded: "{rounded.full}"
    height: 40px
    padding: 0 18px
  button-primary:
    backgroundColor: "{colors.light.action}"
    textColor: "{colors.light.on-action}"
    typography: "{typography.body-strong}"
    rounded: "{rounded.full}"
    height: 52px
  button-primary-dark:
    backgroundColor: "{colors.dark.action}"
    textColor: "{colors.dark.on-action}"
    typography: "{typography.body-strong}"
    rounded: "{rounded.full}"
    height: 52px
  record-button:
    backgroundColor: "{colors.light.record}"
    rounded: "{rounded.full}"
    size: 104px
  glass-sheet:
    backgroundColor: "{colors.light.glass}"
    textColor: "{colors.light.text}"
    typography: "{typography.body}"
    rounded: "{rounded.sheet}"
    padding: 14px
    width: 372px
  dock:
    backgroundColor: "{colors.light.glass}"
    textColor: "{colors.light.text}"
    typography: "{typography.tab}"
    rounded: "{rounded.sheet}"
    height: 64px
  dock-selected:
    backgroundColor: "{colors.light.glass}"
    textColor: "{colors.light.selected}"
    typography: "{typography.tab}"
    rounded: "{rounded.full}"
  recording-island:
    backgroundColor: "{colors.light.glass}"
    textColor: "{colors.light.text}"
    typography: "{typography.timer}"
    rounded: "{rounded.full}"
    height: 80px
  plate:
    backgroundColor: "{colors.light.glass}"
    textColor: "{colors.light.text-secondary}"
    typography: "{typography.detail}"
    rounded: "{rounded.plate}"
  tile:
    textColor: "{colors.light.text}"
    typography: "{typography.detail}"
    rounded: "{rounded.plate}"
    height: 92px
    padding: 14px
  player:
    backgroundColor: "{colors.light.glass}"
    textColor: "{colors.light.text}"
    rounded: "{rounded.full}"
    height: 76px
  checkbox-checked:
    backgroundColor: "{colors.light.selected}"
    textColor: "{colors.light.on-selected}"
    rounded: "{rounded.check}"
    size: 20px
  quote-highlight:
    backgroundColor: "{colors.light.highlight}"
    textColor: "{colors.light.text}"
---

# Talaris design

This file is the only source of design truth for Talaris. When code and this file disagree, fix one of them in the same change. Token values above are normative; the prose says how to use them.

The look is set once: light and dark follow Windows, the colours are the logo's, and glass is 25 on a scale from 0 (clearest) to 100 (tinted).

## Overview

Talaris sits beside someone who is listening to another person. It must be calm, quick and obvious. It follows Apple's liquid glass language: controls are separate pieces of glass that float, bend what lies behind them and change shape with the task. It keeps the Windows habits people already have.

Five principles, in order. When two conflict, the earlier one wins.

1. **One thing at a time.** A page has one job and at most one filled button. Everything else waits one step away.
2. **Say what is happening.** Recording, saving, transcribing, playing and copying are visible where the person is looking.
3. **No box around the glass.** The panel is pieces over the desktop. If a frame, a header bar or a divider can go, it goes.
4. **Forgive.** Prefer Undo to a question. Ask only before something that cannot be undone.
5. **Stay light.** Talaris is judged by what it leaves for the rest of the PC.

Familiar means familiar on Windows: caption buttons on the right, the native tray menu, the native file picker, Snap layouts, Windows shortcuts.

## Logo

The logo is a navy winged T. Its two colours are the interface's two signals, so the app looks like its logo without repeating it.

- **The T acts.** Navy on light, paper on dark: the filled button and the play button.
- **The wings point.** Orange marks what is selected, checked, playing or in progress.
- Light surfaces: navy T, orange wings. Dark surfaces: paper T, `orange-dark` wings. Navy on the dark canvas is only 1.2:1, so never use the light version there.
- Clear space on every side is the width of the T's stem. The smallest full logo is 20px wide; below that use the simplified tray icon.

## Colors

- **record** belongs to recording and marked moments. **danger** is for problems and deleting. **warn** always comes with a triangle and words, because it sits near the orange.
- Colour is never the only signal. Pair it with a word, a shape or an icon.
- Icons need 3:1 in both themes on the clearest glass over the worst background.
- Red, green and amber go on the icon. Words beside it stay in the **text** role.

## Typography

Segoe UI Variable is the Windows 11 system face; Windows 10 falls back to Segoe UI. Neither is bundled. Never ship or name San Francisco: Apple licenses it for Apple platforms.

- **answer** is what a participant said. **question** is the interviewer. The difference needs no boxes.
- **display** appears once on a Review page, **title** once per panel page. Reserve 700 for titles.
- Sentence case everywhere.

## Layout

Space separates things before lines do.

**Panel.** It fits above the taskbar without a title bar or window frame.

- It opens on the screen whose taskbar holds the tray, and goes back to that place each time it is shown. Its window rests on the taskbar; the page's own padding keeps the pieces just above it.
- From top to bottom: a notice when something needs attention, one sheet, the latest interview, the dock.
- The sheet is as tall as its page and grows or shrinks from the bottom. The dock never moves.
- Talaris's own page heading is never cut: one too long for its line wraps onto a second. A name the person gave, such as an interview's, stays on one line and ends in an ellipsis.
- Let controls wrap before cutting words Talaris wrote.
- Closing a menu returns focus to its button.
- Empty desktop between the pieces stays clickable.

Hide what does not apply; do not show it disabled. A control is disabled only when the person can see, right there, what would enable it.

## Elevation & Depth

Three layers, never more: what is behind, glass, and plates set into the glass.

**Glass** bends most at the edge, easing to no shift at the inner rim. Notices use sheet blur; docks and buttons use control blur.

- Secondary text on glass sits on a **plate**. Straight on glass, use the text role only.
- Never put glass on glass.

**How it is made.** Web content cannot see the desktop, and no Windows toolkit bends it.

- Glass over Talaris's own pages: a displacement map drawn once per size, used through `backdrop-filter: url()`. WebView2 supports it.
- Glass over the desktop: a small native window under the web view reads what is behind the panel and bends it in a pixel shader. CSS adds the tint and rim. It runs only while the panel is open, draws only when something behind changes, keeps nothing, and is released when the panel hides.
- Exclude both panel windows from capture, or the glass sees itself.

| Condition | Panel | Review |
|---|---|---|
| Normal | bent glass, no window box | bent glass on a solid page |
| Reading the screen fails or is turned off | one frosted Windows window, pieces become plates | bent glass on a solid page |
| No graphics acceleration | solid | solid |
| Windows transparency off | solid | solid |

Layout does not change between these.

## Shapes

Corners nest: an inner radius is the outer radius minus the gap. Review's own corners belong to Windows.

Icons come from Lucide (ISC licence): 24-unit grid, drawn at 18px, 1.8 stroke, round ends. Never use SF Symbols or drawings that copy them.

## Motion & Micro-interaction

Glass moves like something with weight: it settles, once. Motion explains where something went and never delays input.

- Animate only transform and opacity, except the sheet's height.
- The level meter while recording and the microphone test bar while a test runs are the only things that move continuously. Each steps ten times a second with no easing: smooth easing took 43% of a processor core in tests, stepping took about 2%. With reduced motion the recording meter stays still; the test bar still steps, because its movement is the answer the person asked for.
- Every press answers within 100ms. Work longer than one second shows progress; longer than ten shows a percentage and a way to pause.

## Voice & Content Strategy

- Plain words, second person, present tense.
- Buttons are verbs: Save as Word, Mark, Recover it.
- Say the outcome, then what to do: "The microphone stopped responding. Everything up to 12:04 is saved. Check the cable, then start again."
- Never show an error code, a file path or text from Windows or a program anywhere. A failure Talaris cannot name says "Talaris could not finish that. Try again. If it keeps happening, restart Talaris." Review's error banner carries its own heading, which names what the person was doing.
- **Copy details.** A failure the person can do nothing to fix, a missing or damaged file or the general message, carries a small `Copy details` button wherever its words show, except the tray's tooltip, which holds no button. It copies one line privately for a support report, such as `Talaris 1.0.2, open interview, file missing, Windows 3`: the app version, what was being done, the cause and the Windows number when there is one. The line never appears on screen and holds only fixed words and numbers, never a path, a file or interview name, a person or transcript text. A failure the person can fix has no button. A notice still holds at most two buttons: `Copy details` takes the place of `Record again`, since the record button still records, or of `Use the other N`, since the voice notes sheet still has its button, so the button that closes the notice stays.
- About protection, say what is encrypted, what is not, what can be lost and how to get it back. Never name an algorithm or describe how keys are made or kept.

## Components

- **Record button.** A red lens in a glass ring, alone on its page, with the microphone state written beneath. The ring is a rim and shadow drawn on the sheet, not a second piece of glass. While the microphone is off, the same line asks for permission: “The microphone is off. Ask before you record.”
- **Recording island.** One capsule. Nothing else is on screen while someone is speaking. Closing the panel does not stop a recording, so the tray says it too: its tooltip reads “Talaris is recording. Right-click to stop” and its menu item reads Stop recording, Start recording otherwise. When a Start or Stop chosen there fails, the panel opens with the same notice the panel’s own button would give. If the recording stops keeping sound, because the microphone or Windows audio is lost or the sound cannot be saved, the island stops looking live at once: the clock and the bars turn **text-secondary** on a plate, the bars lie flat, Mark is off and Stop stays. The tray follows: the tooltip says what stopped, “The microphone stopped” or “Saving stopped”, followed by “Right-click to stop and save”, and the menu item reads Stop and save. Unless the panel is already the window in front, it then opens at its place above other windows, without taking the keyboard, so the notice is seen with the panel closed and with Do not disturb on. It stays above them until closed, and opens once each time sound stops; closing it does not bring it back.
- **Dock.** Three labelled tabs with a sliding selection, and one round button.
- **Voice ribbon.** The interview drawn as sound, coloured by speaker. It is the thumbnail in lists, the header on an interview and the timeline in the player.
- **Split button.** Save as Word, with the other formats behind the arrow.
- **Tile.** Icon above a short verb phrase, three to a row, for the ways out of an interview.
- **Row.** Name, one line of detail, then one trailing item. The whole row is the target.
- **Notice.** What happened, what is safe or needed, at most two buttons. One at a time. Each problem carries its own heading in plain words. When the microphone stops mid-recording, the notice appears at once, without waiting for a press: it says when, that nothing is being recorded now and that everything up to then is saved, and offers Stop and save. Once stopped, it says when, says the first part is safe and offers Record part 2 and Change microphone. When the sound cannot be saved during a recording, the notice says when saving stopped, offers Stop and save and says to check the free space. Once stopped, or when saving only fails at the stop, it says when saving stopped, that what was saved before then is kept and to check the free space, and offers Record part 2; it does not blame the microphone. When the microphone cannot start, the notice is headed “The microphone did not start”, or “No microphone was found” when Windows lists none, says why in plain words (Windows is blocking it, another app is using it, it is not connected, Windows sound is not running, Talaris cannot record from it) and what to do, and offers Record again and Dismiss. When Windows is blocking it, the filled button is `Open microphone settings`, which opens the Windows Microphone privacy page, in place of Record again; Dismiss stays, and the record button records once the switch is on. A reason Talaris cannot name says to plug it in again or choose another, then restart this PC. The text from Windows is never shown. When transcription fails, the notice gives the reason, says the recording is safe and offers Go on. When a phone voice note fails to open, the notice names the file, gives the plain reason (empty file, cut-off file, no sound in it, or a kind Talaris cannot read), says what to try, and offers Use the other N and Leave it so the remaining notes are never blocked.
- **Recovery key reminder.** A notice in the panel, said once, to someone with saved interviews and no recovery key: a lock beside `A Windows reset could lock your interviews`, one line that a recovery key kept off this PC opens them if that happens, then the filled `Make a recovery key` and `Not now`. It is calm, not a warning: no triangle, no **danger**. It waits for every other notice and shows only on Record, Recordings and Settings. `Make a recovery key` makes the key and opens the recovery key page under Storage with it shown. `Not now` ends the reminder for good and `Show the tips again` does not bring it back; once a key is made, here or anywhere else, it has nothing left to say.
- **Voice notes sheet.** When two or more dropped or picked files of any supported audio format (WAV, M4A, MP3, FLAC, OGG, Opus, OGA, MP4, AAC) arrive in the panel or Review, Talaris opens the unified order, name and combine sheet: "N voice notes" with sender toggles (`participant code` or `Me`) and `Make one interview` when files look like phone voice notes, or "N audio files" with `Combine into one recording` otherwise. It shows a total duration badge when known, an order status line ("In order, by the time in each file name" with the check icon only when every file name held a time; otherwise "Check the order" with move controls for drag and keyboard), an optional `Recording name` field, the single filled combine button, and the quiet action `Keep N separate` below it. Choosing `Keep N separate` imports each file independently with one summary toast.
- **Recording naming.** Recordings save first with a neutral name such as `Recording 01` and queue transcription immediately. After a recording stops or a single audio file is imported, a calm inline naming notice appears with the duration badge, an unnamed `Recording name` input, filled `Save` and quiet `Keep <name>`. On single-file import, a one-click cleaned filename suggestion chip (`Use <name>`) appears above the input while keeping `Recording NN` until clicked or saved; generic phone, messenger and recorder codes produce no chip. Stopping from the tray never steals focus into the field. Urgent error, microphone-lost and recovery notices always outrank the naming notice. Multi-file separate imports save immediately and show one summary toast in both the panel and Review (which accepts the same nine audio extensions and drag-and-drop). Later renames use a quiet pencil button in the panel recording sheet header and beside Review's recording title, keeping Review's More menu rename field (`#rev-rename-input`), and every rename offers five-second Undo.
- **Recording search.** Both Review's Recordings page (`Ctrl+K`) and the Panel's Recordings list include an inline search field that searches titles, folder names and visible transcript text completely offline from an in-memory index with zero unencrypted index files on disk. Hidden names from My words, quote-hidden words, emails, phone numbers and covered words are excluded before indexing and break phrases across redacted gaps so counts and snippets never leak hidden text. Queries stay ephemeral in memory, debounce by 120 ms (`Enter` runs immediately, `Escape` clears), drop out-of-order responses by sequence number, and patch only the results region and live match-count badge (`aria-live="polite"`) without remounting the search input. A folder scope toggle appears when folders exist or a folder is open. Each transcript hit shows a bounded snippet (~12 words) with its timestamp badge; choosing a result opens the recording at the matched passage without auto-playing or auto-checking. Unreadable or locked recordings are skipped gracefully.
- **Folders.** Single-level logical folders stay encrypted on this PC (`folders.json` and optional `folder_id` on each recording). Disk folders under `jobs/` never move, so active recording and transcription are never disrupted. Review's Recordings page shows openable folder plates above the list once at least one folder exists (no sidebar), with a quiet `New folder` button in the header; opening a folder drills in with `Back`, inline rename, non-destructive `Delete folder` (unassigns `folder_id` only, deleting zero audio, with five-second Undo) and per-row `Remove`. The panel's Recordings page offers `New folder`, a compact folder filter once folders exist, and folder assignment on each recording sheet with five-second Undo. Creating a folder opens a focused centered `.glass.thick.modal-card` over a dimmed, softly blurred `.modal-backdrop` (`--scrim`, solid scrim fallback under reduced transparency), with `role="dialog"`, `aria-modal="true"`, a focus trap, inert background, inline validation, `Enter` to create, and `Escape` or backdrop click to dismiss and restore focus. Folder dropdowns use symmetric `12px` outer padding on both left and right edges, a custom chevron inset `12px` from the right with a `6px` gap before the chevron, fixed `164px` column width in library rows, light and dark option colours (`--canvas` and `--text`), ellipsis truncation, and full-name tooltips so long folder names never offset neighboring rows. Folder names never appear in Windows notifications, Ask AI payloads, `Copy details`, or plain `INT-...` exports.
- **Note break.** On a Reading page made from joined voice notes or combined recordings, a thin horizontal line with the clip label or date separates consecutive clips so no quote or word runs across two clips.
- **Microphone test.** A live level from the chosen input device, kept open until the person stops it or leaves. `Test` becomes `Stop` while it runs. It ends on Stop, Done, Skip, another tab or page, closing or minimizing the panel, opening the practice interview, starting a recording and quitting; clicking another window does not end it. Picking another microphone carries the test over to it. The bar shows the loudest moment since it was last read, on a decibel scale, empty at −50 dBFS or quieter and full at 0 dBFS. It says "Talaris hears you" once a voice level is reached, and the bar stays live. After four seconds without a voice it says "No sound yet" and "Still listening." with the other microphones to try and a link to Windows sound settings, and a later voice changes it to "Talaris hears you". On first open, both results put the bar and `Stop` on a plate titled `Microphone level`; once stopped, the no-sound page offers Test again. Stopping before either result returns to the first state; stopping after one keeps its words and removes the bar. When the test cannot run, it gives the same words as a recording that cannot start, never “No sound yet”; first open puts them under the warning triangle with the other microphones, Test again, the sound settings link and Skip for now. A microphone that stops sending sound says so and asks to check the cable or choose another. When Windows is blocking the microphone, `Open microphone settings` takes the place of the sound settings link, since the sound page has no switch that lifts the block, and the Check microphone row in Settings offers the same button under the reason. Before the first press, first open says “Runs until you stop it, not kept”.
- **First open.** Keeps the welcome sheet open until the microphone has been tested or skipped. Its lead ends “Ask people before you record them.” The microphone test needs no speech file. When both speech files are already on this PC, speech to text shows ready to use with no file step; otherwise the Speech files page follows the microphone test. When both ways are ready, the listening choice page follows unless configured to pick automatically and state the choice in one line. After that, or after Later on Speech files, it shows My words with Later beside Save. It offers a two-minute practice interview right below the setup rows.
- **Speech files.** One page, reached after the microphone test on first open and from the Speech files row in Settings. It says that Talaris needs a speech file to turn sound into text and that recording works without one. One row each for `Fast` and `More accurate`: what it adds, its download size, whether it is added, not added or damaged, and the file’s name while it is missing. A missing row has `Download`, which opens that exact file’s pinned address in the person’s own browser; nothing is opened or downloaded unless pressed, and Talaris never downloads. While a file is missing, the footnote names the site and the size of both, and says that Talaris keeps its own checked copy. The one filled button is `Add file`, with `Later` beside it on first open; once both are added it is `Done`. These actions sit in the sheet's footer, so they stay in view while the page scrolls. When the chosen way’s file is missing and the other is added, a line says so with a plain button, `Use More accurate` or `Use Fast`, and nothing changes until it is pressed. While Talaris is still reading the files after it starts, a row reads `Checking`, on Speech model too, and nothing is called missing. A file whose bytes fail when it is used counts as damaged until it is added again. When memory alone set More accurate aside and Fast is not added, the failure says to close other apps and go on, or add Fast. A refused file says in plain words that nothing changed and what to do, never with a folder path. Adding a file takes effect at once: listening choices, timing and waiting second listens follow without a restart. While the chosen model’s file is missing, Record says recordings are kept, names it and links to the page that adds it, `Speech files` or `Speech model`. A transcription stopped for that file offers that page as its one next step, and `Go on` once the file is ready; on Speech files and first open its button is not filled, and it is left out on the page it names.
- **Listening choice.** Two choice plates (`Fast` and `More accurate`) showing the measured time for one hour on this PC, or `Timing this PC` until measurement finishes, with no model names or file sizes. A way whose speech file is missing reads `Not added` and opens Speech files. Without the More accurate file, Fast says that adding it brings a second listen to quotes. When Talaris cannot time this PC, a plate without a time reads `Not timed` and the line under the heading reads `Talaris could not time this PC. You can still pick.`; either choice still works and Talaris tries again the next time it starts. The suggested plate carries the selected rim shadow and the label `Suggested for this PC`. One press picks the choice and advances. Changing it later in Settings affects only new interviews, and Settings shows a plain-word note if a speech file failed verification or free memory is short.
- **My words.** One textarea accepting up to 60 entries (60 characters each, separated by commas or new lines, trimmed and deduplicated ignoring case), stored on this PC. Each parsed entry appears as a tag button below the box; entries starting with a title (`Ate`, `Kuya`, `Prof`, `Dr`, `Ma'am`, `Sir`, `Lola`, `Lolo`, `Aling`, `Mang`, `Mr`, `Ms`, `Mrs`, `Tita`, `Tito`) start marked as hidden names with a lock icon. Pressing a tag toggles whether it is hidden in saved files, with screen-reader state. Under the tags, a short hint says how far a lock reaches: saved and copied text reads `[name]` and proof clips are silent there, only the name as typed is found, and Review and a copied interview folder keep it. A hidden name is written as `[name]` wherever Talaris writes it out: saved transcripts and subtitles, checked and copied quotes, text shared with an AI app, the quotes on the theme table screen, and the saved theme table with its notes, theme names, interview names and proof clip names; proof clips are silent over it. Theme and interview names stay as typed on screen, so they can be renamed. It matches whole words in any case, so a two-word name is hidden only where both words stand together. Review keeps the words as heard, and Copy interview to a folder copies them unchanged. Includes the match mode toggle (`Hear each one` or `Change by itself`) labelled `A word that sounds like yours`; where the panel is too narrow to hold both on one line, the toggle sits under the label. Available after first-open setup and from the My words row in Settings.
- **Word match aside.** A thick glass side panel in Review for places that sound like a My words entry but are spelled differently. In Hear each one mode it shows `Is this {entry}?`, a progress bar, the surrounding sentence with the matched span highlighted, a `Play` button for two seconds of sound, and `Yes, use {entry}` / `No, leave it` (`Space` plays, `Enter` accepts, `N` refuses). In Change by itself mode it lists every automatic change with an `Undo` button for each, and leaves look-alike words unchanged for the student to check. Never touches locked quotes, keeps the original text, and remembers refused matches.
- **Recordings.** One library for voice notes, lectures, meetings and interviews, in the panel, Review and Help. Only new recordings get neutral names like Recording 01. Keep existing names, backup commands and the interview tools. No type, speaker code or quote is required to read, find or save a transcript. With no recordings, offer Record audio (Start recording), Bring in audio and Practice first. On Review, three quiet plates side by side. On narrow widths they stack into one column. When two or more recordings exist in Review, a quiet `Select` button stays folded beside the heading; opening it reveals checkboxes (with active, unreadable and no-audio rows disabled and explained inline), a selected count, an optional `Recording name` field, and one filled `Combine N into one` action that streams the chosen clips into a new sealed recording with 500 ms gaps and clip-break metadata, queues transcription once, and leaves every original recording untouched. `Escape` or `Cancel` leaves Select mode.
- **Finish card.** A glass card above the reading column once no open quote or mark is left: "All 3 quotes from this interview are ready", "You heard each one to the end. You corrected 2 words." (the first sentence only when every quote’s replay is on record, not for a lock kept from an older release), then "2 hard-to-hear spots left, about 20 seconds. They matter only if you quote them." With quotes, one filled button, Next interview (the oldest interview with something to check), or Open theme table when none has; then the quiet "Check them too" while spots remain, and the quiet "Note for Chapter 3" once the interview has a quote. The passage in hand does not move on screen when the card appears or leaves; when the last answer finishes an interview, a toast says "Nothing left to check in this interview." with Show, which goes to the card.
- **Recording row state.** On Recordings a row's detail line ends with the check or quote status. While an AI is asked about the interview, or has answered and nobody has looked, a second line says so (see Ask AI status).
- **Practice interview.** A two-minute sample interview marked with a notice saying it never enters the theme table, storage count, or exported files. It teaches the two keys: `Enter` for sounds right, `Q` for quote.
- **Screen guide.** The round `?` button in Review opens the side sheet on a three-step guide to the screen in view; nothing else starts it. The sheet names the screen (Reading a transcript, Recordings, Theme table, Study cues or Who is speaking), counts the step (`1 of 3`, with three dots), shows one picture of the control the step is about, a title and at most two sentences. The picture is drawn, never a button: the guide plays, saves, opens and changes nothing. Under it: All Help, Back and a forward button. The forward button is the only filled button on screen while the guide is open (the player's play button keeps its own), and it takes focus. Every step fits what the screen can do now (no interviews yet, text not ready, sound missing, practice, Study cues), so it never names a button that is not there. In a window under 440 px tall the picture is left out, so the words are seen first. `?`, Done, Close and Escape shut it and give back the focus, the scroll position, typed words and any sheet it replaced. Moving to another screen shuts it too. Checking keys do nothing while it is open. It always starts at step one. All Help shows the Help sheet, with Back to guide in its footer. On the theme table the page moves over for the guide, as a transcript does.
- **Help sheet.** Reached through All Help in Review's screen guide and from Help and practice in Settings. Shows the next step first, then the keys while checking (`Tab` next and play, `Space` play or stop, `Enter` sounds right, `Q` quote, `F` fix), then where files are kept, then Privacy, plus Practice again and Show the tips again. Privacy is one plate of rows, a name and one or two plain sentences each: Recording, Permission, On this PC, If Windows is reset, Sharing, Deleting and Liquid glass. On this PC says what is encrypted and what is not (saved and copied files, the clipboard); If Windows is reset says what could be lost and how to get it back. Under it, Open Privacy page and Open Support page, filled buttons set apart from the practice and tips pair, open the website in the person’s browser; Talaris itself loads nothing.
- **Tip.** A short one-time hint beside a control, tinted with the highlight role over canvas. It appears once and leaves once the student performs the action, and can be restored with Show the tips again. On the first visit to Review one tip under `?` reads “Choose ? for a guide.” with a close button. It takes no focus, the page starts lower to make room for it, and it is gone for good once it is used or closed, a sheet or menu opens, or the person moves to another screen or closes Review.
- **Toast.** Confirms a finished action for five seconds, with Undo when the action can be undone, including taking a quote back. A fix that changes one to three words may add a second action, "Add “word” to My words", beside Undo; not for numbers (spoken Filipino and Spanish-Filipino ones too), "not" words, entries over 60 characters, words already listed or a full list. A name starting with a title is added as hidden. Once added, the toast’s Undo takes the word back out.
- **Alert.** Only for deleting. Names the thing, says it cannot be undone, and makes Cancel the filled button.
- **Progress ring.** Lives in the interview's own row, with pause beside it. Minutes left are measured on this PC.
- **Storage meter.** Shows the real size of saved interviews and installed speech models on this PC.
- **Encryption status.** The first plate on Storage. A lock in **ok** beside `Encrypted on this PC`, with one line naming what it covers: interviews, settings and My words. While something is still not encrypted it says so with the warning triangle and how many, never `Encrypted on this PC`. Under it, the `Recovery key` row says `Saved` or `Not made`. Where interviews on this PC cannot be opened with this Windows sign-in, a row counts them and opens the recovery key page to bring them back.
- **Recovery key page.** Reached from Storage. It opens with a warning plate: a Windows reset can cost interviews, the key opens locked ones, and only a copy brings back erased ones. With no key yet, the one filled button is `Make a recovery key`. With one, `Show the key`, and a quiet `Make a new key` that first says the old one stops working. A shown key stands alone on a plate in **question-strong** with tabular figures, in groups that wrap between groups, selectable, with `Copy` (kept out of clipboard history) filled and `Save to a file` under it, and a line saying to keep it off this PC. Leaving the page hides it again.
- **Preparing sheet.** Shown only when encrypting what an earlier version saved takes more than a second: a heading, one plain sentence, a progress bar with the percentage and how many interviews are done, and `You can close this. If you quit Talaris, it goes on next time.` Nothing else is offered while it runs; a recording started from the tray still shows its island.
- **Locked screen.** Replaces the whole panel and Review when Windows can no longer open what Talaris saved. `Your interviews are locked`, what commonly causes it, and that nothing was deleted or changed. With a recovery key in play, a two-line field that shows the whole key and the filled `Unlock`; a wrong key says so under the field and changes nothing. Without one, a warning that Talaris cannot open them and that copies saved elsewhere still open. The quiet `Start fresh` first says what it does: the locked interviews, settings and My words move to their own folder, nothing is deleted, and a recovery key can bring the interviews back.
- **Copy interview sheet.** `Copy interview to a folder` opens a thick glass side sheet before the folder picker, drawn as the defense proof pack sheet is: a warning plate saying the copy is not encrypted, what goes in, what stays on this PC, and one filled `Choose folder` button.
- **Passage bubble.** Shows Play, Replay or Stop (`Space`), Sounds right (`Enter`, then Checked or Locked), Quote or Quoted (`Q`, a pressed toggle), and Fix (`F`, when fixing in place is enabled), with Fix the change below in the speaker menu when the next speaker differs, and Study cues outside Practice, whose fifth button draws the others closer so the bubble stays one row. Sounds right means the words match the sound and Quote means the line goes in the chapter; a passage with both is locked. Sounds right answers only after the clip has played to its end, otherwise it says "Listen to the end first", and it waits while two readings are open. A clip that is stopped says "Stopped early, so it does not count as heard", one that fails to start says why, and neither that nor one giving way to another counts as heard. Without the sound file the bubble has no Sounds right, and Quote still works; a file that no longer holds the passage’s words takes no new lock or check either. Under 620px the labels hide and the icons stay. Fixing a speaker change swaps the same bubble to: give the last word, hear the change, take the first word back.
- **Find in transcript.** A quiet Find button beside the ready text and Ctrl+F open a field with the scope, count, Previous, Next and Close. Enter and Shift+Enter move between literal matches in the visible, corrected words of a single passage at a time, ignoring case. Never include hidden or covered words, even in counts. Show the current match in context with the passage’s own Play. Finding never plays or checks anything. Refresh after edits and offer the full transcript when marked moments have no match. Escape gives focus back. Forget the query on close or leaving the recording.
- **Highlights.** A quiet `Highlights` button beside Find, also in the open Find field, opens a thick glass side sheet in Review. Nothing is chosen for the reader: each mark is a timestamped suggestion with `Show` and `Add`, and while the sheet is open every passage has a `Highlight` tick. Words selected in the transcript can be added on their own with `Add selected words`, exactly as selected; words chosen twice are copied once. The chosen passages are listed in spoken order, each once, with `Show` and `Remove`; `Show` goes to the passage, whose own Play replays it; on selected words it selects exactly those words again and brings the first into view, so Play replays only them. The choice lives only while the recording is open, and the sheet says so; closing the sheet keeps it. The preview is the exact text to be copied: `Transcript excerpts, not verified minutes`, then each passage’s start time and current words, with hidden and covered words masked and no speaker, note, file name or sound. It is built again after any edit or change of what is hidden; a passage that changed or can no longer be told apart is named and must be removed, and nothing is copied until then. One filled `Copy` reads the words again, keeps the copy out of clipboard history and warns to check for names because other apps can read the clipboard. It never pastes. If copying fails the text stays, selectable. Choosing never checks, locks, quotes or saves anything, and Practice has no Highlights.
- **Key moment pill.** A capsule button in the top bar counting what finishing needs, with the time it takes: "2 to check, about 30 seconds", with the `Tab` key. Open quotes and the student's marks count; hard-to-hear spots do not. The time is the sound of the waiting passages plus five seconds each, replaced by the student's own middle time after ten checks on this PC, shown to ten seconds under a minute and in whole minutes above it, always with "about". It leaves when nothing is left. When the top bar is too narrow for every label beside it, Recordings, Study cues, Theme table, My words and Ask AI show their icons alone, keeping their names for screen readers and on hover; the count and the save button keep their words. Narrower still, the count sets its words on two lines and the bar draws closer, so no button leaves the window. A quiet line under the title says "Then 2 hard-to-hear spots, if you have time". Opening an interview lands on the first thing waiting, as spoken, with the whole transcript shown, and plays nothing until `Tab`. `Tab` goes to the next passage and plays it at once: open quotes first, then marks, then spots, each as spoken, and each scrolls to the same height. `Tab` does this only while focus is on the text or the passage’s Play or Sounds right; `Escape` gives `Tab` back. Going to a passage that Marked moments only hides shows the whole transcript again. After Sounds right the next passage plays by itself.
- **Study cues.** A quiet control in the top bar beside the key moment pill, which stays when the pill has left, and another in the passage bubble open it in the reading column, never a new page. It holds the included count, one row per cue (start time, Revisit or Exam hint in words, Remove with five-second Undo, and a triangle with “Changed. Check it again” when its source changed), a “From 18:32” button for each mark, and one passage with the transcript’s own tools. Cue kinds appear only once the passage is a locked quote, which takes the bubble’s own Sounds right and Quote, and never while who spoke or which listen is right is open. Sounds right leaves the page on that passage. A passage changed since it was last added or played to its end asks for a finished replay before it is added again, and removing the cue does not skip that. While it is open, every tool acts on one quote of exactly the passage in hand or on none: two quotes in one passage with none selected, or two quotes of the same words, make the tools ask for a selection, with no side card and Sounds right not shown as done; words that cross a quote can be heard but not quoted or labelled; and an unlocked quote asks for Sounds right, not Q. Sounds right there stays on the passage, locks no quote but that one and, on checked words with no quote, asks for Q. A replay it cannot record says so. A Study cues action or replay record that fails says why in a toast above the player, for ten seconds, because the reader is usually far below the top of the page. While a removed cue can still be put back, any such failure, a refused Undo included, keeps Undo in its toast for what is left of the five seconds. A change that was saved but cannot be read back is not reported as failed: in place of the count, rows and cue kinds, the list says it needs refreshing and offers Refresh list, and an open preview takes its lines away until Refresh preview reads them again. Selected words are used exactly as selected; the transcript outside keeps acting on the turn’s quote. Clicking the shown passage keeps it. After Remove, focus moves to Undo, never to another row’s Remove. A mark past the end of the sound keeps its own time and says the sound stops before it. Transcript and Escape return to where the reader was.
- **Copy preview.** A plate showing the exact lines that will be copied, with words hidden in Review and names locked in My words already masked, the warning about names and the clipboard, a field to hide another word (for that interview’s cues only), and one filled Copy button. Copy goes away when there is nothing to copy; when the source changed, the outdated lines are taken away and Refresh preview replaces Copy. If copying fails the lines stay, selectable. While the text is still being made, the same preview holds only mark times. A paused or failed transcription’s retry stays quiet beside it.
- **Quote margin card.** Lives beside the active, checked or quoted turn (or beneath below 900px). Its first line is one state, each with its own icon and colour: "Not heard yet" (play, **text-secondary**), "Heard. Do the words match?" (check, **selected**), "Checked, not a quote" (circle-check, **ok**), "Quote, listen to lock" (quote, **warn**), "Quote, one word to hear" (quote, **warn**), "Quote, not locked yet" (quote, **text-primary**), "Quote, locked" (lock, **ok**). Above it the card says why the passage is in line: "You marked this" (bookmark), "Talaris found this hard to hear" (sound wave) or "You are quoting this" (quote). The state, Sounds right and Quote speak for the whole passage in hand, so a shorter quote inside it does not lock or remove it; labels, note, Copy, Unlock and Take back go to the quote in that passage. When Copy cannot copy, the card says why under those buttons, with a warning triangle, until the next press: the engine’s reason, such as a speaker with no participant code, or that Windows did not accept the copy, with the quote below it in a read-only box to copy by hand. A new lock or check needs the sound file, and a quote over checked words with no speaker waits unlocked for "Who said this?". A quote also shows label chips with up to two offline suggestions, a field to add a label, a note field, a quiet Hide a name toggle, and a "Who said this?" picker on a line without a speaker. While Hide a name is on, each word of the quote is a button, a hidden word outside it too, and the card says "Press a word to hide it in saved files and clips. Press [name] to show it again." Pressing the toggle again, `Escape` or choosing another passage turns it off. A locked quote keeps its lock. Taking back a quote with hidden names says that they are no longer hidden. The practice interview, which is never saved, has no toggle. The current turn's card sits on the **glass** role with a soft shadow.
- **Second listen.** Runs by itself for an interview Fast turned into text, once the More accurate file is added, one listen at a time, in quiet mode and below normal priority: for the key moments once the first text is ready, and for every new quote, which goes first in line. A quote that a finished listen already covers gets no other, waiting quotes that fit in one 28-second clip share it, and taking a quote back before its listen starts removes it. It waits while recording, while an interview is being turned into text, on a low battery, when memory is short or the sound file is missing, and a recording that starts stops the listen in hand, which goes on later. Nobody waits for it, and checking can start at once. In the panel's interview sheet, two rows show the first listen ("Text is ready") and the second listen ("Second listen is done", "Listening again to N key moments" or "N quotes" when only quotes wait, or a plain-word pause reason). The second row is left out where no second listen is given or there was nothing to listen to. In Review's margin card a passage still waiting reads "Listening again to this passage. You can go on." or says in plain words what the listen waits for; when both listens match it says "Both listens agree" with the check icon. A difference that arrives after a quote is locked never changes its words or removes its lock: the quote comes back into the count as "Quote, one word to hear", its passage has to be heard again, and one quiet toast says "The second listen heard one word of your quote differently."
- **Two readings.** Where the listens differ, both readings stand in the line of the passage in hand once it has been heard to the end: two pressable words in alphabetical order, never saying which listen wrote which, with keys `1` and `2` on the next open pair and `3` for Can't tell, which writes `[unclear]` and is left out where the line has no word to write over. A reading with no word there reads "no word". One press answers, the line can be judged at once with Sounds right, and the first words are kept so a change can be put back. Where one difference holds three words or more, more than half the passage differs or there are more than four pairs, the margin card shows both lines whole instead, in the same order, with the same keys and the same silence about the source. Sounds right waits until every reading is answered. A choice keeps typed capitals and stops. A word only the second listen heard belongs to the line of the word before it. A hidden name, and a word added beside it, reads as `[name]` in both readings and stays hidden once taken; the first words kept for Undo never spell it, on screen or in a saved file. While the fix editor is open the readings and Can't tell wait.
- **Covered words.** Covers ship off, so every word is readable before its passage is heard: a trial with three people found no more wrong words with them. When they are on, in the passage in hand, until its clip has played to the end, numbers (spoken Filipino and Spanish-Filipino ones too), months, "not" words and words the two listens hear differently are covered: the word is not on the page, a screen reader hears "covered until heard", and the cover keeps the word's width (the longer reading's, where two differ) over a **warn** line, taking the **selected** fill while its word is spoken. The line beneath a fix and the speaker-change labels that would name a covered word hold it back too, and `F` waits for the end of the clip. Every other word stays readable.
- **Word states.** Inside a turn, unclear words show a dotted **warn** underline, a covered word is a blank of its width over a **warn** line, the word currently spoken during Replay uses **selected** fill with **on-selected** text, words edited with Fix keep a thin solid **text-secondary** underline, dragged selections take a soft **selected** tint, and hidden words appear as `[name]`. While hiding, each word that can be pressed has a thin **selected** outline, at half strength until the pointer or focus is on it.
- **In-place fix editor.** Replaces the turn text in place with a `<textarea>` matching the line typography, **canvas** backing, **selected** outline, and `spellcheck="false"`. Can't tell beside Save writes `[unclear]` over the selected words; with other edits still unsaved it only marks them in the box, for Save to write. Undo on the toast takes back what that edit added, and is left out when it folded into an earlier fix, where Put back still works. After saving, a line beneath names both versions with a Put back button.
- **Who is in this interview.** A quiet form per interview for naming each speaker and setting short participant codes (up to 12 characters, never full names). When offline speaker guessing succeeded after transcription, the heading asks "Who is in <interview name>?" with "Talaris heard two voices. Check them once." (or the count heard), one row per voice with a play button ("Hear voice 1", "Hear voice 2") playing up to three seconds, a short sample quote, and either an `INT` badge or a code field. A quiet "Swap the voices" button flips the two guessed voices without touching speakers the student already chose or locking any quote. "Add another person" adds a participant row for group interviews. If speaker guessing fails or is unavailable, the form falls back to asking for each quote with no error message.
- **Speaker code.** Click to change who is speaking. Codes only, never names. A guessed line where Talaris is uncertain shows a `?` beside the code (for example `P02?`) until locked or confirmed, and the margin reason line adds ", speaker not certain". Under the pointer it takes a solid glass-colour backing with a hairline, never a wash, so every speaker colour stays legible.
- **Player.** Play, the voice ribbon, key moments as pins, time. A pin marked by the student uses **record** with a bookmark icon; an unclear spot added by Talaris uses **warn** with a sound wave icon; either turns to **ok** with a check icon once its passage is checked or locked. Each pin must be pressable, with the pin for the line in hand on top. Play runs the whole interview from any point, pauses and keeps its place; replaying a quote dims the rest of the page.
- **Text leaving the PC.** The sheet always shows exactly what leaves. The button stays off until that text matches the choices, the participant’s written yes is ticked, and a whole interview has been read to its end.
- **Ask AI sheet.** A thick glass side sheet in Review, the one way text reaches an AI. It names apps in plain words and shows no company logo. It offers `Claude`, `ChatGPT`, `Antigravity` and `Another AI`, `Keep this interview on this PC` (which takes them all away) and `What left this PC`. `This recording is` switches between `Interview` and `Lecture` for the share being made and labels nothing else. The permission tick reads `This person agreed in writing` for an interview and `My teacher or school allows this` for a lecture, each given apart. Choosing what to ask sets the smallest text that answers it: `Do my quotes hold up?` starts at locked quotes, `What did I miss?` at the whole interview, and the student's own question at passages ticked in the interview. An empty question of your own offers a quiet `Summarize`, which only writes an editable request into the field: up to three points from these passages, each with an exact quote, keeping uncertainty and corrections. It changes no choice, brings in no Highlights and sends nothing. Words to hide are tags, and a word typed there but not yet entered keeps the button off; the box under `Exactly what leaves this PC` shows the text as it will be sent, never the sound, the interview's name or notes. The footer names the first thing still missing as a link that goes to it, beside the single filled button (`Ask Claude`, `Ask ChatGPT`, `Ask Antigravity` or `Copy`). `Claude`, `ChatGPT` and `Antigravity` answer inside Talaris, each through its company’s own program (Claude Code, Codex, Antigravity CLI), which keeps the sign-in. `Antigravity` reads locked quotes only: it offers no `What did I miss?` and no choice of what it reads, and says why. The text asks for up to 5 findings as a numbered list with nothing before or after it, and notes an AI adds after that list (cautions, a summary, questions) are not counted or shown as findings. For `Do my quotes hold up?` the text also says to take the passages below as the person’s quotes and that the person checks their wording against the recording, so that no finding goes on what the AI was not sent. It also keeps double quotation marks for words copied from the passages and asks for single ones around wording the AI suggests or says to avoid, so that the AI’s own words are not listed as quotes nobody said. Each interview is asked about on its own: asking about one never stops another’s, and up to three can be waiting on an AI app at once; a fourth is refused with a warning plate that says so. The sheet opens on the question screen of the app last used, while that app is still ready, with a quiet `Switch AI` link to the list of apps. Every answer an interview had is kept, newest first, as rows on the list of apps and the question screen ("3 findings", "From ChatGPT, Today, 2:14 PM" and the question), and findings end with the quiet `Ask another question`, which keeps what the AI reads and the hidden words. A share ends with its answer, at `Stop sharing`, when Talaris closes and when more words are hidden. A copy of the interview folder leaves out the record of what left this PC, its answers and its draft, and deleting the interview deletes them. Under the findings, after `Ask another question`, the quiet `Report this answer` opens a warning plate in place, headed "Your report will be public": it says GitHub opens in the browser, anyone can read what is sent there, to leave out interview words and names, and that a free GitHub account is needed. `Cancel` closes it; `Open GitHub` opens a new issue on the Talaris repository for the person to read, finish and send. Talaris puts only the AI app’s name and its own version in it, never anything from the interview, and sends nothing itself.
- **Ask AI steps.** Setting up Claude, ChatGPT or Antigravity is a plate of two rows: the company’s program, ticked only when it is on this PC, and the sign-in, ticked only after a sign-in made from Talaris has succeeded, since Talaris cannot otherwise tell before it asks. Under them is `Use ChatGPT` beside `Sign in`, or `Get it from OpenAI` beside `Check again`, each named for the company chosen. `Sign in`, there and in the warning for a program not signed in, starts the company’s own sign-in (Claude Code and Antigravity CLI each in its own window, Codex’s page in the browser); meanwhile the button gives way to "Waiting for you to sign in" with `Cancel`, alone at the foot of setup, and nothing is sent until the person presses Ask again. A sign-in that does not finish says so in a warning plate, on setup and on the question screen only, with `Sign in` to try again; it is gone once the person goes on to anything else. Talaris never sees the password or what keeps them signed in. Under Claude’s two rows a quiet line says Claude Code bills the way it is set up, which may be API charges, and that Claude is for people 18 and older. Waiting is a ticked list: a step done carries an **ok** check icon, one not yet done a dashed circle, and each says done or not yet to screen readers. Reading is ticked once the text has left, Writing findings at the first piece of the answer, and Checking every quote once the answer is whole. No word of an answer shows before its quotes are checked. A missing program, a program not signed in, a used-up plan, no internet, an answer with no quotes or a failed step is a warning plate that says what happened and keeps the choices. So is Claude Code that Talaris will not send to: settings from an organisation on this PC, a version too old to be kept to answering, a file not signed by Anthropic, or a text past its size limit. That plate says nothing left this PC. Its button, when it has one, sits inside the plate under the words, lined up with them, with the same space below it as the words have above.
- **Ask AI status.** Status sits beside what it concerns, with no queue or activity list. While the sheet is closed, the `Ask AI` button reads `Asking ChatGPT` with the dashed circle, or `3 findings ready` with the check icon, until the findings are looked at. The interview’s row on Recordings, in Review and in the panel, adds a line: `Asking ChatGPT`, `3 findings ready` or `ChatGPT did not answer`. When an answer arrives, or fails, while the person is elsewhere in Review, a toast names the interview and the outcome, with `Show`, for five seconds. Talaris sends no Windows notification for Ask AI, and none may name an interview for it.
- **Ask AI draft.** With no internet, `Ask Claude`, `Ask ChatGPT` or `Ask Antigravity` keeps the question as that interview’s one draft, with its choices and ticks, and nothing leaves. The question screen then opens with a plate headed "Saved, not sent" with `Show the text`, `Discard` and `Send now`, which is off while Windows reports no internet or a word typed under Words to hide is not yet entered. Only the press sends it, exactly as saved. A question for Claude saved by a version of Talaris that opened the Claude app cannot be sent: the plate says to look at the text again and offers `Discard`. An edit to the words or a word newly hidden ends it: the plate says the words changed and offers `Discard`. `Keep this interview on this PC` discards it.
- **Quote results.** Every quote that comes back shows one of three, always with an icon and words: **Word for word** with the speaker code and time, pressable to hear it and lock it; **Words differ** with what was said, in **warn**; **Not in this interview**, in **warn**. Only the first can be used, and it is locked only after the student hears it.
- **What left this PC.** One plate for each time: the app, the date, how many passages and hidden words, and the exact text behind `Show the text`. Below, how to stop sharing and to delete the chat in the app.
- **Radio button.** A 20px ring; chosen, it fills with the selected colour from the edge, leaving its centre open.
- **Theme table.** Opens from Recordings and from a finished interview, hidden until one labelled quote is locked. The button is filled only when no interview has an open quote or mark left; hard-to-hear spots do not hold it back. View switches offer Overview (one quote per person, with Show another quote and an N more count) and Detailed (all quotes, start and end times, and notes), plus As spoken and Trimmed (which drops only um, uh, uhm, erm, and hmm while keeping repeated words and the stored text intact). Two one-time tips sit above the table, one for moving a quote and one for combining themes; each leaves after its own drag or menu is used once.
- **Theme table row and quote card.** Each theme row has a drag/list handle, a theme name (renameable inline or via menu), and a people count. Each quote card sits under its speaker's column, shows the quote text, speaker code, timestamp, play/stop button (one playing at a time), a handle under the play button for touch, pen, or list-based moves, and a menu button offering Move to another theme, Also put in another theme, Take out of theme, Open in interview, and Fix the words (when fixing in place is enabled). Dragging a quote lights up only that speaker's cell on target rows and shows a New theme target at the bottom; dragging a whole theme lights up the entire target row. While dragging or combining, rows hold still so nothing jumps; when order differs from most people first, Put most people first appears beside the view switches. Reopening the page sorts again. Every move, combine, and rename offers Undo for five seconds and through Ctrl+Z afterwards.
- **Unreadable interviews.** Both Recordings lists say “Not readable” instead of a ready state or quote count. Keep the interview name, or its neutral interview code if the name cannot be read. Above the theme table and under the Chapter 3 note, a quiet line says “Not counted: Interview 3. Not readable” for each omission. Windows protection keeps its own locked message. People can still save the table or copy the note; the notices are not part of either.
- **Transcription failures.** A full disk, a file in use, denied access and a disk read error each get their own advice. Say when the recording was saved but transcription could not start, a quote change was saved but its second listen could not be updated, or a tray speed change applies only until the app closes.
- **Left-out quotes line.** Above the theme table, when labelled quotes are not yet locked, a quiet line counts them ("N labeled quotes left out. Listen and lock them first.") with a Go to them button.
- **Theme table save split button.** In the Theme table top bar, one filled split button reads `Save as Word` with the arrow opening a menu containing `Save as Excel (.csv)`, `Save defense proof pack` and `Note for Chapter 3`. The menu item for the defense proof pack and its sheet carry the waveform seal icon (`audio-lines`); no other save control uses it.
- **Defense proof pack sheet.** A thick glass side sheet opened from `Save defense proof pack` before anything is written. It shows the warning plate ("The clips are your participants' real voices. Give them only to your panel, and check that your consent form allows it."), lists what goes into the folder (`Theme table.docx` with each quote naming its clip, and `N sound clips` with the total sound duration), and ends with the single filled button `Save proof pack`.
- **Chapter 3 note sheet.** A thick glass side sheet headed "Note for Chapter 3", opened from the finish card and from the Theme table’s save menu. It holds the note on a plate, selectable, built only from what Talaris counted over every interview: "The interviews were turned into text on the researcher’s computer with Talaris, which uses the Whisper speech recognition model without an internet connection. The researcher replayed the recording of each of the 24 quotations used, from 4 interviews, and corrected the wording of 6. 2 words that could not be heard are marked [unclear]. The rest of the transcripts was not compared word by word with the recordings." The quotations are exactly those the theme table saves. The third sentence appears only when a quote holds an [unclear] word, and Talaris’s own My words replacements are never called the researcher’s corrections. When an AI app read text from any interview, one sentence names each app that did: "Claude and ChatGPT were also asked about text from 2 interviews, and the researcher heard every quotation used." One of anything is written out ("the one quotation used, from one interview, and corrected its wording"), and none reads "corrected the wording of none of them" or "did not change its wording"; one among several reads "of one of them". Under the note, a quiet line each for quotes it does not count ("2 quotes are not locked yet, so they are not counted.", "1 locked quote is not in the theme table, so it is not counted. A quote needs a label, one speaker and a participant code."), then "Talaris counts these from what you did. Change the words to fit your paper." The footer says how many interviews the quotations come from and ends with the single filled button Copy, which counts again before copying; if copying fails, a line says to select the note and copy it by hand. With no quotation in the theme table there is no note and no Copy: "Nothing to count yet. Label and lock a quote to write the note." The note never says verified or accurate, gives no percentage and names no participant.
- **Save error notice.** When saving a Word file, CSV file, or proof pack fails because a file is open in Word, the disk is full, or the folder is gone, a toast notice names the file (never a full path or error code), says nothing in Talaris changed, and offers `Try again` or `Save a copy` when the file is open in another app.

Show new components on the component page, including reduced motion. Targets are at least 32px in the panel and 28px in Review. Escape closes the top layer, and arrow keys move within menus.

## Website

The website is Talaris's first interview with a person. It uses the app's colours, type, glass and words, and adds only what a page at arm's length needs. Its rules are in `apps/site/src/styles/site.css`, which takes its values from the app's `tokens.css`; its icons and bent glass are the app's own.

**Type.** `launch` is 700, clamp(44px, 11% of the page width, 128px) at 0.98, once on the home page. `chapter` is 700, clamp(34px, 6.2% of the page width, 72px) at 1.04, once in each scene. Both use Segoe UI Variable Display and fall back to Segoe UI. A `chapter` that stands beside its demonstration takes `beside`, the same face up to 62px, so its sentences keep their lines. Three sizes belong to one piece each, in the same face: `spoken` is the line in the check demonstration, `band` is the words read under the glass, and `numeral` is the single large zero. Everything else uses the app's roles.

**Light.** The top of a page is washed in the voice colours, as Review is. Each scene may carry one quiet tone of its own. A thin light at the page edge shows a state and nothing else: blue while a voice plays, red while recording, green for a moment after a lock.

**Listening glass.** One capsule on the home page may sit over the voice and show text, because reading through sound is what it explains. Its rim is clear glass (`lens-tint`, `blur-lens`) that bends the bars; its middle is thick glass at tint 0.9 in light and 0.93 in dark, so the words keep their contrast. Nowhere else is text read on glass.

**Motion.** `sweep` is 2400ms and is used once, for the tape to reach its word. The page plays itself only when the person presses Play, and any wheel, touch, Escape or press stops it. With less motion the tape rests on its word at once and Play jumps from scene to scene.

**Logo.** In the top bar of each page, and once at 120px in the last scene of the home page.

**Docs.** A contents list on the left, a 600px reading column, and On this page on the right. The contents list is allowed here because a manual is looked up, not read. Search is the first control and stays in place while the list under it scrolls. Under 1060px On this page goes; under 860px the list waits behind a Contents and search button. A word the app shows is bold, a key is a keycap, and a part not yet available carries its own line under the heading. A live part sits on quiet fill with one line saying what it is.

**Protection.** Privacy and the docs say that saved interviews are encrypted, what is not, what a Windows reset can lose and how to get it back. They never describe how the encryption works.

**Claims.** A page says only what the released app does. A part that is not in the released app says Not yet available, with the dashed circle and the warn colour, beside the words and never in a footnote. The home page's claims list marks each row Checked or Not yet in the same way.

**Plain pages.** Get Talaris, Privacy and Support are one column of at most 760px, read from the left, under the same light as the top of the other pages. Three short facts may stand side by side on quiet fill, and stack on a phone. A warning sits on quiet fill with the triangle. The message finder is a search field over the app's own messages, each under its own heading with a hairline above; before anything is typed it shows the first four.

One filled button on each page: Get Talaris. On the Get Talaris page, where that would lead to itself, it is the page's own next step.

**Website components.** Top bar (brand, a glass capsule of links, Get Talaris), voice tape (a slider under the listening glass), record demonstration, check demonstration, fieldwork tiles, theme demonstration, proof pack sheet, claims list, page player with one pin for each scene, the facts row, the warning, the message finder, the docs contents list with search, the step tiles, the shortcut table that lights the pressed key, the reference table, Before and Next, and the not-found page. Each shows its resting state without scripts, and every demonstration says what is made up or only a picture.

## Do's and Don'ts

- Do keep one filled button per page. Don't use orange for decoration.
- Do let the wallpaper through. Don't add a header bar, a frame, a sidebar on the app's screens, or a card around a card.
- Do put status beside the thing it describes. Don't add a separate queue, activity or refresh area.
- Do let settings apply at once and follow Windows. Don't add a setting for something Windows already decides.
- Do test both themes, both reduced settings, 200% scaling and keyboard only. Don't approve a screen from one screenshot.
- Do use Apple's principles. Don't copy its logos, fonts, symbols, traffic-light buttons or wallpaper.

Before a screen ships, answer yes to ten questions, one per usability heuristic: Can I see what is happening? Are the words mine? Can I back out? Does it behave like Windows and like the rest of Talaris? Is the mistake prevented? Can I recognise it without remembering? Is there a faster way for frequent use? Is anything here unnecessary? Does the error say how to recover? Is help one short line where it is needed?
