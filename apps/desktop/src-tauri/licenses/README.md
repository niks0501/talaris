# Bundled speech licences

For the Windows package and the offline installer,
`scripts/prepare-bundled-speech.ps1` downloads the speech files and licence
notices, verifies each download by the SHA-256 in `scripts/release-inputs.json`
and places the notices in `apps/desktop/src-tauri/resources/licenses/` (gitignored):

- `WHISPER-CPP-LICENSE.txt` — `whisper-cli.exe` and the whisper and ggml DLLs from `ggml-org/whisper.cpp` (MIT). The Visual C++ runtime DLLs beside them are Microsoft's, listed below.
- `WHISPER-MODEL-LICENSE.txt` — `ggml-small.bin` and `ggml-large-v3-turbo-q5_0.bin` (OpenAI Whisper weights, MIT).
- `SHERPA-ONNX-LICENSE.txt` — `talaris-speaker.exe`, the diarization program from `k2-fsa/sherpa-onnx` (Apache 2.0).
- `ONNXRUNTIME-LICENSE.txt` and `ONNXRUNTIME-THIRD-PARTY-NOTICES.txt` — `onnxruntime.dll` from `microsoft/onnxruntime` (MIT).
- `PYANNOTE-SEGMENTATION-LICENSE.txt` — `segmentation.onnx`, pyannote segmentation 3.0 (MIT).
- `CAMPPLUS-MODEL-LICENSE.txt` — `embedding.onnx`, the 3D-Speaker CAM++ Chinese and English model (Apache 2.0).
- `KALDI-*`, `KISSFFT-*`, `OPENFST-*`, `UTF8PROC-*`, `SIMPLE-SENTENCEPIECE-*`, `DARTS-CLONE-*`, `NLOHMANN-JSON-*`, `HCLUST-CPP-*` and `EIGEN-*` — the libraries linked into `talaris-speaker.exe`. Eigen is under the Mozilla Public License 2.0.
- `VC-RUNTIME-NOTICE.txt` — the Microsoft Visual C++ runtime DLLs, kept in this folder.
- `TALARIS-LICENSE.txt` and `LUCIDE-LICENSE.txt` — Talaris and its icons.
- `THIRD-PARTY-NOTICES.txt` — the Rust crates and npm packages in the app, written at build time, with where to get the source of those under the Mozilla Public License 2.0.

Neither the programs nor the model weights are committed to this repository.
