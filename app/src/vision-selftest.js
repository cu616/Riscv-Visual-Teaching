/*
 * 板端视觉自检（OpenHarmony QA hook）
 *
 * 用途：在香橙派板卡上不依赖摄像头取景质量，直接用随包分发的样例照片跑一遍
 * 识别管线，并在 hilog / console 中输出耗时与识别结果，用于验收视觉模块在
 * RISC-V 真机上的性能与正确性。
 *
 * 触发方式（开发/验收用）：
 *   hdc shell aa start -a EntryAbility -b com.riscv.visualteaching --ps riscvSelfTest 1
 * ArkTS 侧在页面加载完成后调用 window.RiscVVisionSelfTest()。
 */
(function () {
  "use strict";

  if (!window.__riscvLoadErrors) {
    window.__riscvLoadErrors = [];
    window.addEventListener("error", (event) => {
      try {
        window.__riscvLoadErrors.push(`${event.message} @ ${event.filename || ""}:${event.lineno || 0}`);
      } catch {
        // ignore
      }
    });
  }

  const DEFAULT_SAMPLE = () => window.RISCV_SELF_TEST_SAMPLE || "./samples/self-test.jpg";

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(`sample image load failed: ${url}`));
      image.src = url;
    });
  }

  /*
   * 诊断用：比较两种裁剪方式在板端 ArkWeb 上的结果
   *   draw9 = 9 参数 drawImage（识别引擎使用的方式）
   *   copyData = getImageData + putImageData（对照方式）
   * 两者 ink 计数接近说明绘制正常；draw9 为 0 说明该引擎的 9 参数 drawImage 有问题。
   */
  function buildCropDebug(sourceCanvas, result) {
    try {
      const detection = result.detections.find((item) => item.stickerRect && item.kind === "instruction");
      if (!detection) return { note: "no instruction detection" };
      const scale = result.analysisWidth / sourceCanvas.width;
      const sticker = detection.stickerRect;
      const sourceRect = {
        x: sticker.x / scale,
        y: sticker.y / scale,
        width: sticker.width / scale,
        height: sticker.height / scale
      };
      const targetWidth = Math.min(420, Math.round(sourceRect.width * Math.min(5, 420 / sourceRect.width)));
      const targetHeight = Math.round(sourceRect.height * (targetWidth / sourceRect.width));
      function inkCount(imageData) {
        let ink = 0;
        let sum = 0;
        for (let i = 0; i < imageData.data.length; i += 4) {
          const high = Math.max(imageData.data[i], imageData.data[i + 1], imageData.data[i + 2]);
          sum += high;
          if (high < 120) ink += 1;
        }
        const pixels = imageData.data.length / 4;
        return { ink, avg: Math.round(sum / Math.max(1, pixels)), pixels };
      }
      const draw9 = document.createElement("canvas");
      draw9.width = targetWidth;
      draw9.height = targetHeight;
      const draw9Context = draw9.getContext("2d", { willReadFrequently: true });
      draw9Context.fillStyle = "#ffffff";
      draw9Context.fillRect(0, 0, targetWidth, targetHeight);
      draw9Context.drawImage(sourceCanvas, sourceRect.x, sourceRect.y, sourceRect.width, sourceRect.height, 0, 0, targetWidth, targetHeight);
      const draw9Stats = inkCount(draw9Context.getImageData(0, 0, targetWidth, targetHeight));
      let signatureStats = null;
      try {
        const signatureImage = draw9Context.getImageData(0, 0, targetWidth, targetHeight);
        const signature = window.RiscVPrintedLabels?.createSignature(signatureImage);
        if (signature) {
          let nan = 0;
          let sum = 0;
          let max = 0;
          for (let i = 0; i < signature.pixels.length; i += 1) {
            const value = signature.pixels[i];
            if (Number.isNaN(value)) nan += 1;
            else {
              sum += value;
              if (value > max) max = value;
            }
          }
          signatureStats = { aspect: Number(signature.aspect.toFixed(4)), nan, sum: Number(sum.toFixed(3)), max: Number(max.toFixed(3)) };
        } else {
          signatureStats = { null: true };
        }
        try {
          const matchResult = window.RiscVPrintedLabels.match(signatureImage, "instruction", "arithmetic");
          signatureStats.matchInstruction = {
            value: matchResult.value,
            accepted: matchResult.accepted,
            confidence: Number(matchResult.confidence || 0).toFixed(3),
            margin: Number(matchResult.margin || 0).toFixed(3)
          };
          const registerMatch = window.RiscVPrintedLabels.match(signatureImage, "register", "register");
          signatureStats.matchRegister = {
            value: registerMatch.value,
            accepted: registerMatch.accepted,
            confidence: Number(registerMatch.confidence || 0).toFixed(3)
          };
        } catch (error) {
          signatureStats.matchError = String(error);
        }
      } catch (error) {
        signatureStats = { error: String(error) };
      }

      const copy = document.createElement("canvas");
      copy.width = targetWidth;
      copy.height = targetHeight;
      const copyContext = copy.getContext("2d", { willReadFrequently: true });
      const sourceData = sourceCanvas.getContext("2d").getImageData(
        Math.round(sourceRect.x), Math.round(sourceRect.y),
        Math.max(1, Math.round(sourceRect.width)), Math.max(1, Math.round(sourceRect.height))
      );
      const scaled = document.createElement("canvas");
      scaled.width = sourceData.width;
      scaled.height = sourceData.height;
      scaled.getContext("2d").putImageData(sourceData, 0, 0);
      copyContext.drawImage(scaled, 0, 0, targetWidth, targetHeight);
      const copyStats = inkCount(copyContext.getImageData(0, 0, targetWidth, targetHeight));
      return { crop: `${targetWidth}x${targetHeight}`, draw9: draw9Stats, copyData: copyStats, signature: signatureStats };
    } catch (error) {
      return { error: String(error) };
    }
  }

  /* 远距离拍摄兜底验证：把样例照片缩小到 16% 贴到大画布中央，
   * 首轮识别会失败，自动裁切放大重试应能恢复出完整指令。 */
  async function runFarShotSelfTest(sourceCanvas, definitions) {
    const big = document.createElement("canvas");
    big.width = 2400;
    big.height = 1800;
    const context = big.getContext("2d");
    context.fillStyle = "#a88a6a";
    context.fillRect(0, 0, big.width, big.height);
    const targetWidth = Math.round(big.width * 0.16);
    const targetHeight = Math.round(sourceCanvas.height * (targetWidth / sourceCanvas.width));
    context.drawImage(
      sourceCanvas,
      Math.round((big.width - targetWidth) / 2),
      Math.round((big.height - targetHeight) / 2),
      targetWidth,
      targetHeight
    );
    const started = Date.now();
    const result = await window.RiscVVision.analyzeCanvas(big, {
      instructionDefinitions: definitions,
      runOcr: true,
      allowNetworkOcr: false,
      maxAnalysisWidth: 960,
      maxAnalysisHeight: 760
    });
    return {
      analyzeMs: Date.now() - started,
      blocks: result.detections.length,
      instructions: result.drafts.length,
      program: result.drafts.map((draft) => ({
        opcode: draft.opcode,
        labelTag: draft.labelTag || "",
        values: draft.values
      })),
      warnings: result.warnings
    };
  }

  /* 去模糊增强验证：把样例图缩到 1200 宽再人为模糊（模拟板端摄像头偏软），
   * 对比普通识别与去模糊增强后的识别结果。 */
  async function runBlurRecoverySelfTest(sourceCanvas, definitions) {
    const width = 1200;
    const height = Math.max(1, Math.round(sourceCanvas.height * (width / sourceCanvas.width)));
    const base = document.createElement("canvas");
    base.width = width;
    base.height = height;
    base.getContext("2d").drawImage(sourceCanvas, 0, 0, width, height);
    const blurred = document.createElement("canvas");
    blurred.width = width;
    blurred.height = height;
    const blurContext = blurred.getContext("2d");
    if (typeof blurContext.filter === "string") {
      blurContext.filter = "blur(1.5px)";
      blurContext.drawImage(base, 0, 0);
      blurContext.filter = "none";
    } else {
      const tiny = document.createElement("canvas");
      tiny.width = Math.max(8, Math.round(width / 6));
      tiny.height = Math.max(8, Math.round(height / 6));
      tiny.getContext("2d").drawImage(base, 0, 0, tiny.width, tiny.height);
      blurContext.drawImage(tiny, 0, 0, width, height);
    }
    const options = {
      instructionDefinitions: definitions,
      runOcr: true,
      allowNetworkOcr: false,
      maxAnalysisWidth: 960,
      maxAnalysisHeight: 760,
      skipAutoCrop: true
    };
    const summarize = (result) => {
      const confidences = result.detections.map((item) => Number(item.confidence || 0)).filter((value) => value > 0);
      return {
        blocks: result.detections.length,
        instructions: result.drafts.length,
        avgConfidence: confidences.length
          ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(2))
          : 0,
        program: result.drafts.map((draft) => ({
          opcode: draft.opcode,
          labelTag: draft.labelTag || "",
          values: draft.values
        }))
      };
    };
    const blurStarted = Date.now();
    const blurredResult = await window.RiscVVision.analyzeCanvas(blurred, options);
    const blurMs = Date.now() - blurStarted;
    const sharpenStarted = Date.now();
    const sharpened = window.RiscVVision.sharpenCanvas(blurred, 1.0, 2);
    const sharpenMs = Date.now() - sharpenStarted;
    const enhancedResult = await window.RiscVVision.analyzeCanvas(sharpened, options);
    return {
      blurMs,
      sharpenMs,
      blurred: summarize(blurredResult),
      enhanced: summarize(enhancedResult)
    };
  }

  async function runSelfTest(url = DEFAULT_SAMPLE(), options = {}) {
    try {
      const startedAt = Date.now();
      const image = await loadImage(url);
      const decodeMs = Date.now() - startedAt;
      const maxSide = 2400;
      const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      const analysisStart = Date.now();
      const definitions = window.RiscVAppVisionBridge?.instructionDefinitions || {};
      const result = await window.RiscVVision.analyzeCanvas(canvas, {
        instructionDefinitions: definitions,
        // 打印标签模板识别是离线本机匹配；保持开启才能得到完整程序。
        runOcr: true,
        allowNetworkOcr: false,
        maxAnalysisWidth: options.maxAnalysisWidth,
        maxAnalysisHeight: options.maxAnalysisHeight,
        onProgress: (message) => console.log(`[vision-selftest] ${message}`)
      });
      let farShot = null;
      try {
        farShot = await runFarShotSelfTest(canvas, definitions);
      } catch (error) {
        farShot = { error: String(error) };
      }
      let blurRecovery = null;
      try {
        blurRecovery = await runBlurRecoverySelfTest(canvas, definitions);
      } catch (error) {
        blurRecovery = { error: String(error) };
      }
      const summary = {
        sample: url.startsWith("data:") ? "embedded-sample" : url,
        imageSize: `${canvas.width}x${canvas.height}`,
        decodeMs,
        analyzeMs: Date.now() - analysisStart,
        blocks: result.detections.length,
        instructions: result.drafts.length,
        farShot,
        blurRecovery,
        cropDebug: buildCropDebug(canvas, result),
        detections: result.detections.map((detection) => ({
          kind: detection.kind,
          value: detection.value || "",
          rawText: detection.rawText || "",
          confidence: Number(detection.confidence || 0).toFixed(2),
          size: `${Math.round(detection.width)}x${Math.round(detection.height)}`,
          sticker: detection.stickerRect ? `${Math.round(detection.stickerRect.width)}x${Math.round(detection.stickerRect.height)}` : "missing",
          color: detection.colorName || ""
        })),
        matcher: {
          printedLabels: typeof window.RiscVPrintedLabels,
          templates: window.RiscVPrintedLabelTemplates?.samples?.length || 0,
          namedTemplates: window.RiscVNamedLabelTemplates?.samples?.length || 0
        },
        loadErrors: (window.__riscvLoadErrors || []).slice(0, 10),
        program: result.drafts.map((draft) => ({
          opcode: draft.opcode,
          labelTag: draft.labelTag || "",
          values: draft.values
        })),
        warnings: result.warnings
      };
      console.log(`[vision-selftest] ${JSON.stringify(summary)}`);
      return summary;
    } catch (error) {
      console.log(`[vision-selftest] FAILED ${error?.stack || error}`);
      throw error;
    }
  }

  window.RiscVVisionSelfTest = runSelfTest;
})();
