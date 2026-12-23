<#
.SYNOPSIS
Downloads and verifies whisper-cli.exe (with DLLs), ggml-small.bin,
ggml-large-v3-turbo-q5_0.bin, and licence notices for the offline NSIS installer
(TALA-19 speech_setup = inside; TALA-28 speech_files = both).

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
  [string]$ModelLicenseUrl = "https://raw.githubusercontent.com/openai/whisper/main/LICENSE"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$resourcesDir = Join-Path $repoRoot "apps\desktop\src-tauri\resources"
$speechDir = Join-Path $resourcesDir "speech"
$licensesDir = Join-Path $resourcesDir "licenses"
$tempDir = Join-Path $resourcesDir "_download"

New-Item -ItemType Directory -Force -Path $speechDir, $licensesDir, $tempDir | Out-Null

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

Write-Host "Downloading licence notices..."
Invoke-WebRequest -Uri $EngineLicenseUrl -OutFile (Join-Path $licensesDir "WHISPER-CPP-LICENSE.txt")
Invoke-WebRequest -Uri $ModelLicenseUrl -OutFile (Join-Path $licensesDir "WHISPER-MODEL-LICENSE.txt")

Remove-Item -Recurse -Force $tempDir
Write-Host "Verified offline speech resources ready in $resourcesDir"
