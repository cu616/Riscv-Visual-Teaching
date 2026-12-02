# OpenHarmony 移植版说明

本目录是当前非 Blockly 自研积木应用的 OpenHarmony/香橙派移植版本。

## 技术路线

```text
现有 app/
→ 静态资源化
→ OpenHarmony ArkTS 壳
→ ArkWeb 加载本地 rawfile 页面
→ 预留 JSBridge/文件接口
→ HDC 部署到香橙派
```

第一版不做 ArkUI 原生重写，原因是当前自研积木的拖拽、吸附、执行调试、保存导入逻辑都已在 Web 层形成闭环。ArkWeb 方案可以最快在香橙派 OpenHarmony 上复用现有成果。

## 当前完成内容

- 新增 Stage 模型 OpenHarmony 工程骨架。
- 新增工程级和模块级 `hvigorfile.ts`，便于 DevEco Studio 识别构建任务。
- `build-profile.json5` 按当前开发机已安装的 ArkTS SDK 24，在 product 中声明数值型 `compileSdkVersion: 24`、`compatibleSdkVersion: 24`、`targetSdkVersion: 24` 和 `runtimeOS: "OpenHarmony"`。
- 参考 `ohos_electron_hap/` 补齐 `AppScope/resources/`，应用级 `app.json5` 使用 `$media:app_icon`、`$string:app_name` 和 `$profile:configuration`。
- `entry/src/main/resources/rawfile/app/` 内放置静态 Web 资源。
- `Index.ets` 使用 ArkWeb 加载 `$rawfile('app/index.html')`。
- 新增 `npm.cmd run oh:sync`，可从根目录 `app/` 重新同步 rawfile 静态资源，并自动恢复 OpenHarmony 专用补丁。
- 预留 `OpenHarmonyBridge`：
  - `getRuntimeInfo`
  - `saveCase`
  - `loadCase`
- OpenHarmony 版本隐藏数据流动画面板。
- `datapath.js` 在移植版中替换为轻量 stub，只保留执行文案所需标签函数。
- 2026-05-10 起，OpenHarmony 版优先适配 1920x1080 教学屏：顶部工具栏紧凑化，指令编辑区与素材栏左右相邻，日志改为底部抽屉，右侧辅助栏和素材栏可调宽。
- OpenHarmony 展示中的“香橙派 / 软总线”锚点已放入画布缩放层，可随积木同步缩放和平移。
- 2026-12-02 起，视觉模块（实体积木拍摄识别）移植到 OpenHarmony 版：
  - 页面侧新增 `app/src/camera-source.js` 帧源抽象层（浏览器 getUserMedia / 板端 USB 摄像头伴随服务 / 上传照片）。
  - ArkTS 侧新增 `OpenCameraBridge`：`ohos.permission.CAMERA` 权限、`onPermissionRequest` 授权、相机/USB 设备诊断、`onShowFileSelector` 系统相册回填、`PhotoViewPicker` 相册选图。
  - 新增 UI："摄像头诊断"按钮 + 诊断结果面板，1920x1080 触摸屏样式适配。
- 新增板端 USB 摄像头方案 `native/ohcamera/`：V4L2 → 本地 HTTP 快照服务（riscv64 静态二进制 + 构建脚本），用于
  OpenHarmony 相机框架未启用 USB 相机 VDI、`getUserMedia` 看不到 UVC 摄像头的镜像。
- 新增运维脚本：
  - `scripts/ohcamera-deploy.ps1`：推送/启动/停止/状态，`hdc fport` 转发与 `/info` 验证。
  - `scripts/oh-camera-diagnose.ps1`：一键采集板端摄像头诊断报告到 `logs/`。
- 2026-12-02 已在本开发环境完成 HAP 构建验证（hvigor `assembleHap`，`BUILD SUCCESSFUL`），
  签名产物见 `artifacts/entry-default-signed.hap`，可直接 `hdc install`（debug 签名）。

## 尚未完成（需要上板确认）

- 真实香橙派 OpenHarmony 镜像上的 USB 摄像头端到端验证（内核 UVC / ArkWeb getUserMedia / ohcamera 三条路径的最终取舍）。
- 原生文件保存/导入尚未接入 picker 或应用沙箱文件。
- 若目标镜像缺少 ArkWeb 能力，需要换镜像或改为本地 HTTP 服务承载。

## 建议验证顺序

OpenHarmony 专项文档入口见：

```text
openharmony-port/docs/README.md
```

USB 摄像头接入的判定流程、方案与验收清单见：

```text
openharmony-port/docs/USB摄像头与视觉模块移植.md
```

1. 在仓库根目录执行：
   ```powershell
   npm.cmd run oh:check
   ```
2. 用 DevEco Studio 打开 `openharmony-port/`。
3. Sync/Build 工程。
4. 通过 HDC 连接香橙派 OpenHarmony，运行 `scripts/oh-camera-diagnose.ps1` 采集诊断报告。
5. 按诊断结果选择 USB 摄像头方案：内核可见 UVC 时用 `scripts/ohcamera-deploy.ps1` 部署伴随服务。
6. Run `entry`。
7. 检查页面是否加载：
   - 指令积木区
   - 机器状态区
   - 汇编预览
   - 执行日志
8. 检查顶部运行环境标识是否显示 `OH 1080p`，悬停可查看实际 ArkWeb 视口。
9. 打开"拍摄识别"，点击"摄像头诊断"，确认帧源与权限信息；用 USB 摄像头拍照 → 识别 → 应用到工作台。
10. 验证上传照片（系统相册）路径。
11. 验证拖拽、吸附、单步执行、上一步、保存导出是否仍可用。
12. 打开 OpenHarmony 展示，验证软总线锚点随画布缩放同步变化。

真机部署排查见：

```text
docs/HDC部署检查清单.md
```

## 与桌面 Web 主线的关系

`openharmony-port/` 是独立移植目录，不影响根目录 `app/`、一键启动脚本和当前桌面演示版。
