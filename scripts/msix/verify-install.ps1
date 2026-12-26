<#
.SYNOPSIS
Installs the signed test package, uses it, upgrades it and removes it.

.DESCRIPTION
For a disposable Windows machine only: it needs administrator rights, trusts the
package's throwaway certificate, turns on process auditing and leaves speech and
interview files behind if it stops early. The release workflow runs it on a
hosted runner.
#>
param(
  [Parameter(Mandatory)][string]$Package,
  [Parameter(Mandatory)][string]$Upgrade,
  [string]$Evidence = "target\msix\verify"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
if (-not $env:CI) { throw "This installs and removes software. Run it only on a disposable CI machine." }

New-Item -ItemType Directory -Force -Path $Evidence | Out-Null
$Evidence = (Resolve-Path -LiteralPath $Evidence).Path
$work = Join-Path $Evidence "work"
New-Item -ItemType Directory -Force -Path $work | Out-Null
$results = [ordered]@{}
function Save-Results { $results | ConvertTo-Json -Depth 8 | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $Evidence "results.json") }
function Note([string]$Text) { Write-Host "==> $Text" }

function Invoke-App([string]$Command, $Arguments = $null) {
  $call = @((Join-Path $PSScriptRoot "drive.mjs"), $Command)
  if ($Arguments) {
    $file = Join-Path $work "arguments.json"
    $Arguments | ConvertTo-Json -Depth 8 | Set-Content -Encoding UTF8 -LiteralPath $file
    $call += $file
  }
  $answer = & node @call
  if ($LASTEXITCODE -ne 0) { throw "The app did not answer $Command." }
  return ($answer -join "`n") | ConvertFrom-Json
}

function Wait-For([string]$What, [int]$Seconds, [scriptblock]$Probe) {
  $until = (Get-Date).AddSeconds($Seconds)
  while ($true) {
    $value = $null
    try { $value = & $Probe } catch { $last = $_ }
    if ($value) { return $value }
    if ((Get-Date) -gt $until) { throw "Timed out waiting for $What. $last" }
    Start-Sleep -Seconds 2
  }
}

function Install-Package([string]$Path) {
  $certificate = [System.IO.Path]::ChangeExtension((Resolve-Path -LiteralPath $Path).Path, ".cer")
  Import-Certificate -FilePath $certificate -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
  Add-AppxPackage -Path (Resolve-Path -LiteralPath $Path).Path
  return Get-AppxPackage -Name "Talaris.LocalTest"
}

# Starting it again while it runs brings the panel back.
function Start-App {
  Start-Process "shell:AppsFolder\$($script:app.PackageFamilyName)!Talaris"
  Wait-For "the app's window" 90 { (Invoke-App "get_snapshot").jobs_root } | Out-Null
}

function Stop-App {
  Get-Process talaris-desktop -ErrorAction SilentlyContinue | Stop-Process -Force
  Wait-For "the app to close" 30 { -not (Get-Process talaris-desktop -ErrorAction SilentlyContinue) } | Out-Null
}

function Import-Recording([string]$Path) {
  $before = @((Invoke-App "get_snapshot").jobs | ForEach-Object { $_.job_id })
  $snapshot = Invoke-App "import_audio_file" @{ path = $Path; enqueue = $true }
  return ($snapshot.jobs | Where-Object { $before -notcontains $_.job_id }).job_id
}

function Wait-Transcript([string]$JobId) {
  Wait-For "the transcript of $JobId" 1500 {
    $job = (Invoke-App "get_snapshot").jobs | Where-Object { $_.job_id -eq $JobId }
    $job.has_raw_transcript
  } | Out-Null
  return Invoke-App "get_job_detail" @{ jobId = $JobId }
}

function Get-Words($Detail) { ($Detail.words | ForEach-Object { $_.text }) -join " " }

# The port lets drive.mjs call the app's commands, as the window itself does.
$webview = "HKCU:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
New-Item -Path $webview -Force | Out-Null
Set-ItemProperty -Path $webview -Name "talaris-desktop.exe" -Value "--remote-debugging-port=9333"

# A real voice from the tests, and a two-voice exchange for the speaker names.
$single = Join-Path $work "jfk.wav"
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "..\..\crates\core\tests\fixtures\jfk.wav") -Destination $single
$pair = Join-Path $work "two-voices.wav"
Add-Type -AssemblyName System.Speech
$voices = New-Object System.Speech.Synthesis.SpeechSynthesizer
$installed = @($voices.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name })
if ($installed.Count -lt 2) { throw "Two Windows voices are needed; found $($installed -join ', ')." }
$voices.SetOutputToWaveFile($pair)
$lines = @(
  "Can you tell me how you usually study for your exams during a busy week?",
  "I usually go to the library after class and I read my notes for about two hours.",
  "What makes the library a better place for you than studying at home?",
  "At home my brothers are loud, and the library has a quiet room with good light.",
  "Is there anything that stops you from going there when you want to?",
  "Sometimes the bus is late, and then the library is already closed when I arrive."
)
for ($i = 0; $i -lt $lines.Count; $i++) {
  $voices.SelectVoice($installed[$i % 2])
  $voices.Speak($lines[$i])
}
$voices.Dispose()

$outside = Join-Path $env:LOCALAPPDATA "Talaris"
if (Test-Path -LiteralPath $outside) { throw "$outside exists before the install; this machine is not clean." }

Note "Install"
$script:app = Install-Package $Package
$inside = Join-Path $env:LOCALAPPDATA "Packages\$($app.PackageFamilyName)\LocalCache\Local\Talaris"
$results.installed = @{ version = "$($app.Version)"; family = $app.PackageFamilyName }
Save-Results
Start-App
$snapshot = Invoke-App "get_snapshot"
$results.bundledSpeechReady = $snapshot.bundled_speech_ready
$results.bundledBothReady = $snapshot.bundled_both_ready
if (-not $snapshot.bundled_speech_ready) { throw "The installed app does not find its speech files." }

Note "Transcribe"
$singleJob = Import-Recording $single
$first = Wait-Transcript $singleJob
$results.singleVoice = Get-Words $first
if ($results.singleVoice -notmatch "country") { throw "The transcript is not the recording's words: $($results.singleVoice)" }

$pairJob = Import-Recording $pair
Wait-Transcript $pairJob | Out-Null
$named = Wait-For "speaker names" 600 {
  $detail = Invoke-App "get_job_detail" @{ jobId = $pairJob }
  if (@($detail.speakers).Count -ge 2) { $detail }
}
$results.speakers = @($named.speakers)
$results.turns = @($named.turns | ForEach-Object { "$($_.speaker): $($_.text)" })
$words = Get-Words $named
$results.dataInPackageFolder = Test-Path -LiteralPath $inside
$results.dataAtUsualPath = Test-Path -LiteralPath $outside
if (-not $results.dataInPackageFolder) { throw "No interview files under $inside." }
Save-Results

Note "Open interviews folder"
auditpol /set /subcategory:"{0CCE922B-69AE-11D9-BED3-505054503030}" /success:enable | Out-Null
$audit = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit"
New-Item -Path $audit -Force | Out-Null
Set-ItemProperty -Path $audit -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord
$asked = Get-Date
Invoke-App "open_job_folder" | Out-Null
$results.explorerAskedFor = Wait-For "Explorer to be started" 30 {
  Get-WinEvent -FilterHashtable @{ LogName = "Security"; Id = 4688; StartTime = $asked } -ErrorAction SilentlyContinue |
    ForEach-Object { ([xml]$_.ToXml()).Event.EventData.Data | Where-Object { $_.Name -eq "CommandLine" } | ForEach-Object { $_."#text" } } |
    Where-Object { $_ -match "explorer" -and $_ -match "Talaris" } | Select-Object -First 1
}
if ($results.explorerAskedFor -notmatch [regex]::Escape("$inside\")) {
  throw "Explorer was asked for a folder outside the package's files: $($results.explorerAskedFor)"
}
$shell = New-Object -ComObject Shell.Application
try {
  $results.explorerShows = Wait-For "an Explorer window" 30 {
    $shell.Windows() | ForEach-Object { $_.Document.Folder.Self.Path } | Where-Object { $_ -like "$inside*" } | Select-Object -First 1
  }
  $results.foldersShown = @(Get-ChildItem -LiteralPath $results.explorerShows -Name)
} catch {
  # A hosted runner may have no desktop to open a window on.
  $results.explorerShows = $null
  Write-Host "::warning::No Explorer window could be read on this machine."
}
Save-Results

Note "Notification"
$pending = Import-Recording $single
try {
  Invoke-App "hide_panel" | Out-Null
  $id = "$($app.PackageFamilyName)!Talaris"
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  $results.notification = Wait-For "the notification" 600 {
    $toast = [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($id) | Select-Object -First 1
    if ($toast) { $toast.Content.InnerText }
  }
} catch {
  $results.notification = $null
  Write-Host "::warning::No notification was recorded: $_"
}
Start-App
Wait-Transcript $pending | Out-Null
Save-Results

Note "Upgrade"
Stop-App
$script:app = Install-Package $Upgrade
$results.upgraded = "$($app.Version)"
Start-App
$again = Invoke-App "get_job_detail" @{ jobId = $pairJob }
$results.sameTranscriptAfterUpgrade = (Get-Words $again) -ceq $words
if ($results.upgraded -eq $results.installed.version) { throw "The upgrade did not change the version." }
if (-not $results.sameTranscriptAfterUpgrade) { throw "The interview reads differently after the upgrade." }
Save-Results

Note "Uninstall"
Stop-App
Remove-AppxPackage -Package $app.PackageFullName
Wait-For "the package folder to go" 60 { -not (Test-Path -LiteralPath $inside) } | Out-Null
$results.dataRemovedByUninstall = $true
Save-Results
$results | ConvertTo-Json -Depth 8
