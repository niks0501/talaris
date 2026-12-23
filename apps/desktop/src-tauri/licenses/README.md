# Bundled speech licences

When building the offline NSIS installer with `scripts/prepare-bundled-speech.ps1` and
`npx tauri build --config src-tauri/tauri.conf.bundle.json`, the script downloads and
verifies both upstream components by SHA-256 and places their licence notices in
`apps/desktop/src-tauri/resources/licenses/` (gitignored):

- `WHISPER-CPP-LICENSE.txt` — licence notice for `whisper-cli.exe` and its DLLs from `ggml-org/whisper.cpp`.
- `WHISPER-MODEL-LICENSE.txt` — licence notice for `ggml-small.bin` (OpenAI Whisper weights, MIT licence).

Neither the engine binaries nor the model weights are committed to this repository.
