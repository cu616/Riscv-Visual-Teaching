# One-command board bootstrap after a reboot / USB re-plug.
#
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/board-up.ps1
#   npm run oh:board:up
#
# Steps:
#   1. wait for the OpenHarmony device over hdc
#   2. deploy + start the ohcamera companion service and forward tcp:8555
#   3. launch the teaching app and verify the helper HTTP endpoint
#
# The board does not auto-start /data/local/tmp/ohcamera after a reboot, so a
# "cannot open camera" symptom after power cycle is usually this missing step.

param(
  [string]$HdcPath = "",
  [switch]$NoApp
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $here "..\..") | Select-Object -ExpandProperty Path

if (-not $HdcPath) {
  $HdcPath = $env:HDC_PATH
}
if (-not $HdcPath) {
  $HdcPath = "D:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\toolchains\hdc.exe"
}
if (-not (Test-Path $HdcPath)) {
  throw "hdc not found: $HdcPath (pass -HdcPath or set HDC_PATH)"
}

function Get-DeviceCount {
  $output = & $HdcPath list targets 2>&1 | Out-String
  $lines = $output -split "`r?`n" | Where-Object { $_ -match "^[0-9A-Za-z_\-]+$" }
  return @($lines).Count
}

Write-Host "waiting for OpenHarmony device over hdc ..."
$deadline = (Get-Date).AddSeconds(180)
while ((Get-Date) -lt $deadline) {
  if ((Get-DeviceCount) -gt 0) { break }
  Start-Sleep -Seconds 3
}
if ((Get-DeviceCount) -eq 0) { throw "no OpenHarmony device found by hdc within 180s" }
Write-Host "device connected"

$deploy = Join-Path $here "ohcamera-deploy.ps1"
if (-not (Test-Path $deploy)) { throw "ohcamera-deploy.ps1 not found: $deploy" }
Write-Host ""
Write-Host "[1/3] deploying board camera helper ..."
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $deploy | Out-Host
if ($LASTEXITCODE -ne 0) { throw "ohcamera-deploy.ps1 failed" }

if (-not $NoApp) {
  Write-Host ""
  Write-Host "[2/3] launching teaching app ..."
  & $HdcPath shell "aa force-stop com.riscv.visualteaching" | Out-Null
  Start-Sleep -Milliseconds 600
  & $HdcPath shell "power-shell wakeup" | Out-Null
  & $HdcPath shell "aa start -a EntryAbility -b com.riscv.visualteaching" | Out-Null
  Start-Sleep -Seconds 8
  $pidText = (& $HdcPath shell "pidof com.riscv.visualteaching" 2>&1 | Out-String).Trim()
  if ($pidText -match "^\d+") {
    Write-Host "app running (pid $pidText)"
  } else {
    Write-Warning "app did not start; launch it manually on the board"
  }
} else {
  Write-Host ""
  Write-Host "[2/3] app launch skipped (-NoApp)"
}

Write-Host ""
Write-Host "[3/3] verifying helper endpoint ..."
$ok = $false
for ($attempt = 0; $attempt -lt 5; $attempt += 1) {
  try {
    $info = & curl.exe -s --max-time 6 "http://127.0.0.1:8555/info" 2>&1 | Out-String
    if ($info -match '"ok":true') {
      Write-Host "helper ready: $($info.Trim())"
      $ok = $true
      break
    }
  } catch {
    # retry
  }
  Start-Sleep -Seconds 2
}
if (-not $ok) { Write-Warning "helper /info check failed; run npm run oh:camera:diagnose" }

Write-Host ""
Write-Host "done. In the app: capture -> USB camera (board helper) -> open camera."
