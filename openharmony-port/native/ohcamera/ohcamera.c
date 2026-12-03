/*
 * ohcamera - board-side USB (UVC) camera companion service for
 * Orange Pi RV2 running OpenHarmony.
 *
 * Why this exists
 * ---------------
 * OpenHarmony 5.x standard images usually build the camera HAL with
 * drivers_peripheral_camera_feature_usb = false, so a USB UVC webcam is
 * often invisible to the OpenHarmony camera framework and therefore also
 * to ArkWeb's getUserMedia().
 *
 * This helper bypasses the OpenHarmony camera framework completely: it
 * opens /dev/videoN through the Linux V4L2 API and exposes the newest
 * frame as a tiny localhost HTTP snapshot service:
 *
 *   GET /info        JSON: device, driver, width, height, format, frames
 *   GET /frame.jpg   newest frame as JPEG (when the camera supports MJPG)
 *   GET /frame.rgba  newest frame as raw RGBA8888 (YUV cameras)
 *   GET /health      "ok"
 *   GET /            small debug page (usable through `hdc fport`)
 *
 * Diagnostics
 * -----------
 *   ohcamera --list-devices     list /dev/video* V4L2 devices
 *   ohcamera --probe            print driver / formats / capabilities
 *   ohcamera --probe --json     same, as JSON
 *
 * Build
 * -----
 *   Windows (fake mode only, for local protocol tests):
 *       gcc -O2 -Wall -Wextra -o ohcamera.exe ohcamera.c -lws2_32
 *   riscv64 OpenHarmony / Linux static binary:
 *       see build-ohcamera.ps1  (zig cc -target riscv64-linux-musl -static)
 *
 * The V4L2 structures come from the Linux kernel UAPI headers
 * (GPL-2.0 WITH Linux-syscall-note).
 */

#define _GNU_SOURCE
#define _DEFAULT_SOURCE

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <errno.h>
#include <time.h>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
typedef SOCKET oh_socket_t;
#define OH_INVALID_SOCKET INVALID_SOCKET
#define oh_close_socket closesocket
#define oh_sleep_ms(ms) Sleep((DWORD)(ms))
#define OH_PID() ((long)GetCurrentProcessId())
#else
#include <unistd.h>
#include <fcntl.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <linux/videodev2.h>
#include <signal.h>
typedef int oh_socket_t;
#define OH_INVALID_SOCKET (-1)
#define oh_close_socket close
#define oh_sleep_ms(ms) usleep((useconds_t)((ms) * 1000))
#define OH_PID() ((long)getpid())
#endif

#define OHCAM_VERSION "1.2.1"
#define OHCAM_MAX_BUFFERS 4
#define OHCAM_MAX_DEVICES 32
#define OHCAM_MAX_REQUEST 8192

typedef struct {
  void *start;
  size_t length;
} oh_buffer_t;

typedef struct {
  int fd;
  char device[128];
  char driver[32];
  char card[64];
  char bus_info[64];
  uint32_t caps;
  uint32_t width;
  uint32_t height;
  uint32_t pixelformat;
  uint32_t bytesperline;
  uint32_t sizeimage;
  uint32_t requested_fps;
  uint32_t actual_fps;
  int is_mjpeg;
  int is_uyvy;
  oh_buffer_t buffers[OHCAM_MAX_BUFFERS];
  unsigned int buffer_count;
  int streaming;
  unsigned char *latest;
  size_t latest_len;
  unsigned char *rgba_buffer;
  int has_frame;
  unsigned long sequence;
  unsigned long frames_captured;
  unsigned long frames_served;
  unsigned int last_error;
} oh_camera_t;

typedef struct {
  int kind; /* 0 = V4L2, 1 = fake JPEG file, 2 = fake RGBA */
  oh_camera_t camera;
  unsigned char *fake_jpeg;
  size_t fake_jpeg_len;
  unsigned char *fake_rgba;
  uint32_t fake_width;
  uint32_t fake_height;
  unsigned int fake_tick;
} oh_source_t;

typedef struct {
  int port;
  int bind_loopback;
  int verbose;
  int exit_after_requests;
  int json;
  uint32_t width;
  uint32_t height;
  uint32_t fps;
  const char *device;
  const char *format;
  const char *fake_jpeg_path;
  int fake_rgba;
  int focus_auto;
} oh_config_t;

#if defined(__GNUC__)
#define OHCAM_MAYBE_UNUSED __attribute__((unused))
#else
#define OHCAM_MAYBE_UNUSED
#endif

static volatile int g_running = 1;
static int g_debug_verbose = 0;

static void log_message(const char *message) {
  fprintf(stderr, "[ohcamera] %s\n", message);
  fflush(stderr);
}

static void log_verbose(const oh_config_t *config, const char *message) {
  if (config->verbose) log_message(message);
}

/* ------------------------------------------------------------------ */
/* ioctl with timeout                                                  */
/* ------------------------------------------------------------------ */

/* 部分 UVC 摄像头（实测 DSA / Q8 两款）在部分 VIDIOC 请求上会卡死
 * （USB 控制传输无响应），直接 ioctl 会让 helper/probe 永久挂起。
 * 这里用 SIGALRM 打断阻塞中的 ioctl，超时后返回 ETIMEDOUT。 */
#ifndef _WIN32
static volatile sig_atomic_t g_ioctl_alarm_hit = 0;

static void on_ioctl_alarm(int signal_number) {
  (void)signal_number;
  g_ioctl_alarm_hit = 1;
}

static int ioctl_timeout(int fd, unsigned long request, void *argument, unsigned int seconds) {
  struct sigaction action;
  struct sigaction previous;
  int result;
  memset(&action, 0, sizeof(action));
  action.sa_handler = on_ioctl_alarm;
  sigemptyset(&action.sa_mask);
  action.sa_flags = 0; /* 不加 SA_RESTART，让 SIGALRM 打断 ioctl */
  if (sigaction(SIGALRM, &action, &previous) != 0) {
    return ioctl(fd, request, argument);
  }
  g_ioctl_alarm_hit = 0;
  alarm(seconds);
  result = ioctl(fd, request, argument);
  alarm(0);
  sigaction(SIGALRM, &previous, NULL);
  if (result < 0 && g_ioctl_alarm_hit) {
    errno = ETIMEDOUT;
  }
  return result;
}
#define OH_IOCTL(fd, request, argument, seconds) ioctl_timeout((fd), (request), (argument), (seconds))
#else
#define OH_IOCTL(fd, request, argument, seconds) ioctl((fd), (request), (argument))
#endif

#ifndef _WIN32
#ifndef V4L2_CID_FOCUS_AUTO
#define V4L2_CID_FOCUS_AUTO (V4L2_CID_CAMERA_CLASS_BASE + 12)
#endif
static int set_v4l2_control_timeout(int fd, uint32_t control_id, int32_t value, unsigned int seconds) {
  struct v4l2_control control;
  memset(&control, 0, sizeof(control));
  control.id = control_id;
  control.value = value;
  return OH_IOCTL(fd, VIDIOC_S_CTRL, &control, seconds);
}
#else
static int set_v4l2_control_timeout(int fd, uint32_t control_id, int32_t value, unsigned int seconds) {
  (void)fd; (void)control_id; (void)value; (void)seconds;
  return -1;
}
#endif

static void print_usage(void) {
  printf(
    "ohcamera %s - OpenHarmony USB camera companion service (V4L2 -> local HTTP)\n"
    "\n"
    "Usage:\n"
    "  ohcamera [options]\n"
    "\n"
    "Options:\n"
    "  --device PATH            V4L2 device path (default auto: first usable uvcvideo capture node)\n"
    "  --port N                 HTTP port (default 8555)\n"
    "  --bind ADDR              listen address (default 127.0.0.1)\n"
    "  --bind-any               listen on 0.0.0.0 instead of 127.0.0.1\n"
    "  --width N                requested width (default 0: auto, prefers 1920x1080)\n"
    "  --height N               requested height (default 0: auto)\n"
    "  --fps N                  requested frame rate (default 15)\n"
    "  --format auto|mjpg|yuyv  capture format (default auto: prefer MJPG)\n"
    "  --no-focus-auto          do not enable continuous autofocus\n"
    "  --list-devices           list /dev/video* devices\n"
    "  --probe                  print device capabilities\n"
    "  --json                   machine readable --probe output\n"
    "  --fake-jpeg PATH         test mode: loop a JPEG file instead of a camera\n"
    "  --fake-rgba              test mode: serve a synthetic RGBA frame\n"
    "  --exit-after N           exit after N HTTP requests (automation)\n"
    "  --verbose                verbose logging\n"
    "  --version                print version\n"
    "  --help                   print this help\n",
    OHCAM_VERSION);
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

static OHCAM_MAYBE_UNUSED uint32_t clamp_u32(uint32_t value, uint32_t low, uint32_t high) {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

static unsigned long long now_millis(void) {
#ifdef _WIN32
  return (unsigned long long)GetTickCount();
#else
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (unsigned long long)ts.tv_sec * 1000ULL + (unsigned long long)(ts.tv_nsec / 1000000);
#endif
}

static int write_all(oh_socket_t fd, const void *buffer, size_t length) {
  const unsigned char *cursor = (const unsigned char *)buffer;
  while (length > 0) {
#ifdef _WIN32
    int chunk = send(fd, (const char *)cursor, (int)(length > 65536 ? 65536 : length), 0);
    if (chunk <= 0) return -1;
#else
    ssize_t chunk = write(fd, cursor, length);
    if (chunk < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (chunk == 0) return 0;
#endif
    cursor += chunk;
    length -= (size_t)chunk;
  }
  return 0;
}

static char *json_escape(const char *input, char *output, size_t capacity) {
  size_t out = 0;
  if (capacity == 0) return output;
  for (; input && *input && out + 7 < capacity; input += 1) {
    unsigned char c = (unsigned char)*input;
    if (c == '"' || c == '\\') {
      output[out++] = '\\';
      output[out++] = (char)c;
    } else if (c < 0x20) {
      int written = snprintf(output + out, capacity - out, "\\u%04x", c);
      if (written <= 0) break;
      out += (size_t)written;
    } else {
      output[out++] = (char)c;
    }
  }
  output[out] = '\0';
  return output;
}

static const char *format_name(uint32_t pixelformat) {
#ifndef _WIN32
  if (pixelformat == V4L2_PIX_FMT_MJPEG) return "MJPG";
  if (pixelformat == V4L2_PIX_FMT_YUYV) return "YUYV";
  if (pixelformat == V4L2_PIX_FMT_UYVY) return "UYVY";
#else
  (void)pixelformat;
#endif
  return "UNKNOWN";
}

/* ------------------------------------------------------------------ */
/* V4L2 capture                                                        */
/* ------------------------------------------------------------------ */

#ifndef _WIN32

static int fourcc_equal(uint32_t left, uint32_t right) {
  return left == right;
}

static int yuyv_to_rgba(const unsigned char *yuyv, uint32_t width, uint32_t height,
                        int uyvy, unsigned char *rgba) {
  uint32_t pixel_count = width * height;
  uint32_t i;
  if (!yuyv || !rgba) return -1;
  for (i = 0; i + 3 < pixel_count * 2; i += 4) {
    uint32_t y0, y1, cb, cr;
    int u, v, r0, g0, b0, r1, g1, b1;
    uint32_t out;
    if (!uyvy) {
      y0 = yuyv[i + 0];
      cb = yuyv[i + 1];
      y1 = yuyv[i + 2];
      cr = yuyv[i + 3];
    } else {
      cb = yuyv[i + 0];
      y0 = yuyv[i + 1];
      cr = yuyv[i + 2];
      y1 = yuyv[i + 3];
    }
    u = (int)cb - 128;
    v = (int)cr - 128;
    r0 = (int)y0 + ((1436 * v) >> 10);
    g0 = (int)y0 - ((352 * u + 731 * v) >> 10);
    b0 = (int)y0 + ((1815 * u) >> 10);
    r1 = (int)y1 + ((1436 * v) >> 10);
    g1 = (int)y1 - ((352 * u + 731 * v) >> 10);
    b1 = (int)y1 + ((1815 * u) >> 10);
    out = (i / 4) * 8;
    rgba[out + 0] = (unsigned char)clamp_u32((uint32_t)(r0 < 0 ? 0 : r0), 0, 255);
    rgba[out + 1] = (unsigned char)clamp_u32((uint32_t)(g0 < 0 ? 0 : g0), 0, 255);
    rgba[out + 2] = (unsigned char)clamp_u32((uint32_t)(b0 < 0 ? 0 : b0), 0, 255);
    rgba[out + 3] = 255;
    rgba[out + 4] = (unsigned char)clamp_u32((uint32_t)(r1 < 0 ? 0 : r1), 0, 255);
    rgba[out + 5] = (unsigned char)clamp_u32((uint32_t)(g1 < 0 ? 0 : g1), 0, 255);
    rgba[out + 6] = (unsigned char)clamp_u32((uint32_t)(b1 < 0 ? 0 : b1), 0, 255);
    rgba[out + 7] = 255;
  }
  return 0;
}

/* 自动选择 V4L2 采集设备：优先 uvcvideo 驱动。
 * 香橙派 RV2 的镜像会同时暴露 MIPI/ISP 节点（CCIC/spacemitisp），
 * 这些节点没有 V4L2_CAP_VIDEO_CAPTURE，直接打开 /dev/video0 会失败。
 * 注意：这里不做 VIDIOC_ENUM_FMT —— 部分 UVC 摄像头格式枚举非常慢
 * （每个格式一次 USB 控制传输），只靠 QUERYCAP + driver 判断即可。 */
static int pick_capture_device(char *output, size_t capacity) {
  char path[64];
  int index;
  int best_index = -1;
  int best_score = -1;
  for (index = 0; index < OHCAM_MAX_DEVICES; index += 1) {
    struct v4l2_capability capability;
    int fd;
    int score = 0;
    snprintf(path, sizeof(path), "/dev/video%d", index);
    fd = open(path, O_RDWR | O_NONBLOCK, 0);
    if (fd < 0) continue;
    if (g_debug_verbose) fprintf(stderr, "[detect] opened %s\n", path);
    memset(&capability, 0, sizeof(capability));
    if (OH_IOCTL(fd, VIDIOC_QUERYCAP, &capability, 1) < 0 || !(capability.capabilities & V4L2_CAP_VIDEO_CAPTURE)) {
      close(fd);
      continue;
    }
    {
      /* 拔掉摄像头后 /dev/videoN 节点可能残留：用带超时的 G_FMT 验证节点是否真的可用，
       * 这样自动选择不会锁死在已失效的旧摄像头上。 */
      struct v4l2_format probe_format;
      memset(&probe_format, 0, sizeof(probe_format));
      probe_format.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
      if (OH_IOCTL(fd, VIDIOC_G_FMT, &probe_format, 1) < 0) score -= 4;
    }
    close(fd);
    if (strcmp((const char *)capability.driver, "uvcvideo") == 0) score += 2;
    score += 1;
    if (g_debug_verbose) {
      fprintf(stderr, "[detect] %s is a capture device (%s) score=%d\n", path, (const char *)capability.driver, score);
    }
    if (score > best_score) {
      best_score = score;
      best_index = index;
    }
  }
  if (best_index < 0) return -1;
  snprintf(output, capacity, "/dev/video%d", best_index);
  if (g_debug_verbose) fprintf(stderr, "[detect] selected %s\n", output);
  return 0;
}

static int resolve_device_path(const char *requested, char *output, size_t capacity) {
  if (requested && *requested && strcmp(requested, "auto") != 0) {
    snprintf(output, capacity, "%s", requested);
    return 0;
  }
  return pick_capture_device(output, capacity);
}

static int camera_open_device(oh_camera_t *camera, const oh_config_t *config) {
  struct v4l2_capability capability;
  struct v4l2_format format_request;
  int fd;
  char message[320];
  char device[128];
  memset(camera, 0, sizeof(*camera));
  camera->fd = -1;
  if (resolve_device_path(config->device, device, sizeof(device)) != 0) {
    log_message("auto device detection failed: no V4L2 capture device with output formats found.");
    return -1;
  }
  snprintf(camera->device, sizeof(camera->device), "%s", device);
  fd = open(camera->device, O_RDWR | O_NONBLOCK, 0);
  if (fd < 0) {
    snprintf(message, sizeof(message),
             "cannot open %s (errno=%d). Check that the USB camera is plugged in and uvcvideo is loaded.",
             camera->device, errno);
    log_message(message);
    return -1;
  }
  camera->fd = fd;
  memset(&capability, 0, sizeof(capability));
  if (OH_IOCTL(fd, VIDIOC_QUERYCAP, &capability, 2) < 0) {
    log_message("VIDIOC_QUERYCAP failed: this is not a V4L2 capture device.");
    close(fd);
    camera->fd = -1;
    return -1;
  }
  snprintf(camera->driver, sizeof(camera->driver), "%s", (const char *)capability.driver);
  snprintf(camera->card, sizeof(camera->card), "%s", (const char *)capability.card);
  snprintf(camera->bus_info, sizeof(camera->bus_info), "%s", (const char *)capability.bus_info);
  camera->caps = capability.capabilities;
  if (!(capability.capabilities & V4L2_CAP_VIDEO_CAPTURE)) {
    snprintf(message, sizeof(message), "%s is not a video capture device (capabilities=0x%08x).",
             camera->device, capability.capabilities);
    log_message(message);
    close(fd);
    camera->fd = -1;
    return -1;
  }

  memset(&format_request, 0, sizeof(format_request));
  format_request.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  format_request.fmt.pix.pixelformat = V4L2_PIX_FMT_MJPEG;
  format_request.fmt.pix.field = V4L2_FIELD_ANY;
  if (config->format && strcmp(config->format, "yuyv") == 0) {
    format_request.fmt.pix.pixelformat = V4L2_PIX_FMT_YUYV;
  }
  /* 分辨率自适应：指定了 --width/--height 就用指定的；否则从大往小尝试，
   * 取摄像头实际支持的最大分辨率（分辨率越高，打印标签越清晰、识别越准）。 */
  {
    static const uint32_t candidate_sizes[][2] = {
      { 1920, 1080 }, { 1600, 1200 }, { 1280, 720 }, { 1024, 768 }, { 640, 480 }, { 640, 360 }, { 320, 240 }
    };
    int candidate_count = (int)(sizeof(candidate_sizes) / sizeof(candidate_sizes[0]));
    int candidate_index;
    int format_ok = 0;
    if (config->width > 0 && config->height > 0) {
      format_request.fmt.pix.width = config->width;
      format_request.fmt.pix.height = config->height;
      if (OH_IOCTL(fd, VIDIOC_S_FMT, &format_request, 3) == 0) format_ok = 1;
    } else {
      for (candidate_index = 0; candidate_index < candidate_count; candidate_index += 1) {
        format_request.fmt.pix.width = candidate_sizes[candidate_index][0];
        format_request.fmt.pix.height = candidate_sizes[candidate_index][1];
        if (OH_IOCTL(fd, VIDIOC_S_FMT, &format_request, 3) == 0) {
          format_ok = 1;
          break;
        }
      }
    }
    if (!format_ok) {
      format_request.fmt.pix.pixelformat =
        (format_request.fmt.pix.pixelformat == V4L2_PIX_FMT_MJPEG) ? V4L2_PIX_FMT_YUYV : V4L2_PIX_FMT_MJPEG;
      format_request.fmt.pix.width = 0;
      format_request.fmt.pix.height = 0;
      if (OH_IOCTL(fd, VIDIOC_S_FMT, &format_request, 3) == 0) format_ok = 1;
    }
    if (!format_ok) {
      log_message("VIDIOC_S_FMT failed: device supports neither MJPG nor YUYV capture.");
      close(fd);
      camera->fd = -1;
      return -1;
    }
  }

  camera->width = format_request.fmt.pix.width;
  camera->height = format_request.fmt.pix.height;
  camera->pixelformat = format_request.fmt.pix.pixelformat;
  camera->bytesperline = format_request.fmt.pix.bytesperline;
  camera->sizeimage = format_request.fmt.pix.sizeimage;
  camera->is_mjpeg = fourcc_equal(camera->pixelformat, V4L2_PIX_FMT_MJPEG);
  camera->is_uyvy = fourcc_equal(camera->pixelformat, V4L2_PIX_FMT_UYVY);
  if (camera->sizeimage == 0) camera->sizeimage = camera->width * camera->height * 2;
  if (config->fps) {
    struct v4l2_streamparm parameters;
    memset(&parameters, 0, sizeof(parameters));
    parameters.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    parameters.parm.capture.timeperframe.numerator = 1;
    parameters.parm.capture.timeperframe.denominator = config->fps;
    if (OH_IOCTL(fd, VIDIOC_S_PARM, &parameters, 2) == 0) {
      uint32_t denominator = parameters.parm.capture.timeperframe.denominator;
      uint32_t numerator = parameters.parm.capture.timeperframe.numerator;
      if (numerator) camera->actual_fps = denominator / numerator;
    }
  }
  camera->requested_fps = config->fps;
  /* 自动对焦：UVC 摄像头常见失焦会让打印标签识别明显变差，默认开启连续自动对焦。 */
  if (config->focus_auto) {
    if (set_v4l2_control_timeout(fd, V4L2_CID_FOCUS_AUTO, 1, 2) == 0) {
      log_verbose(config, "continuous autofocus enabled");
    } else {
      log_verbose(config, "camera does not expose V4L2_CID_FOCUS_AUTO (or the control call timed out)");
    }
  }
  camera->latest = (unsigned char *)malloc((size_t)camera->sizeimage + 16);
  if (!camera->latest) {
    log_message("out of memory while allocating the frame buffer.");
    close(fd);
    camera->fd = -1;
    return -1;
  }
  return 0;
}

static int camera_start_streaming(oh_camera_t *camera) {
  struct v4l2_requestbuffers request;
  unsigned int index;
  enum v4l2_buf_type type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  memset(&request, 0, sizeof(request));
  request.count = OHCAM_MAX_BUFFERS;
  request.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  request.memory = V4L2_MEMORY_MMAP;
  if (OH_IOCTL(camera->fd, VIDIOC_REQBUFS, &request, 3) < 0 || request.count < 2) {
    log_message("VIDIOC_REQBUFS failed: cannot allocate video buffers.");
    return -1;
  }
  camera->buffer_count = request.count > OHCAM_MAX_BUFFERS ? OHCAM_MAX_BUFFERS : request.count;
  for (index = 0; index < camera->buffer_count; index += 1) {
    struct v4l2_buffer buffer;
    memset(&buffer, 0, sizeof(buffer));
    buffer.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    buffer.memory = V4L2_MEMORY_MMAP;
    buffer.index = index;
    if (OH_IOCTL(camera->fd, VIDIOC_QUERYBUF, &buffer, 2) < 0) {
      log_message("VIDIOC_QUERYBUF failed.");
      return -1;
    }
    camera->buffers[index].length = buffer.length;
    camera->buffers[index].start =
      mmap(NULL, buffer.length, PROT_READ | PROT_WRITE, MAP_SHARED, camera->fd, buffer.m.offset);
    if (camera->buffers[index].start == MAP_FAILED) {
      camera->buffers[index].start = NULL;
      log_message("mmap for video buffers failed.");
      return -1;
    }
    if (OH_IOCTL(camera->fd, VIDIOC_QBUF, &buffer, 2) < 0) {
      log_message("VIDIOC_QBUF failed.");
      return -1;
    }
  }
  if (OH_IOCTL(camera->fd, VIDIOC_STREAMON, &type, 3) < 0) {
    log_message("VIDIOC_STREAMON failed: cannot start streaming.");
    return -1;
  }
  camera->streaming = 1;
  return 0;
}

static void camera_stop_streaming(oh_camera_t *camera) {
  unsigned int index;
  if (camera->fd < 0) return;
  if (camera->streaming) {
    enum v4l2_buf_type type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    ioctl(camera->fd, VIDIOC_STREAMOFF, &type);
    camera->streaming = 0;
  }
  for (index = 0; index < camera->buffer_count; index += 1) {
    if (camera->buffers[index].start) {
      munmap(camera->buffers[index].start, camera->buffers[index].length);
      camera->buffers[index].start = NULL;
    }
  }
  camera->buffer_count = 0;
}

static void camera_close(oh_camera_t *camera) {
  camera_stop_streaming(camera);
  if (camera->fd >= 0) close(camera->fd);
  camera->fd = -1;
  free(camera->latest);
  camera->latest = NULL;
  free(camera->rgba_buffer);
  camera->rgba_buffer = NULL;
  camera->has_frame = 0;
}

static void camera_drain(oh_camera_t *camera) {
  for (;;) {
    struct v4l2_buffer buffer;
    memset(&buffer, 0, sizeof(buffer));
    buffer.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    buffer.memory = V4L2_MEMORY_MMAP;
    if (ioctl(camera->fd, VIDIOC_DQBUF, &buffer) < 0) {
      if (errno == EAGAIN) return;
      camera->last_error = (unsigned int)errno;
      return;
    }
    if (buffer.index < camera->buffer_count && camera->buffers[buffer.index].start) {
      size_t length = buffer.bytesused;
      if (length == 0 || length > camera->buffers[buffer.index].length) {
        length = camera->buffers[buffer.index].length;
      }
      memcpy(camera->latest, camera->buffers[buffer.index].start, length);
      camera->latest_len = length;
      camera->has_frame = 1;
      camera->sequence += 1;
      camera->frames_captured += 1;
    }
    if (ioctl(camera->fd, VIDIOC_QBUF, &buffer) < 0) {
      camera->last_error = (unsigned int)errno;
      return;
    }
  }
}

static int camera_frame_mjpeg(oh_source_t *source, unsigned char **data, size_t *length) {
  oh_camera_t *camera = &source->camera;
  if (!camera->has_frame || !camera->is_mjpeg) return -1;
  *data = camera->latest;
  *length = camera->latest_len;
  return 0;
}

static int camera_frame_rgba(oh_source_t *source, unsigned char **data, uint32_t *width, uint32_t *height) {
  oh_camera_t *camera = &source->camera;
  size_t rgba_size;
  if (!camera->has_frame || camera->is_mjpeg) return -1;
  rgba_size = (size_t)camera->width * camera->height * 4;
  if (!camera->rgba_buffer) camera->rgba_buffer = (unsigned char *)malloc(rgba_size);
  if (!camera->rgba_buffer) return -1;
  if (yuyv_to_rgba(camera->latest, camera->width, camera->height, camera->is_uyvy, camera->rgba_buffer) < 0) return -1;
  *data = camera->rgba_buffer;
  *width = camera->width;
  *height = camera->height;
  return 0;
}

static void list_devices_text(void) {
  char path[64];
  int index;
  int found = 0;
  for (index = 0; index < OHCAM_MAX_DEVICES; index += 1) {
    struct v4l2_capability capability;
    int fd;
    snprintf(path, sizeof(path), "/dev/video%d", index);
    fd = open(path, O_RDWR | O_NONBLOCK, 0);
    if (fd < 0) continue;
    memset(&capability, 0, sizeof(capability));
    if (OH_IOCTL(fd, VIDIOC_QUERYCAP, &capability, 1) == 0) {
      printf("%s  driver=%s card=\"%s\" bus=%s caps=0x%08x%s\n",
             path, (const char *)capability.driver, (const char *)capability.card,
             (const char *)capability.bus_info, capability.capabilities,
             (capability.capabilities & V4L2_CAP_VIDEO_CAPTURE) ? "" : " (not a capture device)");
      found += 1;
    }
    close(fd);
  }
  if (!found) {
    printf("no /dev/video* V4L2 device found.\n");
    printf("hints: ls /dev/video* ; zcat /proc/config.gz | grep USB_VIDEO_CLASS ; dmesg | grep -i uvc\n");
  }
}

static void probe_device_text(const char *path) {
  int fd = open(path, O_RDWR | O_NONBLOCK, 0);
  struct v4l2_capability capability;
  struct v4l2_fmtdesc fmtdesc;
  if (fd < 0) {
    printf("cannot open %s: %s\n", path, strerror(errno));
    return;
  }
  memset(&capability, 0, sizeof(capability));
  if (OH_IOCTL(fd, VIDIOC_QUERYCAP, &capability, 2) < 0) {
    printf("%s is not a V4L2 device.\n", path);
    close(fd);
    return;
  }
  printf("device : %s\n", path);
  printf("driver : %s\n", (const char *)capability.driver);
  printf("card   : %s\n", (const char *)capability.card);
  printf("bus    : %s\n", (const char *)capability.bus_info);
  printf("caps   : 0x%08x%s\n", capability.capabilities,
         (capability.capabilities & V4L2_CAP_VIDEO_CAPTURE) ? " (video capture)" : "");
  printf("formats:\n");
  {
    uint32_t previous_format = 0;
    for (fmtdesc.index = 0; fmtdesc.index < 8; fmtdesc.index += 1) {
      memset(&fmtdesc, 0, sizeof(fmtdesc));
      fmtdesc.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
      if (OH_IOCTL(fd, VIDIOC_ENUM_FMT, &fmtdesc, 2) < 0) {
        if (errno == ETIMEDOUT) {
          printf("  (format enumeration timed out; camera does not answer VIDIOC_ENUM_FMT)\n");
        }
        break;
      }
      /* 部分 UVC 摄像头（实测 Q8）对任意 index 都返回同一个格式，需要去重。 */
      if (fmtdesc.index > 0 && fmtdesc.pixelformat == previous_format) break;
      previous_format = fmtdesc.pixelformat;
      printf("  - %s (%c%c%c%c)\n", (const char *)fmtdesc.description,
             (char)(fmtdesc.pixelformat & 0x7f), (char)((fmtdesc.pixelformat >> 8) & 0x7f),
             (char)((fmtdesc.pixelformat >> 16) & 0x7f), (char)((fmtdesc.pixelformat >> 24) & 0x7f));
    }
  }
  close(fd);
}

static void probe_device_json(const char *path) {
  int fd = open(path, O_RDWR | O_NONBLOCK, 0);
  struct v4l2_capability capability;
  struct v4l2_fmtdesc fmtdesc;
  char driver[128], card[256], bus[256];
  int first = 1;
  if (fd < 0) {
    printf("{\"device\":\"%s\",\"ok\":false,\"error\":\"%s\"}\n", path, strerror(errno));
    return;
  }
  memset(&capability, 0, sizeof(capability));
  if (OH_IOCTL(fd, VIDIOC_QUERYCAP, &capability, 2) < 0) {
    printf("{\"device\":\"%s\",\"ok\":false,\"error\":\"not a v4l2 device\"}\n", path);
    close(fd);
    return;
  }
  json_escape((const char *)capability.driver, driver, sizeof(driver));
  json_escape((const char *)capability.card, card, sizeof(card));
  json_escape((const char *)capability.bus_info, bus, sizeof(bus));
  printf("{\"device\":\"%s\",\"ok\":true,\"driver\":\"%s\",\"card\":\"%s\",\"bus\":\"%s\",\"capabilities\":%u,\"formats\":[",
         path, driver, card, bus, capability.capabilities);
  {
  uint32_t previous_format = 0;
  for (fmtdesc.index = 0; fmtdesc.index < 8; fmtdesc.index += 1) {
    char description[128];
    memset(&fmtdesc, 0, sizeof(fmtdesc));
    fmtdesc.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    if (OH_IOCTL(fd, VIDIOC_ENUM_FMT, &fmtdesc, 2) < 0) break;
    if (fmtdesc.index > 0 && fmtdesc.pixelformat == previous_format) break;
    previous_format = fmtdesc.pixelformat;
    json_escape((const char *)fmtdesc.description, description, sizeof(description));
    printf("%s{\"fourcc\":\"%c%c%c%c\",\"description\":\"%s\"}", first ? "" : ",",
           (char)(fmtdesc.pixelformat & 0x7f), (char)((fmtdesc.pixelformat >> 8) & 0x7f),
           (char)((fmtdesc.pixelformat >> 16) & 0x7f), (char)((fmtdesc.pixelformat >> 24) & 0x7f),
           description);
    first = 0;
  }
  }
  printf("]}\n");
  close(fd);
}

#else /* _WIN32 */

static int resolve_device_path(const char *requested, char *output, size_t capacity) {
  if (!requested) return -1;
  snprintf(output, capacity, "%s", requested);
  return 0;
}

static int camera_open_device(oh_camera_t *camera, const oh_config_t *config) {
  memset(camera, 0, sizeof(*camera));
  camera->fd = -1;
  snprintf(camera->device, sizeof(camera->device), "%s", "fake");
  (void)config;
  return -1;
}
static void camera_close(oh_camera_t *camera) { (void)camera; }
static OHCAM_MAYBE_UNUSED void camera_drain(oh_camera_t *camera) { (void)camera; }
static int camera_frame_mjpeg(oh_source_t *source, unsigned char **data, size_t *length) {
  (void)source; (void)data; (void)length; return -1;
}
static int camera_frame_rgba(oh_source_t *source, unsigned char **data, uint32_t *width, uint32_t *height) {
  (void)source; (void)data; (void)width; (void)height; return -1;
}
static void list_devices_text(void) { printf("Windows test build does not support V4L2 device listing.\n"); }
static void probe_device_text(const char *path) { printf("Windows test build does not support V4L2 probing: %s\n", path); }
static void probe_device_json(const char *path) {
  printf("{\"device\":\"%s\",\"ok\":false,\"error\":\"unsupported on windows\"}\n", path);
}

#endif /* _WIN32 */

/* ------------------------------------------------------------------ */
/* fake frame sources (local protocol testing on any OS)               */
/* ------------------------------------------------------------------ */

static int load_file(const char *path, unsigned char **data, size_t *length) {
  FILE *file = fopen(path, "rb");
  long size;
  unsigned char *buffer;
  if (!file) return -1;
  if (fseek(file, 0, SEEK_END) != 0) {
    fclose(file);
    return -1;
  }
  size = ftell(file);
  if (size <= 0) {
    fclose(file);
    return -1;
  }
  rewind(file);
  buffer = (unsigned char *)malloc((size_t)size);
  if (!buffer) {
    fclose(file);
    return -1;
  }
  if (fread(buffer, 1, (size_t)size, file) != (size_t)size) {
    free(buffer);
    fclose(file);
    return -1;
  }
  fclose(file);
  *data = buffer;
  *length = (size_t)size;
  return 0;
}

static int jpeg_dimensions(const unsigned char *data, size_t length, uint32_t *width, uint32_t *height) {
  size_t offset = 2;
  if (length < 4 || data[0] != 0xFF || data[1] != 0xD8) return -1;
  while (offset + 9 < length) {
    unsigned char marker;
    if (data[offset] != 0xFF) {
      offset += 1;
      continue;
    }
    marker = data[offset + 1];
    if (marker == 0xD8 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      offset += 2;
      continue;
    }
    {
      size_t segment_length = ((size_t)data[offset + 2] << 8) | (size_t)data[offset + 3];
      if (marker >= 0xC0 && marker <= 0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC) {
        *height = ((uint32_t)data[offset + 5] << 8) | (uint32_t)data[offset + 6];
        *width = ((uint32_t)data[offset + 7] << 8) | (uint32_t)data[offset + 8];
        return 0;
      }
      if (segment_length < 2) return -1;
      offset += 2 + segment_length;
    }
  }
  return -1;
}

static void fake_source_init(oh_source_t *source, const oh_config_t *config) {
  source->kind = config->fake_jpeg_path ? 1 : 2;
  source->fake_width = config->width ? config->width : 640;
  source->fake_height = config->height ? config->height : 480;
  if (config->fake_jpeg_path) {
    if (load_file(config->fake_jpeg_path, &source->fake_jpeg, &source->fake_jpeg_len) != 0) {
      log_message("cannot read the --fake-jpeg file.");
      exit(2);
    }
    if (jpeg_dimensions(source->fake_jpeg, source->fake_jpeg_len, &source->fake_width, &source->fake_height) != 0) {
      source->fake_width = config->width ? config->width : 640;
      source->fake_height = config->height ? config->height : 480;
    }
  } else {
    size_t size = (size_t)source->fake_width * source->fake_height * 4;
    uint32_t y, x;
    source->fake_rgba = (unsigned char *)malloc(size);
    if (!source->fake_rgba) {
      log_message("out of memory.");
      exit(2);
    }
    for (y = 0; y < source->fake_height; y += 1) {
      for (x = 0; x < source->fake_width; x += 1) {
        size_t offset = ((size_t)y * source->fake_width + x) * 4;
        source->fake_rgba[offset + 0] = (unsigned char)((x * 255) / (source->fake_width ? source->fake_width : 1));
        source->fake_rgba[offset + 1] = (unsigned char)((y * 255) / (source->fake_height ? source->fake_height : 1));
        source->fake_rgba[offset + 2] = 64;
        source->fake_rgba[offset + 3] = 255;
      }
    }
  }
}

static int source_mjpeg(oh_source_t *source, unsigned char **data, size_t *length) {
  if (source->kind == 1) {
    source->fake_tick += 1;
    *data = source->fake_jpeg;
    *length = source->fake_jpeg_len;
    return 0;
  }
  if (source->kind == 0) return camera_frame_mjpeg(source, data, length);
  return -1;
}

static int source_rgba(oh_source_t *source, unsigned char **data, uint32_t *width, uint32_t *height, size_t *length) {
  if (source->kind == 2) {
    *data = source->fake_rgba;
    *width = source->fake_width;
    *height = source->fake_height;
    *length = (size_t)source->fake_width * source->fake_height * 4;
    return 0;
  }
  if (source->kind == 0) {
    int result = camera_frame_rgba(source, data, width, height);
    if (result == 0) *length = (size_t)(*width) * (*height) * 4;
    return result;
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* frame metadata                                                      */
/* ------------------------------------------------------------------ */

static const char *source_device_name(oh_source_t *source) {
  if (source->kind == 0) return source->camera.device;
  if (source->kind == 1) return "fake-jpeg";
  return "fake-rgba";
}

static const char *source_format_name(oh_source_t *source) {
  if (source->kind == 1) return "MJPG";
  if (source->kind == 2) return "RGBA";
  return format_name(source->camera.pixelformat);
}

static uint32_t source_width(oh_source_t *source) {
  if (source->kind == 1 || source->kind == 2) return source->fake_width;
  return source->camera.width;
}

static uint32_t source_height(oh_source_t *source) {
  if (source->kind == 1 || source->kind == 2) return source->fake_height;
  return source->camera.height;
}

static unsigned long source_frames(oh_source_t *source) {
  if (source->kind == 0) return source->camera.frames_captured;
  return source->fake_tick;
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

static void http_send(oh_socket_t client, int status, const char *content_type, const char *extra_headers,
                      const void *body, size_t body_length) {
  char header[1024];
  const char *reason = status == 200 ? "OK" : status == 204 ? "No Content" : status == 404 ? "Not Found"
                     : status == 503 ? "Service Unavailable" : "Error";
  int header_length = snprintf(header, sizeof(header),
                               "HTTP/1.1 %d %s\r\n"
                               "Content-Type: %s\r\n"
                               "Content-Length: %lu\r\n"
                               "Cache-Control: no-store\r\n"
                               "Access-Control-Allow-Origin: *\r\n"
                               "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
                               "Access-Control-Expose-Headers: X-Frame-Width, X-Frame-Height, X-Frame-Format\r\n"
                               "Connection: close\r\n"
                               "%s"
                               "\r\n",
                               status, reason, content_type, (unsigned long)body_length,
                               extra_headers ? extra_headers : "");
  (void)write_all(client, header, (size_t)(header_length > 0 ? header_length : 0));
  if (body && body_length) (void)write_all(client, body, body_length);
}

static void http_serve_info(oh_socket_t client, oh_source_t *source) {
  char body[1024];
  char extra[128];
  char device[256];
  char driver[128];
  char card[256];
  json_escape(source_device_name(source), device, sizeof(device));
  json_escape(source->kind == 0 ? source->camera.driver : "fake", driver, sizeof(driver));
  json_escape(source->kind == 0 ? source->camera.card : "fake", card, sizeof(card));
  snprintf(body, sizeof(body),
           "{\"ok\":true,\"version\":\"%s\",\"device\":\"%s\",\"driver\":\"%s\",\"card\":\"%s\",\"width\":%u,\"height\":%u,"
           "\"format\":\"%s\",\"fps\":%u,\"frames\":%lu,\"uptimeMs\":%llu,\"pid\":%ld}",
           OHCAM_VERSION, device, driver, card, source_width(source), source_height(source),
           source_format_name(source),
           source->kind == 0 ? source->camera.actual_fps : 0,
           source_frames(source), now_millis(), OH_PID());
  snprintf(extra, sizeof(extra), "X-Frame-Width: %u\r\nX-Frame-Height: %u\r\nX-Frame-Format: %s\r\n",
           source_width(source), source_height(source), source_format_name(source));
  http_send(client, 200, "application/json; charset=utf-8", extra, body, strlen(body));
}

static void http_serve_jpeg(oh_socket_t client, oh_source_t *source) {
  unsigned char *data = NULL;
  size_t length = 0;
  char extra[128];
  if (source_mjpeg(source, &data, &length) != 0 || !data || !length) {
    http_send(client, 503, "text/plain; charset=utf-8", "X-Frame-Format: unavailable\r\n",
              "no mjpeg frame yet", 18);
    return;
  }
  source->camera.frames_served += 1;
  snprintf(extra, sizeof(extra), "X-Frame-Width: %u\r\nX-Frame-Height: %u\r\nX-Frame-Format: MJPG\r\n",
           source_width(source), source_height(source));
  http_send(client, 200, "image/jpeg", extra, data, length);
}

static void http_serve_rgba(oh_socket_t client, oh_source_t *source) {
  unsigned char *data = NULL;
  uint32_t width = 0;
  uint32_t height = 0;
  size_t length = 0;
  char extra[128];
  if (source_rgba(source, &data, &width, &height, &length) != 0 || !data || !length) {
    http_send(client, 503, "text/plain; charset=utf-8", "X-Frame-Format: unavailable\r\n",
              "no rgba frame yet", 17);
    return;
  }
  source->camera.frames_served += 1;
  snprintf(extra, sizeof(extra), "X-Frame-Width: %u\r\nX-Frame-Height: %u\r\nX-Frame-Format: RGBA\r\n", width, height);
  http_send(client, 200, "application/octet-stream", extra, data, length);
}

static void http_serve_index(oh_socket_t client, oh_source_t *source) {
  char body[2048];
  const char *format = source_format_name(source);
  int jpeg = strcmp(format, "MJPG") == 0;
  if (jpeg) {
    snprintf(body, sizeof(body),
             "<!doctype html><html><head><meta charset=\"utf-8\"><title>ohcamera</title></head>"
             "<body style=\"margin:0;background:#111\">"
             "<div style=\"color:#9ad;font:14px monospace;padding:6px\">ohcamera %s - %s %ux%u - %s</div>"
             "<img id=\"v\" style=\"max-width:100%%\" src=\"/frame.jpg\">"
             "<script>setInterval(function(){document.getElementById('v').src='/frame.jpg?t='+Date.now();},250);</script>"
             "</body></html>",
             OHCAM_VERSION, source_device_name(source), source_width(source), source_height(source), format);
  } else {
    snprintf(body, sizeof(body),
             "<!doctype html><html><head><meta charset=\"utf-8\"><title>ohcamera</title></head>"
             "<body style=\"margin:0;background:#111\">"
             "<div style=\"color:#9ad;font:14px monospace;padding:6px\">ohcamera %s - %s %ux%u - %s</div>"
             "<canvas id=\"c\" width=\"%u\" height=\"%u\"></canvas>"
             "<script>var cv=document.getElementById('c'),cx=cv.getContext('2d');"
             "setInterval(function(){fetch('/frame.rgba?t='+Date.now()).then(function(r){return r.arrayBuffer()}).then(function(b){"
             "cx.putImageData(new ImageData(new Uint8ClampedArray(b),cv.width,cv.height),0,0);});},250);</script>"
             "</body></html>",
             OHCAM_VERSION, source_device_name(source), source_width(source), source_height(source), format,
             source_width(source), source_height(source));
  }
  http_send(client, 200, "text/html; charset=utf-8", "", body, strlen(body));
}


/* ------------------------------------------------------------------ */
/* runtime camera selection (GET /devices, GET /configure)             */
/* ------------------------------------------------------------------ */

static int hex_digit_value(char value) {
  if (value >= '0' && value <= '9') return value - '0';
  if (value >= 'a' && value <= 'f') return value - 'a' + 10;
  if (value >= 'A' && value <= 'F') return value - 'A' + 10;
  return -1;
}

static void url_decode(const char *input, char *output, size_t capacity) {
  size_t used = 0;
  while (input && *input && used + 1 < capacity) {
    if (*input == '%' && input[1] && input[2]) {
      int high = hex_digit_value(input[1]);
      int low = hex_digit_value(input[2]);
      if (high >= 0 && low >= 0) {
        output[used] = (char)((high << 4) | low);
        used += 1;
        input += 3;
        continue;
      }
    }
    output[used] = *input;
    used += 1;
    input += 1;
  }
  output[used] = '\0';
}

static int query_parameter(const char *query, const char *name, char *output, size_t capacity) {
  size_t name_length = strlen(name);
  output[0] = '\0';
  if (!query) return 0;
  while (*query) {
    const char *next = strchr(query, '&');
    size_t segment_length = next ? (size_t)(next - query) : strlen(query);
    if (segment_length > name_length && strncmp(query, name, name_length) == 0 && query[name_length] == '=') {
      size_t copy_length = segment_length - name_length - 1;
      char raw[512];
      if (copy_length >= sizeof(raw)) copy_length = sizeof(raw) - 1;
      memcpy(raw, query + name_length + 1, copy_length);
      raw[copy_length] = '\0';
      url_decode(raw, output, capacity);
      return 1;
    }
    if (!next) break;
    query = next + 1;
  }
  return 0;
}

static char g_runtime_device[128] = "auto";
static char g_runtime_format[16] = "auto";

#ifndef _WIN32
static void handle_devices_request(oh_socket_t client) {
  char body[2048];
  size_t used = 0;
  int first = 1;
  int index;
  char seen_cards[8][96];
  int seen_count = 0;
  used += (size_t)snprintf(body + used, sizeof(body) - used, "{\"ok\":true,\"devices\":[");
  for (index = 0; index < OHCAM_MAX_DEVICES; index += 1) {
    char path_buffer[64];
    int fd;
    int duplicate = 0;
    int skip = 0;
    struct v4l2_capability capability;
    struct v4l2_format probe_format;
    snprintf(path_buffer, sizeof(path_buffer), "/dev/video%d", index);
    fd = open(path_buffer, O_RDWR | O_NONBLOCK, 0);
    if (fd < 0) continue;
    memset(&capability, 0, sizeof(capability));
    if (OH_IOCTL(fd, VIDIOC_QUERYCAP, &capability, 1) < 0 || !(capability.capabilities & V4L2_CAP_VIDEO_CAPTURE)) {
      close(fd);
      continue;
    }
    if (strcmp((const char *)capability.driver, "uvcvideo") != 0) {
      close(fd);
      continue;
    }
    /* UVC 每台相机会暴露采集节点 + metadata 节点，metadata 节点 G_FMT 会失败。 */
    memset(&probe_format, 0, sizeof(probe_format));
    probe_format.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    if (OH_IOCTL(fd, VIDIOC_G_FMT, &probe_format, 1) < 0) skip = 1;
    close(fd);
    if (skip) continue;
    /* 同一张 card 只列第一个可用节点。 */
    for (int seen = 0; seen < seen_count; seen += 1) {
      if (strncmp(seen_cards[seen], (const char *)capability.card, sizeof(seen_cards[0]) - 1) == 0) {
        duplicate = 1;
        break;
      }
    }
    if (duplicate) continue;
    if (seen_count < 8) {
      snprintf(seen_cards[seen_count], sizeof(seen_cards[0]), "%.95s", (const char *)capability.card);
      seen_count += 1;
    }
    if (used + 220 >= sizeof(body)) break;
    used += (size_t)snprintf(body + used, sizeof(body) - used,
      "%s{\"path\":\"%s\",\"driver\":\"%s\",\"card\":\"%.96s\"}",
      first ? "" : ",", path_buffer, (const char *)capability.driver, (const char *)capability.card);
    first = 0;
  }
  used += (size_t)snprintf(body + used, sizeof(body) - used, "]}");
  http_send(client, 200, "application/json; charset=utf-8", "", body, strlen(body));
}

static void handle_configure_request(oh_socket_t client, oh_source_t *source, oh_config_t *config, const char *query) {
  char body[512];
  char device[128];
  char width_text[16];
  char height_text[16];
  char format[16];
  char reason[160];
  int width = 0;
  int height = 0;
  int failed = 0;
  if (source->kind != 0) {
    snprintf(body, sizeof(body), "{\"ok\":false,\"reason\":\"fake source cannot be reconfigured\"}");
    http_send(client, 200, "application/json; charset=utf-8", "", body, strlen(body));
    return;
  }
  if (!query_parameter(query, "device", device, sizeof(device)) || !device[0]) snprintf(device, sizeof(device), "auto");
  if (query_parameter(query, "width", width_text, sizeof(width_text))) width = atoi(width_text);
  if (query_parameter(query, "height", height_text, sizeof(height_text))) height = atoi(height_text);
  if (!query_parameter(query, "format", format, sizeof(format)) || !format[0]) snprintf(format, sizeof(format), "auto");
  snprintf(g_runtime_device, sizeof(g_runtime_device), "%s", device);
  snprintf(g_runtime_format, sizeof(g_runtime_format), "%s", format);
  config->device = g_runtime_device;
  config->format = g_runtime_format;
  config->width = (uint32_t)width;
  config->height = (uint32_t)height;
  camera_close(&source->camera);
  oh_sleep_ms(200);
  if (camera_open_device(&source->camera, config) != 0 || camera_start_streaming(&source->camera) != 0) {
    snprintf(reason, sizeof(reason), "camera open failed with the requested settings");
    failed = 1;
    camera_close(&source->camera);
  } else {
    int warmup = 0;
    while (warmup < 300 && !source->camera.has_frame) {
      camera_drain(&source->camera);
      oh_sleep_ms(20);
      warmup += 1;
    }
    if (!source->camera.has_frame) {
      snprintf(reason, sizeof(reason), "camera opened but produced no frames within 6s");
      failed = 1;
    }
  }
  if (failed) {
    /* roll back to auto so the service keeps working */
    snprintf(g_runtime_device, sizeof(g_runtime_device), "auto");
    snprintf(g_runtime_format, sizeof(g_runtime_format), "auto");
    config->device = g_runtime_device;
    config->format = g_runtime_format;
    config->width = 0;
    config->height = 0;
    camera_close(&source->camera);
    if (camera_open_device(&source->camera, config) == 0) camera_start_streaming(&source->camera);
    snprintf(body, sizeof(body), "{\"ok\":false,\"reason\":\"%s\",\"revertedToAuto\":true}", reason);
    http_send(client, 200, "application/json; charset=utf-8", "", body, strlen(body));
    return;
  }
  snprintf(body, sizeof(body),
    "{\"ok\":true,\"device\":\"%s\",\"width\":%u,\"height\":%u,\"format\":\"%s\"}",
    source->camera.device, source->camera.width, source->camera.height, format_name(source->camera.pixelformat));
  http_send(client, 200, "application/json; charset=utf-8", "", body, strlen(body));
}
#else
static void handle_devices_request(oh_socket_t client) {
  const char *body = "{\"ok\":false,\"reason\":\"not supported on windows\"}";
  http_send(client, 200, "application/json; charset=utf-8", "Access-Control-Allow-Origin: *\r\n", body, (size_t)strlen(body));
}
static void handle_configure_request(oh_socket_t client, oh_source_t *source, oh_config_t *config, const char *query) {
  const char *body = "{\"ok\":false,\"reason\":\"not supported on windows\"}";
  (void)source; (void)config; (void)query;
  http_send(client, 200, "application/json; charset=utf-8", "Access-Control-Allow-Origin: *\r\n", body, (size_t)strlen(body));
}
#endif

static void http_handle_request(oh_socket_t client, oh_source_t *source, oh_config_t *config, const char *request) {
  char method[16];
  char path[512];
  char *query;
  method[0] = '\0';
  path[0] = '\0';
  if (sscanf(request, "%15s %511s", method, path) != 2) {
    http_send(client, 404, "text/plain; charset=utf-8", "", "bad request", 11);
    return;
  }
  query = strchr(path, '?');
  if (query) *query = '\0';
  log_verbose(config, request);
  if (strcmp(method, "OPTIONS") == 0) {
    http_send(client, 204, "text/plain", "", "", 0);
    return;
  }
  if (strcmp(path, "/health") == 0) {
    http_send(client, 200, "text/plain; charset=utf-8", "", "ok", 2);
    return;
  }
  if (strcmp(path, "/info") == 0) {
    http_serve_info(client, source);
    return;
  }
  if (strcmp(path, "/frame.jpg") == 0) {
    http_serve_jpeg(client, source);
    return;
  }
  if (strcmp(path, "/frame.rgba") == 0) {
    http_serve_rgba(client, source);
    return;
  }
  if (strcmp(path, "/devices") == 0) {
    handle_devices_request(client);
    return;
  }
  if (strcmp(path, "/configure") == 0) {
    handle_configure_request(client, source, config, query ? query + 1 : NULL);
    return;
  }
  if (strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0) {
    http_serve_index(client, source);
    return;
  }
  http_send(client, 404, "text/plain; charset=utf-8", "", "not found", 9);
}

static void set_socket_nonblocking(oh_socket_t socket) {
#ifdef _WIN32
  u_long mode = 1;
  ioctlsocket(socket, FIONBIO, &mode);
#else
  int flags = fcntl(socket, F_GETFL, 0);
  if (flags >= 0) fcntl(socket, F_SETFL, flags | O_NONBLOCK);
#endif
}

static void set_socket_blocking(oh_socket_t socket) {
#ifdef _WIN32
  u_long mode = 0;
  ioctlsocket(socket, FIONBIO, &mode);
#else
  int flags = fcntl(socket, F_GETFL, 0);
  if (flags >= 0) fcntl(socket, F_SETFL, flags & ~O_NONBLOCK);
#endif
}

static void set_socket_timeout(oh_socket_t socket, int milliseconds) {
#ifdef _WIN32
  DWORD timeout = (DWORD)milliseconds;
  setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout, sizeof(timeout));
  setsockopt(socket, SOL_SOCKET, SO_SNDTIMEO, (const char *)&timeout, sizeof(timeout));
#else
  struct timeval timeout;
  timeout.tv_sec = milliseconds / 1000;
  timeout.tv_usec = (milliseconds % 1000) * 1000;
  setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  setsockopt(socket, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
#endif
}

static int run_server(oh_source_t *source, oh_config_t *config) {
  oh_socket_t listener = OH_INVALID_SOCKET;
  struct sockaddr_in address;
  int reuse = 1;
  int handled_requests = 0;
#ifndef _WIN32
  unsigned long long last_frame_millis = now_millis();
  unsigned long long last_frame_count = 0;
  const unsigned long long frame_stall_timeout = 8000;
#endif
#ifdef _WIN32
  WSADATA wsa_data;
  if (WSAStartup(MAKEWORD(2, 2), &wsa_data) != 0) {
    log_message("WSAStartup failed.");
    return 1;
  }
#endif
  listener = socket(AF_INET, SOCK_STREAM, 0);
  if (listener == OH_INVALID_SOCKET) {
    log_message("socket() failed.");
    return 1;
  }
  setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, (const char *)&reuse, sizeof(reuse));
  memset(&address, 0, sizeof(address));
  address.sin_family = AF_INET;
  address.sin_port = htons((unsigned short)config->port);
  address.sin_addr.s_addr = config->bind_loopback ? htonl(INADDR_LOOPBACK) : htonl(INADDR_ANY);
  if (bind(listener, (struct sockaddr *)&address, sizeof(address)) != 0) {
    char message[256];
    snprintf(message, sizeof(message), "cannot bind port %d: %s (port already in use?)", config->port, strerror(errno));
    log_message(message);
    oh_close_socket(listener);
    return 1;
  }
  if (listen(listener, 8) != 0) {
    log_message("listen() failed.");
    oh_close_socket(listener);
    return 1;
  }
  set_socket_nonblocking(listener);
  printf("ohcamera %s listening on http://%s:%d (%s %ux%u, %s)\n",
         OHCAM_VERSION, config->bind_loopback ? "127.0.0.1" : "0.0.0.0", config->port,
         source_device_name(source), source_width(source), source_height(source), source_format_name(source));
  fflush(stdout);

  while (g_running) {
    fd_set read_set;
    struct timeval timeout;
    int max_fd = (int)listener;
    int ready;
    FD_ZERO(&read_set);
    FD_SET(listener, &read_set);
#ifndef _WIN32
    if (source->kind == 0 && source->camera.fd >= 0) {
      FD_SET(source->camera.fd, &read_set);
      if (source->camera.fd > max_fd) max_fd = source->camera.fd;
    }
#endif
    timeout.tv_sec = 0;
    timeout.tv_usec = 200000;
    ready = select(max_fd + 1, &read_set, NULL, NULL, &timeout);
    if (ready < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (ready == 0) {
      if (config->exit_after_requests > 0 && handled_requests >= config->exit_after_requests) break;
#ifndef _WIN32
      /* 摄像头被拔掉/换相机/画面卡死时自动重新打开，不需要重启 helper。 */
      if (source->kind == 0) {
        unsigned long long now = now_millis();
        unsigned long long frames = source_frames(source);
        if (frames != last_frame_count) {
          last_frame_count = frames;
          last_frame_millis = now;
        } else if (now - last_frame_millis > frame_stall_timeout) {
          log_message("camera frames stalled for 8s, reopening the camera...");
          camera_close(&source->camera);
          if (camera_open_device(&source->camera, config) == 0 && camera_start_streaming(&source->camera) == 0) {
            int warmup = 0;
            while (warmup < 100 && !source->camera.has_frame) {
              camera_drain(&source->camera);
              oh_sleep_ms(20);
              warmup += 1;
            }
            log_message("camera reopened successfully");
          } else {
            log_message("camera reopen failed; retrying in 8s");
          }
          last_frame_millis = now_millis();
          last_frame_count = 0;
        }
      }
#endif
      continue;
    }
#ifndef _WIN32
    if (source->kind == 0 && source->camera.fd >= 0 && FD_ISSET(source->camera.fd, &read_set)) {
      struct v4l2_buffer buffer;
      memset(&buffer, 0, sizeof(buffer));
      buffer.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
      buffer.memory = V4L2_MEMORY_MMAP;
      if (ioctl(source->camera.fd, VIDIOC_DQBUF, &buffer) == 0) {
        if (buffer.index < source->camera.buffer_count && source->camera.buffers[buffer.index].start) {
          size_t length = buffer.bytesused;
          if (length == 0 || length > source->camera.buffers[buffer.index].length) {
            length = source->camera.buffers[buffer.index].length;
          }
          memcpy(source->camera.latest, source->camera.buffers[buffer.index].start, length);
          source->camera.latest_len = length;
          source->camera.has_frame = 1;
          source->camera.sequence += 1;
          source->camera.frames_captured += 1;
        }
        ioctl(source->camera.fd, VIDIOC_QBUF, &buffer);
      }
    }
#endif
    if (FD_ISSET(listener, &read_set)) {
      oh_socket_t client = accept(listener, NULL, NULL);
      if (client != OH_INVALID_SOCKET) {
        char request[OHCAM_MAX_REQUEST];
        size_t used = 0;
        int attempts = 0;
        /* On Windows the accepted socket may inherit non-blocking mode.
         * Always switch it back to blocking with a timeout. */
        set_socket_blocking(client);
        set_socket_timeout(client, 500);
        while (used + 1 < sizeof(request) && attempts < 64) {
#ifdef _WIN32
          int chunk = recv(client, request + used, (int)(sizeof(request) - used - 1), 0);
#else
          ssize_t chunk = read(client, request + used, sizeof(request) - used - 1);
#endif
          if (chunk <= 0) break;
          used += (size_t)chunk;
          request[used] = '\0';
          if (strstr(request, "\r\n\r\n")) break;
          attempts += 1;
        }
        request[used] = '\0';
        if (used > 0) {
          http_handle_request(client, source, config, request);
          handled_requests += 1;
        }
        oh_close_socket(client);
        if (config->exit_after_requests > 0 && handled_requests >= config->exit_after_requests) break;
      }
    }
  }
  oh_close_socket(listener);
#ifdef _WIN32
  WSACleanup();
#endif
  return 0;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

#ifndef _WIN32
static void on_signal(int signal_number) {
  (void)signal_number;
  g_running = 0;
}
#endif

int main(int argc, char **argv) {
  oh_config_t config;
  oh_source_t source;
  int index;
  int result;
  memset(&config, 0, sizeof(config));
  config.port = 8555;
  config.bind_loopback = 1;
  config.width = 0;
  config.height = 0;
  config.focus_auto = 1;
  config.fps = 15;
  config.device = "auto";
  config.format = "auto";
  memset(&source, 0, sizeof(source));

#ifndef _WIN32
  signal(SIGINT, on_signal);
  signal(SIGTERM, on_signal);
  signal(SIGPIPE, SIG_IGN);
#endif

  for (index = 1; index < argc; index += 1) {
    const char *arg = argv[index];
    if (strcmp(arg, "--help") == 0 || strcmp(arg, "-h") == 0) {
      print_usage();
      return 0;
    } else if (strcmp(arg, "--version") == 0) {
      printf("ohcamera %s\n", OHCAM_VERSION);
      return 0;
    } else if (strcmp(arg, "--device") == 0 && index + 1 < argc) {
      config.device = argv[++index];
    } else if (strcmp(arg, "--port") == 0 && index + 1 < argc) {
      config.port = atoi(argv[++index]);
    } else if (strcmp(arg, "--bind") == 0 && index + 1 < argc) {
      index += 1;
      config.bind_loopback = (strcmp(argv[index], "127.0.0.1") == 0 || strcmp(argv[index], "localhost") == 0);
    } else if (strcmp(arg, "--bind-any") == 0) {
      config.bind_loopback = 0;
    } else if (strcmp(arg, "--width") == 0 && index + 1 < argc) {
      config.width = (uint32_t)atoi(argv[++index]);
    } else if (strcmp(arg, "--height") == 0 && index + 1 < argc) {
      config.height = (uint32_t)atoi(argv[++index]);
    } else if (strcmp(arg, "--fps") == 0 && index + 1 < argc) {
      config.fps = (uint32_t)atoi(argv[++index]);
    } else if (strcmp(arg, "--format") == 0 && index + 1 < argc) {
      config.format = argv[++index];
    } else if (strcmp(arg, "--fake-jpeg") == 0 && index + 1 < argc) {
      config.fake_jpeg_path = argv[++index];
    } else if (strcmp(arg, "--fake-rgba") == 0) {
      config.fake_rgba = 1;
    } else if (strcmp(arg, "--exit-after") == 0 && index + 1 < argc) {
      config.exit_after_requests = atoi(argv[++index]);
    } else if (strcmp(arg, "--json") == 0) {
      config.json = 1;
    } else if (strcmp(arg, "--no-focus-auto") == 0) {
      config.focus_auto = 0;
    } else if (strcmp(arg, "--verbose") == 0) {
      config.verbose = 1;
      g_debug_verbose = 1;
    } else if (strcmp(arg, "--list-devices") == 0) {
      list_devices_text();
      return 0;
    } else if (strcmp(arg, "--probe") == 0) {
      char probe_device[128];
      if (resolve_device_path(config.device, probe_device, sizeof(probe_device)) != 0) {
        fprintf(stderr, "no V4L2 capture device found for auto probing.\n");
        return 1;
      }
      if (config.json) {
        probe_device_json(probe_device);
      } else {
        probe_device_text(probe_device);
      }
      return 0;
    } else {
      fprintf(stderr, "unknown option: %s\n", arg);
      print_usage();
      return 2;
    }
  }

#ifdef _WIN32
  if (!config.fake_jpeg_path && !config.fake_rgba) {
    log_message("the Windows test build only supports --fake-jpeg or --fake-rgba.");
    return 2;
  }
#endif

  if (config.fake_jpeg_path || config.fake_rgba) {
    fake_source_init(&source, &config);
    source.kind = config.fake_jpeg_path ? 1 : 2;
  } else {
    source.kind = 0;
    if (camera_open_device(&source.camera, &config) != 0) {
      printf("hint: if the OpenHarmony camera framework does not expose the USB camera, ohcamera reads the V4L2 device directly.\n");
      return 1;
    }
#ifndef _WIN32
    if (camera_start_streaming(&source.camera) != 0) {
      camera_close(&source.camera);
      return 1;
    }
    {
      int warmup = 0;
      while (warmup < 100 && !source.camera.has_frame) {
        camera_drain(&source.camera);
        oh_sleep_ms(20);
        warmup += 1;
      }
    }
#endif
  }

  result = run_server(&source, &config);
  if (source.kind == 0) camera_close(&source.camera);
  free(source.fake_jpeg);
  free(source.fake_rgba);
  return result;
}
