<#
.SYNOPSIS
Installs the unsigned test package, uses it, upgrades it and removes it.

.DESCRIPTION
For a disposable Windows machine only: it needs administrator rights, which
installing an unsigned package takes, turns on process auditing and leaves speech
and interview files behind if it stops early. The release and alpha workflows run it on
hosted runners.
#>
param(
  [Parameter(Mandatory)][string]$Package,
  [Parameter(Mandatory)][string]$Upgrade,
  # The pinned speech files, from fetch-models.mjs. The package carries neither.
  [Parameter(Mandatory)][string]$Models,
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

# Starting it again while it runs brings the panel back.
function Start-App {
  Start-Process "shell:AppsFolder\$($script:app.PackageFamilyName)!Talaris"
  try {
    Wait-For "the app's window" 90 { (Invoke-App "get_snapshot").jobs_root } | Out-Null
  } catch {
    # Tells an app that never started from a window without its debugging port.
    # No command lines: this log is public.
    $running = [bool](Get-Process talaris-desktop -ErrorAction SilentlyContinue)
    $listening = [bool](Get-NetTCPConnection -LocalPort 9333 -State Listen -ErrorAction SilentlyContinue)
    Write-Host "Talaris running: $running; debugging port open: $listening"
    throw
  }
  # A speech file counts only once its bytes have been read.
  Wait-For "the speech files to be read" 600 { -not (Invoke-App "get_snapshot").speech_files_checking } | Out-Null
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

function Get-FreeBytes { (Get-PSDrive -Name $env:SystemDrive.TrimEnd(':')).Free }

# Installs while watching the disk, for the most room taken at any moment.
function Install-Measured([string]$Path) {
  $free = Get-FreeBytes
  $lowest = $free
  $job = Start-Job { param($p) $ErrorActionPreference = "Stop"; Add-AppxPackage -Path $p -AllowUnsigned } -ArgumentList (Resolve-Path -LiteralPath $Path).Path
  while ($job.State -eq "Running") {
    $lowest = [Math]::Min($lowest, (Get-FreeBytes))
    Start-Sleep -Milliseconds 200
  }
  Receive-Job $job -Wait -AutoRemoveJob
  $installed = Get-AppxPackage -Name "Talaris.LocalTest"
  if (-not $installed) { throw "The package is not installed." }
  return @{
    package = $installed
    peakBytes = $free - [Math]::Min($lowest, (Get-FreeBytes))
    keptBytes = $free - (Get-FreeBytes)
    installedBytes = (Get-ChildItem -LiteralPath $installed.InstallLocation -Recurse -File | Measure-Object Length -Sum).Sum
  }
}

function Add-SpeechFile([string]$File) {
  return Invoke-App "import_local_model" @{ srcPath = $File }
}

function Assert-Refused([string]$File, [string]$What) {
  $refused = $false
  try { Add-SpeechFile $File | Out-Null } catch { $refused = $true }
  if (-not $refused) { throw "$What was accepted as a speech file." }
  $now = Invoke-App "get_snapshot"
  if ($now.fast_file_added -or $now.accurate_file_added) { throw "$What left a speech file behind." }
}

# The settings the app holds, with one value changed, as the panel saves them.
function Set-Listening([string]$Choice) {
  $settings = (Invoke-App "get_snapshot").settings
  $settings.listening_choice = $Choice
  Invoke-App "save_settings" @{ settings = $settings } | Out-Null
}

function Get-Words($Detail) { ($Detail.words | ForEach-Object { $_.text }) -join " " }

function Get-CommandLines([datetime]$Since) {
  Get-WinEvent -FilterHashtable @{ LogName = "Security"; Id = 4688; StartTime = $Since } -ErrorAction SilentlyContinue |
    ForEach-Object { ([xml]$_.ToXml()).Event.EventData.Data | Where-Object { $_.Name -eq "CommandLine" } | ForEach-Object { $_."#text" } }
}

# The speech files the recognizer was started with. Both ways hear the same
# words in a clean clip, so only this tells which one ran.
function Get-Models([datetime]$Since) {
  @(Get-CommandLines $Since | Where-Object { $_ -match "whisper-cli" } |
    ForEach-Object { if ($_ -match "ggml-[a-z0-9_.-]+[.]bin") { $Matches[0] } } | Sort-Object -Unique)
}

# The port lets drive.mjs call the app's commands, as the window itself does.
# The policy is machine-wide because WebView2 drops the current user's policy for
# an elevated app, and everything on a hosted runner is elevated.
$webview = "HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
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

# Stands for the interviews of someone who already runs Talaris on this PC.
$outside = Join-Path $env:LOCALAPPDATA "Talaris"
$unpackaged = Join-Path $env:LOCALAPPDATA "Talaris.LocalTest"
foreach ($folder in $outside, $unpackaged) {
  if (Test-Path -LiteralPath $folder) { throw "$folder exists before the install; this machine is not clean." }
}
New-Item -ItemType Directory -Force -Path (Join-Path $outside "jobs\earlier") | Out-Null
Set-Content -LiteralPath (Join-Path $outside "jobs\earlier\notes.txt") -Value "An interview from before the package."
function Get-Outside {
  @(Get-ChildItem -LiteralPath $outside -Recurse -File | Sort-Object FullName |
    ForEach-Object { "$($_.FullName) $((Get-FileHash -LiteralPath $_.FullName).Hash)" }) -join "; "
}
$fixture = Get-Outside
function Assert-OutsideUntouched([string]$When) {
  if ((Get-Outside) -cne $fixture) { throw "$When changed the files under $outside." }
  if (Test-Path -LiteralPath $unpackaged) { throw "$When wrote to $unpackaged, outside the package." }
}

# Every process started from here on is recorded with its command line.
auditpol /set /subcategory:"{0CCE922B-69AE-11D9-BED3-505054503030}" /success:enable | Out-Null
$audit = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit"
New-Item -Path $audit -Force | Out-Null
Set-ItemProperty -Path $audit -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord

Note "Install"
$started = Get-Date
$install = Install-Measured $Package
$script:app = $install.package
$inside = Join-Path $env:LOCALAPPDATA "Packages\$($app.PackageFamilyName)\LocalCache\Local\Talaris.LocalTest"
$results.installed = @{
  version = "$($app.Version)"; family = $app.PackageFamilyName
  installedBytes = $install.installedBytes; diskPeakBytes = $install.peakBytes; diskKeptBytes = $install.keptBytes
}
Save-Results
Start-App
$snapshot = Invoke-App "get_snapshot"
$carried = @(Get-ChildItem -LiteralPath $app.InstallLocation -Recurse -File -Filter "*.bin" | ForEach-Object { $_.Name })
if ($carried.Count -or $snapshot.fast_file_added -or $snapshot.accurate_file_added) {
  throw "The package came with a speech file: $($carried -join ', ')."
}

# Only loopback, which drive.mjs uses, gets past these: what works from here on
# works without the internet.
Set-NetFirewallProfile -All -Enabled True
foreach ($program in "talaris-desktop.exe", "speech\whisper-cli.exe", "speaker\talaris-speaker.exe") {
  New-NetFirewallRule -DisplayName "Talaris check $program" -Direction Outbound -Action Block -Program (Join-Path $app.InstallLocation $program) | Out-Null
}

Note "Before any speech file"
$singleJob = Import-Recording $single
$results.errorWithoutSpeechFile = Wait-For "the missing speech file to be said" 120 {
  $queue = (Invoke-App "get_snapshot").queue
  if ($queue.status -eq "failed") { $queue.last_error_message }
}
if ($results.errorWithoutSpeechFile -notmatch "Fast speech file") { throw "Unexpected reason: $($results.errorWithoutSpeechFile)" }

Note "Refused files"
$fastFile = (Resolve-Path -LiteralPath (Join-Path $Models "ggml-small.bin")).Path
$accurateFile = (Resolve-Path -LiteralPath (Join-Path $Models "ggml-large-v3-turbo-q5_0.bin")).Path
$partial = Join-Path $work "partial.bin"
$source = [IO.File]::OpenRead($fastFile)
$head = New-Object byte[] (1MB)
$source.Read($head, 0, $head.Length) | Out-Null
$source.Dispose()
[IO.File]::WriteAllBytes($partial, $head)
$corrupt = Join-Path $work "corrupt.bin"
Copy-Item -LiteralPath $fastFile -Destination $corrupt
$damage = [IO.File]::Open($corrupt, "Open", "ReadWrite")
$damage.Position = 1000
$byte = $damage.ReadByte()
$damage.Position = 1000
$damage.WriteByte($byte -bxor 0xFF)
$damage.Dispose()
Assert-Refused (Join-Path $work "absent.bin") "A missing file"
Assert-Refused $partial "A cut-off download"
Assert-Refused $corrupt "A file of the right size with a changed byte"
Assert-Refused $single "A sound file"
Remove-Item -Force -LiteralPath $corrupt
$results.refusedFiles = "missing, cut off, changed and unrelated"

Note "Add Fast"
Add-SpeechFile $fastFile | Out-Null
$snapshot = Invoke-App "get_snapshot"
if (-not $snapshot.fast_file_added -or $snapshot.accurate_file_added) { throw "Adding Fast did not take effect at once." }
$results.fastSecondsPerHour = Wait-For "Fast to be timed" 900 { (Invoke-App "get_snapshot").settings.measured_fast_seconds_per_hour }
$heardSince = Get-Date
Invoke-App "resume_queue" | Out-Null

Note "Transcribe"
$first = Wait-Transcript $singleJob
$results.singleVoice = Get-Words $first
if ($results.singleVoice -notmatch "country") { throw "The transcript is not the recording's words: $($results.singleVoice)" }
$results.fastRan = Get-Models $heardSince
if ($results.fastRan -notcontains "ggml-small.bin") { throw "Fast did not transcribe with its own file: $($results.fastRan -join ', ')." }

$pairJob = Import-Recording $pair
Wait-Transcript $pairJob | Out-Null
# A quote gives the second listen something definite to do later.
Invoke-App "add_highlight" @{ jobId = $pairJob; first = 0; last = 5; checked = $false } | Out-Null
$results.secondListenBefore = Wait-For "the second listen to say what it lacks" 120 {
  (Invoke-App "get_job_detail" @{ jobId = $pairJob }).second_listen.skipped_reason
}
if ($results.secondListenBefore -ne "missing_accurate_model") {
  throw "The second listen gave another reason: $($results.secondListenBefore)"
}
$quoted = @((Invoke-App "get_job_detail" @{ jobId = $pairJob }).second_listen.quote_windows)
if (-not $quoted.Count) { throw "The quote was not set aside for a second listen." }
$listenState = Join-Path $inside "jobs\$pairJob\second_listen.json"
$otherState = Join-Path $inside "jobs\$singleJob\second_listen.json"
$named = Wait-For "speaker names" 600 {
  $detail = Invoke-App "get_job_detail" @{ jobId = $pairJob }
  if (@($detail.speakers).Count -ge 2) { $detail }
}
$results.speakers = @($named.speakers)
$results.turns = @($named.turns | ForEach-Object { "$($_.speaker): $($_.text)" })
$words = Get-Words $named

Note "Add More accurate"
$addedAt = (Get-Date).ToUniversalTime()
Add-SpeechFile $accurateFile | Out-Null
$snapshot = Invoke-App "get_snapshot"
if (-not ($snapshot.bundled_speech_ready -and $snapshot.bundled_both_ready)) { throw "Both ways are not ready after adding both files." }
$results.accurateSecondsPerHour = Wait-For "More accurate to be timed" 1800 { (Invoke-App "get_snapshot").settings.measured_accurate_seconds_per_hour }
# Reading the interview would itself wake the second listen, so its file is
# watched until the app has written it unasked.
Wait-For "the second listen to start by itself" 900 {
  (Get-Item -LiteralPath $listenState).LastWriteTimeUtc -gt $addedAt
} | Out-Null
# A read would also finish a listen left waiting, so nothing is asked until the
# recognizer has been idle and both files unwritten for a minute.
Wait-For "the second listens to go quiet" 3600 {
  $since = (Get-Date).ToUniversalTime().AddSeconds(-60)
  -not (Get-Process whisper-cli -ErrorAction SilentlyContinue) -and
    -not (Get-Item -LiteralPath $listenState, $otherState | Where-Object { $_.LastWriteTimeUtc -gt $since })
} | Out-Null
$windows = @((Invoke-App "get_job_detail" @{ jobId = $pairJob }).second_listen.windows)
$unheard = @($quoted | Where-Object { $id = $_; -not ($windows | Where-Object { $_.id -eq $id -and $_.status -eq "done" }) })
$others = @((Invoke-App "get_job_detail" @{ jobId = $singleJob }).second_listen.windows)
$waiting = @(($windows + $others) | Where-Object { $_.status -in "pending", "running" })
if ($unheard.Count -or $waiting.Count) {
  throw "The second listen did not finish by itself: $($unheard.Count) quoted and $($waiting.Count) other windows left."
}
$results.secondListenWindows = $windows.Count
Set-Listening "accurate"
$heardSince = Get-Date
$accurateJob = Import-Recording $single
$results.accurateWords = Get-Words (Wait-Transcript $accurateJob)
if ($results.accurateWords -notmatch "country") { throw "More accurate did not hear the words: $($results.accurateWords)" }
$results.accurateRan = Get-Models $heardSince
if (($results.accurateRan -join ",") -ne "ggml-large-v3-turbo-q5_0.bin") {
  throw "More accurate did not transcribe with its own file alone: $($results.accurateRan -join ', ')."
}
Set-Listening "fast"

# The request only; the window it opens is the person's browser. Its download
# is stopped, since this machine already has the file.
Note "Download link"
function Get-Asked([datetime]$Since, [string]$Pattern) {
  Get-WinEvent -FilterHashtable @{ LogName = "Security"; Id = 4688; StartTime = $Since } -ErrorAction SilentlyContinue |
    ForEach-Object { ([xml]$_.ToXml()).Event.EventData.Data | Where-Object { $_.Name -eq "CommandLine" } | ForEach-Object { $_."#text" } } |
    Where-Object { $_ -match "explorer" -and $_ -match $Pattern } | Select-Object -First 1
}
if (Get-Asked $started "huggingface") { throw "A browser address was opened before anyone asked." }
$asked = Get-Date
Invoke-App "open_web_page" @{ page = "fast-speech-file" } | Out-Null
$results.browserAskedFor = Wait-For "the browser to be asked" 30 { Get-Asked $asked "huggingface" }
$pinned = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot "..\release-inputs.json") | ConvertFrom-Json).models |
  Where-Object { $_.file -eq "ggml-small.bin" }
if (-not ($results.browserAskedFor -replace '"', '').TrimEnd().EndsWith(" $($pinned.url)")) {
  throw "The browser was not asked for the pinned file: $($results.browserAskedFor)"
}
Start-Sleep -Seconds 5
Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force
$results.dataInPackageFolder = Test-Path -LiteralPath $inside
if (-not $results.dataInPackageFolder) { throw "No interview files under $inside." }
Assert-OutsideUntouched "Using the installed app"
Save-Results

Note "Open interviews folder"
$asked = Get-Date
Invoke-App "open_job_folder" | Out-Null
$results.explorerAskedFor = Wait-For "Explorer to be started" 30 {
  Get-WinEvent -FilterHashtable @{ LogName = "Security"; Id = 4688; StartTime = $asked } -ErrorAction SilentlyContinue |
    ForEach-Object { ([xml]$_.ToXml()).Event.EventData.Data | Where-Object { $_.Name -eq "CommandLine" } | ForEach-Object { $_."#text" } } |
    Where-Object { $_ -match "explorer" -and $_ -match "Talaris" } | Select-Object -First 1
}
$jobs = Join-Path $inside "jobs"
$asking = ($results.explorerAskedFor -replace '"', '').TrimEnd()
if (-not $asking.EndsWith(" $jobs", [StringComparison]::OrdinalIgnoreCase)) {
  throw "Explorer was not asked for the package's interviews folder: $asking"
}
# Not -Name: its strings carry the drive and provider, which Windows PowerShell
# then writes into the results until it runs out of room.
$results.foldersThere = @(Get-ChildItem -LiteralPath $jobs -Directory | ForEach-Object { $_.Name })
foreach ($job in $singleJob, $pairJob) {
  if ($results.foldersThere -notcontains $job) { throw "$jobs does not hold the interview $job." }
}
$shell = New-Object -ComObject Shell.Application
$shown = $null
try {
  $shown = Wait-For "an Explorer window" 30 {
    $shell.Windows() | ForEach-Object { $_.Document.Folder.Self.Path } | Where-Object { $_ } | Select-Object -First 1
  }
} catch {
  # A hosted runner may have no desktop to open a window on.
}
# "not observed" leaves opening the folder unproven, a gap and never a pass: the
# request above shows only what Explorer was asked for.
$results.explorerWindow = if ($shown) { $shown } else { "not observed" }
if ($shown -and $shown -ne $jobs) { throw "Explorer opened $shown instead of $jobs." }
if (-not $shown) { Write-Host "::warning::Open interviews folder is not proved: no Explorer window could be read on this machine." }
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
$update = Install-Measured $Upgrade
$script:app = $update.package
$results.upgraded = "$($app.Version)"
# Sampled from the whole drive: an observed estimate, with other writes in it
# and short peaks possibly missed.
$results.upgradeDisk = @{ installedBytes = $update.installedBytes; diskPeakBytes = $update.peakBytes; diskKeptBytes = $update.keptBytes }
Start-App
$again = Invoke-App "get_job_detail" @{ jobId = $pairJob }
$results.sameTranscriptAfterUpgrade = (Get-Words $again) -ceq $words
if ($results.upgraded -eq $results.installed.version) { throw "The upgrade did not change the version." }
if (-not $results.sameTranscriptAfterUpgrade) { throw "The interview reads differently after the upgrade." }
$snapshot = Invoke-App "get_snapshot"
$results.speechFilesKeptByUpgrade = [bool]($snapshot.fast_file_added -and $snapshot.accurate_file_added)
if (-not $results.speechFilesKeptByUpgrade) { throw "The upgrade lost an added speech file." }
if ($snapshot.settings.measured_fast_seconds_per_hour -ne $results.fastSecondsPerHour) { throw "The upgrade lost a setting." }
$afterUpgrade = Import-Recording $single
if ((Get-Words (Wait-Transcript $afterUpgrade)) -notmatch "country") { throw "Transcription does not work after the upgrade." }
Save-Results

Note "Uninstall"
Stop-App
Remove-AppxPackage -Package $app.PackageFullName
Wait-For "the package folder to go" 60 { -not (Test-Path -LiteralPath $inside) } | Out-Null
$results.dataRemovedByUninstall = $true
Assert-OutsideUntouched "Upgrading and uninstalling"
$results.outsideFilesUnchanged = $true
Save-Results
$results | ConvertTo-Json -Depth 8
