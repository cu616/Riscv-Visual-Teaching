// 摄像头帧源抽象层（app/src/camera-source.js）的自动化检查。
//
// 覆盖：
// - 浏览器 getUserMedia 帧源（设备枚举 / 取景 / 拍照 / 关闭）
// - OpenHarmony 明暗两种桥：能力探测 + 配置 + 相册选图
// - 板端 ohcamera 伴随服务帧源（真实 HTTP + 真实 JPEG 尺寸，本机可测）
// - 诊断信息与错误信息
//
// 板端伴随服务集成测试需要先构建本机测试二进制：
//   powershell -File openharmony-port/native/ohcamera/build-ohcamera.ps1 -WindowsOnly
// 找不到二进制时自动跳过该部分，不影响单元检查。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const sourcePath = join(here, "src", "camera-source.js");
const sourceCode = await readFile(sourcePath, "utf8");

const arg = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : "";
};

// Objects created inside the vm context have their own prototypes, so
// normalise them before strict deep comparisons.
const plain = (value) => JSON.parse(JSON.stringify(value));

/* ------------------------------------------------------------------ */
/* 测试环境                                                            */
/* ------------------------------------------------------------------ */

function createCanvasStub() {
  const canvas = {
    width: 2,
    height: 2,
    draws: [],
    putImageData: 0,
    getContext() {
      return {
        drawImage: (...args) => {
          canvas.draws.push(args);
        },
        putImageData: (data) => {
          canvas.putImageData += 1;
          canvas.lastImageData = data;
        }
      };
    }
  };
  return canvas;
}

function createEnvironment(overrides = {}) {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    URL,
    Promise,
    Math,
    Date,
    JSON,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Uint8ClampedArray,
    Error,
    fetch: overrides.fetch || (async () => {
      throw new Error("fetch unavailable in this test environment");
    })
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = {
    createElement(tag) {
      if (tag !== "canvas") throw new Error(`unexpected element: ${tag}`);
      return createCanvasStub();
    },
    defaultView: sandbox
  };
  sandbox.navigator = overrides.navigator || { userAgent: "test-agent" };
  sandbox.location = overrides.location || { protocol: "http:", hostname: "127.0.0.1", pathname: "/app/index.html" };
  sandbox.isSecureContext = overrides.isSecureContext !== false;
  if (overrides.createImageBitmap) sandbox.createImageBitmap = overrides.createImageBitmap;
  if (overrides.OpenHarmonyBridge) sandbox.OpenHarmonyBridge = overrides.OpenHarmonyBridge;
  if (overrides.OpenHarmonyCamera) sandbox.OpenHarmonyCamera = overrides.OpenHarmonyCamera;
  vm.createContext(sandbox);
  vm.runInContext(sourceCode, sandbox, { filename: "camera-source.js" });
  return sandbox;
}

function parseJpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = (buffer[offset + 2] << 8) | buffer[offset + 3];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (buffer[offset + 5] << 8) | buffer[offset + 6], width: (buffer[offset + 7] << 8) | buffer[offset + 8] };
    }
    offset += 2 + length;
  }
  return null;
}

function makeBitmapFactory() {
  return async (blob) => {
    const bytes = Buffer.from(await blob.arrayBuffer());
    const size = parseJpegSize(bytes);
    if (!size) throw new Error("test createImageBitmap: not a jpeg");
    return { width: size.width, height: size.height, bytes: bytes.length, close() {} };
  };
}

function findHelperBinary() {
  const explicit = arg("--helper-path");
  if (explicit) return existsSync(explicit) ? explicit : "";
  const candidates = [
    join(repoRoot, "openharmony-port", "native", "ohcamera", "build", "ohcamera-test.exe"),
    join(repoRoot, "openharmony-port", "native", "ohcamera", "build", "ohcamera-local"),
    join(repoRoot, "openharmony-port", "native", "ohcamera", "build", "ohcamera")
  ];
  return candidates.find((candidate) => existsSync(candidate)) || "";
}

async function waitForHelper(port, attempts = 60) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { cache: "no-store" });
      if (response.ok) return true;
    } catch {
      // still starting
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 1. 浏览器 getUserMedia 帧源                                          */
/* ------------------------------------------------------------------ */

async function testBrowserCameraSource() {
  const stopped = [];
  const stream = {
    getTracks: () => [{ stop: () => stopped.push("video") }],
    getVideoTracks: () => [{
      getSettings: () => ({ width: 1280, height: 720 })
    }]
  };
  const video = {
    videoWidth: 1280,
    videoHeight: 720,
    srcObject: null,
    hidden: true,
    readyState: 4,
    play: async () => {},
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const navigator = {
    userAgent: "test-browser",
    mediaDevices: {
      enumerateDevices: async () => [
        { kind: "videoinput", deviceId: "cam-1", label: "USB Camera" },
        { kind: "audioinput", deviceId: "mic", label: "Microphone" }
      ],
      getUserMedia: async (constraints) => {
        assert.equal(constraints.video.deviceId.exact, "cam-1");
        return stream;
      }
    }
  };
  const environment = createEnvironment({ navigator });
  const camera = environment.RiscVVisionCamera;
  assert.equal(camera.isOpenHarmony(), false);
  assert.equal(camera.supportsGetUserMedia(), true);

  const devices = await camera.listDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].provider, "browser");
  assert.equal(devices[0].label, "USB Camera");
  assert.equal(camera.findDevice(devices[0].id).deviceId, "cam-1");

  const opened = await camera.startPreview(devices[0].id, { video });
  assert.equal(opened.mode, "browser-video");
  assert.equal(video.srcObject, stream);
  assert.equal(video.hidden, false);
  assert.deepEqual(plain(camera.getPreviewSize()), { width: 1280, height: 720 });

  const target = createCanvasStub();
  const captured = await camera.captureInto(target);
  assert.equal(captured.width, 1280);
  assert.equal(captured.height, 720);
  assert.equal(target.width, 1280);
  assert.equal(target.height, 720);
  assert.equal(target.draws.length, 1);

  camera.stopPreview();
  assert.equal(stopped.length, 1, "stopPreview must stop the media track");
  assert.equal(video.srcObject, null);

  // 没有可用设备时的错误信息必须可读。
  const emptyEnvironment = createEnvironment({
    navigator: { userAgent: "test", mediaDevices: { enumerateDevices: async () => [], getUserMedia: async () => { throw new Error("nope"); } } }
  });
  const emptyDevices = await emptyEnvironment.RiscVVisionCamera.listDevices({ probeHelpers: false });
  assert.equal(emptyDevices.length, 0);
  assert.match(emptyEnvironment.RiscVVisionCamera.getStatus().lastError, /没有发现可用摄像头/);
  await assert.rejects(() => emptyEnvironment.RiscVVisionCamera.startPreview("missing", {}), /请先选择摄像头/);
  console.log("[1/5] browser getUserMedia frame source passed");
}

/* ------------------------------------------------------------------ */
/* 2. OpenHarmony 桥：能力探测 / 配置 / 相册选图                          */
/* ------------------------------------------------------------------ */

async function testOpenHarmonyBridge() {
  const capabilities = {
    ok: true,
    cameraCount: 1,
    cameras: [{ id: "0", type: 0, position: 1, connection: 1 }],
    usbDeviceCount: 2,
    usbDevices: [{ name: "USB Camera", vendorId: 1234, productId: 5678 }],
    cameraPermission: "granted",
    recommendedSource: "arkweb-getUserMedia-usb",
    helperUrls: ["http://127.0.0.1:8555"],
    analysisMaxWidth: 800,
    analysisMaxHeight: 600,
    defaultOcr: false
  };
  let pickState = "idle";
  const proxy = {
    getCameraCapabilities: () => JSON.stringify(capabilities),
    getCameraDiagnostics: () => JSON.stringify({ ok: true, lines: ["camera devices: 1"] }),
    pickPhoto: () => {
      pickState = "selecting";
      setTimeout(() => {
        pickState = "ready";
      }, 30);
      return JSON.stringify({ ok: true });
    },
    readPickedPhoto: () => {
      if (pickState === "selecting") return JSON.stringify({ state: "selecting" });
      if (pickState === "ready") {
        pickState = "idle";
        return JSON.stringify({ state: "ready", name: "1.jpg", dataUrl: "data:image/jpeg;base64,AAAA" });
      }
      return JSON.stringify({ state: "idle" });
    }
  };
  const environment = createEnvironment({
    OpenHarmonyBridge: { getRuntimeInfo: () => JSON.stringify({ platform: "OpenHarmony" }) },
    OpenHarmonyCamera: proxy
  });
  const camera = environment.RiscVVisionCamera;
  assert.equal(camera.isOpenHarmony(), true);
  assert.equal(camera.canPickPhoto(), true);

  const config = camera.configure();
  // OH 端 configure() 只给静态默认值，桥能力改为打开对话框时懒加载。
  assert.equal(config.analysisMaxWidth, 880);
  assert.equal(config.defaultOcr, true);
  const capabilitiesLoaded = camera.refreshBoardCapabilities();
  assert.equal(capabilitiesLoaded.analysisMaxWidth, 800);
  const applied = camera.getConfig();
  assert.equal(applied.analysisMaxWidth, 800);
  assert.equal(applied.analysisMaxHeight, 600);
  assert.equal(applied.defaultOcr, false);
  assert.deepEqual(plain(applied.helperUrls), ["http://127.0.0.1:8555"]);
  assert.equal(applied.networkOcr, false, "OH defaults to offline OCR (no CDN wait)");
  assert.equal(camera.getConfig().analysisMaxWidth, 800);

  const picked = await camera.pickPhoto();
  assert.equal(picked.name, "1.jpg");
  assert.match(picked.dataUrl, /^data:image\/jpeg;base64,/);

  const diagnostics = await camera.diagnostics({ testUserMedia: false });
  const text = diagnostics.lines.join("\n");
  assert.match(text, /OpenHarmony ArkWeb/);
  assert.match(text, /CameraManager 相机数量: 1/);
  assert.match(text, /USB 设备数量: 2/);
  assert.match(text, /ohos\.permission\.CAMERA: granted/);
  assert.match(text, /OpenHarmony 摄像头桥: 可用/);
  assert.equal(diagnostics.data.ohCapabilities.helperUrls[0], "http://127.0.0.1:8555");
  assert.equal(diagnostics.devices.length, 0, "no HTTP helper running: no frame source listed");
  console.log("[2/5] OpenHarmony camera bridge passed");
}

/* ------------------------------------------------------------------ */
/* 3. 板端 ohcamera 伴随服务帧源（真实 HTTP + 真实 JPEG）                */
/* ------------------------------------------------------------------ */

async function testHelperCameraSource(helperPath) {
  const port = 18556;
  const picture = join(repoRoot, "pictures", "1.jpg");
  assert.ok(existsSync(picture), "pictures/1.jpg must exist for the helper test");
  const child = spawn(helperPath, ["--fake-jpeg", picture, "--port", String(port), "--exit-after", "500"], { stdio: "ignore" });
  try {
    assert.equal(await waitForHelper(port), true, "helper service should answer /health");
    const environment = createEnvironment({
      createImageBitmap: makeBitmapFactory(),
      fetch: (url, options) => fetch(url, options)
    });
    const camera = environment.RiscVVisionCamera;
    camera.configure({ helperUrls: [`http://127.0.0.1:${port}`], probeHelperOnDesktop: true });
    const devices = await camera.listDevices();
    const helperDevice = devices.find((device) => device.provider === "helper");
    assert.ok(helperDevice, "helper device should be listed");
    assert.match(helperDevice.label, /USB 摄像头（板端服务/);
    const previewCanvas = createCanvasStub();
    const opened = await camera.startPreview(helperDevice.id, { canvas: previewCanvas });
    assert.equal(opened.mode, "helper-frame");
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && previewCanvas.draws.length === 0) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
    assert.ok(previewCanvas.draws.length > 0, "preview canvas should receive frames");
    const size = plain(camera.getPreviewSize());
    assert.ok(size.width > 0, "helper preview frame size should be detected");
    const target = createCanvasStub();
    const captured = await camera.captureInto(target);
    assert.equal(captured.provider, "helper");
    assert.equal(captured.width, size.width);
    assert.equal(captured.height, size.height);
    assert.equal(target.width, size.width);
    assert.equal(target.height, size.height);
    assert.equal(target.draws.length, 1);
    camera.stopPreview();
    assert.equal(camera.getStatus().activeKind, null);

    const diagnostics = await camera.diagnostics({ testUserMedia: false });
    const text = diagnostics.lines.join("\n");
    assert.match(text, /板端伴随服务探测/);
    assert.match(text, /127\.0\.0\.1:\d+ · MJPG/);
    console.log(`[3/5] board helper frame source passed (${size.width}x${size.height})`);
  } finally {
    child.kill();
  }
}

/* ------------------------------------------------------------------ */
/* 4. 诊断信息在纯浏览器环境仍然完整                                     */
/* ------------------------------------------------------------------ */

async function testBrowserDiagnostics() {
  const navigator = {
    userAgent: "Mozilla/5.0 Chrome/120",
    mediaDevices: {
      enumerateDevices: async () => [{ kind: "videoinput", deviceId: "cam", label: "Integrated Camera" }],
      getUserMedia: async () => ({ getTracks: () => [{ stop() {} }], getVideoTracks: () => [{ getSettings: () => ({ width: 640, height: 480 }) }] })
    }
  };
  const environment = createEnvironment({ navigator });
  const report = await environment.RiscVVisionCamera.diagnostics({ testUserMedia: true });
  const text = report.lines.join("\n");
  assert.match(text, /运行环境: 浏览器/);
  assert.match(text, /getUserMedia: 可用/);
  assert.match(text, /getUserMedia 实测/);
  assert.match(text, /结果: 成功（640x480）/);
  assert.match(text, /可用帧源: 1 个/);
  assert.equal(report.data.userMediaTest.ok, true);
  console.log("[4/5] browser diagnostics passed");
}

/* ------------------------------------------------------------------ */
/* 5. 失败路径与请求取消                                                */
/* ------------------------------------------------------------------ */

async function testFailurePaths() {
  const environment = createEnvironment({
    createImageBitmap: makeBitmapFactory(),
    fetch: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8555");
    }
  });
  const camera = environment.RiscVVisionCamera;
  camera.configure({ helperUrls: ["http://127.0.0.1:8555"] });
  const devices = await camera.listDevices();
  assert.equal(devices.length, 0, "unreachable helper must not be listed");
  await assert.rejects(
    () => camera.startPreview({ id: "helper:http://127.0.0.1:8555", provider: "helper", baseUrl: "http://127.0.0.1:8555" }, {}),
    /没有响应|无法/
  );
  const diagnostics = await camera.diagnostics({ testUserMedia: false });
  assert.match(diagnostics.lines.join("\n"), /未发现本地摄像头服务/);
  console.log("[5/5] failure paths passed");
}

const helperPath = findHelperBinary();
await testBrowserCameraSource();
await testOpenHarmonyBridge();
if (helperPath) {
  await testHelperCameraSource(helperPath);
} else {
  console.log("[3/5] skipped board helper test: build openharmony-port/native/ohcamera/build/ohcamera-test.exe first");
}
await testBrowserDiagnostics();
await testFailurePaths();
console.log(`Camera source tests passed${helperPath ? "" : " (helper integration skipped)"}.`);
