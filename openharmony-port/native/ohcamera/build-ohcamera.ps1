# Build the ohcamera board-side helper.
#
#   - riscv64 static binary for Orange Pi RV2 / OpenHarmony (zig cc, musl)
#   - optional Windows test binary (gcc, fake frame modes only)
#
# Examples:
#   powershell -ExecutionPolicy Bypass -File openharmony-port/native/ohcamera/build-ohcamera.ps1
#   powershell -ExecutionPolicy Bypass -File openharmony-port/native/ohcamera/build-ohcamera.ps1 -BoardOnly
#   powershell -ExecutionPolicy Bypass -File openharmony-port/native/ohcamera/build-ohcamera.ps1 -WindowsOnly
#
# Zig is only needed for the board binary. Install zig (https://ziglang.org/download/)
# or pass -ZigPath. The produced board binary is a self-contained static ELF that
# runs on the OpenHarmony Linux kernel even though OpenHarmony user space uses musl.

param(
  [string]$ZigPath = "",
  [string]$CacheDir = "",
  [switch]$BoardOnly,
  [switch]$WindowsOnly
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $here "..\..\..") | Select-Object -ExpandProperty Path
$buildDir = Join-Path $here "build"
$binDir = Join-Path $here "bin"
$source = Join-Path $here "ohcamera.c"

New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
New-Item -ItemType Directory -Force -Path $binDir | Out-Null

if (-not (Test-Path $source)) {
  throw "ohcamera.c not found at $source"
}

function Find-Zig {
  if ($ZigPath) {
    if (-not (Test-Path $ZigPath)) { throw "ZigPath does not exist: $ZigPath" }
    return (Resolve-Path $ZigPath).Path
  }
  if ($env:ZIG -and (Test-Path $env:ZIG)) {
    return (Resolve-Path $env:ZIG).Path
  }
  $command = Get-Command zig -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  $candidates = @(
    (Join-Path $repoRoot "tools\zig\zig.exe"),
    (Join-Path $repoRoot "tmp\tools\zigwheel\ziglang\zig.exe"),
    (Join-Path $env:USERPROFILE "zig\zig.exe"),
    "C:\zig\zig.exe",
    "D:\zig\zig.exe"
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  return ""
}

function Write-Sha256($path) {
  $hash = (Get-FileHash -Algorithm SHA256 -Path $path).Hash.ToLower()
  $name = Split-Path -Leaf $path
  $line = "$hash  $name"
  Set-Content -Path "$path.sha256" -Value $line -Encoding ASCII
  Write-Host "sha256: $line"
}

function Assert-Riscv64Elf($path) {
  $bytes = [System.IO.File]::ReadAllBytes($path)
  if ($bytes.Length -lt 20) { throw "built binary is too small: $path" }
  if ($bytes[0] -ne 0x7F -or $bytes[1] -ne 0x45 -or $bytes[2] -ne 0x4C -or $bytes[3] -ne 0x46) {
    throw "built file is not an ELF binary: $path"
  }
  if ($bytes[4] -ne 2) { throw "built ELF is not 64-bit: $path" }
  if ($bytes[18] -ne 243) {
    throw "built ELF is not RISC-V (e_machine=$($bytes[18]), expected 243): $path"
  }
  Write-Host "verified riscv64 ELF: $path ($($bytes.Length) bytes)"
}

# ---- Windows test binary (gcc) -------------------------------------------
if (-not $BoardOnly) {
  $gcc = Get-Command gcc -ErrorAction SilentlyContinue
  if ($gcc) {
    Write-Host "building Windows test binary with $($gcc.Source)"
    & $gcc.Source -O2 -Wall -Wextra -o (Join-Path $buildDir "ohcamera-test.exe") $source -lws2_32
    if ($LASTEXITCODE -ne 0) { throw "Windows test binary build failed" }
    Write-Host "Windows test binary: $(Join-Path $buildDir 'ohcamera-test.exe')"
  } else {
    Write-Host "gcc not found: skipping the Windows test binary (board binary still builds)."
  }
}

# ---- riscv64 board binary (zig cc + musl, static) -----------------------
if (-not $WindowsOnly) {
  $zig = Find-Zig
  if (-not $zig) {
    throw "zig not found. Install zig from https://ziglang.org/download/ or pass -ZigPath. See openharmony-port/docs/USB摄像头与视觉模块移植.md."
  }
  Write-Host "using zig: $zig"
  $oldLocal = $env:ZIG_LOCAL_CACHE_DIR
  $oldGlobal = $env:ZIG_GLOBAL_CACHE_DIR
  if ($CacheDir) {
    New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
    $env:ZIG_LOCAL_CACHE_DIR = Join-Path $CacheDir "local"
    $env:ZIG_GLOBAL_CACHE_DIR = Join-Path $CacheDir "global"
  }
  $boardBinary = Join-Path $binDir "ohcamera-riscv64"
  try {
    & $zig cc -target riscv64-linux-musl -static -Os -s "-Wl,--gc-sections" `
      -o $boardBinary $source
    if ($LASTEXITCODE -ne 0) { throw "riscv64 build failed" }
  } finally {
    if ($CacheDir) {
      $env:ZIG_LOCAL_CACHE_DIR = $oldLocal
      $env:ZIG_GLOBAL_CACHE_DIR = $oldGlobal
    }
  }
  Assert-Riscv64Elf $boardBinary
  Write-Sha256 $boardBinary
  Copy-Item -Path $boardBinary -Destination (Join-Path $buildDir "ohcamera-riscv64") -Force
  Write-Host "board binary: $boardBinary"
  Write-Host "deploy with: powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1"
}

Write-Host "ohcamera build finished."
