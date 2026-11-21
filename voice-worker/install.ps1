<#
Voice worker for Windows, installed for the current user only: no administrator rights.

  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -HubUrl wss://hub.example.com/machines/ws `
      -ReleaseKey <base64 public key> -WeightsFrom <folder holding phonon-40m-multilingual and phonon-voices>

What it does, in a folder given explicitly (default: <profile>\voice-worker; nothing under AppData, which some
applications redirect):
  1. copies voice_worker.py, phonon_render.py and ed25519.py from the folder of this script;
  2. makes a Python virtual environment there (Python 3.12 by default, through the py launcher) with
     ptts 0.7.1, numpy and websockets 15.0.1;
  3. copies the model and voices from -WeightsFrom into <folder>\models (only the files the worker reads);
  4. writes the settings voice-worker.json, with a new random token made on this machine (kept when the settings
     already exist), and prints the token's FINGERPRINT (sha256:...): that is what the hub's admin needs, never the token;
  5. starts the worker at logon: a scheduled task of the user ("VoiceWorker"), or, if Windows refuses it, a shortcut in
     the user's Startup folder; then starts it NOW THROUGH THAT SAME PATH (the task scheduler, not the application that
     runs this script, which may redirect AppData), and checks in the program's own log that it started: the install
     fails, saying why, if it did not.
  -Stop asks the worker to end (a computation already started is finished first); -Uninstall also removes the logon
  start (the folder is kept; delete it by hand to remove everything).
#>
param(
  [string]$HubUrl,
  [string]$ReleaseKey,
  [string]$WeightsFrom,
  [string]$Dir = (Join-Path $env:USERPROFILE 'voice-worker'),
  [string]$Python = 'py -3.12',
  [int]$Threads = 2,
  [switch]$Stop,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$TaskName = 'VoiceWorker'
$Dir = [System.IO.Path]::GetFullPath($Dir)
$StartupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'VoiceWorker.lnk'
$Pyw = Join-Path $Dir 'venv\Scripts\pythonw.exe'
$Py = Join-Path $Dir 'venv\Scripts\python.exe'
$Worker = Join-Path $Dir 'voice_worker.py'
$Config = Join-Path $Dir 'voice-worker.json'

function Say($text) { Write-Host "[voice-worker] $text" }

if ($Stop -or $Uninstall) {
  if (Test-Path $Worker) { & $Py $Worker stop | Out-Null; Say 'asked to stop' }
  if ($Uninstall) {
    try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop; Say 'scheduled task removed' } catch { }
    if (Test-Path $StartupLink) { Remove-Item $StartupLink -Force; Say 'Startup shortcut removed' }
    Say "folder kept: $Dir"
  }
  exit 0
}
if (-not $HubUrl -or -not $ReleaseKey -or -not $WeightsFrom) { throw '-HubUrl, -ReleaseKey and -WeightsFrom are required' }

# 1. Program files
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
foreach ($f in 'voice_worker.py', 'phonon_render.py', 'ed25519.py') {
  $src = Join-Path $PSScriptRoot $f
  if (-not (Test-Path $src)) { throw "$f missing next to install.ps1" }
  Copy-Item $src (Join-Path $Dir $f) -Force
}
Say "program copied to $Dir"

# 2. Python environment
if (-not (Test-Path $Py)) {
  if (Test-Path -LiteralPath $Python) { $parts = @($Python) }   # a path to python.exe, spaces allowed
  else { $parts = @($Python.Split(' ') | Where-Object { $_ }) }    # a command such as "py -3.12"
  $rest = if ($parts.Length -gt 1) { $parts[1..($parts.Length - 1)] } else { @() }
  & $parts[0] @rest -m venv (Join-Path $Dir 'venv')
  if ($LASTEXITCODE -ne 0) { throw "venv: exit $LASTEXITCODE" }
}
& $Py -m pip install --disable-pip-version-check --quiet 'ptts==0.7.1' 'numpy==2.5.5' 'websockets==15.0.1'
if ($LASTEXITCODE -ne 0) { throw "pip: exit $LASTEXITCODE" }
& $Py -c "import ptts, numpy, websockets; print('ptts', ptts.__version__, 'websockets', websockets.__version__)"
if ($LASTEXITCODE -ne 0) { throw "imports: exit $LASTEXITCODE" }

# 3. Weights (only what the worker reads)
$models = Join-Path $Dir 'models'
$m = Join-Path $models 'phonon-40m-multilingual'
$v = Join-Path $models 'phonon-voices'
New-Item -ItemType Directory -Force -Path $m, (Join-Path $v 'voices') | Out-Null
foreach ($f in 'config.json', 'model.q8.gguf', 'tokenizer.json') { Copy-Item (Join-Path $WeightsFrom "phonon-40m-multilingual\$f") $m -Force }
Copy-Item (Join-Path $WeightsFrom 'phonon-voices\voices.jsonl') $v -Force
Copy-Item (Join-Path $WeightsFrom 'phonon-voices\voices\*.safetensors') (Join-Path $v 'voices') -Force
$lic = Join-Path $WeightsFrom 'LICENCE.txt'
if (Test-Path $lic) { Copy-Item $lic $models -Force }
Say "weights copied to $models"

# 4. Settings (the token is made here and never leaves this machine; only its fingerprint is shown)
if (Test-Path $Config) {
  Say 'settings kept (already there)'
} else {
  $token = (& $Py -c "import secrets; print(secrets.token_urlsafe(32))").Trim()
  $settings = [ordered]@{
    hub_url = $HubUrl; token = $token; model_dir = $m; voices_dir = $v; quant = 'q8_0'; lang = 'fr'; rewrites = 'all'
    threads = $Threads; priority = 'idle'; idle_unload_s = 600; update_check_s = 3600; release_public_key = $ReleaseKey
  }
  [System.IO.File]::WriteAllText($Config, ($settings | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
  Say 'settings written'
}
& $Py $Worker --self-check
if ($LASTEXITCODE -ne 0) { throw "self-check: exit $LASTEXITCODE" }
$fingerprint = (& $Py $Worker fingerprint).Trim()

# The base Python of the venv must exist outside this application too (the scheduled task does not run inside it)
$base = (& $Py -c "import sys; print(sys.base_prefix)").Trim()
if ($env:LOCALAPPDATA -and $base.StartsWith($env:LOCALAPPDATA, [System.StringComparison]::OrdinalIgnoreCase)) {
  Say "warning: Python comes from $base (under LOCALAPPDATA); if this application redirects it, the start check below fails"
}

# A previous install still running is asked to stop first (it finishes a computation under way)
$supLog = Join-Path $Dir 'logs\supervisor.log'
if (Test-Path $supLog) {
  & $Py $Worker stop | Out-Null
  $until = (Get-Date).AddSeconds(90)
  while ((Test-Path (Join-Path $Dir 'STOP')) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 2 }
}

# 5. Start at logon, then now
$how = $null
try {
  $action = New-ScheduledTaskAction -Execute $Pyw -Argument "`"$Worker`" supervise" -WorkingDirectory $Dir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $set -Force -ErrorAction Stop | Out-Null
  $how = 'scheduled task'
} catch {
  Say "scheduled task refused ($($_.Exception.Message)): Startup folder instead"
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut($StartupLink)
  $lnk.TargetPath = $Pyw
  $lnk.Arguments = "`"$Worker`" supervise"
  $lnk.WorkingDirectory = $Dir
  $lnk.Save()
  $how = 'Startup folder'
}
Remove-Item (Join-Path $Dir 'STOP') -ErrorAction SilentlyContinue
$log = Join-Path $Dir 'logs\voice-worker.log'
$offset = if (Test-Path $log) { (Get-Item $log).Length } else { 0 }
if ($how -eq 'scheduled task') {
  Start-ScheduledTask -TaskName $TaskName      # started by Windows itself, outside this application, as at logon
} else {
  Start-Process -FilePath 'explorer.exe' -ArgumentList "`"$StartupLink`""   # opened by the desktop shell, as at logon
}
# Proof: the program writes "worker N started" in its own log once running
$started = $false
$until = (Get-Date).AddSeconds(60)
while (-not $started -and (Get-Date) -lt $until) {
  Start-Sleep -Seconds 2
  if (Test-Path $log) {
    $fs = [System.IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
    try { [void]$fs.Seek([Math]::Min($offset, $fs.Length), 'Begin'); $new = (New-Object System.IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Close() }
    if ($new -match 'worker \d+ started') { $started = $true }
  }
}
$result = $null
if ($how -eq 'scheduled task') { $result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult }
Say "at logon by: $how; LastTaskResult: $result (267009 = running)"
Say "token fingerprint for the hub's admin: $fingerprint"
Say "logs: $(Join-Path $Dir 'logs')"
if (-not $started) {
  $tail = if (Test-Path $supLog) { (Get-Content $supLog -Tail 5) -join ' | ' } else { 'no supervisor log' }
  throw "the program did not start outside this application within 60 s (LastTaskResult $result; supervisor: $tail)"
}
Say 'started and running (checked in its log)'
