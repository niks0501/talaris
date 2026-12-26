<#
.SYNOPSIS
Downloads and verifies whisper-cli.exe (with DLLs), ggml-small.bin,
ggml-large-v3-turbo-q5_0.bin, the speaker guessing helper with its two models,
and licence notices for the offline installer.

.DESCRIPTION
Neither the binaries nor the model weights are committed to the repository.
They are placed under apps/desktop/src-tauri/resources/ (gitignored) and bundled
when building with:
  npx tauri build --config src-tauri/tauri.conf.bundle.json
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$WhisperArchiveUrl,
  [Parameter(Mandatory = $true)]
  [string]$WhisperArchiveSha256,
  [string]$ModelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
  [string]$ModelSha256 = "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
  [long]$ModelSize = 487601967,
  [string]$AccurateModelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
  [string]$AccurateModelSha256 = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
  [long]$AccurateModelSize = 574041195,
  [string]$EngineLicenseUrl = "https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/LICENSE",
  [string]$ModelLicenseUrl = "https://raw.githubusercontent.com/openai/whisper/main/LICENSE",
  [string]$SpeakerArchiveUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts.tar.bz2",
  [string]$SpeakerArchiveSha256 = "156c0bc9d11c2e487988af145b1884e52b407930e4fbe5f0ff16fb65c7a639a8",
  [string]$SegmentationArchiveUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
  [string]$SegmentationArchiveSha256 = "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488",
  [string]$EmbeddingUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
  [string]$EmbeddingSha256 = "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$resourcesDir = Join-Path $repoRoot "apps\desktop\src-tauri\resources"
$speechDir = Join-Path $resourcesDir "speech"
$speakerDir = Join-Path $resourcesDir "speaker"
$licensesDir = Join-Path $resourcesDir "licenses"
$tempDir = Join-Path $resourcesDir "_download"

New-Item -ItemType Directory -Force -Path $speechDir, $speakerDir, $licensesDir, $tempDir | Out-Null

function Assert-Sha256([string]$Path, [string]$Expected) {
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
  $want = $Expected.Trim().ToLowerInvariant()
  if ($actual -ne $want) {
    throw "SHA-256 mismatch for $Path. Expected $want, got $actual."
  }
}

$archivePath = Join-Path $tempDir "whisper-bin-x64.zip"
Write-Host "Downloading whisper.cpp Windows archive..."
Invoke-WebRequest -Uri $WhisperArchiveUrl -OutFile $archivePath
Assert-Sha256 -Path $archivePath -Expected $WhisperArchiveSha256

$extractDir = Join-Path $tempDir "extract"
if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir }
Expand-Archive -Path $archivePath -DestinationPath $extractDir -Force

$exe = Get-ChildItem -Path $extractDir -Recurse -Filter "whisper-cli.exe" | Select-Object -First 1
if (-not $exe) {
  throw "whisper-cli.exe was not found in the downloaded archive."
}

Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $speechDir "whisper-cli.exe") -Force
Get-ChildItem -Path $exe.DirectoryName -Filter "*.dll" | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $speechDir $_.Name) -Force
}

$modelPath = Join-Path $speechDir "ggml-small.bin"
Write-Host "Downloading ggml-small.bin ($ModelSize bytes)..."
Invoke-WebRequest -Uri $ModelUrl -OutFile $modelPath
$actualSize = (Get-Item -LiteralPath $modelPath).Length
if ($actualSize -ne $ModelSize) {
  Remove-Item -LiteralPath $modelPath -Force
  throw "Model size mismatch. Expected $ModelSize bytes, got $actualSize."
}
Assert-Sha256 -Path $modelPath -Expected $ModelSha256

$accurateModelPath = Join-Path $speechDir "ggml-large-v3-turbo-q5_0.bin"
Write-Host "Downloading ggml-large-v3-turbo-q5_0.bin ($AccurateModelSize bytes)..."
Invoke-WebRequest -Uri $AccurateModelUrl -OutFile $accurateModelPath
$actualAccurateSize = (Get-Item -LiteralPath $accurateModelPath).Length
if ($actualAccurateSize -ne $AccurateModelSize) {
  Remove-Item -LiteralPath $accurateModelPath -Force
  throw "Accurate model size mismatch. Expected $AccurateModelSize bytes, got $actualAccurateSize."
}
Assert-Sha256 -Path $accurateModelPath -Expected $AccurateModelSha256

function Get-Verified([string]$Url, [string]$Sha256, [string]$Name) {
  $path = Join-Path $tempDir $Name
  Write-Host "Downloading $Name..."
  Invoke-WebRequest -Uri $Url -OutFile $path
  Assert-Sha256 -Path $path -Expected $Sha256
  return $path
}

function Expand-TarBz2([string]$Archive, [string]$Name) {
  $dir = Join-Path $tempDir $Name
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
  New-Item -ItemType Directory -Path $dir | Out-Null
  # Windows' own tar reads bzip2; a GNU tar on PATH would take "C:" for a host.
  & (Join-Path $env:SystemRoot "System32\tar.exe") -xf $Archive -C $dir
  if ($LASTEXITCODE -ne 0) { throw "Could not unpack $Archive." }
  return $dir
}

$sherpa = Expand-TarBz2 (Get-Verified $SpeakerArchiveUrl $SpeakerArchiveSha256 "speaker-helper.tar.bz2") "speaker-helper"
$sherpaBin = (Get-ChildItem -Path $sherpa -Recurse -Filter "sherpa-onnx-offline-speaker-diarization.exe" | Select-Object -First 1).DirectoryName
if (-not $sherpaBin) { throw "The speaker helper was not found in the downloaded archive." }
Copy-Item -LiteralPath (Join-Path $sherpaBin "sherpa-onnx-offline-speaker-diarization.exe") -Destination (Join-Path $speakerDir "talaris-speaker.exe") -Force
Copy-Item -LiteralPath (Join-Path $sherpaBin "onnxruntime.dll") -Destination (Join-Path $speakerDir "onnxruntime.dll") -Force

$segmentation = Expand-TarBz2 (Get-Verified $SegmentationArchiveUrl $SegmentationArchiveSha256 "segmentation.tar.bz2") "segmentation"
$segmentationModel = Get-ChildItem -Path $segmentation -Recurse -Filter "model.onnx" | Select-Object -First 1
if (-not $segmentationModel) { throw "The speaker segmentation model was not found in the downloaded archive." }
Copy-Item -LiteralPath $segmentationModel.FullName -Destination (Join-Path $speakerDir "segmentation.onnx") -Force
Copy-Item -LiteralPath (Join-Path $segmentationModel.DirectoryName "LICENSE") -Destination (Join-Path $licensesDir "PYANNOTE-SEGMENTATION-LICENSE.txt") -Force

$embedding = Get-Verified $EmbeddingUrl $EmbeddingSha256 "embedding.onnx"
Copy-Item -LiteralPath $embedding -Destination (Join-Path $speakerDir "embedding.onnx") -Force

Write-Host "Downloading licence notices..."
# The speaker notices are pinned to the versions of the files above.
$speakerNotices = @{
  "SHERPA-ONNX-LICENSE.txt" = "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v2.0.4/LICENSE"
  "ONNXRUNTIME-LICENSE.txt" = "https://raw.githubusercontent.com/microsoft/onnxruntime/v1.28.2/LICENSE"
  "ONNXRUNTIME-THIRD-PARTY-NOTICES.txt" = "https://raw.githubusercontent.com/microsoft/onnxruntime/v1.28.2/ThirdPartyNotices.txt"
  "CAMPPLUS-MODEL-LICENSE.txt" = "https://raw.githubusercontent.com/modelscope/3D-Speaker/065629c313eaf1a01c65c640c46d77e61e9607b4/LICENSE"
}
foreach ($notice in $speakerNotices.GetEnumerator()) {
  Invoke-WebRequest -Uri $notice.Value -OutFile (Join-Path $licensesDir $notice.Key)
}
Invoke-WebRequest -Uri $EngineLicenseUrl -OutFile (Join-Path $licensesDir "WHISPER-CPP-LICENSE.txt")
Invoke-WebRequest -Uri $ModelLicenseUrl -OutFile (Join-Path $licensesDir "WHISPER-MODEL-LICENSE.txt")

Remove-Item -Recurse -Force $tempDir
Write-Host "Verified offline speech resources ready in $resourcesDir"
