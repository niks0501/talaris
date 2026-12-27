# Bundled speech licences

The [release manifest](../../../../scripts/release-inputs.json) maps packaged files to
notices and pins downloads by SHA-256. The [preparation script](../../../../scripts/prepare-bundled-speech.ps1)
stages them for the Windows package and offline installer. Neither the programs
nor the model weights are committed to this repository.

[VC-RUNTIME-NOTICE.txt](VC-RUNTIME-NOTICE.txt) covers Microsoft's Visual C++
runtime DLLs. Eigen, linked into `talaris-speaker.exe`, uses the Mozilla Public
License 2.0. The generated `THIRD-PARTY-NOTICES.txt` must tell recipients where
to get the source for MPL-2.0 components, including Rust crates.
