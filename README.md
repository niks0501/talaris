<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/talaris-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/talaris-logo.svg" />
    <img alt="Talaris logo" src="assets/brand/talaris-logo.svg" width="220" />
  </picture>
</p>

<h1 align="center">Talaris</h1>

<p align="center">
  <strong>Offline transcription for Windows 11</strong> — turn voice notes, lectures, meeting recordings, and interviews into text on your PC, replay passages, and check quotes by ear.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-1D2939?style=flat-square" /></a>
  <img alt="Windows 11" src="https://img.shields.io/badge/platform-Windows%2011%20(64--bit)-1D2939?style=flat-square" />
  <a href="https://apps.microsoft.com/detail/9PNQV7478SPV"><img alt="Free on Microsoft Store in the Philippines" src="https://img.shields.io/badge/Microsoft%20Store-Free%20in%20the%20Philippines-1D2939?style=flat-square" /></a>
</p>

<p align="center">
  <a href="https://talaris-app.vercel.app">Website</a> &middot;
  <a href="https://talaris-app.vercel.app/docs/start/">Docs</a> &middot;
  <a href="#what-talaris-does">Features</a> &middot;
  <a href="#guides">Guides</a> &middot;
  <a href="#install-and-first-open">Install</a> &middot;
  <a href="#privacy-and-offline-promise">Privacy</a>
</p>

<p align="center">
  <a href="https://talaris-app.vercel.app">
    <img alt="Talaris banner showing Find the part you need above the voice ribbon" src="apps/site/public/social.png" width="100%" />
  </a>
</p>

## What Talaris does

- **Record or import everyday audio.** Record voice notes, lectures, meetings, and interviews with one red button floating over the desktop, press one key to mark key moments while someone speaks, or bring in audio files without a microphone and join phone voice notes in chronological order. Talaris reviews recordings on your PC; it does not join live calls or assign tasks.
- **Offline Filipino, English, and Taglish transcription.** Runs locally after setup with **Fast** and **More accurate** speech files, second-listen passes on key moments, speaker guessing, and your **My words** list.
- **Quotes you can defend.** Hear every quote clip to the end before locking it, with in-place word fixes and speaker-change edits.
- **Study cues, theme table, and defense proof pack.** Keep revisit or exam hints in **Study cues** (copied offline), or organize locked interview quotes by theme and participant code and export to Word (`.docx`), Excel (`.csv`), subtitles, and a proof-pack folder with one clip per quote plus a Chapter 3 methods note.
- **Optional Ask AI with quote checking.** Share redacted text only when you choose (Claude, ChatGPT, Antigravity, or copy and paste); Talaris checks every returned quote word for word against the recording.
- **Encrypted and offline-first.** Recordings save continuously with crash recovery and local encryption; no account and no Talaris servers.

> **Version note:** The current Microsoft Store release is `1.0.2`. Changes on `main` after `1.0.2` (including the **Recordings** / **Record audio** rename, **Find in transcript**, **Highlights**, the **Ask AI** **Summarize** suggestion, **Copy details**, and the **More accurate** + **Detect** Taglish fix) are not yet in the Store release. The combined lecture-and-group-meeting feature with shared recaps and assigned owners is not available.

## Inside Talaris

<table>
  <tr>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/readme/panel-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/readme/panel-light.png" />
        <img alt="Floating recording panel with the red Record button, latest interview row, and dock" src="assets/readme/panel-light.png" width="320" />
      </picture>
      <br />
      <sub><strong>Floating recording panel.</strong> Record with one press, see microphone status, and jump straight to the latest interview.</sub>
    </td>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/readme/review-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/readme/review-light.png" />
        <img alt="Review screen showing the practice interview transcript, voice ribbon, passage bubble, and locked quote card" src="assets/readme/review-light.png" width="100%" />
      </picture>
      <br />
      <sub><strong>Review and quote locking.</strong> Hear a quote to the end, fix words in place, and lock it with labels and notes.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/readme/themes-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/readme/themes-light.png" />
        <img alt="Theme table organizing locked quotes by theme and participant code" src="assets/readme/themes-light.png" width="100%" />
      </picture>
      <br />
      <sub><strong>Theme table and exports.</strong> Group locked quotes by theme and participant code, then save as Word, Excel, or a defense proof pack.</sub>
    </td>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/readme/ask-ai-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/readme/ask-ai-light.png" />
        <img alt="Ask AI side sheet displaying checked quote badges beside the practice interview" src="assets/readme/ask-ai-light.png" width="100%" />
      </picture>
      <br />
      <sub><strong>Ask AI quote check.</strong> Review findings side by side with verified quote badges and a record of what left your PC.</sub>
    </td>
  </tr>
</table>

## Install and first open

### What your PC needs

| Requirement | Detail |
| --- | --- |
| Operating system | Windows 11 (64-bit) |
| Free disk space | About 91 MB for the installed app alone. Allow 2.3 GB while adding both speech files (about 1.2 GB after deleting the downloads) |
| Microphone | Only for recording; importing audio files works without one |
| Internet | Only to download Talaris and the speech files (or when you choose Ask AI) |

### Availability

[Get Talaris free from the Microsoft Store](https://apps.microsoft.com/detail/9PNQV7478SPV) in the Philippines. [GitHub Releases](https://github.com/niks0501/talaris/releases/latest) has the source and release notes, not a separate installer.

Before uninstalling, [back up your interviews](https://talaris-app.vercel.app/docs/files/#the-windows-package). Removing Talaris deletes interviews kept in the app’s Windows package folder.

Technical testers can try an unsigned pre-release on [GitHub Releases](https://github.com/niks0501/talaris/releases) when one is listed. Read [how to install an alpha test build](https://talaris-app.vercel.app/docs/install/#try-an-alpha-test-build) first: use made-up interviews only, installing requires an administrator, and uninstalling deletes all test data inside the package.

### Your first ten minutes

1. Install Talaris, open it from the Windows tray (<kbd>Ctrl+Shift+Space</kbd>), and test your microphone by saying a few words.
2. Under **Speech files**, download **Fast** (488 MB) and **More accurate** (574 MB) in your browser and add them.
3. Choose **Fast** or **More accurate** as your listening speed (you can change this later in Settings).
4. Complete the 2-minute practice interview to learn `Tab`, `Space`, `Enter`, and `Q`.

## Guides

All user guides are searchable on the [Talaris website](https://talaris-app.vercel.app/docs/start/):

| Stage | Guides |
| --- | --- |
| **Begin** | [Start here](https://talaris-app.vercel.app/docs/start/) &middot; [Install and first open](https://talaris-app.vercel.app/docs/install/) &middot; [Practice first](https://talaris-app.vercel.app/docs/practice/) |
| **Recording** | [Record audio](https://talaris-app.vercel.app/docs/record/) &middot; [Mark a moment](https://talaris-app.vercel.app/docs/mark/) &middot; [Bring in audio files](https://talaris-app.vercel.app/docs/import/) &middot; [Join voice notes](https://talaris-app.vercel.app/docs/voice-notes/) |
| **Text & speakers** | [Fast or More accurate](https://talaris-app.vercel.app/docs/listening/) &middot; [My words](https://talaris-app.vercel.app/docs/my-words/) &middot; [The second listen](https://talaris-app.vercel.app/docs/second-listen/) &middot; [Who is speaking](https://talaris-app.vercel.app/docs/speakers/) |
| **Check & quote** | [Check a quote](https://talaris-app.vercel.app/docs/check/) &middot; [Fix a word or a speaker change](https://talaris-app.vercel.app/docs/fix/) &middot; [Labels, notes and names](https://talaris-app.vercel.app/docs/labels/) |
| **Use & defend** | [The theme table](https://talaris-app.vercel.app/docs/theme-table/) &middot; [Save as Word, Excel and more](https://talaris-app.vercel.app/docs/save/) &middot; [The defense proof pack](https://talaris-app.vercel.app/docs/proof/) &middot; [Ask AI about an interview](https://talaris-app.vercel.app/docs/ai-chat/) |
| **Help & storage** | [Keys and shortcuts](https://talaris-app.vercel.app/docs/keys/) &middot; [Files and storage](https://talaris-app.vercel.app/docs/files/) &middot; [When something goes wrong](https://talaris-app.vercel.app/docs/trouble/) &middot; [Licences](https://talaris-app.vercel.app/docs/licences/) |

## Privacy and offline promise

- **Encrypted on your PC.** Interviews, settings, and **My words** are encrypted locally. Create a recovery key in **Settings** under **Storage** and keep it off your PC so a Windows reset does not lock you out.
- **No accounts, no Talaris servers.** Talaris has no sign-in, no analytics, and sends no recordings or transcripts to us.
- **WebView2 note.** Talaris draws its windows with Microsoft's WebView2 runtime, which may contact Microsoft while a window is open and you are online. Talaris turns off its update, configuration, and proxy lookups.
- **Explicit consent for Ask AI.** Text leaves your PC only when you choose to share it with an AI app. Redaction removes listed words, email addresses, and long numbers, but does not detect names by itself — always read the preview before sharing.

Read the full [Privacy page](https://talaris-app.vercel.app/privacy/) for details.

## Support, contributing, and licence

- **Support:** Start on the [Support page](https://talaris-app.vercel.app/support/) or open a [GitHub issue](https://github.com/niks0501/talaris/issues). Issues are public — never post a recording, a transcript, or a participant's name.
- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) for building from source, the website deploy workflow, and packaging docs. Interface changes follow [DESIGN.md](DESIGN.md).
- **Licence:** Released under the [MIT License](LICENSE).
