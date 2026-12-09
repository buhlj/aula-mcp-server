<#
.SYNOPSIS
  Starts the Aula MCP server automatically when you log on to Windows.

.DESCRIPTION
  Registers a scheduled task "Aula MCP Server" for the current user that runs
  scripts\run-server.ps1 (hidden) at logon. Windows restarts the task if it
  fails, and run-server.ps1 restarts the server if it exits.

  The task runs in your own desktop session on purpose: aula_login opens a
  Chrome window for the MitID QR code, which needs a desktop.

  With -Funnel it also publishes the server with Tailscale Funnel
  ("tailscale funnel --bg"), which Tailscale keeps across reboots.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Funnel
#>
param(
  [string]$TaskName = 'Aula MCP Server',
  [switch]$Funnel,
  [switch]$StartNow = $true
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $PSScriptRoot 'run-server.ps1'

if (-not (Test-Path (Join-Path $root 'dist\index.js'))) {
  throw "dist\index.js not found. Run 'npm install' and 'npm run build' in $root first."
}
if (-not (Test-Path (Join-Path $root '.env'))) {
  throw ".env not found in $root. Copy .env.example to .env and fill it in first."
}

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`"" `
  -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# Give the network a moment after logon; the server retries anyway.
$trigger.Delay = 'PT30S'
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Settings $settings -Principal $principal -Force | Out-Null
Write-Host "Scheduled task '$TaskName' registered for $user (runs at logon)."

if ($Funnel) {
  $port = 7878
  $envLine = Select-String -Path (Join-Path $root '.env') -Pattern '^\s*AULA_MCP_PORT\s*=\s*(\d+)' -ErrorAction SilentlyContinue
  if ($envLine) { $port = [int]$envLine.Matches[0].Groups[1].Value }
  $tailscale = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
  if (-not $tailscale) { $tailscale = 'C:\Program Files\Tailscale\tailscale.exe' }
  & $tailscale funnel --bg $port
  Write-Host "Tailscale Funnel publishes http://127.0.0.1:$port (persists across reboots)."
  & $tailscale funnel status
}

if ($StartNow) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started. Log: $(Join-Path $root 'data\server.log')"
}
