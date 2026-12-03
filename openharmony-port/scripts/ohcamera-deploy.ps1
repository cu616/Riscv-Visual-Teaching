# Deploy and run the ohcamera USB camera companion service on Orange Pi RV2.
#
# Examples:
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1 -Status
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1 -Stop
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1 -NoStart -Device /dev/video2
#
# What it does by default:
#   1. finds hdc + the riscv64 binary
#   2. pushes the binary to /data/local/tmp/ohcamera and chmod +x
#   3. lists V4L2 devices (proves the USB camera is visible to the kernel)
#   4. starts ohcamera in the background, forwards port 8555 to the PC
#   5. verifies http://127.0.0.1:8555/info
#
# The companion service is needed when the OpenHarmony camera framework does not
# expose the USB camera to ArkWeb getUserMedia (default on most OH 5.x images).

param(
  [string]$HdcPath = "",
  [string]$Target = "",
  [string]$BinaryPath = "",
  [string]$RemotePath = "/data/local/tmp/ohcamera",
  [string]$Device = "auto",
  [int]$Port = 8555,
  [switch]$Status,
  [switch]$Stop,
  [switch]$NoStart,
  [switch]$NoForward
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $here "..\..") | Select-Object -ExpandProperty Path

function Find-Hdc {
  if ($HdcPath) {
    if (-not (Test-Path $HdcPath)) { throw "HdcPath does not exist: $HdcPath" }
    return (Resolve-Path $HdcPath).Path
  }
  $candidates = @(
    "D:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\toolchains\hdc.exe",
    "C:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\toolchains\hdc.exe"
  )
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) { return $candidate }
  }
  $command = Get-Command hdc -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  throw "hdc not found. Pass -HdcPath or install DevEco Studio toolchains."
}

function Find-HdcTarget($hdc) {
  if ($Target) { return $Target }
  $output = & $hdc list targets 2>&1 | Out-String
  $lines = @($output -split "`r?`n" | Where-Object { $_.Trim() -and $_.Trim() -ne "[Empty]" })
  if ($lines.Count -eq 0) {
    throw "No OpenHarmony device found. Check: USB2.0 HOST/DEVICE port on RV2 (not Type-C power), hdc kill; hdc start -r; hdc list targets"
  }
  return [string]$lines[0].Trim()
}

function Invoke-HdcShell($hdc, $target, $command) {
  Write-Host "hdc shell: $command"
  $result = & $hdc -t $target shell $command 2>&1 | Out-String
  return $result.Trim()
}

function Test-HelperRunning($hdc, $target) {
  $pidText = Invoke-HdcShell $hdc $target "pidof ohcamera"
  if ($pidText -match "^\d+") { return $pidText.Trim() }
  return ""
}

function Stop-Helper($hdc, $target) {
  # pkill by name is more reliable than pidof on this image (pidof output can be
  # empty/truncated during hdc USB resets, leaving the old helper holding the port).
  for ($attempt = 0; $attempt -lt 12; $attempt += 1) {
    $state = Invoke-HdcShell $hdc $target "pkill -9 -f ohcamera >/dev/null 2>&1; sleep 0.3; if pidof ohcamera >/dev/null 2>&1; then echo running; else echo stopped; fi"
    if ($state -match "stopped") { return $true }
    Start-Sleep -Milliseconds 400
  }
  return $false
}

$hdc = Find-Hdc
$target = Find-HdcTarget $hdc
Write-Host "device: $target"

if ($Stop) {
  Write-Host "stopping ohcamera..."
  Stop-Helper $hdc $target
  $running = Test-HelperRunning $hdc $target
  if ($running) { Write-Host "ohcamera still running (pid $running)" } else { Write-Host "ohcamera stopped" }
  return
}

if ($Status) {
  $running = Test-HelperRunning $hdc $target
  if ($running) { Write-Host "ohcamera running, pid $running" } else { Write-Host "ohcamera is not running" }
  Write-Host "--- /dev/video* ---"
  Invoke-HdcShell $hdc $target "ls -l /dev/video*"
  Write-Host "--- log tail ---"
  Invoke-HdcShell $hdc $target "tail -n 20 /data/local/tmp/ohcamera.log"
  return
}

if (-not $BinaryPath) {
  $BinaryPath = Join-Path $repoRoot "openharmony-port\native\ohcamera\bin\ohcamera-riscv64"
}
if (-not (Test-Path $BinaryPath)) {
  throw "riscv64 binary not found: $BinaryPath. Build it first: powershell -ExecutionPolicy Bypass -File openharmony-port/native/ohcamera/build-ohcamera.ps1"
}
Write-Host "binary: $BinaryPath ($((Get-Item $BinaryPath).Length) bytes)"

# 1) stop the running helper first: /data/local/tmp/ohcamera is busy while it runs
#    and `hdc file send` would fail with "text file is busy".
Stop-Helper $hdc $target

# 2) push binary
& $hdc -t $target file send $BinaryPath $RemotePath
if ($LASTEXITCODE -ne 0) { throw "hdc file send failed" }
Invoke-HdcShell $hdc $target "chmod +x $RemotePath" | Out-Null
$version = Invoke-HdcShell $hdc $target "$RemotePath --version"
Write-Host "remote version: $version"

# 3) kernel-side V4L2 device listing (independent from the OpenHarmony camera stack)
Write-Host "--- remote V4L2 devices ---"
Invoke-HdcShell $hdc $target "$RemotePath --list-devices"

if ($NoStart) {
  Write-Host "binary deployed (start skipped because -NoStart was given)."
  return
}

# 4) start the service in the background
$startArgs = "--port $Port"
if ($Device) { $startArgs = "--device $Device $startArgs" }
$startCommand = "nohup $RemotePath $startArgs > /data/local/tmp/ohcamera.log 2>&1 &"
Invoke-HdcShell $hdc $target $startCommand | Out-Null
Start-Sleep -Seconds 1
$running = Test-HelperRunning $hdc $target
if (-not $running) {
  # some minimal images have no nohup; retry with a plain background command
  Invoke-HdcShell $hdc $target "$RemotePath $startArgs > /data/local/tmp/ohcamera.log 2>&1 &" | Out-Null
  Start-Sleep -Seconds 2
  $running = Test-HelperRunning $hdc $target
}
if (-not $running) {
  Start-Sleep -Seconds 2
  $running = Test-HelperRunning $hdc $target
}
if ($running) {
  Write-Host "ohcamera started in the background, pid $running"
} else {
  Write-Host "ohcamera did not stay alive. Check the log:"
  Invoke-HdcShell $hdc $target "cat /data/local/tmp/ohcamera.log"
  throw "ohcamera failed to start. Run with -Device /dev/videoN (see the V4L2 list above) or open openharmony-port/docs (USB camera + vision port guide)."
}

# 4) forward the local port for a PC-side smoke test
if (-not $NoForward) {
  & $hdc -t $target fport tcp:$Port tcp:$Port 2>&1 | Out-Null
  Start-Sleep -Milliseconds 500
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/info" -UseBasicParsing -TimeoutSec 5
    Write-Host "helper /info: $($response.Content)"
    Write-Host "port forwarding ready: http://127.0.0.1:$Port/  (remove with: hdc fport rm tcp:$Port tcp:$Port)"
  } catch {
    Write-Host "PC-side /info check failed: $($_.Exception.Message)"
    Write-Host "the service may still be fine on the board; check: hdc shell /data/local/tmp/ohcamera --list-devices"
  }
}

Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Open the teaching app on the board (camera-source.js probes http://127.0.0.1:8555 automatically)."
Write-Host "  2. In the app: vision capture -> camera list -> choose the USB camera (board helper) -> open camera -> capture."
Write-Host "  3. If the app does not list it, run: powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/oh-camera-diagnose.ps1"
