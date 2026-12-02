# RISC-V Visual Teaching

RISC-V Visual Teaching is a block-based instruction visualization tool for learning RISC-V assembly and basic computer organization concepts.

The project provides a browser-based teaching interface and an OpenHarmony port for running the same teaching experience on an Orange Pi RV2 device. Learners can build instructions with visual blocks, preview the generated assembly, execute instructions step by step, and observe changes in registers, memory, PC, execution logs, and simulated GPIO/LED state.

## Features

- Block-based RISC-V instruction construction.
- Assembly preview generated from visual blocks.
- Step-by-step teaching simulator for registers, memory, and PC.
- Visual state highlighting and instruction explanation.
- Built-in examples for arithmetic, logic, memory access, branch, jump, and compound teaching blocks.
- Physical-block vision module: take a photo of printed RISC-V instruction blocks, recognize them locally, review the result, and import the generated program into the workspace.
- Pluggable camera frame sources: browser/ArkWeb `getUserMedia`, a board-side USB (UVC) camera helper, or photo upload.
- OpenHarmony ArkWeb port for device-side demonstration, including an Orange Pi RV2 USB camera path for images whose camera stack does not expose UVC webcams.

## Repository Layout

```text
.
├─ app/                         # Web teaching application (shared by PC and OpenHarmony)
├─ self-desktop/                # Lightweight desktop launcher
├─ openharmony-port/            # OpenHarmony port project
│  ├─ entry/src/main/ets/       # ArkTS shell (ArkWeb + camera bridge)
│  ├─ native/ohcamera/          # Board-side V4L2 -> localhost HTTP camera helper
│  └─ scripts/                  # rawfile sync, HAP smoke, USB camera deploy/diagnose
├─ docs/CODE_STRUCTURE.md       # Source structure notes
├─ package.json                 # Development and check scripts
└─ README.md
```

## Run the Web App

Install dependencies if needed:

```powershell
npm install
```

Start the local server:

```powershell
npm run start
```

Then open:

```text
http://localhost:4173
```

Core checks:

```powershell
npm run check
npm test
```

## Run the Desktop Launcher

On Windows, run:

```text
打开非Blockly自研积木桌面版.bat
```

The launcher starts the local web app when needed and opens it in a browser app window.

## OpenHarmony Port

The OpenHarmony port is in `openharmony-port/`. It packages the web teaching resources as local rawfile assets and loads them through an ArkTS + ArkWeb application shell. The physical-block vision module is shared with the Windows/browser version; only the camera frame source differs.

Sync and check OpenHarmony resources:

```powershell
npm run oh:check
```

Open `openharmony-port/` with DevEco Studio to build and deploy the OpenHarmony application.

Useful files:

```text
openharmony-port/README.md
openharmony-port/docs/README.md
openharmony-port/docs/USB摄像头与视觉模块移植.md
openharmony-port/docs/HDC部署检查清单.md
openharmony-port/docs/移植记录.md
```

## USB Camera on Orange Pi RV2 (OpenHarmony)

OpenHarmony 5.x images usually do not expose USB UVC webcams through the system camera framework, so ArkWeb `getUserMedia()` may not see them. The project ships a board-side helper (`openharmony-port/native/ohcamera`) that reads `/dev/videoN` through V4L2 and serves the latest frame on `http://127.0.0.1:8555`; the web page automatically lists it as a camera source.

```powershell
# 1) Collect board diagnostics (kernel UVC / OpenHarmony camera HAL / helper)
npm run oh:camera:diagnose

# 2) Deploy and start the helper (prebuilt riscv64 static binary is in the repo)
npm run oh:camera:deploy

# Optional: rebuild the helper (needs zig for the riscv64 binary, gcc for the local test build)
npm run oh:helper:build
```

Then open the app on the board: `拍摄识别` → choose `USB 摄像头（板端服务）` → `打开摄像头` → `拍照` → `开始识别` → apply. Full decision flow, hardware notes and acceptance checklist: `openharmony-port/docs/USB摄像头与视觉模块移植.md`.

Local protocol tests (no board needed):

```powershell
npm run oh:helper:win      # build the Windows fake-frame test binary (gcc)
npm test                   # includes app/test-camera-source.mjs (real HTTP + JPEG)
```

## Development Notes

- Main application code is in `app/`.
- OpenHarmony rawfile resources are generated from `app/`; avoid editing generated rawfile files directly unless the change is OpenHarmony-specific.
- When adding a new instruction, update instruction metadata, parsing, assembly formatting, simulator behavior, examples, and tests together.
- The simulator is designed for teaching. It visualizes RISC-V instruction behavior, but it does not directly modify physical CPU registers.
