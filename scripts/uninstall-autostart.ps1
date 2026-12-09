<#
.SYNOPSIS
  Stops the Aula MCP server and removes the autostart task.
  Add -Funnel to also turn off Tailscale Funnel.
#>
param(
  [string]$TaskName = 'Aula MCP Server',
  [switch]$Funnel
)

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Removed scheduled task '$TaskName'."
} else {
  Write-Host "No scheduled task named '$TaskName'."
}

# The supervisor loop runs node as a child; stop any server left running.
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'dist[\\/]index\.js.*--http' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host "Stopped server process $($_.ProcessId)." }

if ($Funnel) {
  $tailscale = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
  if (-not $tailscale) { $tailscale = 'C:\Program Files\Tailscale\tailscale.exe' }
  & $tailscale funnel reset
  Write-Host 'Tailscale Funnel turned off.'
}
