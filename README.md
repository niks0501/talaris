# Talaris

An offline-first Windows tray utility for interview transcription, verified quotes, and local documents.

Designed for local speech recognition.

## What is here

`crates/core` (`talaris-core`) is the engine the tray app will sit on. It has no
window, tray or shortcuts yet, and it opens no network connection.

- Records the microphone to 16 kHz mono WAV, saved to disk about once a second,
  and repairs an unfinished recording on the next start.
- Keeps bookmarks made during an interview in `marks.json`.
- Imports WAV, M4A, MP3, FLAC and OGG (Vorbis). Opus is not supported.
- Transcribes in five-minute chunks with a local `whisper-cli.exe`, and can
  pause, resume or cancel.
- Lets you label speakers and move words between them; the recognizer's
  `raw_transcript.json` is never edited.
- Writes Word, Markdown, TXT, JSON, SRT and VTT files, coded quotes, and
  redacted excerpts to paste into an AI chat yourself.

Recognition needs two files you provide: `whisper-cli.exe` from a
[whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases) and a
multilingual Tiny, Base, Small or Medium `ggml` model. Talaris checks a model's
SHA-256 when it is imported.

Redaction removes the words you list, email addresses and long numbers. It does
not find names by itself, so read the preview before pasting it anywhere.

## Build

You need stable Rust on Windows with the MSVC build tools.

```
cargo test
cargo run --example talaris-cli
```

The last command lists what the example program can do.
