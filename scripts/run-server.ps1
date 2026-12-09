<#
.SYNOPSIS
  Runs the Aula MCP server in HTTP mode and restarts it if it stops.

.DESCRIPTION
  Used by the scheduled task that install-autostart.ps1 creates, but can also
  be run by hand. Settings (token, port, Chrome path) come from .env in the
  project folder. Output goes to data\server.log, which is rotated at 5 MB.

  The server itself restores the stored Aula session on start and reconnects
  automatically, so after a crash or reboot no new MitID login is needed as
  long as Aula still accepts the session.
#>
param(
  [int]$RestartDelaySeconds = 10
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$dataDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$log = Join-Path $dataDir 'server.log'

function Write-Log([string]$message) {
  $line = "[{0}] [supervisor] {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $message
  Add-Content -Path $log -Value $line -Encoding utf8
}

function Rotate-Log {
  if ((Test-Path $log) -and ((Get-Item $log).Length -gt 5MB)) {
    Move-Item -Force $log "$log.1"
  }
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$entry = Join-Path $root 'dist\index.js'
if (-not (Test-Path $entry)) {
  Write-Log "dist\index.js not found - run 'npm install' and 'npm run build' first"
  exit 1
}

Write-Log "starting supervisor (node: $node)"
while ($true) {
  Rotate-Log
  Write-Log 'starting server'
  # cmd /c so that stdout and stderr both go to the log file
  & cmd.exe /c "`"$node`" `"$entry`" --http >> `"$log`" 2>&1"
  Write-Log "server exited with code $LASTEXITCODE; restarting in $RestartDelaySeconds s"
  Start-Sleep -Seconds $RestartDelaySeconds
}
