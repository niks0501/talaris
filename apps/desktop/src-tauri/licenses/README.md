# Bundled speech licences

When building the offline installer with `scripts/prepare-bundled-speech.ps1` and
`npx tauri build --config src-tauri/tauri.conf.bundle.json`, the script downloads
the speech files, verifies the programs and models by SHA-256 and places their
licence notices in `apps/desktop/src-tauri/resources/licenses/` (gitignored):

- `WHISPER-CPP-LICENSE.txt` — `whisper-cli.exe` and its DLLs from `ggml-org/whisper.cpp` (MIT).
- `WHISPER-MODEL-LICENSE.txt` — `ggml-small.bin` and `ggml-large-v3-turbo-q5_0.bin` (OpenAI Whisper weights, MIT).
- `SHERPA-ONNX-LICENSE.txt` — `talaris-speaker.exe`, the diarization program from `k2-fsa/sherpa-onnx` (Apache 2.0).
- `ONNXRUNTIME-LICENSE.txt` and `ONNXRUNTIME-THIRD-PARTY-NOTICES.txt` — `onnxruntime.dll` from `microsoft/onnxruntime` (MIT).
- `PYANNOTE-SEGMENTATION-LICENSE.txt` — `segmentation.onnx`, pyannote segmentation 3.0 (MIT).
- `CAMPPLUS-MODEL-LICENSE.txt` — `embedding.onnx`, the 3D-Speaker CAM++ Chinese and English model (Apache 2.0).

Neither the programs nor the model weights are committed to this repository.
