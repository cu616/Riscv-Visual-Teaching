# ohcamera · 香橙派 OpenHarmony 板端 USB 摄像头伴随服务

`ohcamera` 是一个很小的 C 程序：直接读取 Linux V4L2 设备（`/dev/videoN`），把最新一帧通过
`127.0.0.1` 的 HTTP 快照接口提供给 ArkWeb 页面。

## 为什么需要它

OpenHarmony 5.x 标准镜像的相机 HAL 默认**不编译** USB 相机 VDI
（`drivers_peripheral_camera_feature_usb = false`），因此 USB UVC 摄像头通常不会出现在
系统相机框架里，ArkWeb 的 `getUserMedia()` 也就看不到它。

`ohcamera` 绕开 OpenHarmony 相机框架，只依赖内核的 UVC/V4L2 驱动：

```text
USB 摄像头 → uvcvideo（内核） → /dev/video0
                                   │
                        ohcamera（本程序，用户态）
                                   │  HTTP 快照
                                   ▼
                  http://127.0.0.1:8555/frame.jpg
                                   │
                    ArkWeb 页面 camera-source.js
                                   │
                              视觉识别 vision.js
```

## HTTP 接口

| 路径 | 说明 |
| --- | --- |
| `GET /info` | JSON：设备、驱动、分辨率、像素格式、帧数、版本 |
| `GET /frame.jpg` | 最新一帧 JPEG（摄像头输出 MJPG 时） |
| `GET /frame.rgba` | 最新一帧原始 RGBA8888（摄像头输出 YUYV/UYVY 时），尺寸在 `X-Frame-Width/Height` 响应头 |
| `GET /health` | 返回 `ok`，用于探活 |
| `GET /` | 简易预览页，可配合 `hdc fport` 在电脑浏览器里调试 |

所有响应都带 `Access-Control-Allow-Origin: *` 与 `Cache-Control: no-store`。

## 构建

只需要 zig（交叉编译 riscv64 静态二进制）：

```powershell
# 1) 安装 zig：https://ziglang.org/download/  （解压后把 zig.exe 放进 PATH，或用 -ZigPath 指定）
# 2) 构建
powershell -ExecutionPolicy Bypass -File openharmony-port/native/ohcamera/build-ohcamera.ps1 -ZigPath "C:\zig\zig.exe"
```

产物：

```text
openharmony-port/native/ohcamera/bin/ohcamera-riscv64        # 板上运行的静态 ELF（约 60 KB）
openharmony-port/native/ohcamera/bin/ohcamera-riscv64.sha256 # 校验文件
openharmony-port/native/ohcamera/build/ohcamera-test.exe     # 本机 Windows 测试版（仅 fake 模式）
```

仓库已附带构建好的 `bin/ohcamera-riscv64`，一般不需要重新编译。重新构建时脚本会校验
ELF 头 `e_machine == 243`（RISC-V），避免误把 x86/ARM 二进制推到板子上。

`build-ohcamera.ps1` 参数：

- `-ZigPath <path>`：zig 可执行文件路径（也可用环境变量 `ZIG` 或 PATH 里的 `zig`）
- `-CacheDir <path>`：zig 缓存目录（默认用户目录，受限环境可指向工作区）
- `-BoardOnly`：只构建 riscv64 板端版本
- `-WindowsOnly`：只构建 Windows 测试版（需要 gcc，例如 mingw/TDM-GCC）

## 本机测试（不需要板子）

Windows 测试版支持两个 fake 帧源，用来验证 HTTP 协议与网页端帧源逻辑：

```powershell
cd openharmony-port\native\ohcamera
.\build\ohcamera-test.exe --fake-jpeg C:\Users\lbc\dachuang\pictures\1.jpg --port 8555 --verbose
# 另开终端
Invoke-WebRequest http://127.0.0.1:8555/info
node app\test-camera-source.mjs      # 含真实 HTTP + 真实 JPEG 的集成检查
```

## 板端部署

```powershell
powershell -ExecutionPolicy Bypass -File openharmony-port/scripts/ohcamera-deploy.ps1
```

脚本会：推送二进制到 `/data/local/tmp/ohcamera` → `chmod +x` → `--list-devices` 确认内核能看到摄像头 →
后台启动服务 → `hdc fport` 转发 8555 → 电脑侧访问 `/info` 验证。

常用参数：

- `-Device /dev/video2`：指定 V4L2 设备（默认 `/dev/video0`）
- `-Port 8555`：HTTP 端口
- `-NoStart`：只部署不启动（先手动排查）
- `-Status`：查看运行状态、`/dev/video*`、日志尾部
- `-Stop`：停止服务
- `-NoForward`：不转发端口

手动操作等价命令（`hdc shell` 内）：

```sh
/data/local/tmp/ohcamera --list-devices     # 列出 V4L2 设备
/data/local/tmp/ohcamera --probe            # 打印驱动/格式/能力
/data/local/tmp/ohcamera --probe --json     # 机器可读输出
nohup /data/local/tmp/ohcamera --device /dev/video0 --port 8555 > /data/local/tmp/ohcamera.log 2>&1 &
```

> 教学场景建议每次开机后用上面的部署脚本启动一次；OpenHarmony 的应用沙箱不允许 ArkTS
> 拉起任意可执行文件，所以该服务无法由 HAP 自动启动。若需要开机自启，可让镜像维护者把命令
> 加入 `/data/local/tmp` 启动脚本或 init 配置。

## 常见参数

```text
--device PATH      V4L2 设备，默认 /dev/video0
--port N           HTTP 端口，默认 8555
--width/--height   期望分辨率，默认 1280x720（驱动可能调整）
--fps N            期望帧率，默认 15（部分 UVC 摄像头忽略）
--format auto|mjpg|yuyv   取流格式，默认 auto（优先 MJPG）
--bind-any         监听 0.0.0.0（默认只监听 127.0.0.1）
--verbose          输出每个 HTTP 请求日志
--version/--help
```

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `cannot open /dev/video0` | 内核没识别摄像头：换 USB HOST 口、换数据线、检查供电；`dmesg | grep -i uvc` 看驱动日志 |
| `VIDIOC_S_FMT failed` | 摄像头不支持 MJPG/YUYV 输出；用 `--probe` 看支持的 fourcc |
| 页面列表里没有“USB 摄像头（板端服务）” | 服务没启动、端口不是 8555，或页面与板子不在同一端口；先跑 `ohcamera-deploy.ps1 -Status`，再在 App 里点“摄像头诊断” |
| `/info` 正常但 `/frame.jpg` 503 | 首帧还没就绪或格式不匹配；`--probe` 确认输出格式，尝试 `--format yuyv` |
| 取帧很慢 | 降低分辨率：`--width 640 --height 480 --fps 10` |
| 电脑 fport 后 `/info` 打不开 | `hdc fport ls` 查看转发；重新 `hdc fport tcp:8555 tcp:8555` |
| 板子重启后页面没有摄像头 | 服务需要重新启动（见“板端部署”） |

## 安全说明

- 默认只监听 `127.0.0.1`，局域网不可访问。
- 不写入任何存储；帧数据只在内存中保留最新一帧。

## HTTP API

| Endpoint | Description |
| --- | --- |
| `GET /info` | current device/format/size/fps/frame counters |
| `GET /frame.jpg` | newest frame as JPEG (MJPG cameras) |
| `GET /frame.rgba` | newest frame as raw RGBA (YUYV cameras) |
| `GET /devices` | all usable UVC capture nodes (metadata nodes filtered, deduped by card) |
| `GET /configure?device=/dev/videoN&width=W&height=H&format=auto` | switch device/resolution/format at runtime; falls back to auto on failure |
| `GET /health` | liveness check |

Version 1.2.0 also adds a camera watchdog: if no frames arrive for 8 seconds
(unplug / camera swap / stalled stream) the helper reopens the camera automatically.
