# Install the board-side ohcamera helper as an OpenHarmony init service so it
# starts automatically after every reboot.
#
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/install-board-autostart.ps1
#   npm run oh:board:autostart:install
#
# Requirements:
#   - the board must be reachable over hdc and allow root shell (the RV2 dev image does)
#   - /vendor must be remountable read-write (it is on this image; reboot restores ro)
#
# What it does:
#   1. remount /vendor rw
#   2. copy native/ohcamera/bin/ohcamera-riscv64 to /vendor/bin/ohcamera
#   3. install /vendor/etc/init/ohcamera.cfg (service ohcamera_helper, uid root, gid camera_host)
#   4. reboot is needed once to verify the service starts by itself
#
# To remove: delete /vendor/etc/init/ohcamera.cfg and /vendor/bin/ohcamera.

param(
  [string]$HdcPath = "D:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\toolchains\hdc.exe",
  [string]$Target = "",
  [string]$BinaryPath = "",
  [switch]$NoRemount
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$portRoot = Resolve-Path (Join-Path $here "..") | Select-Object -ExpandProperty Path
$repoRoot = Resolve-Path (Join-Path $here "..\..") | Select-Object -ExpandProperty Path

if (-not (Test-Path $HdcPath)) {
  if ($env:HDC_PATH -and (Test-Path $env:HDC_PATH)) { $HdcPath = $env:HDC_PATH } else { throw "hdc not found: $HdcPath" }
}
if (-not $Target) {
  $output = & $HdcPath list targets 2>&1 | Out-String
  $targets = @($output -split "`r?`n" | Where-Object { $_ -match "^[0-9A-Za-z_\-]+$" })
  if ($targets.Count -eq 0) { throw "no OpenHarmony device found by hdc" }
  $Target = $targets[0]
}
if (-not $BinaryPath) {
  $BinaryPath = Join-Path $portRoot "native\ohcamera\bin\ohcamera-riscv64"
}
if (-not (Test-Path $BinaryPath)) { throw "riscv64 helper binary not found: $BinaryPath" }
$configPath = Join-Path $here "templates\ohcamera-init.cfg"
if (-not (Test-Path $configPath)) { throw "init config template not found: $configPath" }

function Invoke-Shell([string]$command) {
  $result = & $HdcPath -t $Target shell $command 2>&1 | Out-String
  return $result.Trim()
}

Write-Host "device: $Target"
if (-not $NoRemount) {
  Write-Host "remounting /vendor read-write ..."
  $probe = Invoke-Shell "mount -o rw,remount /vendor >/dev/null 2>&1; if touch /vendor/.ohcamera_probe 2>/dev/null; then rm -f /vendor/.ohcamera_probe; echo WRITABLE; else echo READONLY; fi"
  if ($probe -notmatch "WRITABLE") { throw "/vendor is still read-only; cannot install autostart service" }
  Write-Host "  /vendor remounted read-write"
}

Write-Host "copying helper to /vendor/bin/ohcamera ..."
& $HdcPath -t $Target file send $BinaryPath /vendor/bin/ohcamera | Out-Null
if ($LASTEXITCODE -ne 0) { throw "hdc file send failed for the helper binary" }
Invoke-Shell "chmod 755 /vendor/bin/ohcamera" | Out-Null
$version = Invoke-Shell "/vendor/bin/ohcamera --version"
Write-Host "  $version"

Write-Host "installing /vendor/etc/init/ohcamera.cfg ..."
& $HdcPath -t $Target file send $configPath /vendor/etc/init/ohcamera.cfg | Out-Null
if ($LASTEXITCODE -ne 0) { throw "hdc file send failed for the init config" }
Invoke-Shell "chmod 644 /vendor/etc/init/ohcamera.cfg" | Out-Null
Invoke-Shell "sync" | Out-Null

Write-Host "verifying installed files ..."
$cfg = Invoke-Shell "cat /vendor/etc/init/ohcamera.cfg"
Write-Host $cfg

Write-Host ""
Write-Host "done. Autostart service installed:"
Write-Host "  - /vendor/bin/ohcamera"
Write-Host "  - /vendor/etc/init/ohcamera.cfg  (service: ohcamera_helper)"
Write-Host "Reboot the board once to verify the helper starts by itself:"
Write-Host "  hdc shell reboot"
Write-Host "  hdc shell pidof ohcamera"
