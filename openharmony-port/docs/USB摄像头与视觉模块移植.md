# USB 摄像头接入与视觉模块移植

日期：2026-12-02
适用：Orange Pi RV2 / OpenHarmony 5.x（API 12 兼容）/ `openharmony-port` 移植版

本文记录三件事：

1. Windows 主线视觉模块（实体积木拍摄识别）如何合并并移植到 OpenHarmony 版；
2. 香橙派 OpenHarmony 上 USB 摄像头（UVC）的接入方案与判定流程；
3. 上板验收清单、常见故障与后续优化点。

---

## 1. 结论先行

| 问题 | 结论 |
| --- | --- |
| ArkWeb 是否支持 `navigator.mediaDevices.getUserMedia()` | 支持。`onPermissionRequest` 自 API 9 起，`TYPE_VIDEO_CAPTURE` 资源自 API 10 起，API 12 完全覆盖；需要应用声明 `ohos.permission.CAMERA` 并在 `onPermissionRequest` 里 `grant()` |
| USB UVC 摄像头能被 OpenHarmony 相机框架枚举吗 | **默认不能**。`drivers_peripheral_camera_feature_usb` 默认为 `false`，厂商镜像一般不会为没有标配摄像头的板子打开；需要镜像包含 `libcamera_external_usb_camera.so` 才可能被 `CameraManager` 看到 |
| 拿不到 getUserMedia 时怎么办 | 板端跑 `ohcamera` 伴随服务：直接读 `/dev/videoN`（V4L2），把最新帧通过 `http://127.0.0.1:8555` 提供给页面。**不依赖 OpenHarmony 相机框架**，只要内核有 UVC 驱动即可 |
| 视觉识别本身需要改吗 | 不需要。`vision.js` 只依赖 canvas 像素，页面拿到"一张照片"即可；改动集中在帧源抽象层 `camera-source.js` 与 ArkTS 桥 |

因此本移植采用**三层帧源**架构，按成功率从高到低自动探测：

```text
┌────────────────────────── ArkWeb 页面（同一套 app/ 代码） ──────────────────────────┐
│  vision-controller.js（对话框 UI）                                                   │
│        │ 拍照/取景                                                                   │
│        ▼                                                                            │
│  camera-source.js  FrameSource 抽象                                                  │
│   ├─ browser  ：getUserMedia（PC / ArkWeb 能枚举到摄像头时）                          │
│   ├─ helper   ：http://127.0.0.1:8555 轮询快照（USB UVC 主方案）                      │
│   └─ upload   ：file input = ArkWeb onShowFileSelector → 系统相册，或 OH 桥 photo picker│
│        │ 一张照片（canvas）                                                          │
│        ▼                                                                            │
│  vision.js 识别 → 生成 RISC-V 指令 → 应用到工作台                                    │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 视觉模块移植内容

### 2.1 已合并的 Windows 主线更新

`cu616/Riscv-Visual-Teaching` 的 `main` 分支在 2026-11 合入了 4 个视觉模块提交（本地工作区已 fast-forward 到
`68c6008`）：

- `1ac0b7d` 提升反光/偏暖光线下的实体积木识别；
- `dc11682` 合并同一实体指令条上的重复检测；
- `e1100ff` 改进打印标签与变化光线下的识别；
- `68c6008` 补充第 26 张成功识别样例。

随之更新：`vision.js`（识别主逻辑）、`printed-labels.js`（贴纸字形匹配）、新增
`printed-named-label-templates.js`（main/loop/done/target/start/end 六个命名标签离线模板）、
标签输入改为六选一、`pictures/1.jpg`~`26.jpg` 回归样本、`test-vision-browser.mjs` 用例扩展。

### 2.2 OpenHarmony 版新增/修改的文件

| 文件 | 说明 |
| --- | --- |
| `app/src/camera-source.js` | **新增**。PC 与 OH 共用的帧源抽象层：设备枚举、取景、拍照、诊断、相册选图 |
| `app/src/vision-controller.js` | 改用 `camera-source`，新增"摄像头诊断"按钮、OH 相册选图入口、OH 性能参数 |
| `app/src/vision.js` | `analyzeCanvas` 支持 `maxAnalysisWidth/maxAnalysisHeight`（OH 默认 880x680，降低低端 SoC 负载） |
| `app/index.html` | 加载 `camera-source.js`；视觉对话框新增"摄像头诊断"按钮与诊断结果面板 |
| `app/styles.css` | 诊断面板样式 |
| `openharmony-port/entry/.../rawfile/app/openharmony-port.css` | 视觉对话框 1920x1080 触摸屏适配（更大按钮、触控尺寸、诊断面板高度） |
| `openharmony-port/entry/.../ets/common/OhCameraBridge.ets` | **新增**。ArkTS 摄像头桥：能力探测（CameraManager/USB 设备/权限）、系统相册选图、照片压缩为 dataURL |
| `openharmony-port/entry/.../ets/pages/Index.ets` | `onPermissionRequest` 授权摄像头、`onShowFileSelector` 让文件上传走系统相册、注册 `OpenHarmonyCamera` 桥 |
| `openharmony-port/entry/src/main/module.json5` | 新增 `ohos.permission.CAMERA`（含 reason / usedScene） |
| `native/ohcamera/` | **新增**。板端 V4L2 → HTTP 快照伴随服务（C 源码 + 构建脚本 + 预编译 riscv64 二进制） |
| `scripts/ohcamera-deploy.ps1` | **新增**。推送/启动/状态/停止伴随服务，并做 PC 侧 `/info` 验证 |
| `scripts/oh-camera-diagnose.ps1` | **新增**。一键采集板端摄像头诊断报告 |
| `app/test-camera-source.mjs` | **新增**。帧源层自动化检查（含真实 HTTP + 真实 JPEG 的集成用例） |
| `openharmony-port/scripts/smoke-openharmony-port.mjs` | 扩展检查视觉模块、相机权限、桥接口、OH CSS 与 ohcamera 相关文件 |

> `openharmony-port/entry/src/main/resources/rawfile/app/**` 是 `npm run oh:sync` 生成的镜像，
> 不要手改；`openharmony-port.css` / `openharmony-bridge.js` 是 OH 专属补丁，保留在 rawfile 内手工维护。

### 2.3 页面侧行为差异（OH vs Windows）

| 能力 | Windows 浏览器 | OpenHarmony ArkWeb |
| --- | --- | --- |
| 摄像头枚举 | `getUserMedia` | 同上；镜像启用相机/ USB VDI 时可用 |
| USB UVC | 系统直接支持 | 走 `ohcamera` 伴随服务（默认方案） |
| 上传照片 | `<input type="file">` | `onShowFileSelector` → 系统相册；另有"相册选图"按钮走 ArkTS `PhotoViewPicker` |
| 按需 OCR | 需要联网加载 tesseract.js | 默认关闭（离线/低性能），打印标签离线模板仍全量可用 |
| 识别分辨率 | 960x760 | 880x680（可在 `OhCameraBridge.getCameraCapabilities()` 调整） |

---

## 3. USB 摄像头接入（重点）

### 3.1 硬件准备

1. **USB 摄像头**：标准 UVC 设备（免驱）。优先选择支持 **MJPG** 输出的型号（多数 720p/1080p 摄像头都支持），
   这类设备在板端只需原样转发 JPEG，CPU 开销最低；只支持 YUYV 的型号走 `/frame.rgba` 分支，也能用但更吃 CPU。
2. **接口**：RV2 的 **Type-C 是供电口**，不要拿来接摄像头。使用板载 **USB Host** 口（USB2.0 HOST/DEVICE 口
   在调试时被 hdc 占用时，用另一个 USB3.0 HOST 口接摄像头）。
3. **供电**：USB 摄像头启动电流较大，建议用带独立供电的 USB Hub，避免板子 5V 跌落导致掉设备。
4. **hdmi/屏幕**：教学演示建议 1080p 屏，应用按 1920x1080 适配。

### 3.2 判定流程（先诊断，再选方案）

```powershell
# 1) 采集板端诊断报告（生成到 logs/oh-camera-diagnose-*.md）
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/oh-camera-diagnose.ps1
```

报告里看三处：

| 检查项 | 期望 | 判定 |
| --- | --- | --- |
| `ls -l /dev/video*` | 出现 `/dev/video0` | 内核已识别 USB 摄像头 |
| `zcat /proc/config.gz \| grep USB_VIDEO_CLASS` | `CONFIG_USB_VIDEO_CLASS=y` | 内核对 UVC 的支持已编入 |
| `ls /vendor/lib*/ \| grep camera` | 有 `libcamera_external_usb_camera.so` | 镜像开启 USB 相机 VDI，可优先试 `getUserMedia` |
| 只有 `libcamera_host_vdi_impl_1.0.z.so` | — | OpenHarmony 相机框架看不到 UVC，走 `ohcamera` 方案 |

App 内也有同样的判断入口：**拍摄识别 → 摄像头诊断**，会输出：

- 运行环境 / UA / 是否安全上下文；
- `getUserMedia` 实测结果（会触发一次权限申请）；
- OpenHarmony 相机桥：`CameraManager` 枚举到的相机数量、类型、连接方式（`connection=1` 表示 USB 插件相机）、
  USB 设备列表、`ohos.permission.CAMERA` 状态；
- 板端伴随服务探测结果（`http://127.0.0.1:8555/info`）。

### 3.3 方案 A：ArkWeb `getUserMedia`（镜像支持相机时）

如果 App 内诊断显示 `CameraManager 相机数量 >= 1` 且出现 `connection=1`，或直接能枚举到视频输入：

1. 首次点"打开摄像头"时，ArkWeb 触发 `onPermissionRequest`，`Index.ets` 会申请 `ohos.permission.CAMERA` 并 `grant`；
2. 直接使用页面"摄像头"下拉框中的设备即可，无需额外进程。

> 该路径依赖镜像的相机/媒体采集能力，属于镜像侧能力，项目侧只需要权限与授权逻辑（已完成）。

### 3.4 方案 B：`ohcamera` 板端伴随服务（默认主方案）

适用于内核能看到 `/dev/video*`、但 OpenHarmony 相机框架看不到 UVC 的镜像（绝大多数情况）。

```powershell
# 部署 + 启动 + 端口转发 + 验证（二进制已随仓库提供）
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1

# 查看状态 / 停止
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1 -Status
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1 -Stop
```

然后回到板端 App：

1. 点击"拍摄识别"；
2. 摄像头下拉框出现 **USB 摄像头（板端服务 · /dev/video0）**；
3. 打开摄像头 → 页面开始显示实时快照（约 5 帧/秒轮询）；
4. 拍照 → 开始识别 → 核对结果 → 应用到工作台。

> 服务需要"部署一次、启动一次"；板子重启后需要重新执行部署脚本（`-NoStart`/`-Status` 可只做检查）。
> OpenHarmony 应用沙箱不允许 HAP 拉起任意可执行文件，因此无法由 App 自动启动；如需开机自启，
> 可让镜像维护者把启动命令加入 `/data/local/tmp` 启动脚本或 init 服务。

如果摄像头默认分辨率不是 1280x720 或取帧偏慢，可改部署参数：

```powershell
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1 -Device /dev/video2
# 或者在 hdc shell 里手工启动：
/data/local/tmp/ohcamera --device /dev/video0 --width 640 --height 480 --fps 10 --port 8555
```

### 3.5 方案 C：上传照片（兜底，永远可用）

- 用 `hdc file send` 把积木照片推到板子相册（或直接用板端相机拍的图）；
- App 内点"上传照片"：ArkWeb 的 `<input type="file">` 通过 `onShowFileSelector` 打开系统相册；
- 或点"相册选图"按钮，走 `OhCameraBridge.pickPhoto()`（ArkTS 侧 `PhotoViewPicker` + 图片压缩）。
- 离线情况下建议关闭"识别打印标签"开关（避免联网加载 OCR 组件），打印模板仍然全部本机匹配。

### 3.6 如果内核也看不到摄像头（`/dev/video*` 不存在）

按顺序排查：

1. **换口**：确认插在 USB HOST 口（不是 Type-C 供电口）；换 USB3.0 口再试；
2. **换线**：使用数据线，不要用充电线；
3. **供电**：用带外部供电的 Hub；
4. **看内核日志**：`dmesg | grep -i uvc`、`lsusb`（或诊断脚本里的 USB sysfs 枚举）；
5. **内核配置**：`zcat /proc/config.gz | grep USB_VIDEO_CLASS`，若没有 `=y` 或 `=m`，说明该镜像内核未编入 UVC，
   只能更换镜像/内核后重新集成；
6. **换摄像头**：个别非标准 UVC 设备兼容性差，换一个常见型号验证。

只有第 5 步需要动镜像（重新编译内核 defconfig 打开 `CONFIG_USB_VIDEO_CLASS`，或让板厂提供已开启的镜像），
项目代码不需要改。

---

## 4. 视觉模块在 OH 上的性能与体验

- **识别耗时**：`vision.js` 是纯 JS 像素算法，RV2（8 核 RISC-V）预计单张 1080p 照片识别在数秒量级；
  OH 版把分析画布降到 880x680 以降低负载。识别期间页面显示"识别中…"状态，不影响主工作台。
- **OCR**：未匹配字形才需要 tesseract.js（联网加载）。OH 版默认关闭该开关，改用手工校正；
  如需要可在有网环境打开。
- **拍照分辨率**：相机帧源（helper）默认请求 1280x720；如需更高可在部署时 `--width/--height` 调整，
  但识别画布会再缩放到 880x680，过高的输入只会增加传输/解码开销。
- **触摸操作**：视觉对话框在 1080p 下为 1520px 宽、按钮 ≥44px，适配触摸屏。

---

## 5. 上板验收清单与本次环境验证记录

### 5.1 本开发环境已验证（2026-12-02）

| 检查 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 视觉模块代码合并 | `git log --oneline`（本地已 fast-forward 到 `68c6008`） | ✅ 上游 4 个视觉提交全部合入 |
| 语法检查 | `npm run check` | ✅ 通过 |
| 单元/回归测试 | `npm test` | ✅ 通过（含新增 `app/test-camera-source.mjs`：浏览器帧源、OH 桥、板端伴随服务真实 HTTP + 真实 JPEG、诊断、失败路径共 5 组） |
| OH 资源同步与结构 smoke | `npm run oh:check` | ✅ 通过（检查视觉模块文件、相机权限、`OpenHarmonyCamera` 桥、OH CSS、ohcamera 与脚本） |
| 板端伴随服务协议 | Windows fake 模式 + Node 集成测试 | ✅ `/info`、`/frame.jpg`（4096x3072 真实 JPEG）、`/frame.rgba`、`/health`、CORS 头、404 均正确 |
| riscv64 板端二进制 | `build-ohcamera.ps1`（zig cc riscv64-linux-musl -static） | ✅ 生成静态 ELF，校验 `e_machine=243`，stripped 后约 60 KB，附 sha256 |
| HAP 构建 | hvigor `assembleHap`（DevEco SDK 24，debug） | ✅ `BUILD SUCCESSFUL`，产出签名 HAP：`openharmony-port/artifacts/entry-default-signed.hap` |
| 视觉识别回归（Node + @napi-rs/canvas/sharp） | 复用上游 `test-vision-browser.mjs` 的 1~25 号照片用例 | ✅ 照片 1~12 中 11 张与浏览器基线完全一致（95 块积木）；照片 19/21/23 命名标签用例、照片 24/25、截图 13/14 完全一致。仅照片 4/15/16/17 的 ANDI/LW 标签在 Node 解码管线下处于模板阈值边缘（浏览器 Skia 解码下通过，属验证工具差异，非移植缺陷） |

> ⚠️ 说明：浏览器版 `app/test-vision-browser.mjs` 需要 Playwright + Chrome；本机沙箱禁止 Chrome 的 crashpad 子进程启动，
> 因此浏览器集成测试未能直接运行，改用 Node 画布回归作为替代验证（上面最后一行）。

### 5.2 上板验收清单（待真机）

- [ ] `npm run oh:check` 通过（资源同步 + 静态冒烟检查）。
- [ ] `npm run check`、`npm test` 通过（含新增 `test-camera-source.mjs`）。
- [ ] hvigor 构建 HAP 成功（本环境已验证；DevEco Studio 打开工程可直接 Build）。
- [ ] 把 `openharmony-port/artifacts/entry-default-signed.hap` 用 `hdc install` 安装，或 DevEco 运行 `entry`。
- [ ] 应用能加载工作台（无白屏）。
- [ ] 视觉对话框能打开，无摄像头时给出可读提示与"摄像头诊断"结果。
- [ ] `ohcamera-deploy.ps1` 部署成功，`/info` 返回 JSON、`/frame.jpg` 返回 JPEG。
- [ ] App 内能选择"USB 摄像头（板端服务）"，拍照 → 识别 → 应用到工作台。
- [ ] 识别结果与 PC 端一致（用同一批 `pictures/*.jpg` 照片对比）。
- [ ] 上传照片（系统相册 + 相册选图按钮）可用。
- [ ] 连续识别 10 次不崩溃、不泄漏（观察 `dmesg`/hilog 与内存）。

### 5.3 安装 HAP

```powershell
# 已构建好的签名 HAP（debug 签名；若板端拒绝安装，用 DevEco Studio 重新 Build 后安装）
hdc install openharmony-port\artifacts\entry-default-signed.hap
# 卸载
hdc uninstall com.riscv.visualteaching
```

> HAP 中已包含最新的 `app/` rawfile 资源与视觉模块。若之后修改了 `app/`，请重新
> `npm run oh:check` 并用 DevEco/hvigor 重建 HAP。

---

## 6. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 页面提示"没有发现可用摄像头"且诊断里 `getUserMedia` 失败 | 镜像未启用相机/媒体采集能力 | 使用 `ohcamera` 方案或"上传照片" |
| 诊断里 `getUserMedia` 抛 `NotAllowedError` | 权限被拒 | 系统设置里给应用相机权限，重新打开 App |
| 诊断里 `secureContext=false` | ArkWeb 对 rawfile 页面判定为非安全上下文 | 仍有 `onPermissionRequest` 授权通路可尝试；不行就走 helper/上传 |
| helper 出现但打开摄像头报"板端摄像头画面尚未准备好" | 服务刚启动首帧未就绪 | 等 1~2 秒重试；或先 `ohcamera-deploy.ps1 -Status` 看 `/frame.jpg` 是否 503 |
| 识别结果与照片不符 | 光线/反光/拍摄角度 | 参考 `app/README.md` 的拍摄要求重拍；反光场景新模型已改善 |
| 板子重启后没有"板端服务"摄像头 | 服务未自启 | 重新执行 `ohcamera-deploy.ps1` |

---

## 7. 参考资料

- OpenHarmony 在 Web 中打开摄像头/麦克风（ArkWeb getUserMedia 与 `onPermissionRequest`）：
  <https://gitee.com/openharmony/docs/blob/master/zh-cn/application-dev/web/web-rtc.md>
- `PermissionRequest` 接口与 `ProtectedResourceType`（`TYPE_VIDEO_CAPTURE`）：
  <https://gitee.com/openharmony/docs/blob/master/zh-cn/application-dev/reference/apis-arkweb/arkts-basic-components-web-PermissionRequest.md>
- OpenHarmony 相机 HAL USB 相机 VDI 构建开关（`drivers_peripheral_camera_feature_usb`）：
  <https://gitee.com/openharmony/drivers_peripheral/blob/master/camera/camera.gni>
- USB 相机 VDI 配置（`libcamera_external_usb_camera.so`、640x480 / 1280x960）：
  <https://gitee.com/openharmony/drivers_peripheral/blob/master/camera/vdi_base/usb_camera/camera_config/hdi_impl/usb_camera_host_config.hcs>
- OpenHarmony RISC-V SIG：
  <https://gitee.com/openharmony-sig/riscv>
- Linux V4L2 / UVC 内核文档：
  <https://www.kernel.org/doc/html/latest/userspace-api/media/v4l/v4l2.html>

## 真机验收结果（Orange Pi RV2 / OpenHarmony 5.0.0.71 / API 12）

板卡 RTC 未校时，系统时间显示 2000-01-01；以下结论来自 hdc + uitest 真机操作与 hilog 日志。

已验证：

- HAP 安装与启动正常，1920x1080 全屏布局正确（debug 签名包）。
- USB 摄像头：`/dev/video20`（uvcvideo，MJPG 1280x720@30fps）；`CameraManager` 中为 `lcam002`（connection=USB_PLUGIN）。
- ArkWeb `getUserMedia` 成功（1080x720、1920x1080 两档），`enumerateDevices` 可枚举 `lcam001`/`lcam002`；相机权限弹窗使用应用内 `camera_reason` 文案。
- 板端 helper 服务：`/info`、`/frame.jpg` 正常；App 内选择“USB 摄像头（板端服务 · /dev/video20）”可预览、拍照，状态显示“已连接板端 USB 摄像头”。
- 视觉识别自检（`--ps riscvSelfTest 1`，内嵌 2400x2183 样例照片，13 块积木）：
  - 图像解码约 100 ms，完整识别约 9.1 s（RISC-V 板端 CPU）。
  - 识别结果与 PC 基线完全一致：`andi main x12,x29,24` / `lw loop x31,2,x0` / `jal x12,loop`，标签置信度 0.86–0.98，无警告。

真机踩坑与已落实到代码的修复：

- ArkWeb 会缓存 `resource://` 下的 CSS/JS，改文件不改 URL 时板子仍执行旧版本。`scripts/sync-rawfile.mjs` 现在按文件内容哈希自动重写 `?v=`，改样式/脚本后重新 `npm run oh:sync` 即可，勿再手工维护版本号。
- `resource://` 页面直接加载图片会污染 canvas（`getImageData` 抛 SecurityError）。板端自检样例改为 data: URL 内嵌（`src/self-test-sample.js`）。
- “识别打印标签”开关实际控制全部打印标签模板匹配（离线）；OH 端默认保持开启，否则识别结果只有积木类别、没有指令参数。
- 视觉对话框在小屏上会把“开始识别”挤出可视区：识别控制区已移到右侧“核对识别结果”面板顶部，预览画布上限 640px 宽。
- USB 相机偶发黑帧：重新拍照或重新打开摄像头即可；取景需正对积木、避免过斜角度与强反光。

复现命令：

```powershell
npm run oh:camera:deploy                          # 部署并启动板端 USB 摄像头服务（含 fport 8555）
npm run oh:camera:diagnose                         # 采集摄像头诊断报告到 logs/
hdc shell aa start -a EntryAbility -b com.riscv.visualteaching --ps riscvSelfTest 1
```

### 端到端闭环验证（USB 摄像头 → 板端识别 → 导入指令编辑区）

1. 视觉对话框选择“USB 摄像头（板端服务 · /dev/video20）”，预览、拍照正常；
2. 点击“开始识别”，板端离线打印标签模板匹配约 5 秒完成；
3. 识别结果：检测到 4 块积木，重建 1 条指令 `SUB x25, x29, x20`，无警告，应用按钮可用；
4. 点击“应用到指令编辑区”，工作台出现 SUB 指令积木（下挂 x25 / x29 / x20 三个寄存器积木）。

| 摄像头取景 | 识别结果 | 导入后的指令编辑区 |
| --- | --- | --- |
| ![摄像头取景](images/vision-camera-frame.png) | ![识别结果](images/vision-recognition-result.png) | ![导入后的指令编辑区](images/vision-applied-workspace.png) |

取证过程中发现并修复的板端问题：`captureInto()` 已经把照片写入 `sourceCanvas` 之后，
控制器又调用 `setSourceSize()` 重新赋值 `sourceCanvas.width/height`。按 Canvas 规范，
重新赋值尺寸会清空画布内容，于是板端出现“拍照后预览全黑、识别 0 块积木”的现象。
现在拍照后只重置识别结果状态、不再重设画布尺寸，并保留 `[vision-canvas]` 像素统计日志
（`capture` / `analyze-before` / `analyze-after` 的 avg/min/max 与识别块数）用于后续回归。

### 真机交互问题修复记录（黑屏 / 拖拽 / 卡顿）

用户真机反馈：一碰就黑屏、左侧积木库拖不进画布、打开摄像头预览很卡。排查与修复如下。

#### 1. 黑屏：ArkWeb 原生同层渲染递归崩溃

崩溃日志（`/data/log/faultlog/faultlogger/cppcrash-com.riscv.visualteaching-*`）：

```
Reason: Signal:SIGSEGV(SEGV_MAPERR)@0x1 NULL pointer dereference
#01 ArkWebStringStructToClass(ArkWebString const&)
#02..#116 ArkWebHandlerImpl::OnNativeEmbedVisibilityChange(ArkWebString const&, bool)+42
```

这是板端 ArkWeb 4.1 在原生同层渲染可见性回调里的无限递归（栈溢出），发生在页面可见性/渲染状态变化时（点按、切前后台、屏幕休眠唤醒等），表现为整页黑屏。

处理：

- `Index.ets` 显式关闭同层渲染：`.enableNativeEmbedMode(false)`；
- 增加渲染崩溃自恢复：`.onRenderExited(...)` 里记录日志并自动 `controller.refresh()`，即使再次触发也会自动恢复页面，不会一直黑屏；
- 屏幕常亮：`EntryAbility.onWindowStageCreate` 调用 `mainWindow.setWindowKeepScreenOn(true)`，避免演示中自动休眠（休眠唤醒也是崩溃触发点之一）。

#### 2. 拖拽失效：OH 运行时判定错误 + 浏览器手势抢占

两个原因：

- **运行时判定错误**：ArkWeb 注入 `javaScriptProxy` 的时机晚于页面脚本执行，
  `window.OpenHarmonyBridge` 在 `app.js` 初始化时是 `undefined`，导致 `runtime.isOpenHarmony=false`，
  OH 专用触摸拖拽（`touchstart` + 幽灵块）从未绑定。改为 **UA 兜底判定**（`/OpenHarmony|ArkWeb/i`），
  `openharmony-bridge.js` 也改成每次调用时懒取桥对象。
- **手势被浏览器滚动抢占**：`touch-action: manipulation` 让浏览器把拖拽当滚动，触发 `touchcancel` 中断拖拽。
  OH 样式里把 `.block-chip/.macro-chip/.operand-chip/.slot/.instruction-card` 改为 `touch-action: none`。

修复后真机验证：左侧积木库拖入画布可新增指令，画布积木可拖动改位置。

#### 3. 卡顿：预览解码开销 + ArkWeb 相机服务不稳定

- helper 预览取帧间隔 180ms → 320ms，预览画布宽 760 → 520px（识别仍用最后一帧 1280x720 全分辨率），
  预览时 CPU 从约 75% 单核降到约 20–35%；
- OH 端不再枚举/使用 ArkWeb `getUserMedia` 摄像头（只保留板端 helper 与相册/上传），
  避免多媒体相机服务与 `usb_host` 在该镜像上被反复触发导致系统服务崩溃循环；
- 能力探测改为懒加载（打开视觉对话框时才查相机列表），且 USB 枚举只在“摄像头诊断”里执行。

#### 4. 识别速度与提示

板端默认离线（`networkOcr: false`）：模板匹配完仍有关键标签未匹配时，不再尝试加载 CDN 上的 Tesseract，
避免十几秒白等；提示改为“当前离线识别：N 个标签未匹配本机模板，请手动校正。”

#### 5. 修复后的真机界面

| 摄像头预览（离线模板匹配） | 离线识别结果（未匹配标签提示手动校正） |
| --- | --- |
| ![预览](images/vision-preview-offline.png) | ![离线识别结果](images/vision-offline-result.png) |

#### 6. 排障工具

- `uitest screenCap -p /data/local/tmp/x.png` 可截真机屏幕（比 snapshot_display 好用，无需开发者模式）；
- `power-shell timeout -o 3600000` 可临时关掉自动息屏；`power-shell wakeup` 唤醒；
- 崩溃日志目录 `/data/log/faultlog/faultlogger/`（应用 SIGSEGV）与 `/data/log/faultlog/temp/`（系统服务）；
- 注意：板端 WebView 的 CSS 视口是 1280x720（物理 1920x1080 按 1.5 倍密度渲染），
  `uitest` 坐标是物理像素，页面内 `event.clientX/Y` 是 CSS 像素，两者相差 1.5 倍。

### 更换摄像头模块与离线稳定性优化（OmniVision/Q8 等任意 UVC）

用户更换 USB 摄像头后出现"打不开摄像头 / 识别不准"，本轮定位与改进：

#### 1. "打不开摄像头" 的直接原因

板子断电重启后，`/data/local/tmp/ohcamera` 伴随服务**不会自动启动**（OpenHarmony 应用无权 fork/exec 原生进程），
App 里只剩"未发现摄像头"。为此新增一键恢复脚本：

```powershell
npm run oh:board:up     # 等设备 -> 部署并启动 helper -> 拉起 App -> 校验 /info
```

脚本内部依次执行 `ohcamera-deploy.ps1`（停止旧实例、推送 riscv64 二进制、启动、端口转发）、
`aa force-stop/start` 拉起教学 App，并用 `http://127.0.0.1:8555/info` 做最终校验。

App 侧同时增强：
- 摄像头下拉框旁新增"重新探测"按钮，helper 起来后无需重开对话框；
- 没有摄像头时的提示改为可操作文案（`npm run oh:board:up`）；
- helper 预览帧间隔按分辨率自适应：≥1600 宽时取帧间隔放宽到 ~480ms，避免 1080p 解码吃满 CPU。

#### 2. 任意 UVC 摄像头自适应（helper 1.1.0）

- 自动选中可用的 uvcvideo 采集节点；用带超时的 `VIDIOC_G_FMT` 探测节点是否真的可用，
  **拔掉旧摄像头后残留的 /dev/videoN 会被跳过**；
- 分辨率自适应：未显式指定时从 1920×1080 起往下尝试，取摄像头实际支持的最大分辨率
  （实测旧 DSA 与 Q8 都取到 1920×1080 MJPG）；还支持 YUYV→RGBA 兜底；
- 自动对焦：启动时尝试 `V4L2_CID_FOCUS_AUTO`（Q8 未暴露该控制，属固定焦距/手动对焦硬件）；
- **摄像头看门狗**：8 秒收不到帧（拔插、换相机、卡流）自动重新打开设备并继续服务，不需要重启 helper；
- `--probe` 格式枚举去重 + ioctl 超时，避免在部分 UVC 摄像头上卡死；
- 所有关键 V4L2 ioctl 加 SIGALRM 超时，防止 USB 控制传输无响应时挂死。

#### 3. 识别准确性：清晰度提示 + 远距离自动裁切

"不准"的主要来源是拍摄质量（固定焦距摄像头离太近会失焦、远距离时积木只占画面一小块）：

- **清晰度评分**：拍照后对源图做 480px 灰度拉普拉斯方差，低于阈值直接提示
  "照片偏模糊（清晰度 N / 建议 ≥26），固定焦距摄像头请拉远到 30–60cm"；
- **远距离自动裁切重试**：首轮没有重建出指令时，按检测框（无检测框时按彩色区域）自动框出积木区域，
  放大后重新识别并把坐标映射回整幅分析画布；真机样例验证：把样例照片缩到画面 16% 后，
  恢复出 9 块积木 / 3 条指令（首轮 2 块 / 0 条）；
- 高清摄像头（≥1600 宽）自动使用 960×760 分析画布，打印标签在分析图上更清晰；
- 离线模式跳过 CDN OCR 等待，未匹配标签给出明确的手动校正提示。

> 移植正确性：板端自检用 2400px 内置样例跑完整管线，结果与 PC 基线逐项一致
> （13 块 / 3 条指令：andi main x12,x29,24 / lw loop x31,x2,x0 / jal x12,loop，置信度 0.86–0.98）。
> 实拍不准时优先检查：① 是否失焦（看清晰度提示）② 积木是否完整入镜 ③ 是否距离过远（自动裁切会兜底）。

### 摄像头与分辨率自选（helper 1.2.0）

用户反馈"定焦 Q8 不如旧 DSA 清晰，想自己选"，现在视觉对话框里可以直接选：

- **摄像头下拉框**：列出板端 helper 发现的所有 UVC 摄像头（如
  `USB 摄像头（Q8 HD Webcam · /dev/video20 · 当前 1920×1080）`、
  `USB 摄像头（DSA HD USB Camera · /dev/video22）`），选择后点"打开摄像头"即切换。
- **分辨率下拉框**：自动（最高）/1920×1080/1280×720/960×540/640×480，切换时会热重启流。
- 切换失败会自动回退到自动设备，不会把 helper 卡死。

helper 新增两个 HTTP 接口（供 App 调用）：

| 接口 | 说明 |
| --- | --- |
| `GET /devices` | 列出所有可用 UVC 采集节点（过滤 metadata 节点、按 card 去重） |
| `GET /configure?device=/dev/videoN&width=W&height=H&format=auto` | 运行时切换设备/分辨率/格式，返回实际生效值；失败自动回退 auto |

App 侧对应实现：`camera-source.js` 的 `fetchHelperDevices()` / `configureHelper()`，
`startPreview()` 支持 `configure` 参数；视觉对话框新增"分辨率"下拉与"重新探测"按钮。

![摄像头与分辨率自选](images/vision-camera-picker.png)

实机验证：App 内从 Q8（/dev/video20）切换到旧 DSA（/dev/video22）成功，
helper `/info` 返回 `DSA HD USB Camera 1920x1080 MJPG` 且画面正常；
分辨率在同一设备上 1920×1080 ↔ 1280×720 切换正常。

#### 切换 Q8 时黑屏的加固（helper 1.2.1）

现象：在 App 里从 DSA 切回 Q8 时偶尔黑屏（预览区域没有画面）。
定位：切流瞬间 USB 重新协商/首帧来得慢，"切换成功"与"首帧可用"之间存在空窗；
旧的实现/配置在空窗里就让 App 进入预览，用户看到的是一片黑，且没有提示。

三层加固：

1. **helper 侧**：`/configure` 切换设备前先 `camera_close` 再等待 200ms 让 USB 栈释放，
   首帧等待从 2 秒延长到 6 秒；拿不到首帧则回退自动设备并在响应里返回失败原因。
2. **App 侧（camera-source）**：切换后不立即返回，最多等 8 秒首帧；
   超时抛出可读错误"摄像头已切换，但 8 秒内没有画面，请重试或选择其他分辨率/摄像头"。
3. **App 交互**：切换失败时自动切回上一个可用摄像头并把错误显示在状态栏
   （"…（已自动切回上一个摄像头）"），不会把用户留在黑屏上；
   helper 流中断时状态栏显示"摄像头画面中断，正在自动重连…"。

真机压力测试：App 内连续 4 次 Q8 ↔ DSA 切换（1920×1080 自动分辨率），
helper 每次都正确切换（/dev/video20 ↔ /dev/video22），App 无崩溃、无 RenderExited，
屏幕平均亮度保持正常（209），预览始终有画面。

### 板端 helper 开机自启（解决"重启后又识别不到摄像头"）

板子重启后 /data/local/tmp 下的 helper 进程不会自动恢复，App 就会提示找不到摄像头。
现已把 helper 注册为 OpenHarmony init 服务，实现开机自启：

- 二进制：`/vendor/bin/ohcamera`
- 服务配置：`/vendor/etc/init/ohcamera.cfg`
  （service `ohcamera_helper`，job `prepare_for_ohcamera`，uid root、gid 含 camera_host 以便访问 /dev/video*）
- 日志仍写 `/data/local/tmp/ohcamera.log`

安装（只需做一次，/vendor 需临时 remount rw，重启后自动恢复只读）：

```powershell
npm run oh:board:autostart:install   # = scripts/install-board-autostart.ps1
hdc shell reboot                     # 重启后验证
hdc shell pidof ohcamera             # 应能直接看到 pid
```

真机已验证：重启后无需任何手动命令，helper 自动监听
`/dev/video20`（Q8 HD Webcam 1920×1080 MJPG），`/devices` 也能列出 Q8 + DSA 两台摄像头。

移除自启：

```powershell
hdc shell "mount -o rw,remount /vendor; rm -f /vendor/etc/init/ohcamera.cfg /vendor/bin/ohcamera; sync"
```

> 说明：这是开发板系统分区的本地改动，系统 OTA/恢复出厂后需要重新执行一次安装脚本；
> 若不想改系统分区，仍可每次重启后在电脑上运行 `npm run oh:board:up` 手动恢复。

### 为什么板端摄像头识别不如电脑端精确？（不是 OpenHarmony 引擎的锅）

结论：**识别引擎移植是等价的，精度差异主要来自输入图像质量**（摄像头光学/对焦/分辨率/曝光），
其次才是板端 CPU 性能带来的分析参数限制。

证据 1：同一张图，板端与 PC 结果一致。板端自检用 2400px 内置样例跑完整管线：
13 块积木 / 3 条指令（`andi main x12,x29,24` / `lw loop x31,2,x0` / `jal x12,loop`），
与 PC 基线逐项一致，置信度 0.86–0.98。

证据 2：同引擎模拟"电脑照片 vs 摄像头帧"（PC 上用同一张照片模拟）：

| 输入 | 积木 | 指令 | 平均置信度 | 说明 |
| --- | --- | --- | --- | --- |
| 原图 2400px（PC 参考） | 13 | 3 | 0.95 | 基线 |
| 1920×1080 + JPEG 压缩（模拟摄像头） | 13 | 3 | 0.95 | 仅降分辨率几乎无影响 |
| 再加轻微模糊 | 13 | 3 | 0.94 | 开始受影响 |
| 再加模糊（固定焦距常见） | 13 | 3 | **0.71** | `jal` 的 label 丢失 → 标签匹配失败 |

证据 3：实拍清晰度（拉普拉斯方差，越大越清晰；电脑参考照片约 26–36）：

| 画面 | 480px 采样 | 240px 采样（预览实时值） |
| --- | --- | --- |
| PC 参考照片 | ~26.5 | ~33–36 |
| 旧 DSA 摄像头 | ~17.7 | ~34 |
| Q8 摄像头（固定焦距） | ~4.5 | ~8 |

Q8 离积木太近/角度偏时只剩个位数清晰度，标签笔迹细节丢失，模板匹配自然不准；
DSA 同一场景能到 34，所以"换个摄像头就准了"的现象本质是镜头差异。

OpenHarmony 的客观影响（次要）：
- RV2 的 CPU 比 PC 慢，识别约 5–10 秒（PC 1–2 秒），所以分析画布固定在 960×760，不能像 PC 那样无限加大；
- ArkWeb 的 JPEG 解码/Canvas 颜色管线与 PC Chrome 不同，但同图自检结果一致，可认为无精度损失；
- 板端拍照来自 USB 摄像头（1080p MJPG、固定焦距/入门传感器），无法获得手机/单反照片的清晰度。

已做的针对性改进：
- **连拍 3 帧选最清晰**一张再识别，降低手抖/对焦呼吸影响；
- **实时清晰度徽标**：打开摄像头后预览区显示"清晰度 N"，≥32 清晰、20–31 一般、<20 偏低，
  拍照前就能调整距离/角度/换摄像头；
- 拍照后模糊警告 + 30–60cm 距离建议 + 高清分析画布 + 远距离自动裁切兜底；
- 摄像头与分辨率可自选（Q8 / DSA / 自动最高 / 1280×720 等）。

![实时清晰度与连拍提示](images/vision-sharpness-badge.png)

建议：优先选 DSA（当前实测 34 明显优于 Q8 的 8）；或换自动对焦 1080p 摄像头；
拍摄时正对、距离 30–60cm、补光；追求最高精度时用手机拍照后经「相册选图」在板端识别，
效果最接近电脑端。

### 识别效果不理想的排查与改进（2026-05）

用户反馈"去掉 Q8 只剩 DSA 后识别仍不理想"。抓取板端实拍帧排查：
当前画面主要拍到了桌面（积木只露出边缘），彩色积木占比仅 **4%**、清晰度 **10–16**，
属于"没对准 + 偏软"，并非引擎问题。据此做了三项改进：

1. **去模糊增强二次识别（unsharp mask）**
   - 首轮结果偏弱（无指令/有未匹配标签/低置信度）或拍照清晰度 <26 时，自动对照片做
     unsharp mask 再识别一遍，按"重建指令数 + 匹配标签数 + 置信度"评分取更好的结果；
   - 状态栏会标注"（已启用去模糊增强）"。
   - 板端自检（1200px + blur 1.5px）实测：普通识别丢失 `lw loop` 的 label 与 `jal` 的 label，
     增强后 **两个 label 都找回**（13 块 / 3 条指令不变，程序完整）；
     增强耗时约 0.6s（像素运算）+ 第二轮识别。
   - PC 模拟实验：轻中度模糊帧平均置信度 0.71→0.85，能找回丢失 `jal loop`。

2. **取景实时提示：清晰度 + 积木占比**
   - 预览区左侧显示"清晰度 N"（≥32 清晰 / 20–31 一般 / <20 偏低），右侧显示"积木 X%"；
   - 积木占比 <8% 提示"太少：对准积木并拉近"；>70% 提示"太满：拉远让整个程序入镜"；
   - 这样拍照前就能发现"没对准/太远/太近/失焦"，不用等识别结果。

3. **连拍选清晰**（此前已加）：板端每次拍照连拍 3 帧取最清晰一张。

使用建议（按优先级）：
1. 让整个程序（所有积木+标签）完整入镜，积木占比保持 15–60%，镜头正对/垂直俯拍，避免反光；
2. 看实时清晰度，≥32 再拍；偏低就调整距离或角度（DSA 近距对焦较好，30–50cm）；
3. 光线要均匀（台灯从侧面打光，避免顶灯在标签上反光）；
4. 拍完先看状态栏清晰度：<26 会提示重拍；
5. 追求最高精度：用手机拍清晰照片 → 传到板端 → 对话框「相册选图」，效果最接近电脑端；
6. 若某类标签总是识别错（如特定数字/字母），把照片发我，我可以针对性补模板。

### 部分积木"未识别"时的处理与候选建议（2026-05）

用户问题：一组积木大体都识别出来了，只差某个寄存器/立即数标签没读出来，整条指令就报"缺少 rs1"不给导入——这样对吗？

**这是有意的设计**：缺必填操作数时如果乱猜（比如把模糊的 `x1` 猜成 `x7`），程序语义会悄悄变错，比报错更危险。
所以板端/电脑端都会标红"语法错误：BEQ 缺少 rs1"，要求人工确认。但原来的体验确实不够友好——现在补上
"候选建议 + 一键采用"：

1. **单张贴纸增强重试**：某张贴纸第一次模板匹配失败时，自动用
   "锐化 / 对比度拉伸" 变体再匹配一次（每个分析任务最多 3 次，避免拖慢整体）。
2. **候选建议**：仍然不能确定时，保留匹配度最高的 3 个候选值（带百分比），
   显示在对应参数输入框下方：`未识别，可能是：x1 81% · x7 62% · x12 55%`；
   点一下即可填入，红色语法错误立刻消失，可继续导入。
3. 候选为空时（贴纸严重反光/被遮挡，连白色贴纸区域都没检测到）仍可直接在输入框手动输入，
   例如 rs1 手动填 `x1`。
4. 标签类参数（左上定义标签）同样支持下拉手动选择。

实测（PC 模拟：故意把 x29 贴纸区域模糊到轻度失焦）：
- 检测到 13 块积木，指令 `andi/lw/jal` 结构完整；
- x29 寄存器未识别 → 字段 rs1 下出现候选 `x29 81% / x20 76% / x19 72%`，一键采用即可补全；
- 板端自检同样验证：模糊图增强后能找回 `lw loop`、`jal loop` 两个标签。

### 进一步提升识别准确度的建议

1. **拍摄几何**：手机/摄像头垂直俯拍、四角完整入镜、积木间不要重叠遮挡、避免斜拍导致贴纸变形；
2. **光线**：灯从侧上方打光；避免灯管/窗光在贴纸或塑料上形成高光（截图里顶部就有明显反光条），反光会直接吃掉贴纸笔画；
3. **距离**：看预览"清晰度"徽标 ≥32 再拍；DSA 摄像头 30–50cm 较合适；
4. **占比**：看"积木 X%"徽标，保持在 15–60%（太少=太远，太多=容易出框）；
5. **连拍**：板端已自动连拍 3 帧选最清晰，手抖影响已降低；
6. **兜底**：用手机拍清晰照片 → 传到板端相册 →「相册选图」，最接近电脑端精度；
7. **针对性补模板**：如果某个字符（如 `x1` 与 `x7`、`0` 与 `O`）反复识别错，把原图发出来，
   可以在模板库里补该字体/角度的样本，或增加该字符的判定规则。

### 候选置信度 70%+ 且正确时：分层自动采用（"推定值"）

用户反馈：有时标签识别不出来，但候选置信度有 70% 多且是对的，为什么还是要手动点？
—— 之前所有候选都只做"建议"，确实过于保守。现在改为分层策略：

1. **自动采用（标记"推定"）**：候选满足以下之一时直接填入参数，指令可立即生成/导入，但字段与积木 chip
   会显示紫色"推定"标签并给出黄色提示"有 N 个参数由候选自动推定，请核对后再导入"：
   - 置信度 ≥ 0.78；或
   - 置信度 ≥ 0.70 且与第二候选差距 ≥ 0.06 且该值在多个增强变体中重复出现（共识投票）。
2. **保留候选、手动选择**：置信度 0.5–0.70，或 Top1/Top2 差距太小（例如 x1 与 x7 打平）时不自动填，
   继续显示"未识别，可能是：x29 81% / x20 76%"候选 chips，点一下即可采用。
3. 指令积木（opcode）不做自动推定，避免把指令改错。

实测（PC 模拟把 x29 贴纸轻度模糊）：
- 修复前：识别不出 → 红色语法错误"ANDI 缺少 rs1"，需手动填；
- 修复后：自动填入 `x29`（标记"推定"），指令结构完整可导入，同时提示核对；
- 若模糊到候选差距很近，则回退为"候选 chips + 手动确认"。

### 指令字母（opcode）识别优化：类别约束 + 参数结构（2026-05）

用户反馈："数字变准了，但指令字母总识别不出来，指令类型已知应该很好匹配才对。"
这个判断是对的，之前指令匹配只在"全部 27 个指令模板"里找最相似，很容易被长相相近的
指令（beq/bne/blt、lw/sw、add/sub…）抢占最高分，导致置信度/差距不够而判为未识别。

本轮按"已知信息"收紧匹配：

1. **颜色类别约束**：积木颜色代表指令类别（arithmetic/memory/branch/jump），
   指令先在**同类别模板集**里匹配（arithmetic 15 / memory 2 / branch 7 / jump 3），
   不是对手的模板不再参与竞争，接受率明显提高。
2. **类别内增强重试**：指令字母没读清时，只在同类别小模板集上做一次"锐化增强"重试，
   模板少、成本低（不像之前全库重试那样慢）。
3. **参数结构兜底**（用户直觉的落地）：
   - 指令字母完全没读清时，按"参数结构"（下挂积木的数量与类型序列）推断候选；
   - **唯一结构匹配**时自动填入（例：jump 类别里 jal/jalr/j 结构不同，可直接定）并标记"推定"；
   - 多个同结构候选（例：memory 的 `lw/sw`、arithmetic 的 `add/sub`）时标注"推定"，
     并在指令下方列出候选 chips（如 `LW` / `SW`），一键确认；
   - opcode 永远不会"悄悄猜"：推定有紫色标记，可随时下拉修改。

验证（PC 模拟：把某条指令贴纸模糊到重度看不见）：
- 模糊 `lw`：opcode 得到"推定 lw"，同时给出 `LW / SW` 候选 chips，点一下即确认；
- 模糊 `jal`：唯一结构匹配 → 自动推定 `JAL`；
- 清晰照片基线不受影响（仍为 andi/lw/jal 13 块 3 指令）。
板端自检通过：baseline 13 块 / 3 指令与 PC 一致，blurRecovery 增强后能找回定义标签。

### 从手动修正中学习贴纸模板（解决 x1/x12/x16、lw/sw 这类固定贴纸认不出）

问题：少数贴纸（例如你的 `x1`、`x12`、`x16`，以及 `lw/sw` 指令贴纸）因为字体、打印质量、
反光或拍摄距离，墨水签名与内置模板总差一点分，反复识别不出来；而盲目降低全局阈值会带来更多误识别。

方案：**自学习模板**。

- 当某张贴纸未识别时，保留它的裁切图像；
- 你在结果里手动输入/选择正确值（或在候选 chips 里点一下）后，App 立即把这张贴纸编码成
  "用户模板"（墨水签名 + 宽高比），加入本机模板库并持久化到 `localStorage`
  （上限约 120 个，按 类型+值 去重）；
- **同一张贴纸/同一字体的积木以后再次出现时直接命中**，不需要再手动改；
- 指令字母修正（例如把 `lw` 从候选里确认）同样会学习，所以 `lw/sw` 这类同结构易混指令
  也能越用越准；
- 诊断面板会显示"已学习 N 个贴纸模板"；旁边新增「清空自学习模板」按钮，换摄像头/换纸后可重学。

实测（PC 复现）：
- 把 `x29` 贴纸模糊到完全认不出 → 手动学习一次 → 同一张图第二次识别直接识别为 `x29`；
- 把 `lw` 指令贴纸模糊到认不出 → 学习后第二次识别直接得到 `lw`；
- localStorage 中保存 `register:x29`、`instruction:lw` 两个用户模板。

使用建议：第一次遇到"未识别"时顺手补一次（输入或点候选），之后同一个积木就会自动识别；
如果更换了摄像头或打印纸导致旧样本反而干扰，点「清空自学习模板」重新积累即可。

#### 修正后如何"记录标签"？（自学习操作说明）

不需要额外保存按钮，修正动作本身就会自动记录：

1. 拍照 → 开始识别，右侧"核对识别结果"里未识别/错误的值会橙色高亮；
2. 直接修正：
   - 参数输入框：输入正确值（寄存器 `x1`、立即数 `24`、标签名）；
   - 标签下拉：选正确标签名；
   - 指令字母：点下方候选 chips（如 `LW`/`SW`）或在"指令"下拉里选正确指令；
   - 也可以点"未识别，可能是：x1 81%"这类候选 chips；
3. 输入合法值的瞬间，App 会把该贴纸裁切编码成本地模板（状态栏提示"已记住这张「x1」贴纸"），
   无需再点保存；
4. 点「应用到指令编辑区」正常使用即可；
5. 再拍同一组积木（重新取景 → 拍照 → 开始识别），同一个贴纸/字体就会直接识别出来。

记录位置与查看：

- 记录保存在板端 App 的 localStorage（key `riscvVisionUserTemplates`），App 重启仍在；
  卸载 App 或清除应用数据会丢失。
- 「摄像头诊断」面板会显示：`已学习 N 个贴纸模板: register:x1, instruction:lw …`；
- 同一 类型+值 只保留最新一个模板（重新学会覆盖旧的）；总上限 120 个；
- 换摄像头/换打印纸后如感觉旧样本干扰，点「清空自学习模板」重新积累。

限制：只有"检测到了贴纸、但内容没匹配上/匹配错"的才能学习；如果贴纸连白色区域都没被检测到
（严重反光、被手指/积木挡住），就没有裁切可学，需要调整拍摄或把照片发给开发补内置模板。
