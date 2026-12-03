(function () {
  const vision = window.RiscVVision;
  const bridge = window.RiscVAppVisionBridge;
  const cameraApi = window.RiscVVisionCamera;
  if (!vision || !bridge) return;

  const dom = {
    trigger: document.getElementById("visionCaptureBtn"),
    backdrop: document.getElementById("visionDialogBackdrop"),
    close: document.getElementById("visionCloseBtn"),
    cancel: document.getElementById("visionCancelBtn"),
    cameraSelect: document.getElementById("visionCameraSelect"),
    cameraResolution: document.getElementById("visionCameraResolution"),
    startCamera: document.getElementById("visionStartCameraBtn"),
    captureFrame: document.getElementById("visionCaptureFrameBtn"),
    sharpnessBadge: document.getElementById("visionSharpnessBadge"),
    coverageBadge: document.getElementById("visionCoverageBadge"),
    imageInput: document.getElementById("visionImageInput"),
    video: document.getElementById("visionVideo"),
    preview: document.getElementById("visionPreviewCanvas"),
    emptyState: document.getElementById("visionEmptyState"),
    ocrToggle: document.getElementById("visionOcrToggle"),
    analyze: document.getElementById("visionAnalyzeBtn"),
    importMode: document.getElementById("visionImportMode"),
    status: document.getElementById("visionStatus"),
    warnings: document.getElementById("visionWarnings"),
    resultList: document.getElementById("visionResultList"),
    apply: document.getElementById("visionApplyBtn"),
    diagnose: document.getElementById("visionDiagnoseBtn"),
    refreshCameras: document.getElementById("visionRefreshCamerasBtn"),
    diagnosticsPanel: document.getElementById("visionDiagnosticsPanel"),
    diagnosticsText: document.getElementById("visionDiagnosticsText"),
    clearLearned: document.getElementById("visionClearLearnedBtn")
  };

  const session = {
    camera: null,
    sourceCanvas: document.createElement("canvas"),
    result: null,
    drafts: [],
    busy: false,
    sharpnessTimer: null,
    lastCaptureSharpness: 0,
    enhancedUsed: false
  };

  function init() {
    cameraApi?.configure?.();
    // OpenHarmony ArkWeb 对 canvas 的 CSS 高度约束不稳定（预览画布会撑高媒体区、
    // 把"开始识别"按钮挤到对话框外）。这里用内联样式把预览尺寸钉死。
    if (cameraApi?.isOpenHarmony?.() && dom.preview) {
      dom.preview.style.maxHeight = "320px";
      dom.preview.style.width = "auto";
      const stage = dom.preview.parentElement;
      if (stage) {
        stage.style.height = "340px";
        stage.style.minHeight = "0";
      }
    }
    if (cameraApi && dom.ocrToggle) {
      const config = cameraApi.getConfig();
      // OpenHarmony 端默认关闭按需加载的 OCR（需要联网且耗时），
      // 打印模板仍然在本机离线匹配。
      if (typeof config.defaultOcr === "boolean") dom.ocrToggle.checked = config.defaultOcr;
    }
    installAlbumPickerIfNeeded();
    dom.trigger?.addEventListener("click", openDialog);
    dom.close?.addEventListener("click", closeDialog);
    dom.cancel?.addEventListener("click", closeDialog);
    dom.backdrop?.addEventListener("click", (event) => {
      if (event.target === dom.backdrop) closeDialog();
    });
    dom.startCamera?.addEventListener("click", startCamera);
    dom.captureFrame?.addEventListener("click", captureFrame);
    dom.imageInput?.addEventListener("change", (event) => loadImageFile(event.target.files?.[0] || null));
    dom.analyze?.addEventListener("click", analyzePhoto);
    dom.apply?.addEventListener("click", applyResult);
    dom.diagnose?.addEventListener("click", runCameraDiagnostics);
    dom.refreshCameras?.addEventListener("click", async () => {
      setStatus("正在重新探测摄像头…");
      await refreshCameraList();
      if (!dom.cameraSelect.value) {
        setStatus("仍然没有发现摄像头。请在电脑上运行 npm run oh:board:up 拉起板端 helper 后，再点“重新探测”。", true);
      } else {
        setStatus("已发现摄像头，请选择并打开。");
      }
    });
    dom.clearLearned?.addEventListener("click", () => {
      const cleared = vision.clearUserTemplates?.();
      setStatus(cleared ? "已清空自学习模板（共学到的贴纸样本已移除）。" : "当前没有可清空的自学习模板。");
      dom.diagnosticsText.textContent = "自学习模板已清空，可重新点“摄像头诊断”查看。";
    });
    dom.resultList?.addEventListener("click", handleResultClick);
    dom.resultList?.addEventListener("change", handleResultChange);
    dom.resultList?.addEventListener("input", handleResultInput);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !dom.backdrop?.hidden) closeDialog();
    });
  }

  function installAlbumPickerIfNeeded() {
    if (!cameraApi?.canPickPhoto?.() || !dom.imageInput) return;
    const button = document.createElement("button");
    button.id = "visionPickPhotoBtn";
    button.type = "button";
    button.className = "file-button";
    button.title = "从系统相册选择一张积木照片";
    button.textContent = "相册选图";
    button.addEventListener("click", pickPhotoFromAlbum);
    dom.imageInput.closest(".file-button")?.before(button);
  }

  async function openDialog() {
    dom.backdrop.hidden = false;
    document.body.classList.add("vision-dialog-open");
    const body = dom.backdrop.querySelector(".vision-dialog-body");
    if (body) body.scrollTop = 0;
    setStatus("请选择摄像头或上传积木照片。");
    await refreshCameraList();
  }

  function closeDialog() {
    stopCamera();
    dom.backdrop.hidden = true;
    document.body.classList.remove("vision-dialog-open");
  }

  async function refreshCameraList() {
    if (!cameraApi) {
      dom.cameraSelect.innerHTML = '<option value="">当前环境缺少摄像头组件</option>';
      dom.startCamera.disabled = true;
      return;
    }
    try {
      // 打开对话框时才探测板端能力（相机列表），避免页面加载阶段打扰相机服务。
      cameraApi.refreshBoardCapabilities?.();
      const previous = dom.cameraSelect.value;
      const devices = await cameraApi.listDevices();
      dom.cameraSelect.innerHTML = devices.length
        ? devices.map((device, index) => `<option value="${escapeHtml(device.id)}">${escapeHtml(device.label || `摄像头 ${index + 1}`)}</option>`).join("")
        : `<option value="">${escapeHtml(cameraApi.isOpenHarmony() ? "未发现摄像头（可查看摄像头诊断）" : "未发现摄像头")}</option>`;
      if (devices.some((device) => device.id === previous)) dom.cameraSelect.value = previous;
      dom.startCamera.disabled = !devices.length || session.busy;
      if (!devices.length) {
        setStatus(cameraApi.isOpenHarmony()
          ? "未发现系统可枚举的摄像头。请插好 USB 摄像头并启动板端伴随服务，或点击“摄像头诊断”查看原因。"
          : "未发现可用摄像头，请连接外接摄像头或改用“上传照片”。");
      }
    } catch (error) {
      dom.cameraSelect.innerHTML = '<option value="">无法读取摄像头列表</option>';
      dom.startCamera.disabled = true;
      setStatus(readableCameraError(error), true);
    }
  }

  function parseResolutionChoice(value) {
    if (!value || value === "auto") return { width: 0, height: 0 };
    const parts = String(value).split("x").map((item) => Number(item));
    return {
      width: Number.isFinite(parts[0]) ? parts[0] : 0,
      height: Number.isFinite(parts[1]) ? parts[1] : 0
    };
  }

  async function startCamera() {
    if (!cameraApi) return;
    const device = cameraApi.findDevice(dom.cameraSelect.value);
    if (!device) {
      setStatus("请先选择一个摄像头。", true);
      return;
    }
    const previousCameraId = session.activeCameraId;
    stopCamera();
    setStatus(device.provider === "helper" ? "正在切换摄像头并等待画面…" : "正在请求摄像头权限…");
    dom.startCamera.disabled = true;
    try {
      const resolution = parseResolutionChoice(dom.cameraResolution?.value);
      const helperConfigure = device.provider === "helper" && cameraApi.configureHelper
        ? {
            configure: {
              device: device.helperDevicePath || "auto",
              width: resolution.width,
              height: resolution.height,
              format: "auto"
            }
          }
        : {};
      if (helperConfigure.configure) {
        setStatus(`正在切换板端摄像头（${resolution.width ? `${resolution.width}×${resolution.height}` : "自动最高分辨率"}）…`);
      }
      const opened = await cameraApi.startPreview(device, {
        video: dom.video,
        canvas: dom.preview,
        width: 1920,
        height: 1080,
        onStatus: (status) => {
          if (status?.state === "reconnecting") {
            setStatus("摄像头画面中断，正在自动重连…", true);
          }
        },
        ...helperConfigure
      });
      session.camera = opened;
      if (opened.mode === "browser-video") {
        dom.video.hidden = false;
        dom.preview.hidden = true;
      } else {
        dom.video.hidden = true;
        dom.preview.hidden = false;
      }
      session.activeCameraId = device.id;
      dom.emptyState.hidden = true;
      dom.captureFrame.disabled = false;
      dom.startCamera.textContent = "重新取景";
      startSharpnessMonitor();
      setStatus(opened.hint || "摄像头已连接。请让所有标签正对镜头，再点击“拍照”。");
      await refreshCameraList();
      dom.cameraSelect.value = device.id;
    } catch (error) {
      stopCamera();
      // 切换失败时自动切回上一个可用摄像头，避免用户停在黑屏上。
      let restored = false;
      if (previousCameraId && previousCameraId !== device.id) {
        const previousDevice = cameraApi.findDevice(previousCameraId);
        if (previousDevice) {
          try {
            const reopened = await cameraApi.startPreview(previousDevice, {
              video: dom.video,
              canvas: dom.preview,
              width: 1920,
              height: 1080
            });
            session.camera = reopened;
            session.activeCameraId = previousCameraId;
            if (reopened.mode !== "browser-video") {
              dom.video.hidden = true;
              dom.preview.hidden = false;
            }
            dom.emptyState.hidden = true;
            dom.captureFrame.disabled = false;
            dom.startCamera.textContent = "重新取景";
            startSharpnessMonitor();
            restored = true;
          } catch {
            restored = false;
          }
        }
      }
      const message = readableCameraError(error);
      setStatus(restored ? `${message}（已自动切回上一个摄像头）` : message, true);
      await refreshCameraList();
      if (session.activeCameraId) dom.cameraSelect.value = session.activeCameraId;
    } finally {
      dom.startCamera.disabled = false;
    }
  }

  function stopCamera() {
    stopSharpnessMonitor();
    cameraApi?.stopPreview?.();
    session.camera = null;
    if (dom.video) dom.video.srcObject = null;
    if (dom.captureFrame) dom.captureFrame.disabled = true;
    if (dom.startCamera) dom.startCamera.textContent = "打开摄像头";
  }

  /*
   * 粗略估计照片清晰度：缩到 480px 宽灰度图后计算 4 邻域拉普拉斯方差。
   * 固定焦距摄像头（如 Q8）离得太近时会明显失焦，打印标签模板匹配会大幅变差，
   * 所以拍照后先给出可操作的提示，而不是等识别结果不对再猜。
   */
  function estimateSharpnessScore(canvas, targetWidth = 480) {
    if (!canvas?.width || !canvas?.height) return 0;
    try {
      const sampleWidth = Math.min(targetWidth, canvas.width);
      const scale = sampleWidth / canvas.width;
      const work = document.createElement("canvas");
      work.width = Math.max(16, Math.round(sampleWidth));
      work.height = Math.max(16, Math.round(canvas.height * scale));
      const context = work.getContext("2d", { willReadFrequently: true });
      context.drawImage(canvas, 0, 0, work.width, work.height);
      const image = context.getImageData(0, 0, work.width, work.height);
      const width = work.width;
      const height = work.height;
      const gray = new Float32Array(width * height);
      for (let i = 0; i < gray.length; i += 1) {
        const offset = i * 4;
        gray[i] = 0.299 * image.data[offset] + 0.587 * image.data[offset + 1] + 0.114 * image.data[offset + 2];
      }
      let sum = 0;
      let sumSquares = 0;
      let count = 0;
      for (let y = 1; y < height - 1; y += 1) {
        for (let x = 1; x < width - 1; x += 1) {
          const index = y * width + x;
          const laplacian = 4 * gray[index] - gray[index - 1] - gray[index + 1] - gray[index - width] - gray[index + width];
          sum += laplacian;
          sumSquares += laplacian * laplacian;
          count += 1;
        }
      }
      if (!count) return 0;
      const mean = sum / count;
      return Math.sqrt(Math.max(0, sumSquares / count - mean * mean));
    } catch {
      return 0;
    }
  }

  /*
   * 取景时实时显示清晰度，让用户在拍照前就能调整距离/对焦，
   * 而不是拍完才发现模糊。阈值按 240px 采样宽度标定：
   * 电脑端参考照片约 33–36，清晰可用 ≥32，20–31 一般，<20 基本失焦。
   */
  function updateLiveMetrics() {
    const badge = dom.sharpnessBadge;
    const coverageBadge = dom.coverageBadge;
    if (!session.camera || !dom.preview || dom.preview.hidden) {
      if (badge) badge.hidden = true;
      if (coverageBadge) coverageBadge.hidden = true;
      return;
    }
    const score = estimateSharpnessScore(dom.preview, 240);
    if (badge) {
      badge.hidden = false;
      badge.textContent = `清晰度 ${Math.round(score)}`;
      badge.classList.toggle("good", score >= 32);
      badge.classList.toggle("warn", score >= 20 && score < 32);
      badge.classList.toggle("bad", score < 20);
      badge.title = "实时清晰度：≥32 清晰，20–31 一般，<20 偏低。偏低时请拉远到 30–60cm、对准积木或换一个摄像头。";
    }
    if (coverageBadge) {
      const coverage = estimateBlockCoverage(dom.preview);
      coverageBadge.hidden = false;
      coverageBadge.textContent = `积木 ${Math.round(coverage)}%`;
      const tooLittle = coverage < 8;
      const tooMuch = coverage > 70;
      coverageBadge.classList.toggle("good", coverage >= 8 && coverage <= 70);
      coverageBadge.classList.toggle("warn", tooLittle || tooMuch);
      coverageBadge.classList.remove("bad");
      coverageBadge.title = tooLittle
        ? "画面里彩色积木太少：请把摄像头对准积木并拉近，让整个程序占画面 15–60%。"
        : tooMuch
          ? "积木占画面太满：请拉远一点，让整个程序（含所有标签）完整入镜。"
          : "积木区域占画面比例合适（建议 15–60%）。";
    }
  }

  /*
   * 粗略估计彩色积木在画面中的占比：缩到 160px 宽统计高饱和彩色像素。
   * 用于提醒用户"对准积木/拉近/拉远"，不参与识别，开销很小。
   */
  function estimateBlockCoverage(canvas) {
    if (!canvas?.width || !canvas?.height) return 0;
    try {
      const width = Math.min(160, canvas.width);
      const scale = width / canvas.width;
      const work = document.createElement("canvas");
      work.width = Math.max(16, Math.round(width));
      work.height = Math.max(16, Math.round(canvas.height * scale));
      const context = work.getContext("2d", { willReadFrequently: true });
      context.drawImage(canvas, 0, 0, work.width, work.height);
      const image = context.getImageData(0, 0, work.width, work.height);
      const data = image.data;
      let colored = 0;
      const total = work.width * work.height;
      for (let offset = 0; offset < data.length; offset += 4) {
        const red = data[offset];
        const green = data[offset + 1];
        const blue = data[offset + 2];
        const high = Math.max(red, green, blue);
        const low = Math.min(red, green, blue);
        const saturation = high === 0 ? 0 : (high - low) / high;
        if (high > 60 && saturation > 0.36) colored += 1;
      }
      return total ? (colored / total) * 100 : 0;
    } catch {
      return 0;
    }
  }

  function startSharpnessMonitor() {
    stopSharpnessMonitor();
    session.sharpnessTimer = setInterval(updateLiveMetrics, 1500);
    updateLiveMetrics();
  }

  function stopSharpnessMonitor() {
    if (session.sharpnessTimer) {
      clearInterval(session.sharpnessTimer);
      session.sharpnessTimer = null;
    }
    if (dom.sharpnessBadge) {
      dom.sharpnessBadge.hidden = true;
      dom.sharpnessBadge.textContent = "清晰度 -";
    }
    if (dom.coverageBadge) {
      dom.coverageBadge.hidden = true;
      dom.coverageBadge.textContent = "积木 -";
    }
  }

  /*
   * 板端 USB 摄像头取帧：连续采 3 帧选最清晰的一张，降低手抖/对焦呼吸/曝光
   * 抖动带来的模糊。电脑端摄像头是浏览器实时流、且多为自动对焦，单帧通常够用。
   */
  async function captureBestFrame() {
    const burstCount = cameraApi?.isOpenHarmony?.() ? 3 : 1;
    const candidate = document.createElement("canvas");
    let bestCanvas = null;
    let bestScore = -1;
    for (let index = 0; index < burstCount; index += 1) {
      if (index > 0) {
        setStatus(`正在连拍选清晰（${index + 1}/${burstCount}）…`);
        await new Promise((resolve) => setTimeout(resolve, 620));
      }
      await cameraApi.captureInto(candidate);
      const score = estimateSharpnessScore(candidate);
      if (score > bestScore) {
        bestScore = score;
        if (!bestCanvas) bestCanvas = document.createElement("canvas");
        bestCanvas.width = candidate.width;
        bestCanvas.height = candidate.height;
        bestCanvas.getContext("2d").drawImage(candidate, 0, 0);
      }
    }
    return { canvas: bestCanvas || candidate, sharpness: bestScore, burstCount };
  }

  async function captureFrame() {
    if (!session.camera || !cameraApi) {
      setStatus("请先打开摄像头。", true);
      return;
    }
    try {
      const best = await captureBestFrame();
      session.sourceCanvas.width = best.canvas.width;
      session.sourceCanvas.height = best.canvas.height;
      session.sourceCanvas.getContext("2d").drawImage(best.canvas, 0, 0);
      // 注意：不能在这里再设置 session.sourceCanvas.width/height。
      // 按 Canvas 规范重新赋值 width/height 会清空画布内容，刚拍到的像素会被抹掉
      //（板端表现为预览和识别都变成黑图）。只重置识别结果状态。
      resetAnalysisResult();
      logCanvasStats("capture", session.sourceCanvas);
      showSourcePreview();
      const capturedWidth = session.sourceCanvas.width;
      const capturedHeight = session.sourceCanvas.height;
      const sharpness = best.sharpness;
      const blurry = sharpness > 0 && sharpness < 26;
      session.lastCaptureSharpness = sharpness;
      session.enhancedUsed = false;
      if (cameraApi?.isOpenHarmony?.()) {
        console.log(`[vision-canvas] sharpness=${sharpness.toFixed(2)} size=${capturedWidth}x${capturedHeight} burst=${best.burstCount} blurry=${blurry}`);
      }
      if (blurry) {
        setStatus(
          `照片偏模糊（连拍 ${best.burstCount} 张，最清晰一张清晰度 ${sharpness.toFixed(0)} / 建议 ≥26）。` +
            "固定焦距摄像头请拉远到 30–60cm 并对准积木；也可以点「相册选图」用手机拍的清晰照片识别（效果最接近电脑端）。",
          true
        );
      } else {
        setStatus(
          `照片已获取（${capturedWidth}×${capturedHeight}，连拍 ${best.burstCount} 张选最清晰，清晰度 ${sharpness.toFixed(0)}）。` +
            "可以开始识别，或重新取景再拍一次。"
        );
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "拍照失败，请重试。", true);
    }
  }

  async function pickPhotoFromAlbum() {
    if (!cameraApi?.canPickPhoto?.()) return;
    setStatus("正在打开系统相册…");
    try {
      const picked = await cameraApi.pickPhoto();
      if (!picked) return;
      await applyImageSource(picked.dataUrl, picked.name);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "读取相册照片失败。", true);
    }
  }

  function loadImageFile(file) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setStatus("请选择 JPG、PNG、WebP 等图片文件。", true);
      return;
    }
    const url = URL.createObjectURL(file);
    applyImageSource(url, file.name).finally(() => {
      URL.revokeObjectURL(url);
      dom.imageInput.value = "";
    });
  }

  async function applyImageSource(src, name) {
    try {
      const image = await loadImage(src);
      const maxSide = 2400;
      const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      setSourceSize(width, height);
      session.sourceCanvas.getContext("2d").drawImage(image, 0, 0, width, height);
      session.lastCaptureSharpness = 0;
      session.enhancedUsed = false;
      showSourcePreview();
      setStatus(`已载入 ${name || "积木照片"}，可以开始识别。`);
    } catch {
      setStatus("图片读取失败，请重新选择。", true);
    }
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("image load failed"));
      image.src = url;
    });
  }

  function setSourceSize(width, height) {
    session.sourceCanvas.width = width;
    session.sourceCanvas.height = height;
    resetAnalysisResult();
  }

  function resetAnalysisResult() {
    session.result = null;
    session.drafts = [];
    dom.apply.disabled = true;
    dom.warnings.hidden = true;
    dom.resultList.innerHTML = '<div class="vision-result-empty">照片已准备好，点击“开始识别”。</div>';
  }

  /* 板端排查用：打印画布像素统计，确认拍照/识别阶段画布不是黑的。 */
  function logCanvasStats(label, canvas) {
    if (!cameraApi?.isOpenHarmony?.()) return;
    try {
      if (!canvas?.width || !canvas?.height) {
        console.log(`[vision-canvas] ${label} empty ${canvas?.width || 0}x${canvas?.height || 0}`);
        return;
      }
      const context = canvas.getContext("2d", { willReadFrequently: true });
      // 一次性取整幅像素再抽样，避免上千次 getImageData 调用拖慢主线程。
      const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
      const sampleStep = Math.max(1, Math.floor(Math.min(canvas.width, canvas.height) / 40));
      const data = imageData.data;
      let sum = 0;
      let count = 0;
      let min = 255;
      let max = 0;
      for (let y = 0; y < canvas.height; y += sampleStep) {
        for (let x = 0; x < canvas.width; x += sampleStep) {
          const offset = ((y * canvas.width) + x) * 4;
          const value = (data[offset] + data[offset + 1] + data[offset + 2]) / 3;
          sum += value;
          count += 1;
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }
      const avg = count ? Math.round(sum / count) : 0;
      console.log(`[vision-canvas] ${label} ${canvas.width}x${canvas.height} avg=${avg} min=${Math.round(min)} max=${Math.round(max)}`);
    } catch (error) {
      console.log(`[vision-canvas] ${label} stats failed: ${error}`);
    }
  }

  function showSourcePreview() {
    // ArkWeb 按 canvas 属性尺寸渲染，预览画布限制在 760px 宽，保证下方按钮可见。
    const maxWidth = Number(cameraApi?.getConfig?.().previewMaxWidth) || 760;
    const scale = Math.min(1, maxWidth / Math.max(1, session.sourceCanvas.width));
    dom.preview.width = Math.max(1, Math.round(session.sourceCanvas.width * scale));
    dom.preview.height = Math.max(1, Math.round(session.sourceCanvas.height * scale));
    dom.preview.getContext("2d").drawImage(session.sourceCanvas, 0, 0, dom.preview.width, dom.preview.height);
    dom.video.hidden = true;
    dom.preview.hidden = false;
    dom.emptyState.hidden = true;
    dom.analyze.disabled = false;
  }

  function scoreVisionResult(result) {
    if (!result) return -Infinity;
    const confidences = result.detections.map((item) => Number(item.confidence || 0)).filter((value) => value > 0);
    const average = confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : 0;
    const matched = result.detections.filter((item) => item.templateMatched).length;
    const unresolved = result.detections.filter((item) => !item.templateMatched && !item.unsupportedOpcode).length;
    return result.drafts.length * 5 + matched * 1.5 + average * 3 - unresolved * 2 - result.warnings.length * 2;
  }

  async function analyzeWithEnhancement(analysisOptions) {
    const first = await vision.analyzeCanvas(session.sourceCanvas, analysisOptions);
    const weak = first.drafts.length === 0
      || first.warnings.length > 0
      || (!first.detections.length)
      || first.detections.some((item) => !item.templateMatched && !item.unsupportedOpcode)
      || (session.lastCaptureSharpness > 0 && session.lastCaptureSharpness < 26);
    if (!weak) return first;
    setStatus("识别置信度偏低，正在尝试去模糊增强后重试…");
    const started = Date.now();
    let enhanced = null;
    try {
      const sharpened = vision.sharpenCanvas(session.sourceCanvas, 1.0, 2);
      enhanced = await vision.analyzeCanvas(sharpened, analysisOptions);
    } catch (error) {
      console.log(`[vision-enhance] sharpened pass failed: ${error}`);
      return first;
    }
    if (cameraApi?.isOpenHarmony?.()) {
      console.log(`[vision-enhance] cost=${Date.now() - started}ms first=${scoreVisionResult(first).toFixed(2)} enhanced=${scoreVisionResult(enhanced).toFixed(2)}`);
    }
    if (!enhanced || scoreVisionResult(enhanced) <= scoreVisionResult(first)) return first;
    session.enhancedUsed = true;
    return enhanced;
  }

  /* 用户手动修正后，把这张贴纸学成模板（下次直接认出）。 */
  function normalizeLearnedValue(kind, rawValue) {
    const value = String(rawValue ?? "").trim();
    if (!value) return "";
    try {
      if (kind === "register") return vision.normalizeRegister(value) || "";
      if (kind === "immediate") {
        const immediate = vision.normalizeImmediate(value);
        return immediate === "" || immediate === null || immediate === undefined ? "" : String(immediate);
      }
      if (kind === "label") return vision.normalizePhysicalLabel(value) || "";
    } catch (error) {
      return "";
    }
    return "";
  }

  function maybeLearnOperand(operand, rawValue) {
    if (!operand || !operand.learningImage || !vision.learnPrintedTemplate) return;
    const value = normalizeLearnedValue(operand.kind, rawValue);
    if (!value) return;
    if (operand.value === value && operand.templateMatched) return;
    if (operand.learnedValue === value) return;
    const learned = vision.learnPrintedTemplate(operand, value);
    if (learned) {
      console.log(`[vision-learn] ${operand.kind}:${value}`);
      setStatus(`已记住这张「${value}」贴纸，下次识别会更容易。`);
    }
  }

  function maybeLearnOpcode(detection, opcode) {
    if (!detection || !detection.learningImage || !opcode || !vision.learnPrintedTemplate) return;
    const learned = vision.learnPrintedTemplate(detection, String(opcode).toLowerCase());
    if (learned) {
      console.log(`[vision-learn] instruction:${opcode}`);
      setStatus(`已记住这条「${String(opcode).toUpperCase()}」指令贴纸，下次识别会更容易。`);
    }
  }

  async function analyzePhoto() {
    if (!session.sourceCanvas.width || session.busy) return;
    setBusy(true);
    session.result = null;
    session.drafts = [];
    dom.apply.disabled = true;
    dom.warnings.hidden = true;
    dom.resultList.innerHTML = '<div class="vision-result-empty"><span class="vision-spinner"></span>正在分析积木结构…</div>';
    try {
      const cameraConfig = cameraApi?.getConfig?.() || {};
      logCanvasStats("analyze-before", session.sourceCanvas);
      // 摄像头提供更高分辨率时，按比例放大分析画布：打印标签在分析图上更清晰，
      // 模板匹配与操作数识别都会更稳（RV2 上代价约 1-2 秒）。
      const highResolution = session.sourceCanvas.width >= 1600 || session.sourceCanvas.height >= 1200;
      const analysisMaxWidth = highResolution
        ? Math.max(Number(cameraConfig.analysisMaxWidth) || 880, 960)
        : cameraConfig.analysisMaxWidth;
      const analysisMaxHeight = highResolution
        ? Math.max(Number(cameraConfig.analysisMaxHeight) || 680, 760)
        : cameraConfig.analysisMaxHeight;
      const result = await analyzeWithEnhancement({
        runOcr: dom.ocrToggle.checked,
        allowNetworkOcr: cameraConfig.networkOcr !== false,
        instructionDefinitions: bridge.instructionDefinitions,
        maxAnalysisWidth: analysisMaxWidth,
        maxAnalysisHeight: analysisMaxHeight,
        onProgress: (message) => setStatus(message)
      });
      logCanvasStats("analyze-after", session.sourceCanvas);
      if (cameraApi?.isOpenHarmony?.()) {
        console.log(`[vision-canvas] analyze result blocks=${result.detections.length} drafts=${result.drafts.length} warnings=${JSON.stringify(result.warnings)}`);
      }
      session.result = result;
      session.drafts = result.drafts;
      const provisionalCount = result.detections.filter((item) => item.provisional).length;
      if (provisionalCount) {
        result.warnings.push(`有 ${provisionalCount} 个参数由候选自动推定（已标记“推定”），请核对后再导入。`);
      }
      drawResultPreview();
      renderWarnings(result.warnings);
      renderDrafts();
      updateApplyState();
      const instructionCount = result.drafts.length;
      const blockCount = result.detections.length;
      const groupedIssues = result.drafts.map((draft) => partitionDraftIssues(draft.errors));
      const errorCount = groupedIssues.filter((group) => group.errors.length).length;
      const warningCount = groupedIssues.filter((group) => group.warnings.length).length;
      let status = `检测到 ${blockCount} 块积木，重建 ${instructionCount} 条指令。请核对后导入。`;
      if (provisionalCount) {
        status += ` 其中 ${provisionalCount} 个参数是自动推定的（标记“推定”）。`;
      }
      if (result.missingInstructionRow) {
        status = "可能漏识别了一条指令。请确认所有积木标签清晰可见后重拍。";
      } else if (!instructionCount && blockCount) {
        status = `检测到 ${blockCount} 块操作数积木，识别结果已标注在照片上。`;
      } else if (errorCount) {
        status = `检测到 ${blockCount} 块积木，其中 ${errorCount} 条指令存在必须修正的语法错误，已标红。`;
      } else if (warningCount) {
        status = `检测到 ${blockCount} 块积木，其中 ${warningCount} 条指令存在结构警示；可删除多余积木或直接导入。`;
      }
      setStatus(status + (session.enhancedUsed ? "（已启用去模糊增强）" : ""), result.missingInstructionRow || blockCount === 0 || errorCount > 0);
    } catch (error) {
      dom.resultList.innerHTML = '<div class="vision-result-empty error">识别失败，请调整角度、光线或手动上传其他照片。</div>';
      setStatus(error instanceof Error ? error.message : "识别失败。", true);
    } finally {
      setBusy(false);
    }
  }

  function drawResultPreview() {
    dom.preview.width = session.sourceCanvas.width;
    dom.preview.height = session.sourceCanvas.height;
    const context = dom.preview.getContext("2d");
    context.drawImage(session.sourceCanvas, 0, 0);
    vision.drawDetections(dom.preview, session.result);
  }

  function renderWarnings(warnings) {
    const filtered = (warnings || []).filter(Boolean);
    dom.warnings.hidden = filtered.length === 0;
    dom.warnings.innerHTML = filtered.map((warning) => `<p>${escapeHtml(warning)}</p>`).join("");
  }

  function partitionDraftIssues(issues) {
    const grouped = { errors: [], warnings: [] };
    (issues || []).filter(Boolean).forEach((issue) => {
      const target = vision.isBlockingDraftIssue(issue) ? grouped.errors : grouped.warnings;
      target.push(issue);
    });
    return grouped;
  }

  function renderDrafts() {
    if (!session.drafts.length) {
      dom.resultList.innerHTML = session.result?.detections.length
        ? '<div class="vision-result-empty">照片只有操作数积木。拼接到指令积木后即可识别并导入程序。</div>'
        : '<div class="vision-result-empty">没有检测到可导入的长条指令积木。</div>';
      return;
    }
    dom.resultList.innerHTML = session.drafts.map((draft, index) => renderDraftCard(draft, index)).join("");
  }

  function renderLabelOptions(selected, includeNone = false) {
    const value = String(selected || "").toLowerCase();
    const emptyOption = includeNone
      ? `<option value="" ${value ? "" : "selected"}>无</option>`
      : `<option value="" disabled ${value ? "" : "selected"}>请选择标签</option>`;
    const labelOptions = vision.PHYSICAL_LABEL_NAMES
      .map((label) => `<option value="${escapeHtml(label)}" ${value === label ? "selected" : ""}>${escapeHtml(label)}</option>`)
      .join("");
    return emptyOption + labelOptions;
  }

  function renderDraftCard(draft, index) {
    const definition = bridge.instructionDefinitions[draft.opcode];
    const fields = definition?.fields || [];
    const categoryOpcodes = vision.CATEGORY_OPCODES[draft.category] || bridge.baseOpcodes;
    const options = (draft.opcode ? "" : '<option value="" selected disabled>请选择指令</option>') + categoryOpcodes
      .filter((opcode) => bridge.baseOpcodes.includes(opcode))
      .map((opcode) => `<option value="${opcode}" ${opcode === draft.opcode ? "selected" : ""}>${opcode.toUpperCase()}</option>`)
      .join("");
    const issues = partitionDraftIssues(draft.errors);
    const errorText = issues.errors.join(" ");
    const warningText = issues.warnings.join(" ");
    return `
      <article class="vision-draft-card vision-category-${escapeHtml(draft.category)} ${errorText ? "has-error" : ""} ${warningText ? "has-warning" : ""}" data-vision-index="${index}">
        <div class="vision-draft-head">
          <span class="vision-draft-index">${index + 1}</span>
          <label class="${draft.opcodeProvisional ? "vision-field-provisional" : ""}">
            指令${draft.opcodeProvisional ? '<span class="vision-provisional-tag" title="根据参数结构自动推定，请核对">推定</span>' : ""}
            <select data-vision-opcode>${options}</select>
          </label>
          <label class="vision-label-tag-field">
            左上定义标签
            <select data-vision-label-tag>${renderLabelOptions(draft.labelTag, true)}</select>
          </label>
          <button class="vision-delete-instruction" data-vision-delete-instruction type="button" title="删除这条识别指令">删除指令</button>
        </div>
        ${renderOpcodeSuggestions(draft)}
        <div class="vision-draft-fields">
          ${fields.map((field, fieldIndex) => renderDraftField(draft, field, fieldIndex)).join("")}
        </div>
        ${renderDetectedOperands(draft)}
        <div class="vision-draft-error" ${errorText ? "" : "hidden"}>${escapeHtml(errorText)}</div>
        <div class="vision-draft-warning" ${warningText ? "" : "hidden"}>${escapeHtml(warningText)}</div>
      </article>
    `;
  }

  function renderDraftField(draft, field, fieldIndex) {
    const kind = fieldKind(field);
    const detected = draft.values[field] !== undefined && draft.values[field] !== ""
      ? draft.values[field]
      : draft.sequenceValues[fieldIndex] ?? "";
    const operand = draft.fieldOperands ? draft.fieldOperands[field] : null;
    const provisional = Boolean(detected && operand && operand.provisional);
    const suggestions = !detected && operand && Array.isArray(operand.suggestions)
      ? operand.suggestions.filter((item) => item && item.value).slice(0, 3)
      : [];
    const provisionalBadge = provisional
      ? '<span class="vision-provisional-tag" title="由候选自动推定，请核对后再导入">推定</span>'
      : "";
    if (kind === "label") {
      return `
        <label class="${detected ? "" : "vision-field-missing"} ${provisional ? "vision-field-provisional" : ""}">
          ${escapeHtml(fieldDisplayName(field))}${provisionalBadge}
          <select data-vision-field="${escapeHtml(field)}">${renderLabelOptions(detected)}</select>
          ${renderFieldSuggestions(field, suggestions)}
        </label>
      `;
    }
    const type = kind === "immediate" ? "number" : "text";
    const placeholder = kind === "register" ? "x0～x31" : "整数";
    return `
      <label class="${detected ? "" : "vision-field-missing"} ${provisional ? "vision-field-provisional" : ""}">
        ${escapeHtml(fieldDisplayName(field))}${provisionalBadge}
        <input data-vision-field="${escapeHtml(field)}" type="${type}" value="${escapeHtml(detected)}" placeholder="${placeholder}" />
        ${renderFieldSuggestions(field, suggestions)}
      </label>
    `;
  }

  function renderFieldSuggestions(field, suggestions) {
    if (!suggestions.length) return "";
    const buttons = suggestions.map((item) => {
      const confidence = Math.round(Number(item.confidence || 0) * 100);
      return `<button type="button" class="vision-suggest-chip" data-vision-suggest-field="${escapeHtml(field)}" data-vision-suggest-value="${escapeHtml(String(item.value))}" title="采用这个候选值（匹配度 ${confidence}%）">${escapeHtml(String(item.value))}<em>${confidence}%</em></button>`;
    }).join("");
    return `<span class="vision-suggest-row"><span>未识别，可能是：</span>${buttons}</span>`;
  }

  function renderOpcodeSuggestions(draft) {
    if (draft.opcode && !draft.opcodeProvisional) return "";
    const candidates = Array.isArray(draft.opcodeCandidates) ? draft.opcodeCandidates : [];
    if (!candidates.length) return "";
    // 结构推断出多个同结构候选（如 lw/sw、add/sub）时，仍列出可一键确认。
    if (draft.opcode && !draft.opcodeProvisional) return "";
    const buttons = candidates.map((opcode) => {
      const matched = (draft.opcodeCandidates || []).includes(opcode);
      const active = draft.opcode === opcode ? " is-active" : "";
      return `<button type="button" class="vision-suggest-chip${active}" data-vision-opcode-suggest="${escapeHtml(opcode)}" title="根据参数结构推荐的指令">${escapeHtml(opcode.toUpperCase())}</button>`;
    }).join("");
    return `<div class="vision-opcode-suggest"><span>指令字母未读清，按参数结构可能是：</span>${buttons}</div>`;
  }

  function renderDetectedOperands(draft) {
    const operands = draft.operands || [];
    const items = operands.map((operand, operandIndex) => {
      const value = operand.value !== "" && operand.value !== undefined
        ? operand.value
        : operand.rawText || "未识别";
      return `
        <button class="vision-detected-block kind-${escapeHtml(operand.kind)} ${operand.provisional ? "is-provisional" : ""}" data-vision-delete-operand="${operandIndex}" type="button" title="${operand.provisional ? "由候选自动推定，请核对；点击 × 可删除后手动输入" : "删除这个下挂积木"}">
          <span>${escapeHtml(operandKindDisplayName(operand.kind))}</span>
          <strong>${escapeHtml(value)}</strong>
          ${operand.provisional ? '<em class="vision-provisional-inline">推定</em>' : ""}
          <i aria-hidden="true">×</i>
        </button>
      `;
    }).join("");
    return `
      <div class="vision-detected-operands">
        <span>检测到的下挂积木（点击 × 删除）</span>
        <div>${items || '<em>无下挂积木</em>'}</div>
      </div>
    `;
  }

  function handleResultClick(event) {
    const row = event.target.closest("[data-vision-index]");
    if (!row) return;
    const draftIndex = Number(row.dataset.visionIndex);
    const opcodeSuggestion = event.target.closest("[data-vision-opcode-suggest]");
    if (opcodeSuggestion) {
      const draft = session.drafts[draftIndex];
      if (!draft) return;
      syncDraftFromRow(row, draft);
      draft.opcode = opcodeSuggestion.dataset.visionOpcodeSuggest || "";
      draft.opcodeProvisional = false;
      maybeLearnOpcode(draft.source, draft.opcode);
      const definition = bridge.instructionDefinitions[draft.opcode];
      draft.values = vision.mapFieldsFromOperands(definition?.fields || [], draft.operands).values;
      validateDraft(draft);
      renderDrafts();
      updateApplyState();
      setStatus(`已选择指令 ${String(draft.opcode).toUpperCase()}，请核对参数。`);
      return;
    }
    const suggestionButton = event.target.closest("[data-vision-suggest-field]");
    if (suggestionButton) {
      const draft = session.drafts[draftIndex];
      if (!draft) return;
      syncDraftFromRow(row, draft);
      const field = suggestionButton.dataset.visionSuggestField;
      const value = suggestionButton.dataset.visionSuggestValue || "";
      draft.values[field] = value;
      const operand = draft.fieldOperands ? draft.fieldOperands[field] : null;
      if (operand) {
        maybeLearnOperand(operand, value);
        operand.value = value;
        operand.rawText = value;
        operand.templateMatched = true;
        operand.suggestions = [];
      }
      validateDraft(draft);
      renderDrafts();
      updateApplyState();
      setStatus(`已采用候选值 ${value}，请核对后导入。`);
      return;
    }
    if (event.target.closest("[data-vision-delete-instruction]")) {
      session.drafts.splice(draftIndex, 1);
      renderDrafts();
      updateApplyState();
      setStatus(session.drafts.length ? "已删除一条识别指令，请继续核对。" : "识别结果已清空，请重新识别或取消。", !session.drafts.length);
      return;
    }
    const operandButton = event.target.closest("[data-vision-delete-operand]");
    if (!operandButton) return;
    const draft = session.drafts[draftIndex];
    syncDraftFromRow(row, draft);
    const operandIndex = Number(operandButton.dataset.visionDeleteOperand);
    if (!Number.isInteger(operandIndex) || operandIndex < 0 || operandIndex >= draft.operands.length) return;
    draft.operands.splice(operandIndex, 1);
    const definition = bridge.instructionDefinitions[draft.opcode];
    draft.values = vision.mapFieldsFromOperands(definition?.fields || [], draft.operands).values;
    draft.sequenceValues = draft.operands.map((operand) => operand.value);
    validateDraft(draft);
    renderDrafts();
    updateApplyState();
    setStatus(`已删除第 ${draftIndex + 1} 条指令的一个下挂积木，请继续核对。`);
  }
  function handleResultChange(event) {
    const row = event.target.closest("[data-vision-index]");
    if (!row) return;
    const draft = session.drafts[Number(row.dataset.visionIndex)];
    // Replacing the preview can blur an input from a discarded draft.
    if (!draft) return;
    syncDraftFromRow(row, draft);
    if (!event.target.matches("[data-vision-opcode]")) {
      const field = event.target.dataset?.visionField;
      if (field && draft.fieldOperands) {
        maybeLearnOperand(draft.fieldOperands[field], event.target.value);
      }
      updateDraftCardValidation(row, draft);
      return;
    }
    draft.opcode = event.target.value;
    maybeLearnOpcode(draft.source, draft.opcode);
    const definition = bridge.instructionDefinitions[draft.opcode];
    draft.values = vision.mapFieldsFromOperands(definition?.fields || [], draft.operands).values;
    validateDraft(draft);
    renderDrafts();
    updateApplyState();
  }

  function validateDraft(draft) {
    const definition = bridge.instructionDefinitions[draft.opcode];
    draft.errors = vision.validateDraftOperands(draft.opcode, definition, draft.operands || [], draft.values || {}, draft);
    return draft.errors;
  }

  function updateApplyState() {
    session.drafts.forEach(validateDraft);
    const canApply = !session.busy && !session.result?.missingInstructionRow && vision.canApplyDrafts(session.drafts);
    dom.apply.disabled = !canApply;
    dom.apply.setAttribute("aria-disabled", String(!canApply));
    dom.apply.title = canApply
      ? "将核对后的结果应用到指令编辑区"
      : session.result?.missingInstructionRow
        ? "请重拍，确认没有漏掉指令"
        : session.drafts.length
        ? "请先修正所有红色语法错误"
        : "请先完成照片识别";
  }

  function updateDraftCardValidation(row, draft) {
    const issues = partitionDraftIssues(validateDraft(draft));
    row.classList.toggle("has-error", issues.errors.length > 0);
    row.classList.toggle("has-warning", issues.warnings.length > 0);
    const errorBox = row.querySelector(".vision-draft-error");
    if (errorBox) {
      errorBox.hidden = issues.errors.length === 0;
      errorBox.textContent = issues.errors.join(" ");
    }
    const warningBox = row.querySelector(".vision-draft-warning");
    if (warningBox) {
      warningBox.hidden = issues.warnings.length === 0;
      warningBox.textContent = issues.warnings.join(" ");
    }
    updateApplyState();
  }

  function handleResultInput(event) {
    const row = event.target.closest("[data-vision-index]");
    if (!row) return;
    const draft = session.drafts[Number(row.dataset.visionIndex)];
    if (!draft) return;
    syncDraftFromRow(row, draft);
    const field = event.target.dataset?.visionField;
    if (field && draft.fieldOperands) {
      maybeLearnOperand(draft.fieldOperands[field], event.target.value);
    }
    updateDraftCardValidation(row, draft);
  }

  function syncDraftFromRow(row, draft) {
    if (!draft) return;
    draft.opcode = row.querySelector("[data-vision-opcode]")?.value || draft.opcode;
    draft.labelTag = row.querySelector("[data-vision-label-tag]")?.value.trim() || "";
    row.querySelectorAll("[data-vision-field]").forEach((input) => {
      draft.values[input.dataset.visionField] = input.value.trim();
    });
  }

  function collectInstructions() {
    dom.resultList.querySelectorAll("[data-vision-index]").forEach((row) => {
      const draft = session.drafts[Number(row.dataset.visionIndex)];
      syncDraftFromRow(row, draft);
      updateDraftCardValidation(row, draft);
    });
    return session.drafts.map((draft, index) => {
      const definition = bridge.instructionDefinitions[draft.opcode];
      const issues = partitionDraftIssues(validateDraft(draft));
      if (issues.errors.length) throw new Error(`第 ${index + 1} 条：${issues.errors[0]}`);
      if (!definition || definition.macro) throw new Error(`第 ${index + 1} 条指令名称无效。`);
      const instruction = { opcode: draft.opcode };
      const labelTag = validateLabel(draft.labelTag, `第 ${index + 1} 条定义标签`);
      if (labelTag) instruction.labelTag = labelTag;
      definition.fields.forEach((field) => {
        const value = draft.values[field];
        const kind = fieldKind(field);
        if (kind === "register") {
          const normalized = vision.normalizeRegister(value);
          if (!normalized) throw new Error(`第 ${index + 1} 条指令的 ${field} 必须是 x0～x31。`);
          instruction[field] = normalized;
        } else if (kind === "immediate") {
          const normalized = vision.normalizeImmediate(value);
          if (!Number.isInteger(normalized)) throw new Error(`第 ${index + 1} 条指令的 ${field} 必须是整数。`);
          instruction[field] = normalized;
        } else {
          const normalized = validateLabel(value, `第 ${index + 1} 条目标标签`);
          if (!normalized) throw new Error(`第 ${index + 1} 条指令缺少目标标签。`);
          instruction[field] = normalized;
        }
      });
      return instruction;
    });
  }

  function applyResult() {
    if (session.result?.missingInstructionRow) return;
    const firstInvalidIndex = session.drafts.findIndex((draft) => partitionDraftIssues(validateDraft(draft)).errors.length);
    if (firstInvalidIndex >= 0) {
      setStatus("无法应用：请先补全或修正红色语法错误；黄色结构警示不会阻止导入。", true);
      const invalidCard = dom.resultList.querySelector(`[data-vision-index="${firstInvalidIndex}"]`);
      invalidCard?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      invalidCard?.querySelector("input, select")?.focus?.();
      return;
    }
    try {
      const instructions = collectInstructions();
      const count = bridge.applyInstructions(instructions, dom.importMode.value);
      closeDialog();
      setStatus(`已将 ${count} 条识别指令导入工作台。`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "识别结果无法导入。", true);
    }
  }

  function validateLabel(value, description) {
    const normalized = vision.normalizeLabel(value);
    if (String(value || "").trim() && !normalized) throw new Error(`${description}格式无效。`);
    return normalized;
  }

  function fieldKind(field) {
    if (["rd", "rs1", "rs2", "rs3"].includes(field)) return "register";
    if (["imm", "shamt"].includes(field)) return "immediate";
    return "label";
  }

  function fieldDisplayName(field) {
    return {
      rd: "目标寄存器 rd",
      rs1: "源寄存器 rs1",
      rs2: "源寄存器 rs2",
      rs3: "源寄存器 rs3",
      imm: "立即数 imm",
      shamt: "移位量 shamt",
      label: "目标标签"
    }[field] || field;
  }

  function operandKindDisplayName(kind) {
    return {
      register: "寄存器",
      immediate: "立即数",
      label: "标签"
    }[kind] || "积木";
  }

  function setBusy(busy) {
    session.busy = busy;
    dom.analyze.disabled = busy || !session.sourceCanvas.width;
    dom.startCamera.disabled = busy || !dom.cameraSelect?.value;
    dom.captureFrame.disabled = busy || !session.camera;
    dom.imageInput.disabled = busy;
    dom.analyze.textContent = busy ? "识别中…" : "开始识别";
    updateApplyState();
  }

  async function runCameraDiagnostics() {
    if (!cameraApi) {
      setStatus("当前环境缺少摄像头组件，无法诊断。", true);
      return;
    }
    if (dom.diagnosticsPanel) {
      dom.diagnosticsPanel.hidden = false;
      dom.diagnosticsPanel.open = true;
    }
    if (dom.diagnosticsText) dom.diagnosticsText.textContent = "正在采集诊断信息（会请求一次摄像头权限）…";
    setStatus("正在运行摄像头诊断…");
    try {
      const report = await cameraApi.diagnostics({ testUserMedia: true, requestPermission: true });
      // 板端排查：把视觉预览相关元素的实际计算样式一并输出。
      const styleLines = [];
      try {
        const previewStyle = window.getComputedStyle(dom.preview);
        const stage = dom.preview?.parentElement || null;
        const stageStyle = stage ? window.getComputedStyle(stage) : null;
        styleLines.push("--- 视觉预览样式诊断 ---");
        styleLines.push(`canvas maxHeight=${previewStyle.maxHeight} width=${previewStyle.width} height=${previewStyle.height} display=${previewStyle.display}`);
        if (stageStyle) styleLines.push(`stage height=${stageStyle.height} minHeight=${stageStyle.minHeight} overflow=${stageStyle.overflow}`);
        styleLines.push(`dialogBody overflowY=${dom.preview?.closest(".vision-dialog-body") ? window.getComputedStyle(dom.preview.closest(".vision-dialog-body")).overflowY : "n/a"}`);
      } catch (styleError) {
        styleLines.push(`样式诊断失败: ${styleError}`);
      }
      try {
        const learned = vision.userTemplateSummary?.();
        styleLines.push("--- 自学习模板 ---");
        styleLines.push(learned && learned.count
          ? `已学习 ${learned.count} 个贴纸模板: ${learned.values.join(", ")}`
          : "暂无（在识别结果里手动修正一次即可学习）");
      } catch (learnError) {
        styleLines.push(`自学习模板读取失败: ${learnError}`);
      }
      const allLines = report.lines.concat(styleLines);
      if (dom.diagnosticsText) dom.diagnosticsText.textContent = allLines.join("\n");
      try {
        window.console?.log?.(`[camera-diagnostics]\n${allLines.join("\n")}`);
      } catch {
        // ignore
      }
      setStatus("摄像头诊断完成，结果见上方“摄像头诊断结果”。");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (dom.diagnosticsText) dom.diagnosticsText.textContent = `诊断失败：${message}`;
      setStatus(`诊断失败：${message}`, true);
    }
  }

  function setStatus(message, isError = false) {
    dom.status.textContent = message;
    dom.status.classList.toggle("error", isError);
  }

  function readableCameraError(error) {
    const message = error instanceof Error ? error.message : String(error || "");
    if (error?.name === "NotAllowedError") return "摄像头权限被拒绝。请允许权限，或改用“上传照片”。";
    if (error?.name === "NotFoundError") return "没有找到可用摄像头，请连接外接摄像头或上传照片。";
    if (error?.name === "NotReadableError") return "摄像头正被其他程序占用，请关闭占用程序后重试。";
    if (/板端|伴随服务|ohcamera/.test(message)) return message;
    if (error?.name === "NotSupportedError") return `${message} 可改用“上传照片”，或启动板端 USB 摄像头伴随服务。`;
    return `${message || "摄像头启动失败"}，请检查设备、权限与板端服务；也可点击“摄像头诊断”查看详情。`;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  init();
})();
