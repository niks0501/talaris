<#
.SYNOPSIS
Downloads the pinned engine, speaker files, speech models and licence notices
that the Windows installers are built from, and verifies each one.

.DESCRIPTION
Neither the binaries nor the model weights are committed to the repository. Every
download is named with its SHA-256 in scripts/release-inputs.json; a file that
does not match stops the run. The result is placed under
apps/desktop/src-tauri/resources/ (gitignored), which is emptied first so a file
from an earlier run cannot ride along.

.PARAMETER DownloadDir
Keeps the downloads here and reuses the ones that still match their pin.

.PARAMETER SkipModels
Leaves the speech models out, for the MSIX, whose users add them themselves.
The developer-built offline installer keeps them.
#>
param([string]$DownloadDir, [switch]$SkipModels)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 redraws a progress bar per chunk, which makes a large download crawl.
$ProgressPreference = "SilentlyContinue"

$repoRoot = Split-Path -Parent $PSScriptRoot
$tauriDir = Join-Path $repoRoot "apps\desktop\src-tauri"
$resourcesDir = Join-Path $tauriDir "resources"
$speechDir = Join-Path $resourcesDir "speech"
$speakerDir = Join-Path $resourcesDir "speaker"
$licensesDir = Join-Path $resourcesDir "licenses"
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot "apps\desktop\node_modules"))) {
  throw "The app's npm packages are missing. Run npm ci in apps\desktop, then run this script again."
}
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw "The Rust toolchain is missing. Install it with Rustup, then run this script again."
}
$inputs = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot "release-inputs.json") | ConvertFrom-Json

$keep = [bool]$DownloadDir
if (-not $keep) { $DownloadDir = Join-Path $resourcesDir "_download" }
if (Test-Path -LiteralPath $resourcesDir) {
  foreach ($dir in $speechDir, $speakerDir, $licensesDir) {
    if (Test-Path -LiteralPath $dir) { Remove-Item -Recurse -Force -LiteralPath $dir }
  }
}
New-Item -ItemType Directory -Force -Path $speechDir, $speakerDir, $licensesDir, $DownloadDir | Out-Null
$DownloadDir = (Resolve-Path -LiteralPath $DownloadDir).Path
# A folder of this run's own: the download folder is the caller's.
$unpacked = Join-Path $DownloadDir ("unpacked-" + [guid]::NewGuid().ToString("N"))

function Get-Verified([string]$Url, [string]$Sha256, [string]$Name) {
  if ($Sha256 -notmatch '^[0-9a-f]{64}$') { throw "No pinned SHA-256 for $Name." }
  $path = Join-Path $DownloadDir $Name
  if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash -ne $Sha256) {
    Write-Host "Downloading $Name..."
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $path
  }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
  if ($actual -ne $Sha256) {
    Remove-Item -Force -LiteralPath $path
    throw "SHA-256 mismatch for $Name from $Url. Expected $Sha256, got $actual."
  }
  return $path
}

function Expand-Pinned($Pin, [string]$Name) {
  $archive = Get-Verified $Pin.url $Pin.sha256 $Name
  $dir = Join-Path $unpacked $Name
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  # Windows' own tar reads zip and bzip2; a GNU tar on PATH would take "C:" for a host.
  & (Join-Path $env:SystemRoot "System32\tar.exe") -xf $archive -C $dir
  if ($LASTEXITCODE -ne 0) { throw "Could not unpack $Name." }
  return $dir
}

# Takes only the files named, so a program added to a later download cannot ship unnoticed.
function Copy-Named([string]$From, [string[]]$Names, [string]$To) {
  foreach ($name in $Names) {
    $found = @(Get-ChildItem -LiteralPath $From -Recurse -File -Filter $name | Where-Object { $_.FullName -notmatch 'debug_nonredist' })
    if ($found.Count -eq 0) { throw "$name is missing from the download." }
    $found | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $To $_.Name) -Force }
  }
}

$engine = Expand-Pinned $inputs.engine "whisper-bin-x64.zip"
Copy-Named $engine $inputs.engine.files $speechDir

$vc = Expand-Pinned $inputs.vcRuntime "vc-runtime.vsix"
Copy-Named $vc $inputs.vcRuntime.files $speechDir

foreach ($model in @($inputs.models | Where-Object { -not $SkipModels })) {
  $path = Get-Verified $model.url $model.sha256 $model.file
  if ((Get-Item -LiteralPath $path).Length -ne $model.size) { throw "$($model.file) is not $($model.size) bytes." }
  Copy-Item -LiteralPath $path -Destination (Join-Path $speechDir $model.file) -Force
}

$sherpa = Expand-Pinned $inputs.speaker "speaker-helper.tar.bz2"
$program = Get-ChildItem -LiteralPath $sherpa -Recurse -Filter "sherpa-onnx-offline-speaker-diarization.exe" | Select-Object -First 1
if (-not $program) { throw "The speaker helper is missing from the download." }
Copy-Item -LiteralPath $program.FullName -Destination (Join-Path $speakerDir "talaris-speaker.exe") -Force
Copy-Item -LiteralPath (Join-Path $program.DirectoryName "onnxruntime.dll") -Destination $speakerDir -Force

$segmentation = Expand-Pinned $inputs.segmentation "segmentation.tar.bz2"
$model = Get-ChildItem -LiteralPath $segmentation -Recurse -Filter "model.onnx" | Select-Object -First 1
if (-not $model) { throw "The speaker segmentation model is missing from the download." }
Copy-Item -LiteralPath $model.FullName -Destination (Join-Path $speakerDir "segmentation.onnx") -Force
Copy-Item -LiteralPath (Join-Path $model.DirectoryName "LICENSE") -Destination (Join-Path $licensesDir "PYANNOTE-SEGMENTATION-LICENSE.txt") -Force

$embedding = Get-Verified $inputs.embedding.url $inputs.embedding.sha256 "embedding.onnx"
Copy-Item -LiteralPath $embedding -Destination (Join-Path $speakerDir "embedding.onnx") -Force

foreach ($notice in $inputs.notices) {
  $path = Get-Verified $notice.url $notice.sha256 $notice.file
  Copy-Item -LiteralPath $path -Destination (Join-Path $licensesDir $notice.file) -Force
}
Copy-Item -LiteralPath (Join-Path $repoRoot "LICENSE") -Destination (Join-Path $licensesDir "TALARIS-LICENSE.txt") -Force
Copy-Item -LiteralPath (Join-Path $repoRoot "apps\desktop\public\lucide-license.txt") -Destination (Join-Path $licensesDir "LUCIDE-LICENSE.txt") -Force
Copy-Item -LiteralPath (Join-Path $tauriDir "licenses\VC-RUNTIME-NOTICE.txt") -Destination $licensesDir -Force

& node (Join-Path $PSScriptRoot "msix\notices.mjs") (Join-Path $licensesDir "THIRD-PARTY-NOTICES.txt")
if ($LASTEXITCODE -ne 0) { throw "Could not write the third-party notices." }

if (Test-Path -LiteralPath $unpacked) { Remove-Item -Recurse -Force -LiteralPath $unpacked }
if (-not $keep) { Remove-Item -Recurse -Force -LiteralPath $DownloadDir }
Write-Host "Verified offline speech resources ready in $resourcesDir"
