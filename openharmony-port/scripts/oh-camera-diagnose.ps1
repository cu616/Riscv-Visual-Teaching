# Collect board-side camera / USB diagnostics for the RISC-V teaching app.
#
# Examples:
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/oh-camera-diagnose.ps1
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/oh-camera-diagnose.ps1 -HdcPath "D:\...\hdc.exe"
#   powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/oh-camera-diagnose.ps1 -Mock
#
# The report answers the questions that decide which USB camera path works:
#   1. Does the kernel see the USB camera? (/dev/video*, /sys/class/video4linux, dmesg uvc)
#   2. Does the OpenHarmony camera HAL expose it? (camera_host process, VDI libs)
#   3. Does the board-side ohcamera helper work? (--list-devices, --probe)
#   4. Is ArkWeb's getUserMedia usable? (webview bundle dump; page-side check in the app)
#
# Reports are written to <repo>\logs\oh-camera-diagnose-<timestamp>.md
# All report text lives in scripts/templates/camera-diagnose-labels.json (UTF-8),
# so this script stays ASCII and works with Windows PowerShell 5.1.
#
# NOTE: do not use ` in report text; PowerShell treats it as an escape character.

param(
  [string]$HdcPath = "",
  [string]$Target = "",
  [string]$OutFile = "",
  [switch]$Mock
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $here "..\..") | Select-Object -ExpandProperty Path
$logsDir = Join-Path $repoRoot "logs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
if (-not $OutFile) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $OutFile = Join-Path $logsDir "oh-camera-diagnose-$stamp.md"
}

$labelsPath = Join-Path $here "templates\camera-diagnose-labels.json"
$labelsText = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($labelsPath))
$labels = $labelsText | ConvertFrom-Json

function Get-Label($section, $key) {
  if ($section) { return $labels.$section.$key }
  return $labels.$key
}

function Get-SectionTitle($key) {
  return $labels.sections.$key
}

function Get-CommandLabel($key) {
  return $labels.commands.$key
}

$report = New-Object System.Collections.Generic.List[string]
$report.Add("# " + (Get-Label $null "title"))
$report.Add("")
$report.Add("- " + (Get-Label $null "generatedAt") + ": " + (Get-Date -Format "yyyy-MM-dd HH:mm:ss"))
$report.Add("- " + (Get-Label $null "repository") + ": " + $repoRoot)
$report.Add("")

function Write-Report {
  $encoding = New-Object System.Text.UTF8Encoding($true)
  [System.IO.File]::WriteAllText($OutFile, ($report -join "`r`n"), $encoding)
}

function Add-Section($key) {
  $report.Add("")
  $report.Add("## " + (Get-SectionTitle $key))
  $report.Add("")
}

function Add-CodeBlock($lines) {
  $report.Add('```text')
  foreach ($line in $lines) { $report.Add($line) }
  $report.Add('```')
  $report.Add("")
}

if ($Mock) {
  Add-Section "system"
  Add-CodeBlock @($labels.mock.note, "", $labels.mock.systemOutput)
  Add-Section "uvc"
  Add-CodeBlock @($labels.mock.uvcOutput)
  Add-Section "cameraFramework"
  Add-CodeBlock @($labels.mock.cameraFrameworkOutput)
  Add-Section "helper"
  Add-CodeBlock @($labels.mock.helperOutput)
  Add-Section "conclusion"
  foreach ($line in $labels.conclusion) { $report.Add($line) }
  Write-Report
  Write-Host ""
  Write-Host ((Get-Label $null "console").reportWritten) ": " $OutFile
  return
}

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
  throw (Get-Label $null "console").hdcNotFound
}

function Find-HdcTarget($hdc) {
  if ($Target) { return $Target }
  $output = & $hdc list targets 2>&1 | Out-String
  $lines = $output -split "`r?`n" | Where-Object { $_.Trim() -and $_.Trim() -ne "[Empty]" }
  if (-not $lines -or $lines.Count -eq 0) {
    throw (Get-Label $null "console").noDevice
  }
  return $lines[0].Trim()
}

$hdc = Find-Hdc
$target = Find-HdcTarget $hdc

$report.Add("## " + (Get-Label $null "device"))
$report.Add("")
Add-CodeBlock @("hdc: $hdc", "target: $target", ((& $hdc list targets 2>&1 | Out-String).Trim()))

function Add-Command($hdc, $target, $labelKey, $command) {
  $report.Add("### " + (Get-CommandLabel $labelKey))
  $report.Add("")
  $report.Add('```text')
  $report.Add("$ " + $command)
  try {
    $output = & $hdc -t $target shell $command 2>&1 | Out-String
    $trimmed = $output.Trim()
    if (-not $trimmed) { $trimmed = (Get-Label $null "console").noOutput }
    $report.Add($trimmed)
  } catch {
    $report.Add(((Get-Label $null "console").commandFailed -f $_.Exception.Message))
  }
  $report.Add('```')
  $report.Add("")
}

Add-Section "system"
Add-Command $hdc $target "uname" "uname -a"
Add-Command $hdc $target "procVersion" "cat /proc/version"
Add-Command $hdc $target "ohParams" "param get | grep -iE 'os|version|sdk' | head -n 30"

Add-Section "uvc"
Add-Command $hdc $target "videoDevices" "ls -l /dev/video*"
Add-Command $hdc $target "videoClass" "ls /sys/class/video4linux/"
Add-Command $hdc $target "kernelUvc" "zcat /proc/config.gz | grep -E 'USB_VIDEO_CLASS|MEDIA_USB_SUPPORT|VIDEO_V4L2'"
Add-Command $hdc $target "uvcModule" "lsmod | grep -i uvc"
Add-Command $hdc $target "dmesgUvc" "dmesg | grep -iE 'uvc|video4linux|usb .*camera' | tail -n 40"
Add-Command $hdc $target "usbEnumeration" "for d in /sys/bus/usb/devices/*/; do [ -f `$d/idVendor ] && echo `$d `$(cat `$d/idVendor):`$(cat `$d/idProduct) `$(cat `$d/product 2>/dev/null); done"

Add-Section "cameraFramework"
Add-Command $hdc $target "cameraProcess" "ps -ef | grep -iE 'camera|media' | grep -v grep"
Add-Command $hdc $target "cameraService" "hidumper -ls | grep -i camera"
Add-Command $hdc $target "cameraVdi" "ls /vendor/lib64/ /vendor/lib/ 2>/dev/null | grep -i camera"
Add-Command $hdc $target "cameraHcs" "ls /vendor/etc/camera/ 2>/dev/null"

Add-Section "arkweb"
Add-Command $hdc $target "webviewDump" "bm dump -n com.ohos.web.webview | head -n 60"

Add-Section "helper"
Add-Command $hdc $target "helperFiles" "ls -l /data/local/tmp/ohcamera /data/local/tmp/ohcamera.log 2>/dev/null"
Add-Command $hdc $target "helperVersion" "/data/local/tmp/ohcamera --version"
Add-Command $hdc $target "helperList" "/data/local/tmp/ohcamera --list-devices"
Add-Command $hdc $target "helperProbe" "/data/local/tmp/ohcamera --probe"
Add-Command $hdc $target "helperStatus" "pidof ohcamera; tail -n 20 /data/local/tmp/ohcamera.log 2>/dev/null"

Add-Section "conclusion"
foreach ($line in $labels.conclusion) { $report.Add($line) }

Write-Report
Write-Host ""
Write-Host ((Get-Label $null "console").reportWritten) ": " $OutFile
Write-Host (Get-Label $null "console").shareHint
