import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..", "entry", "src", "main", "resources", "rawfile", "app");
const portRoot = join(here, "..");
const index = await readFile(join(appRoot, "index.html"), "utf8");

const requiredMarkers = [
  "./openharmony-port.css",
  "./openharmony-bridge.js",
  "./src/datapath.js",
  "./src/camera-source.js",
  'id="programCanvas"',
  'id="instructionList"',
  'class="softbus-canvas-anchor"',
  'id="registerGrid"',
  'id="memoryGrid"',
  'id="teachingNotesInput"',
  'id="zoomOutBtn"',
  'id="zoomResetBtn"',
  'id="zoomInBtn"',
  'id="pcValue"',
  'id="runtimeState"',
  'id="logPanelBtn"',
  'id="logCloseBtn"',
  'id="stateAnimationDock"',
  'id="harmonyWorkspaceToggleBtn"',
  'id="workspaceHarmonyPanel"',
  'data-side-tab="machine"',
  'data-side-tab="code"',
  'data-side-tab="notes"',
  'id="visionCaptureBtn"',
  'id="visionDiagnoseBtn"',
  'id="visionDiagnosticsPanel"',
  'id="visionAnalyzeBtn"',
  'id="visionVideo"'
];

for (const marker of requiredMarkers) {
  if (!index.includes(marker)) {
    throw new Error(`OpenHarmony rawfile index is missing marker: ${marker}`);
  }
}

const requiredFiles = [
  "styles.css",
  "openharmony-port.css",
  "openharmony-bridge.js",
  "src/instructions.js",
  "src/simulator.js",
  "src/datapath.js",
  "src/ui-utils.js",
  "src/case-format.js",
  "src/operand-model.js",
  "src/machine-state.js",
  "src/state-animation.js",
  "src/printed-label-templates.js",
  "src/printed-named-label-templates.js",
  "src/printed-labels.js",
  "src/vision.js",
  "src/camera-source.js",
  "src/self-test-sample.js",
  "src/vision-selftest.js",
  "src/app.js",
  "src/vision-controller.js"
];

for (const file of requiredFiles) {
  await readFile(join(appRoot, file));
}

const projectFiles = [
  "build-profile.json5",
  "hvigorfile.ts",
  "hvigor/hvigor-config.json5",
  "AppScope/app.json5",
  "AppScope/resources/base/element/string.json",
  "AppScope/resources/base/media/app_icon.png",
  "AppScope/resources/base/media/icon.png",
  "AppScope/resources/base/media/startIcon.png",
  "AppScope/resources/base/profile/configuration.json",
  "entry/build-profile.json5",
  "entry/hvigorfile.ts",
  "entry/src/main/module.json5",
  "entry/src/main/ets/entryability/EntryAbility.ets",
  "entry/src/main/ets/pages/Index.ets",
  "entry/src/main/ets/common/OhCameraBridge.ets",
  "entry/src/main/resources/base/media/icon.png",
  "entry/src/main/resources/base/media/startIcon.png",
  "native/ohcamera/ohcamera.c",
  "native/ohcamera/build-ohcamera.ps1",
  "native/ohcamera/README.md",
  "scripts/oh-camera-diagnose.ps1",
  "scripts/ohcamera-deploy.ps1",
  "docs/USB摄像头与视觉模块移植.md"
];

for (const file of projectFiles) {
  await readFile(join(portRoot, file));
}

const moduleConfig = await readFile(join(portRoot, "entry", "src", "main", "module.json5"), "utf8");
const appConfig = await readFile(join(portRoot, "AppScope", "app.json5"), "utf8");
const buildProfile = await readFile(join(portRoot, "build-profile.json5"), "utf8");
const openHarmonyCss = await readFile(join(appRoot, "openharmony-port.css"), "utf8");
const openHarmonyBridge = await readFile(join(appRoot, "openharmony-bridge.js"), "utf8");
const indexPage = await readFile(join(portRoot, "entry", "src", "main", "ets", "pages", "Index.ets"), "utf8");
if (!appConfig.includes("$media:app_icon")) {
  throw new Error("OpenHarmony AppScope app.json5 should reference AppScope $media:app_icon.");
}
if (!appConfig.includes("$profile:configuration")) {
  throw new Error("OpenHarmony AppScope app.json5 should reference $profile:configuration.");
}
if (!moduleConfig.includes("ohos.want.action.home")) {
  throw new Error("OpenHarmony module config is missing ohos.want.action.home.");
}
if (!buildProfile.includes('"compileSdkVersion": 24')) {
  throw new Error("OpenHarmony build-profile.json5 must declare product compileSdkVersion 24 for this DevEco setup.");
}
if (!buildProfile.includes('"compatibleSdkVersion": 12')) {
  throw new Error("OpenHarmony build-profile.json5 must use numeric compatibleSdkVersion 12 for the current RV2 OpenHarmony image.");
}
if (!buildProfile.includes('"compatibleSdkVersionStage": "release"')) {
  throw new Error("OpenHarmony build-profile.json5 should declare compatibleSdkVersionStage release for the current RV2 OpenHarmony image.");
}
if (!buildProfile.includes('"targetSdkVersion": 12')) {
  throw new Error("OpenHarmony build-profile.json5 should declare numeric targetSdkVersion 12 for the current RV2 OpenHarmony image.");
}
if (buildProfile.includes('"compatibleSdkVersion": "')) {
  throw new Error("OpenHarmony compatibleSdkVersion must be numeric, not a HarmonyOS version string.");
}
if (!openHarmonyCss.includes(".visual-panel:not(.workspace-harmony-panel)")) {
  throw new Error("OpenHarmony CSS must hide only the legacy visual panel and keep workspaceHarmonyPanel available.");
}
if (!openHarmonyCss.includes("--assistant-width")) {
  throw new Error("OpenHarmony CSS must adapt the current assistant-panel layout, not the old right-stack layout.");
}
if (!openHarmonyBridge.includes("targetDisplay")) {
  throw new Error("OpenHarmony JS bridge should expose targetDisplay for runtime diagnostics.");
}
if (!indexPage.includes("targetDisplay: '1920x1080'")) {
  throw new Error("OpenHarmony ArkTS bridge should identify the current 1920x1080 target display.");
}

// ---- 视觉模块 / USB 摄像头移植检查 ----
const cameraBridgePage = await readFile(join(portRoot, "entry", "src", "main", "ets", "common", "OhCameraBridge.ets"), "utf8");
const cameraSource = await readFile(join(appRoot, "src", "camera-source.js"), "utf8");
const moduleConfigText = await readFile(join(portRoot, "entry", "src", "main", "module.json5"), "utf8");
const entryStrings = await readFile(join(portRoot, "entry", "src", "main", "resources", "base", "element", "string.json"), "utf8");
const appIndex = await readFile(join(appRoot, "index.html"), "utf8");

for (const marker of ["ohos.permission.CAMERA", "$string:camera_reason", "usedScene", "EntryAbility"]) {
  if (!moduleConfigText.includes(marker)) {
    throw new Error(`OpenHarmony module.json5 is missing camera permission marker: ${marker}`);
  }
}
if (!entryStrings.includes("camera_reason")) {
  throw new Error("OpenHarmony string.json must declare camera_reason for the CAMERA permission.");
}
for (const marker of ["onPermissionRequest", "OpenHarmonyCamera", "onShowFileSelector", "TYPE_VIDEO_CAPTURE", "ensureCameraPermission", "getCameraCapabilities"]) {
  if (!indexPage.includes(marker) && !cameraBridgePage.includes(marker)) {
    throw new Error(`OpenHarmony camera bridge is missing marker: ${marker}`);
  }
}
for (const marker of ["getCameraDiagnostics", "pickPhoto", "readPickedPhoto", "usbManager.getDevices", "PhotoViewPicker", "Base64Helper", "recommendedSource"]) {
  if (!cameraBridgePage.includes(marker)) {
    throw new Error(`OpenHarmony OhCameraBridge is missing marker: ${marker}`);
  }
}
for (const marker of ["RiscVVisionCamera", "helper-frame", "browser-video", "127.0.0.1:8555", "frame.jpg", "frame.rgba", "getCameraCapabilities"]) {
  if (!cameraSource.includes(marker)) {
    throw new Error(`app/src/camera-source.js is missing marker: ${marker}`);
  }
}
if (!appIndex.includes("./src/vision-selftest.js")) {
  throw new Error("app/index.html must load ./src/vision-selftest.js for the board acceptance self test.");
}
if (!indexPage.includes("runAcceptanceSelfTestIfRequested") || !indexPage.includes("riscvSelfTest")) {
  throw new Error("Index.ets must wire the board acceptance self test (riscvSelfTest).");
}
if (!appIndex.includes("./src/camera-source.js")) {
  throw new Error("app/index.html must load ./src/camera-source.js before the vision controller.");
}
const visionController = await readFile(join(appRoot, "src", "vision-controller.js"), "utf8");
if (!visionController.includes("resetAnalysisResult") || !visionController.includes("[vision-canvas]")) {
  throw new Error("vision-controller must keep the capture ordering fix (resetAnalysisResult) and canvas diagnostics.");
}const appScript = await readFile(join(appRoot, "src", "app.js"), "utf8");
if (!/OpenHarmony\|ArkWeb/i.test(appScript)) {
  throw new Error("app.js must detect the OpenHarmony runtime via UA (ArkWeb proxy injection is late).");
}
const switchGuard = await readFile(join(appRoot, "src", "camera-source.js"), "utf8");
if (!switchGuard.includes("helperFrameReadyTimeout")) {
  throw new Error("camera-source.js must wait for the first frame after switching cameras.");
}
const learningGuard = await readFile(join(appRoot, "src", "vision.js"), "utf8");
if (!learningGuard.includes("learnPrintedTemplate") || !learningGuard.includes("userTemplateSummary")) {
  throw new Error("vision.js must support learning printed-label templates from user corrections.");
}
const learningUi = await readFile(join(appRoot, "index.html"), "utf8");
if (!learningUi.includes("visionClearLearnedBtn")) {
  throw new Error("index.html must expose the clear-learned-templates control.");
}
const instructionGuard = await readFile(join(appRoot, "src", "vision.js"), "utf8");
if (!instructionGuard.includes("instructionCategoryBank") || !instructionGuard.includes("opcodeCandidatesForStructure")) {
  throw new Error("vision.js must keep category-restricted instruction matching and structure-based opcode candidates.");
}
const provisionalGuard = await readFile(join(appRoot, "src", "vision.js"), "utf8");
if (!provisionalGuard.includes("provisional")) {
  throw new Error("vision.js must support provisional auto-fill for trusted candidates.");
}
const suggestionGuard = await readFile(join(appRoot, "src", "vision.js"), "utf8");
if (!suggestionGuard.includes("fieldOperands") || !suggestionGuard.includes("retryStickerWithEnhancedCrops")) {
  throw new Error("vision.js must keep per-block suggestions and enhanced sticker retry.");
}
const labelsGuard = await readFile(join(appRoot, "src", "printed-labels.js"), "utf8");
if (!labelsGuard.includes("candidates:")) {
  throw new Error("printed-labels.js must expose top candidates for unresolved stickers.");
}
const enhanceGuard = await readFile(join(appRoot, "src", "vision-controller.js"), "utf8");
if (!enhanceGuard.includes("analyzeWithEnhancement") || !enhanceGuard.includes("estimateBlockCoverage")) {
  throw new Error("vision-controller.js must keep blur enhancement and block-coverage guidance.");
}
const visionGuard = await readFile(join(appRoot, "src", "vision.js"), "utf8");
if (!visionGuard.includes("function sharpenCanvas")) {
  throw new Error("vision.js must expose sharpenCanvas for blur enhancement.");
}
const burstGuard = await readFile(join(appRoot, "src", "vision-controller.js"), "utf8");
if (!burstGuard.includes("captureBestFrame") || !burstGuard.includes("visionSharpnessBadge")) {
  throw new Error("vision-controller.js must keep burst capture and the live sharpness badge.");
}
const controllerGuard = await readFile(join(appRoot, "src", "vision-controller.js"), "utf8");
if (!controllerGuard.includes("previousCameraId")) {
  throw new Error("vision-controller.js must restore the previous camera when a switch fails.");
}
const cameraSourceText = await readFile(join(appRoot, "src", "camera-source.js"), "utf8");
if (!cameraSourceText.includes("fetchHelperDevices") || !cameraSourceText.includes("configureHelper")) {
  throw new Error("camera-source.js must support board camera/resolution selection (/devices + /configure).");
}
const appIndexText = await readFile(join(appRoot, "index.html"), "utf8");
if (!appIndexText.includes("visionCameraResolution")) {
  throw new Error("index.html must expose the camera resolution selector.");
}
const helperSourceText = await readFile(join(portRoot, "native", "ohcamera", "ohcamera.c"), "utf8");
if (!helperSourceText.includes('"/devices"') || !helperSourceText.includes('"/configure"')) {
  throw new Error("ohcamera.c must expose /devices and /configure runtime switching endpoints.");
}
const visionSource = await readFile(join(appRoot, "src", "vision.js"), "utf8");
if (!visionSource.includes("analyzeCroppedRegion") || !visionSource.includes("coloredRegionBoundingBox")) {
  throw new Error("vision.js must keep the far-shot auto-crop fallback (analyzeCroppedRegion).");
}
const selftestSource = await readFile(join(appRoot, "src", "vision-selftest.js"), "utf8");
if (!selftestSource.includes("runFarShotSelfTest")) {
  throw new Error("vision-selftest.js must include the far-shot regression case.");
}
const ohHelperSource = await readFile(join(portRoot, "native", "ohcamera", "ohcamera.c"), "utf8");
if (!ohHelperSource.includes("frame_stall_timeout") || !ohHelperSource.includes("V4L2_CID_FOCUS_AUTO")) {
  throw new Error("ohcamera.c must keep the camera watchdog + autofocus handling.");
}
const autostartScript = await readFile(join(portRoot, "scripts", "install-board-autostart.ps1"), "utf8");
if (!autostartScript.includes("ohcamera-init.cfg")) {
  throw new Error("install-board-autostart.ps1 must install the init service config.");
}
const initTemplate = await readFile(join(portRoot, "scripts", "templates", "ohcamera-init.cfg"), "utf8");
if (!initTemplate.includes("ohcamera_helper") || !initTemplate.includes("prepare_for_ohcamera")) {
  throw new Error("ohcamera-init.cfg template must define the ohcamera_helper service/job.");
}
const boardUpScript = await readFile(join(portRoot, "scripts", "board-up.ps1"), "utf8");
if (!boardUpScript.includes("ohcamera-deploy.ps1")) {
  throw new Error("board-up.ps1 must bootstrap the camera helper.");
}
const ohBridge = await readFile(join(appRoot, "openharmony-bridge.js"), "utf8");
if (!ohBridge.includes("ArkWeb") || ohBridge.includes("const bridge = window.OpenHarmonyBridge;")) {
  throw new Error("openharmony-bridge.js must resolve the ArkWeb proxy lazily with UA fallback.");
}
const ohCss = await readFile(join(appRoot, "openharmony-port.css"), "utf8");
if (!/\.block-chip[\s\S]{0,400}touch-action: none/.test(ohCss)) {
  throw new Error("openharmony-port.css must set touch-action: none for draggable block chips.");
}
const indexPageSource = await readFile(join(portRoot, "entry", "src", "main", "ets", "pages", "Index.ets"), "utf8");
if (!indexPageSource.includes("enableNativeEmbedMode(false)") || !indexPageSource.includes("onRenderExited")) {
  throw new Error("Index.ets must disable native embed mode and recover from render crashes.");
}
const entryAbilitySource = await readFile(join(portRoot, "entry", "src", "main", "ets", "entryability", "EntryAbility.ets"), "utf8");
if (!entryAbilitySource.includes("setWindowKeepScreenOn")) {
  throw new Error("EntryAbility must keep the screen on during teaching demos.");
}
if (appIndex.indexOf("camera-source.js") > appIndex.indexOf("vision-controller.js")) {
  throw new Error("camera-source.js must be loaded before vision-controller.js.");
}
if (!openHarmonyCss.includes(".vision-dialog") || !openHarmonyCss.includes(".vision-media-stage")) {
  throw new Error("OpenHarmony CSS should adapt the vision dialog for the 1080p touch screen.");
}

console.log(`OpenHarmony rawfile smoke test passed. Checked ${requiredFiles.length + projectFiles.length} files (visual module + USB camera bridge included).`);
