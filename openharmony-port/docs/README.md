# OpenHarmony 文档目录向导

更新时间：2026-12-02

本文是 `openharmony-port/docs/` 的入口。OpenHarmony 方向当前不是 ArkUI 原生重写，也不是继续维护 `ohos_electron_hap/` 作为主线，而是：

```text
app/ 非 Blockly 自研积木（含视觉模块）
→ npm.cmd run oh:check
→ rawfile 静态资源
→ ArkTS Index.ets + ArkWeb 加载本地页面
→ OpenHarmonyBridge + OpenHarmonyCamera 桥
→ USB 摄像头：getUserMedia / ohcamera 伴随服务 / 系统相册
```

## 1. 推荐阅读顺序

| 顺序 | 文档 | 状态 | 用途 |
| --- | --- | --- | --- |
| 1 | [OpenHarmony ArkWeb 移植版说明](../README.md) | 当前入口 | 移植版总体路线、已完成内容和验证顺序。 |
| 2 | [USB 摄像头接入与视觉模块移植](USB摄像头与视觉模块移植.md) | **当前重点** | 视觉模块移植内容、USB UVC 接入三种方案、判定流程与上板验收清单。 |
| 3 | [OH 开发经验与 AI 接手须知](OH开发经验与AI接手须知.md) | 当前有效 | DevEco、SDK、AppScope、HDC、ArkWeb 和 RV2 经验。 |
| 4 | [2026-05-09 UI 与 OpenHarmony 展示移植方案](2026-05-09_UI与OpenHarmony展示移植方案.md) | 当前有效 | 新 UI、机器状态动画和 OpenHarmony 展示同步到 ArkWeb 的方案。 |
| 5 | [HDC 部署检查清单](HDC部署检查清单.md) | 当前有效 | 真机连接、构建安装、运行验收和排错。 |
| 6 | [OpenHarmony / 香橙派移植记录](移植记录.md) | 阶段记录 | 迁移过程、风险和命令行构建推进记录。 |
| 7 | [ohcamera 板端伴随服务说明](../native/ohcamera/README.md) | 当前有效 | V4L2 → HTTP 快照服务的构建、部署、接口与排错。 |

## 2. 按任务阅读

### 2.1 只想确认本地结构是否正确

读 [OpenHarmony ArkWeb 移植版说明](../README.md)，然后在仓库根目录运行：

```powershell
npm.cmd run oh:check
```

这会同步 `app/` 到 rawfile，生成诊断页，并执行结构 smoke。它不等价于 DevEco 构建成功，也不等价于真机运行成功。

### 2.2 要接 USB 摄像头 / 拍实体积木识别

读 [USB 摄像头接入与视觉模块移植](USB摄像头与视觉模块移植.md)，按顺序执行：

```powershell
# 1) 板端诊断（内核是否识别 UVC / OH 相机框架是否可见 / helper 是否可用）
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/oh-camera-diagnose.ps1

# 2) 部署并启动板端伴随服务（内核能看到 /dev/video* 时）
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1

# 3) 在 App 里：拍摄识别 → 摄像头诊断 / 选择摄像头 → 拍照 → 识别 → 应用
```

本机（Windows）可先验证协议与网页帧源，不需要板子：

```powershell
npm.cmd run oh:helper:win          # 构建本机测试版（需要 gcc）
node app\test-camera-source.mjs    # 真实 HTTP + JPEG 的帧源集成检查
```

### 2.3 要在 DevEco Studio 打开或修构建

先读：

1. [OH 开发经验与 AI 接手须知](OH开发经验与AI接手须知.md)
2. [OpenHarmony ArkWeb 移植版说明](../README.md)
3. [OpenHarmony / 香橙派移植记录](移植记录.md)

重点关注：

```text
build-profile.json5
AppScope/app.json5
entry/src/main/module.json5            # ohos.permission.CAMERA
entry/src/main/ets/pages/Index.ets     # onPermissionRequest / onShowFileSelector
entry/src/main/ets/common/OhCameraBridge.ets
entry/src/main/resources/rawfile/app/
```

### 2.4 要上香橙派 RV2 真机

先读：

1. [HDC 部署检查清单](HDC部署检查清单.md)
2. [OH 开发经验与 AI 接手须知](OH开发经验与AI接手须知.md)
3. [USB 摄像头接入与视觉模块移植](USB摄像头与视觉模块移植.md)

重点验证：

- ArkWeb 页面不是白屏。
- 视觉对话框能打开，"摄像头诊断"输出完整。
- USB 摄像头（板端服务）能取景、拍照、识别、导入工作台。
- 上传照片（系统相册）可用。
- 左侧素材栏、画布、右侧辅助栏在 1080p 下可用。
- 单步执行能显示机器状态格动画。

### 2.5 要同步主线 UI 到 OpenHarmony

先改 `app/`，然后运行：

```powershell
npm.cmd run oh:check
```

不要直接手工修改以下同步产物里的主线文件：

```text
openharmony-port/entry/src/main/resources/rawfile/app/index.html
openharmony-port/entry/src/main/resources/rawfile/app/styles.css
openharmony-port/entry/src/main/resources/rawfile/app/src/
```

可以维护的 OpenHarmony 专用覆盖层：

```text
openharmony-port/entry/src/main/resources/rawfile/app/openharmony-port.css
openharmony-port/entry/src/main/resources/rawfile/app/openharmony-bridge.js
openharmony-port/scripts/templates/datapath-openharmony-stub.js
openharmony-port/scripts/templates/camera-diagnose-labels.json
openharmony-port/entry/src/main/ets/pages/Index.ets
openharmony-port/entry/src/main/ets/common/OhCameraBridge.ets
openharmony-port/native/ohcamera/
```

## 3. 与 `ohos_electron_hap/` 的关系

`ohos_electron_hap/` 是 OpenHarmony Electron 参考工程，体量较大，主要用来查 ArkTS、WebEngine、Electron HAP 和原生能力适配经验。当前产品主线不直接基于它继续开发。

需要查参考工程时，优先只读相关文件或文档，不要把整个参考工程的构建逻辑混入 `openharmony-port/`。
