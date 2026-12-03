/*
 * RISC-V 可视化教学 · 摄像头取帧抽象层（FrameSource）
 *
 * 视觉识别（vision.js）只依赖"一张照片"，本模块负责把不同环境下的
 * 摄像头画面统一成可以拍照的 FrameSource：
 *
 *   1. browser-video   浏览器/ArkWeb 的 getUserMedia，video 元素直接显示预览
 *   2. helper-frame    板端 USB 摄像头伴随服务（V4L2 -> 本地 HTTP 快照），
 *                      页面轮询 http://127.0.0.1:8555/frame.jpg 取帧
 *   3. 上传照片         浏览器 file input / OpenHarmony 系统相册（照片选择器桥）
 *
 * 设计目标：
 * - PC 浏览器与 OpenHarmony ArkWeb 共用同一套页面代码；
 * - 板端 USB 摄像头即使不被 OpenHarmony 相机框架枚举，也能通过本地
 *   HTTP 伴随服务接入（见 openharmony-port/native/ohcamera）；
 * - 所有失败都给出可读的中文原因，并可通过"摄像头诊断"导出完整环境信息。
 *
 * 该文件不依赖任何第三方库，加载后暴露 window.RiscVVisionCamera。
 */
(function () {
  "use strict";

  const DEFAULT_HELPER_URLS = ["http://127.0.0.1:8555", "http://localhost:8555"];
  const HELPER_PROBE_TIMEOUT = 700;
  const HELPER_FRAME_TIMEOUT = 2500;
  // 板端 CPU 解码 1280x720 JPEG 较贵，预览取帧间隔放宽到 220ms（约 4.5fps），
  // 降低打开摄像头时的整机卡顿；识别仍使用最后一帧全分辨率画面。
  const HELPER_POLL_INTERVAL = 320;
  const PICK_PHOTO_POLL_INTERVAL = 200;
  const PICK_PHOTO_TIMEOUT = 120000;

  const state = {
    config: {
      helperUrls: DEFAULT_HELPER_URLS.slice(),
      helperFrameTimeout: HELPER_FRAME_TIMEOUT,
      helperPollInterval: HELPER_POLL_INTERVAL,
      helperFrameReadyTimeout: 8000,
      probeHelperOnDesktop: true,
      analysisMaxWidth: 960,
      analysisMaxHeight: 760,
      defaultOcr: true,
      networkOcr: true,
      // ArkWeb 会按 canvas 的 width/height 属性渲染，CSS 高度约束不可靠，
      // 预览画布因此主动缩到 560px 以内，避免把对话框下方按钮挤出可视区。
      previewMaxWidth: 520
    },
    devices: [],
    helpers: [],
    active: null,
    frameCanvas: null,
    lastCapture: null,
    lastError: "",
    lastHelperError: ""
  };

  function pageGlobal() {
    if (typeof window !== "undefined") return window;
    if (typeof globalThis !== "undefined") return globalThis;
    return {};
  }

  function now() {
    return Date.now();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function safeParse(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw === "object") return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return { ok: false, reason: String(raw) };
    }
  }

  function createCanvas(width, height) {
    const documentRef = pageGlobal().document;
    if (!documentRef || typeof documentRef.createElement !== "function") {
      throw new Error("当前环境无法创建画布。");
    }
    const canvas = documentRef.createElement("canvas");
    canvas.width = Math.max(1, Math.round(Number(width) || 1));
    canvas.height = Math.max(1, Math.round(Number(height) || 1));
    return canvas;
  }

  function isOpenHarmony() {
    const g = pageGlobal();
    if (g.OpenHarmonyBridge || g.OpenHarmonyCamera || g.RiscVOpenHarmony?.available) return true;
    // ArkWeb 的 JS 代理可能晚于页面脚本注入，用 UA 兜底。
    const userAgent = String(g.navigator?.userAgent || "");
    return /OpenHarmony|ArkWeb/i.test(userAgent);
  }

  function getOhCameraProxy() {
    const g = pageGlobal();
    if (g.RiscVOpenHarmony?.camera?.available) return g.RiscVOpenHarmony.camera;
    if (g.OpenHarmonyCamera) return g.OpenHarmonyCamera;
    return null;
  }

  function callOhCamera(name, ...args) {
    const proxy = getOhCameraProxy();
    const method = proxy?.[name];
    if (typeof method !== "function") return null;
    try {
      return safeParse(method.apply(proxy, args.map((value) => (typeof value === "string" ? value : JSON.stringify(value)))));
    } catch (error) {
      return { ok: false, reason: String(error) };
    }
  }

  function mediaDevices() {
    return pageGlobal().navigator?.mediaDevices || null;
  }

  function supportsGetUserMedia() {
    return Boolean(mediaDevices()?.getUserMedia);
  }

  function secureContextFlag() {
    const value = pageGlobal().isSecureContext;
    return value === undefined ? null : Boolean(value);
  }

  function currentLocationHint() {
    const location = pageGlobal().location;
    if (!location) return "unknown";
    return `${location.protocol}//${location.host || ""}${location.pathname || ""}`;
  }

  /* ------------------------------------------------------------------ */
  /* 浏览器 / ArkWeb getUserMedia 摄像头                                  */
  /* ------------------------------------------------------------------ */

  async function listBrowserDevices({ requestPermission = false } = {}) {
    if (!mediaDevices()?.enumerateDevices) return [];
    let devices = [];
    try {
      devices = await mediaDevices().enumerateDevices();
    } catch (error) {
      state.lastError = `无法读取摄像头列表：${error?.message || error}`;
      return [];
    }
    const inputs = devices.filter((device) => device.kind === "videoinput");
    if (requestPermission && !inputs.some((device) => device.label)) {
      // label 为空通常说明还没有拿到摄像头权限，先申请一次最小权限，
      // 这样列表里能显示真实设备名（失败时静默保留设备 id）。
      try {
        const stream = await mediaDevices().getUserMedia({ video: true, audio: false });
        stream.getTracks().forEach((track) => track.stop());
        devices = await mediaDevices().enumerateDevices();
      } catch {
        // 用户拒绝或没有可用设备：保留当前列表。
      }
    }
    const refreshed = devices.filter((device) => device.kind === "videoinput");
    return refreshed.map((device, index) => ({
      id: `browser:${device.deviceId || index}`,
      provider: "browser",
      label: device.label || `摄像头 ${index + 1}`,
      detail: "浏览器 getUserMedia",
      deviceId: device.deviceId || ""
    }));
  }

  async function startBrowserCamera(device, options = {}) {
    if (!supportsGetUserMedia()) {
      throw Object.assign(new Error("当前环境不支持调用摄像头（getUserMedia 不可用）。"), { name: "NotSupportedError" });
    }
    const video = options.video;
    if (!video) throw new Error("缺少视频预览元素。");
    const width = Number(options.width) || 1920;
    const height = Number(options.height) || 1080;
    const deviceId = device?.deviceId;
    const constraints = {
      audio: false,
      video: deviceId
        ? { deviceId: { exact: deviceId }, width: { ideal: width }, height: { ideal: height } }
        : { facingMode: { ideal: "environment" }, width: { ideal: width }, height: { ideal: height } }
    };
    const stream = await mediaDevices().getUserMedia(constraints);
    try {
      video.srcObject = stream;
      video.hidden = false;
      if (typeof video.play === "function") await video.play();
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
    const track = typeof stream.getVideoTracks === "function" ? stream.getVideoTracks()[0] : null;
    const settings = typeof track?.getSettings === "function" ? track.getSettings() : {};
    state.active = {
      kind: "browser",
      device,
      stream,
      video,
      width: Number(settings.width) || Number(video.videoWidth) || width,
      height: Number(settings.height) || Number(video.videoHeight) || height
    };
    return {
      mode: "browser-video",
      width: state.active.width,
      height: state.active.height,
      hint: "摄像头已连接。请让所有标签正对镜头，再点击“拍照”。"
    };
  }

  function waitForVideoFrame(video, timeout = 4000) {
    if (!video) return Promise.resolve(false);
    if (video.videoWidth && video.readyState >= 2) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.removeEventListener?.("loadeddata", onready);
        resolve(value);
      };
      const onready = () => finish(Boolean(video.videoWidth));
      const timer = setTimeout(() => finish(Boolean(video.videoWidth)), timeout);
      video.addEventListener?.("loadeddata", onready);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 板端 USB 摄像头伴随服务（V4L2 -> 本地 HTTP 快照）                     */
  /* ------------------------------------------------------------------ */

  function helperCandidates() {
    const urls = state.config.helperUrls || [];
    const seen = new Set();
    return urls
      .map((url) => String(url || "").replace(/\/+$/, ""))
      .filter((url) => {
        if (!url || seen.has(url)) return false;
        seen.add(url);
        return true;
      });
  }

  async function fetchWithTimeout(url, options = {}, timeout) {
    const fetchImpl = pageGlobal().fetch;
    if (typeof fetchImpl !== "function") throw Object.assign(new Error("当前环境没有 fetch。"), { name: "NotSupportedError" });
    const AbortCtor = pageGlobal().AbortController;
    const controller = typeof AbortCtor === "function" ? new AbortCtor() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
    try {
      return await fetchImpl.call(pageGlobal(), url, {
        cache: "no-store",
        signal: controller?.signal,
        ...options
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function probeHelper(baseUrl) {
    try {
      const response = await fetchWithTimeout(`${baseUrl}/info`, {}, HELPER_PROBE_TIMEOUT);
      if (!response || !response.ok) {
        state.lastHelperError = `${baseUrl} 响应 HTTP ${response?.status || 0}`;
        return null;
      }
      const info = safeParse(await response.text());
      if (!info || info.ok === false) {
        state.lastHelperError = `${baseUrl} /info 内容无效`;
        return null;
      }
      const devices = await fetchHelperDevices(baseUrl);
      if (isOpenHarmony()) {
        console.log(`[camera-source] helper ${baseUrl} devices=${devices.length}`);
      }
      state.lastHelperError = "";
      return {
        baseUrl,
        info,
        devices,
        width: Number(info.width) || 0,
        height: Number(info.height) || 0,
        device: String(info.device || ""),
        driver: String(info.driver || ""),
        card: String(info.card || info.driver || ""),
        format: String(info.format || "").toUpperCase(),
        version: String(info.version || ""),
        fps: Number(info.fps) || 0
      };
    } catch (error) {
      state.lastHelperError = `${baseUrl} 连接失败: ${error?.message || error}`;
      return null;
    }
  }

  async function fetchHelperDevices(baseUrl) {
    try {
      const response = await fetchWithTimeout(`${baseUrl}/devices`, {}, HELPER_PROBE_TIMEOUT);
      if (!response || !response.ok) return [];
      const payload = safeParse(await response.text());
      if (!payload || payload.ok === false || !Array.isArray(payload.devices)) return [];
      return payload.devices
        .filter((item) => item && item.path)
        .map((item) => ({
          path: String(item.path),
          card: String(item.card || item.driver || ""),
          driver: String(item.driver || "")
        }));
    } catch {
      return [];
    }
  }

  /* 运行时切换板端摄像头 / 分辨率（helper 1.2+ 提供 /configure）。 */
  async function configureHelper(baseUrl, settings = {}) {
    const params = [];
    if (settings.device) params.push(`device=${encodeURIComponent(settings.device)}`);
    if (settings.width) params.push(`width=${Number(settings.width) || 0}`);
    if (settings.height) params.push(`height=${Number(settings.height) || 0}`);
    if (settings.format) params.push(`format=${encodeURIComponent(settings.format)}`);
    const url = `${baseUrl}/configure${params.length ? `?${params.join("&")}` : ""}`;
    const response = await fetchWithTimeout(url, {}, 12000);
    if (!response || !response.ok) throw new Error(`板端摄像头切换失败（HTTP ${response?.status || 0}）`);
    const payload = safeParse(await response.text());
    if (!payload) throw new Error("板端摄像头切换返回内容无效");
    if (payload.ok === false) {
      throw new Error(payload.reason || "板端摄像头切换失败，已回退自动设置");
    }
    state.lastHelperError = "";
    return payload;
  }

  async function probeHelpers() {
    const helpers = await Promise.all(helperCandidates().map((url) => probeHelper(url)));
    const found = [];
    const seen = new Set();
    for (const helper of helpers.filter(Boolean)) {
      // 127.0.0.1 与 localhost 会命中同一个服务，按设备信息去重。
      const signature = `${helper.device}|${helper.width}x${helper.height}|${helper.format}|${helper.version}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      found.push(helper);
    }
    state.helpers = found;
    return found;
  }

  function shouldProbeHelpers() {
    if (isOpenHarmony()) return true;
    if (!state.config.probeHelperOnDesktop) return false;
    const location = pageGlobal().location;
    const protocol = location?.protocol || "";
    const hostname = location?.hostname || "";
    if (protocol === "file:") return false;
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "";
  }

  function helperDevices(found) {
    const devices = [];
    for (const helper of found) {
      const currentPath = String(helper.device || "");
      const deviceList = Array.isArray(helper.devices) && helper.devices.length ? helper.devices : null;
      if (!deviceList) {
        // helper 版本较旧（无 /devices）或 fake 源：保留单一入口。
        devices.push({
          id: `helper:${helper.baseUrl}`,
          provider: "helper",
          label: `USB 摄像头（板端服务${currentPath ? ` · ${currentPath}` : ""}${helper.width ? ` · 当前 ${helper.width}×${helper.height}` : ""}）`,
          detail: `${helper.card || helper.driver || ""} ${helper.format || "MJPEG"} ${helper.width}x${helper.height} · ${helper.baseUrl}`.trim(),
          baseUrl: helper.baseUrl,
          helperDevicePath: "auto",
          info: helper.info
        });
        continue;
      }
      for (const candidate of deviceList) {
        const isActive = candidate.path === currentPath;
        devices.push({
          id: `helper:${helper.baseUrl}|${candidate.path}`,
          provider: "helper",
          label: `USB 摄像头（${candidate.card || "板端摄像头"} · ${candidate.path}${isActive && helper.width ? ` · 当前 ${helper.width}×${helper.height}` : ""}）`,
          detail: `${candidate.driver || "uvcvideo"} · ${helper.baseUrl}`,
          baseUrl: helper.baseUrl,
          helperDevicePath: candidate.path,
          info: isActive ? helper.info : null
        });
      }
    }
    return devices;
  }

  async function drawBitmapToCanvas(bitmap, canvas) {
    canvas.width = Number(bitmap.width) || canvas.width || 1;
    canvas.height = Number(bitmap.height) || canvas.height || 1;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法获取画布上下文。");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const documentRef = pageGlobal().document;
      const image = new documentRef.defaultView.Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("图片解码失败。"));
      image.src = src;
    });
  }

  async function decodeFrameBlob(blob, canvas) {
    const g = pageGlobal();
    if (typeof g.createImageBitmap === "function") {
      const bitmap = await g.createImageBitmap(blob);
      try {
        await drawBitmapToCanvas(bitmap, canvas);
        return { width: canvas.width, height: canvas.height };
      } finally {
        if (typeof bitmap.close === "function") bitmap.close();
      }
    }
    const objectUrl = typeof g.URL?.createObjectURL === "function" ? g.URL.createObjectURL(blob) : "";
    try {
      const image = await loadImageElement(objectUrl);
      canvas.width = image.naturalWidth || image.width || 1;
      canvas.height = image.naturalHeight || image.height || 1;
      canvas.getContext("2d").drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height };
    } finally {
      if (objectUrl && typeof g.URL?.revokeObjectURL === "function") g.URL.revokeObjectURL(objectUrl);
    }
  }

  function frameBufferCanvas() {
    if (!state.frameCanvas) state.frameCanvas = createCanvas(2, 2);
    return state.frameCanvas;
  }

  async function startHelperCamera(device, options = {}) {
    const baseUrl = device?.baseUrl;
    if (!baseUrl) throw new Error("板端摄像头服务地址无效。");
    const previewTarget = options.canvas || null;
    let info = device.info;
    if (!info) {
      const probed = await probeHelper(baseUrl);
      if (!probed) throw new Error("板端摄像头服务没有响应，请确认伴随服务已启动（hdc 启动 ohcamera）。");
      info = probed.info;
      device = { ...device, ...helperDevices([probed])[0] };
    }
    const token = { cancelled: false, seq: 0, lastError: "", format: String(info.format || "MJPG").toUpperCase() };
    const buffer = frameBufferCanvas();
    state.active = {
      kind: "helper",
      device,
      baseUrl,
      info,
      token,
      previewTarget,
      onFrame: options.onFrame || null,
      onStatus: options.onStatus || null,
      width: Number(info.width) || 0,
      height: Number(info.height) || 0,
      frameReady: false
    };
    token.loop = helperPollLoop(token);
    // 切换设备/分辨率后首帧可能需要 2-4 秒（1920x1080 MJPG + USB 重新协商）。
    // 在返回前等到第一帧，避免 App 先显示黑屏再"突然出画面"。
    {
      const deadline = now() + (Number(state.config.helperFrameReadyTimeout) || 8000);
      while (now() < deadline) {
        if (!state.active || state.active.token !== token || token.cancelled) {
          throw new Error("摄像头启动已取消。");
        }
        if (state.active.frameReady) break;
        await sleep(60);
      }
      if (!state.active?.frameReady) {
        stopPreview();
        throw new Error(`摄像头已切换，但 ${Math.round((Number(state.config.helperFrameReadyTimeout) || 8000) / 1000)} 秒内没有画面。请重试，或选择其他分辨率/摄像头。`);
      }
      if (previewTarget) drawCanvasInto(frameBufferCanvas(), previewTarget);
    }
    return {
      mode: "helper-frame",
      width: state.active.width,
      height: state.active.height,
      hint: `已连接板端 USB 摄像头（${state.active.width}×${state.active.height}）。请让所有积木标签清晰、完整入镜（固定焦距摄像头建议距离 30–60cm），再点击“拍照”。`
    };
  }

  async function helperPollLoop(token) {
    const active = () => state.active && state.active.token === token && !token.cancelled;
    while (active()) {
      const current = state.active;
      try {
        const info = current.info || {};
        const format = String(info.format || "MJPG").toUpperCase();
        if (format === "RGBA" || format === "RGB") {
          const response = await fetchWithTimeout(`${current.baseUrl}/frame.rgba`, {}, state.config.helperFrameTimeout);
          if (!response?.ok) throw new Error(`取帧失败 HTTP ${response?.status || 0}`);
          const width = Number(response.headers?.get?.("X-Frame-Width")) || Number(info.width) || 0;
          const height = Number(response.headers?.get?.("X-Frame-Height")) || Number(info.height) || 0;
          if (!width || !height) throw new Error("板端服务没有返回画面尺寸。");
          const buffer = await response.arrayBuffer();
          const target = frameBufferCanvas();
          target.width = width;
          target.height = height;
          const context = target.getContext("2d");
          if (typeof context.putImageData === "function" && typeof pageGlobal().ImageData === "function") {
            context.putImageData(new (pageGlobal().ImageData)(new Uint8ClampedArray(buffer), width, height), 0, 0);
          } else {
            throw new Error("当前环境不支持 RGBA 画面解码。");
          }
          if (current.previewTarget) drawCanvasInto(target, current.previewTarget);
          current.frameReady = true;
          current.width = width;
          current.height = height;
        } else {
          const response = await fetchWithTimeout(`${current.baseUrl}/frame.jpg`, {}, state.config.helperFrameTimeout);
          if (!response?.ok) throw new Error(`取帧失败 HTTP ${response?.status || 0}`);
          const blob = await response.blob();
          const target = frameBufferCanvas();
          const size = await decodeFrameBlob(blob, target);
          if (current.previewTarget) drawCanvasInto(target, current.previewTarget);
          current.frameReady = true;
          current.width = size.width || current.width;
          current.height = size.height || current.height;
        }
        token.seq += 1;
        token.lastError = "";
        current.onStatus?.({ state: "streaming", seq: token.seq });
      } catch (error) {
        token.lastError = error?.message || String(error);
        current.onStatus?.({ state: "reconnecting", message: token.lastError });
      }
      if (!active()) break;
      // 高分辨率帧解码更贵：1920x1080 时把预览取帧间隔放宽到 ~480ms，
      // 避免预览把板端 CPU 吃满导致整体卡顿（拍照仍用全分辨率画面）。
      const interval = (current.width >= 1600)
        ? Math.max(state.config.helperPollInterval, 480)
        : state.config.helperPollInterval;
      await sleep(interval);
    }
  }

  function drawCanvasInto(source, target) {
    if (!target) return;
    const maxWidth = Number(state.config.previewMaxWidth) || 760;
    const scale = Math.min(1, maxWidth / Math.max(1, source.width));
    target.width = Math.max(1, Math.round(source.width * scale));
    target.height = Math.max(1, Math.round(source.height * scale));
    const context = target.getContext("2d");
    if (context) context.drawImage(source, 0, 0, target.width, target.height);
  }

  /* ------------------------------------------------------------------ */
  /* 统一对外接口                                                        */
  /* ------------------------------------------------------------------ */

  function findDevice(deviceId) {
    return state.devices.find((device) => device.id === deviceId) || null;
  }

  function configure(overrides = {}) {
    Object.assign(state.config, overrides);
    if (overrides.helperUrls) state.config.helperUrls = overrides.helperUrls.slice();
    if (getOhCameraProxy()) {
      // OpenHarmony 端默认使用更快的识别参数；桥里的能力值在打开对话框时
      // 由 refreshBoardCapabilities() 懒加载，避免启动页面就探测相机/USB 服务。
      state.config.analysisMaxWidth = 880;
      state.config.analysisMaxHeight = 680;
      // 板端默认离线：未匹配标签不再尝试加载在线 OCR（CDN 不可达会白等超时）。
      state.config.networkOcr = false;
    }
    return { ...state.config };
  }

  /* 板端能力懒加载：只在打开视觉对话框 / 诊断时调用，避免页面加载阶段
   * 频繁探测相机与 USB 服务（USB 枚举可能触发板端 usb_host 服务重启）。 */
  function refreshBoardCapabilities() {
    if (!isOpenHarmony() || !getOhCameraProxy()?.getCameraCapabilities) return null;
    const capabilities = callOhCamera("getCameraCapabilities");
    if (!capabilities || capabilities.ok === false) return null;
    if (capabilities.analysisMaxWidth) state.config.analysisMaxWidth = Number(capabilities.analysisMaxWidth);
    if (capabilities.analysisMaxHeight) state.config.analysisMaxHeight = Number(capabilities.analysisMaxHeight);
    if (typeof capabilities.defaultOcr === "boolean") state.config.defaultOcr = capabilities.defaultOcr;
    if (typeof capabilities.networkOcr === "boolean") state.config.networkOcr = capabilities.networkOcr;
    if (Array.isArray(capabilities.helperUrls) && capabilities.helperUrls.length) {
      state.config.helperUrls = capabilities.helperUrls.slice();
    }
    return capabilities;
  }

  async function listDevices(options = {}) {
    // 板端稳定性优先：ArkWeb getUserMedia 会走多媒体相机服务（MIPI/USB 相机），
    // 在该系统镜像上容易连带触发 camera_service / usb_host 异常。
    // 因此 OH 端只提供板端伴随服务（helper）帧源，浏览器相机仅在诊断里探测。
    const browserDevices = isOpenHarmony()
      ? []
      : await listBrowserDevices({ requestPermission: Boolean(options.requestPermission) });
    let helpers = state.helpers;
    if (options.probeHelpers !== false && shouldProbeHelpers()) {
      helpers = await probeHelpers();
    }
    const devices = browserDevices.concat(helperDevices(helpers));
    state.devices = devices;
    if (!devices.length) {
      state.lastError = isOpenHarmony()
        ? "没有发现摄像头：板端 helper 服务可能未启动。请在电脑执行 npm run oh:board:up 一键恢复，再点“重新探测”。"
        : "没有发现可用摄像头，请连接外接摄像头或改用上传照片。";
    } else {
      state.lastError = "";
    }
    return devices.slice();
  }

  async function startPreview(deviceOrId, options = {}) {
    stopPreview();
    const device = typeof deviceOrId === "string" ? findDevice(deviceOrId) : deviceOrId;
    if (!device) throw new Error("请先选择摄像头。");
    if (device.provider === "helper" && options.configure) {
      const configured = await configureHelper(device.baseUrl, {
        device: options.configure.device || device.helperDevicePath || "auto",
        width: options.configure.width,
        height: options.configure.height,
        format: options.configure.format
      });
      device.info = configured;
      // 切换后刷新设备信息，后续 /info、帧来源都以新配置为准
      const refreshed = await probeHelper(device.baseUrl);
      if (refreshed) {
        device.info = refreshed.info;
        device.helperDevicePath = refreshed.device || device.helperDevicePath;
      }
    }
    let result;
    if (device.provider === "browser") {
      result = await startBrowserCamera(device, options);
      if (options.video) await waitForVideoFrame(options.video);
    } else if (device.provider === "helper") {
      result = await startHelperCamera(device, options);
    } else {
      throw new Error(`未知的摄像头来源：${device.provider || "unknown"}`);
    }
    state.lastError = "";
    return result;
  }

  function stopPreview() {
    const active = state.active;
    state.active = null;
    if (!active) return;
    if (active.token) active.token.cancelled = true;
    if (active.kind === "browser") {
      if (active.stream?.getTracks) active.stream.getTracks().forEach((track) => track.stop());
      if (active.video) active.video.srcObject = null;
    }
  }

  function pauseFramePreview() {
    if (state.active?.kind === "helper" && state.active.token) {
      state.active.token.cancelled = true;
      state.active.token = { cancelled: true, seq: state.active.token.seq };
    }
  }

  function getPreviewSize() {
    const active = state.active;
    if (!active) return { width: 0, height: 0 };
    if (active.kind === "browser") {
      return {
        width: Number(active.video?.videoWidth) || active.width || 0,
        height: Number(active.video?.videoHeight) || active.height || 0
      };
    }
    return { width: active.width || 0, height: active.height || 0 };
  }

  async function captureInto(canvas) {
    if (!canvas) throw new Error("缺少目标画布。");
    const active = state.active;
    if (!active) throw new Error("摄像头尚未打开。");
    if (active.kind === "browser") {
      const video = active.video;
      const width = Number(video?.videoWidth) || 0;
      const height = Number(video?.videoHeight) || 0;
      if (!width || !height) throw new Error("摄像头画面尚未准备好，请稍后再试。");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      context.drawImage(video, 0, 0, width, height);
      state.lastCapture = { provider: "browser", width, height, at: now() };
      return state.lastCapture;
    }
    if (active.kind === "helper") {
      const buffer = frameBufferCanvas();
      if (!active.frameReady) throw new Error("板端摄像头画面尚未准备好，请稍后再试。");
      if (active.token) active.token.cancelled = true;
      canvas.width = buffer.width;
      canvas.height = buffer.height;
      canvas.getContext("2d").drawImage(buffer, 0, 0);
      state.lastCapture = { provider: "helper", width: buffer.width, height: buffer.height, at: now() };
      return state.lastCapture;
    }
    throw new Error("未知的摄像头状态。");
  }

  function canPickPhoto() {
    return Boolean(getOhCameraProxy()?.pickPhoto && getOhCameraProxy()?.readPickedPhoto);
  }

  async function pickPhoto() {
    const proxy = getOhCameraProxy();
    if (!proxy?.pickPhoto || !proxy?.readPickedPhoto) return null;
    callOhCamera("pickPhoto");
    const startedAt = now();
    while (now() - startedAt < PICK_PHOTO_TIMEOUT) {
      await sleep(PICK_PHOTO_POLL_INTERVAL);
      const result = callOhCamera("readPickedPhoto");
      if (!result) continue;
      if (result.state === "ready" && result.dataUrl) {
        return { name: String(result.name || "相册照片"), dataUrl: String(result.dataUrl) };
      }
      if (result.state === "cancelled") throw new Error("已取消选择照片。");
      if (result.state === "error") throw new Error(result.reason || "读取相册照片失败。");
    }
    throw new Error("等待照片选择超时，请重试。");
  }

  /* ------------------------------------------------------------------ */
  /* 诊断                                                                */
  /* ------------------------------------------------------------------ */

  function formatDeviceLine(device, index) {
    return `  ${index + 1}. ${device.label} [${device.provider}]${device.detail ? ` · ${device.detail}` : ""}`;
  }

  async function diagnostics(options = {}) {
    const lines = [];
    const data = { at: new Date().toISOString() };
    lines.push("=== RISC-V 视觉模块 · 摄像头诊断 ===");
    lines.push(`运行环境: ${isOpenHarmony() ? "OpenHarmony ArkWeb" : "浏览器"}`);
    data.environment = isOpenHarmony() ? "openharmony-arkweb" : "browser";
    const userAgent = pageGlobal().navigator?.userAgent || "unknown";
    lines.push(`UserAgent: ${userAgent}`);
    data.userAgent = userAgent;
    const location = currentLocationHint();
    lines.push(`页面地址: ${location}`);
    data.location = location;
    const secure = secureContextFlag();
    lines.push(`安全上下文: ${secure === null ? "未知" : secure ? "是" : "否（getUserMedia 可能被拒绝）"}`);
    data.secureContext = secure;
    lines.push(`getUserMedia: ${supportsGetUserMedia() ? "可用" : "不可用"}`);
    lines.push(`enumerateDevices: ${mediaDevices()?.enumerateDevices ? "可用" : "不可用"}`);
    data.getUserMedia = supportsGetUserMedia();

    let devices = [];
    try {
      devices = await listDevices({ probeHelpers: true, requestPermission: Boolean(options.requestPermission) });
    } catch (error) {
      lines.push(`设备枚举失败: ${error?.message || error}`);
    }
    lines.push(`可用帧源: ${devices.length} 个`);
    devices.forEach((device, index) => lines.push(formatDeviceLine(device, index)));
    data.devices = devices;

    // 浏览器/ArkWeb 摄像头实测：会触发权限请求，只在用户主动诊断时执行。
    if (options.testUserMedia && supportsGetUserMedia()) {
      lines.push("--- getUserMedia 实测 ---");
      try {
        const stream = await mediaDevices().getUserMedia({ video: true, audio: false });
        const track = stream.getVideoTracks?.()[0];
        const settings = track?.getSettings?.() || {};
        lines.push(`结果: 成功（${settings.width || "?"}x${settings.height || "?"}）`);
        data.userMediaTest = { ok: true, settings };
        stream.getTracks().forEach((item) => item.stop());
      } catch (error) {
        lines.push(`结果: 失败 · ${error?.name || "Error"}: ${error?.message || error}`);
        data.userMediaTest = { ok: false, name: error?.name || "Error", message: String(error?.message || error) };
      }
    } else if (supportsGetUserMedia()) {
      lines.push("getUserMedia 实测: 未执行（点击“摄像头诊断”时会实测）");
    }

    // OpenHarmony 桥诊断：相机服务枚举、USB 设备、HAP 权限等。
    const proxy = getOhCameraProxy();
    lines.push(`OpenHarmony 摄像头桥: ${proxy ? "可用" : "不可用"}`);
    data.ohCameraBridge = Boolean(proxy);
    if (proxy) {
      const capabilities = callOhCamera("getCameraCapabilities");
      data.ohCapabilities = capabilities;
      if (capabilities) {
        lines.push("--- OpenHarmony 相机能力 ---");
        lines.push(`  CameraManager 相机数量: ${capabilities.cameraCount ?? "未知"}`);
        if (Array.isArray(capabilities.cameras) && capabilities.cameras.length) {
          capabilities.cameras.forEach((camera, index) => {
            lines.push(`  ${index + 1}. id=${camera.id || "?"} type=${camera.type || "?"} position=${camera.position || "?"} connection=${camera.connection || "?"}`);
          });
        }
        lines.push(`  USB 设备数量: ${capabilities.usbDeviceCount ?? "未知"}`);
        if (Array.isArray(capabilities.usbDevices)) {
          capabilities.usbDevices.forEach((usb, index) => {
            lines.push(`  ${index + 1}. ${usb.name || "USB 设备"} ${usb.vendorId || ""}:${usb.productId || ""}`);
          });
        }
        lines.push(`  ohos.permission.CAMERA: ${capabilities.cameraPermission ?? "未知"}`);
        lines.push(`  建议取帧来源: ${capabilities.recommendedSource || "未知"}`);
      }
      const bridgeDiagnostics = callOhCamera("getCameraDiagnostics");
      if (bridgeDiagnostics?.lines?.length) {
        lines.push("--- OpenHarmony 原生诊断 ---");
        bridgeDiagnostics.lines.forEach((line) => lines.push(`  ${line}`));
      }
    }

    lines.push("--- 板端伴随服务探测 ---");
    const helpers = await probeHelpers();
    if (!helpers.length) {
      lines.push(`  未发现本地摄像头服务（已探测 ${helperCandidates().join("、") || "无"}）`);
      lines.push("  若板端已插 USB 摄像头，请在板端启动 ohcamera 伴随服务后重新诊断。");
    } else {
      helpers.forEach((helper) => {
        lines.push(`  ${helper.baseUrl} · ${helper.format} ${helper.width}x${helper.height} · ${helper.device || "未命名设备"}`);
      });
    }
    data.helpers = helpers;
    lines.push("--- 建议 ---");
    if (devices.some((device) => device.provider === "browser")) {
      lines.push("  检测到系统可枚举摄像头：优先使用“摄像头”下拉框中的浏览器摄像头。");
    } else if (helpers.length) {
      lines.push("  未发现系统摄像头，但板端伴随服务可用：请选择“USB 摄像头（板端服务）”。");
    } else if (isOpenHarmony()) {
      lines.push("  当前既无系统摄像头也无板端服务：请按 USB 摄像头接入文档启动 ohcamera，或上传照片导入。");
    } else {
      lines.push("  未发现摄像头：可连接外置摄像头、启动板端伴随服务，或上传照片。");
    }
    const reportText = lines.join("\n");
    // 板端排查时把完整诊断输出到控制台，ArkWeb onConsole 会转发到 hilog。
    try {
      pageGlobal().console?.log?.(`[camera-diagnostics]\n${reportText}`);
    } catch {
      // ignore console failures
    }
    return { lines, data, devices, helpers };
  }

  function status() {
    return {
      isOpenHarmony: isOpenHarmony(),
      hasGetUserMedia: supportsGetUserMedia(),
      helperCount: state.helpers.length,
      deviceCount: state.devices.length,
      activeKind: state.active?.kind || null,
      lastError: state.lastError,
      lastHelperError: state.lastHelperError
    };
  }

  const api = {
    version: "1.0.0",
    configure,
    diagnostics,
    findDevice,
    getConfig: () => ({ ...state.config }),
    getPreviewSize,
    getStatus: status,
    isOpenHarmony,
    listDevices,
    canPickPhoto,
    pickPhoto,
    configureHelper,
    fetchHelperDevices,
    pauseFramePreview,
    probeHelpers,
    refreshBoardCapabilities,
    captureInto,
    startPreview,
    stopPreview,
    supportsGetUserMedia
  };

  pageGlobal().RiscVVisionCamera = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
