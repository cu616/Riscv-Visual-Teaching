/*
 * OpenCameraBridge.ets
 *
 * ArkTS 侧的"视觉模块摄像头桥"：
 * - 向网页（ArkWeb）暴露相机/ USB 设备诊断信息；
 * - 处理 ArkWeb getUserMedia 的相机权限授权（由 Index.ets 调用）；
 * - 提供系统相册选图给网页，作为 USB 摄像头不可用时的上传兜底。
 *
 * 说明：OpenHarmony 5.x 标准镜像默认不编译 USB 相机 VDI，
 * 因此 USB UVC 摄像头通常不会出现在系统相机框架里；真正的 USB 取帧
 * 由板端 ohcamera 伴随服务（V4L2 -> 127.0.0.1:8555 HTTP 快照）提供，
 * 网页侧通过 camera-source.js 的 helper 帧源接入。
 */

import { BusinessError } from '@ohos.base';
import abilityAccessCtrl, { Permissions } from '@ohos.abilityAccessCtrl';
import camera from '@ohos.multimedia.camera';
import common from '@ohos.app.ability.common';
import deviceInfo from '@ohos.deviceInfo';
import fs from '@ohos.file.fs';
import hilog from '@ohos.hilog';
import image from '@ohos.multimedia.image';
import photoAccessHelper from '@ohos.file.photoAccessHelper';
import usbManager from '@ohos.usbManager';
import util from '@ohos.util';

const DOMAIN: number = 0x0001;
const TAG: string = 'RiscVCamera';
const CAMERA_PERMISSION: Permissions = 'ohos.permission.CAMERA';
const MAX_PHOTO_SIDE: number = 2000;

interface CameraDeviceInfo {
  id: string;
  type: number;
  position: number;
  connection: number;
}

interface UsbDeviceInfo {
  name: string;
  vendorId: number;
  productId: number;
  manufacturerName: string;
  productName: string;
  serial: string;
}

interface CameraCapabilitiesPayload {
  ok: boolean;
  platform: string;
  cameraCount: number;
  cameras: CameraDeviceInfo[];
  cameraError: string;
  usbDeviceCount: number;
  usbDevices: UsbDeviceInfo[];
  cameraPermission: string;
  recommendedSource: string;
  helperUrls: string[];
  analysisMaxWidth: number;
  analysisMaxHeight: number;
  defaultOcr: boolean;
  networkOcr: boolean;
}

interface CameraDiagnosticsPayload {
  ok: boolean;
  lines: string[];
}

interface PickedPhotoState {
  state: string;
  name: string;
  dataUrl: string;
  reason: string;
}

interface SimpleReply {
  ok: boolean;
  reason: string;
}

export default class OhCameraBridge {
  private context: common.UIAbilityContext | null = null;
  private permissionState: string = 'unknown';
  private picked: PickedPhotoState = { state: 'idle', name: '', dataUrl: '', reason: '' };
  private picking: boolean = false;
  private capabilitiesCache: CameraCapabilitiesPayload | null = null;
  private capabilitiesCachedAt: number = 0;

  setContext(context: common.UIAbilityContext): void {
    this.context = context;
  }

  /* ------------------------------------------------------------------ */
  /* 权限                                                                */
  /* ------------------------------------------------------------------ */

  refreshPermissionState(): void {
    if (this.context === null) return;
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      const tokenId: number = this.context.applicationInfo.accessTokenId;
      const status = atManager.checkAccessTokenSync(tokenId, CAMERA_PERMISSION);
      const granted = status === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
      this.permissionState = granted ? 'granted' : 'not-granted';
    } catch (error) {
      this.permissionState = 'unknown';
      hilog.warn(DOMAIN, TAG, `checkAccessTokenSync failed: ${JSON.stringify(error)}`);
    }
  }

  async ensureCameraPermission(): Promise<boolean> {
    if (this.context === null) return false;
    if (this.permissionState === 'granted') return true;
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      const permissionList: Array<Permissions> = [CAMERA_PERMISSION];
      const result = await atManager.requestPermissionsFromUser(this.context, permissionList);
      const granted: boolean = result.authResults.length > 0 && result.authResults[0] === 0;
      this.permissionState = granted ? 'granted' : 'denied';
      hilog.info(DOMAIN, TAG, `camera permission request result=${this.permissionState}`);
      return granted;
    } catch (error) {
      this.permissionState = 'error';
      hilog.error(DOMAIN, TAG, `requestPermissionsFromUser failed: ${JSON.stringify(error)}`);
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 能力探测（供网页"摄像头诊断"使用）                                   */
  /* ------------------------------------------------------------------ */

  getCameraCapabilities(): string {
    /* 普通能力查询只读相机列表，不枚举 USB 设备：
     * 板端 usb_host 服务在 USB 枚举时可能崩溃重启，进而拖慢整机。
     * USB 列表仅在用户主动打开“摄像头诊断”时才查询。 */
    const now: number = Date.now();
    if (this.capabilitiesCache !== null && now - this.capabilitiesCachedAt < 10000) {
      return JSON.stringify(this.capabilitiesCache);
    }
    const payload: CameraCapabilitiesPayload = this.buildCapabilities(false);
    this.capabilitiesCache = payload;
    this.capabilitiesCachedAt = now;
    return JSON.stringify(payload);
  }

  private buildCapabilities(includeUsb: boolean): CameraCapabilitiesPayload {
    const payload: CameraCapabilitiesPayload = {
      ok: true,
      platform: 'OpenHarmony',
      cameraCount: 0,
      cameras: [],
      cameraError: '',
      usbDeviceCount: 0,
      usbDevices: [],
      cameraPermission: this.permissionState,
      recommendedSource: 'board-helper',
      helperUrls: ['http://127.0.0.1:8555', 'http://localhost:8555'],
      analysisMaxWidth: 880,
      analysisMaxHeight: 680,
      defaultOcr: true,
      networkOcr: false
    };
    if (this.context !== null) {
      try {
        const manager = camera.getCameraManager(this.context);
        const devices: camera.CameraDevice[] = manager.getSupportedCameras();
        payload.cameraCount = devices.length;
        payload.cameras = devices.map((device: camera.CameraDevice): CameraDeviceInfo => {
          const info: CameraDeviceInfo = {
            id: device.cameraId,
            type: device.cameraType as number,
            position: device.cameraPosition as number,
            connection: device.connectionType as number
          };
          return info;
        });
        const hasUsbCamera: boolean = devices.some((device: camera.CameraDevice): boolean => {
          return device.connectionType === camera.ConnectionType.CAMERA_CONNECTION_USB_PLUGIN;
        });
        if (hasUsbCamera) {
          payload.recommendedSource = 'arkweb-getUserMedia-usb';
        } else if (devices.length > 0) {
          payload.recommendedSource = 'arkweb-getUserMedia';
        }
      } catch (error) {
        payload.cameraError = `camera service unavailable: ${JSON.stringify(error)}`;
        payload.recommendedSource = 'board-helper';
      }
    }
    if (!includeUsb) return payload;
    try {
      const devices: Array<usbManager.USBDevice> = usbManager.getDevices();
      payload.usbDeviceCount = devices.length;
      payload.usbDevices = devices.map((device: usbManager.USBDevice): UsbDeviceInfo => {
        const info: UsbDeviceInfo = {
          name: device.name,
          vendorId: device.vendorId,
          productId: device.productId,
          manufacturerName: device.manufacturerName,
          productName: device.productName,
          serial: device.serial
        };
        return info;
      });
    } catch (error) {
      hilog.warn(DOMAIN, TAG, `usbManager.getDevices failed: ${JSON.stringify(error)}`);
    }
    return payload;
  }

  listCameras(): string {
    const payload: CameraCapabilitiesPayload = JSON.parse(this.getCameraCapabilities()) as CameraCapabilitiesPayload;
    return JSON.stringify(payload.cameras);
  }

  getCameraDiagnostics(): string {
    const lines: string[] = [];
    lines.push(`device: ${deviceInfo.brand} ${deviceInfo.productModel}`);
    lines.push(`oh: ${deviceInfo.osFullName} (sdk ${deviceInfo.sdkApiVersion})`);
    lines.push(`permission ${CAMERA_PERMISSION}: ${this.permissionState}`);
    try {
      const capabilityPayload: CameraCapabilitiesPayload = this.buildCapabilities(true);
      lines.push(`camera devices: ${capabilityPayload.cameraCount}`);
      if (capabilityPayload.cameraError.length > 0) lines.push(`camera error: ${capabilityPayload.cameraError}`);
      capabilityPayload.cameras.forEach((item: CameraDeviceInfo) => {
        lines.push(`  camera id=${item.id} type=${item.type} position=${item.position} connection=${item.connection}`);
      });
      lines.push(`usb devices: ${capabilityPayload.usbDeviceCount}`);
      capabilityPayload.usbDevices.forEach((item: UsbDeviceInfo) => {
        lines.push(`  usb ${item.vendorId}:${item.productId} ${item.productName} (${item.name})`);
      });
    } catch (error) {
      lines.push(`capability probe failed: ${JSON.stringify(error)}`);
    }
    const diagnosticsPayload: CameraDiagnosticsPayload = { ok: true, lines: lines };
    return JSON.stringify(diagnosticsPayload);
  }

  /* ------------------------------------------------------------------ */
  /* 相册选图（网页上传兜底 / 文件选择器回退）                            */
  /* ------------------------------------------------------------------ */

  pickPhoto(): string {
    if (this.picking) {
      const busy: SimpleReply = { ok: false, reason: 'photo picker is already running' };
      return JSON.stringify(busy);
    }
    this.picking = true;
    this.picked = { state: 'selecting', name: '', dataUrl: '', reason: '' };
    const picker = new photoAccessHelper.PhotoViewPicker();
    const options: photoAccessHelper.PhotoSelectOptions = {
      MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE,
      maxSelectNumber: 1,
      isPhotoTakingSupported: false
    };
    picker.select(options)
      .then((result: photoAccessHelper.PhotoSelectResult) => {
        if (result.photoUris.length === 0) {
          this.picked = { state: 'cancelled', name: '', dataUrl: '', reason: '' };
          this.picking = false;
          return;
        }
        this.loadPhotoAsDataUrl(result.photoUris[0]);
      })
      .catch((error: BusinessError) => {
        this.picked = { state: 'error', name: '', dataUrl: '', reason: `picker failed: ${error.message}` };
        this.picking = false;
        hilog.error(DOMAIN, TAG, `photo picker failed: ${JSON.stringify(error)}`);
      });
    const reply: SimpleReply = { ok: true, reason: '' };
    return JSON.stringify(reply);
  }

  readPickedPhoto(): string {
    if (this.picked.state === 'selecting') {
      const waiting: PickedPhotoState = { state: 'selecting', name: '', dataUrl: '', reason: '' };
      return JSON.stringify(waiting);
    }
    const current: PickedPhotoState = {
      state: this.picked.state,
      name: this.picked.name,
      dataUrl: this.picked.dataUrl,
      reason: this.picked.reason
    };
    if (this.picked.state === 'ready' || this.picked.state === 'error' || this.picked.state === 'cancelled') {
      this.picked = { state: 'idle', name: '', dataUrl: '', reason: '' };
    }
    return JSON.stringify(current);
  }

  resetPickedPhoto(): string {
    this.picked = { state: 'idle', name: '', dataUrl: '', reason: '' };
    this.picking = false;
    const reply: SimpleReply = { ok: true, reason: '' };
    return JSON.stringify(reply);
  }

  private loadPhotoAsDataUrl(uri: string): void {
    const name: string = uri.substring(uri.lastIndexOf('/') + 1);
    let file: fs.File | null = null;
    try {
      file = fs.openSync(uri, fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(file.fd);
      const original = new ArrayBuffer(stat.size);
      fs.readSync(file.fd, original);
      this.encodePhoto(original, name)
        .then((dataUrl: string) => {
          this.picked = { state: 'ready', name: name, dataUrl: dataUrl, reason: '' };
          this.picking = false;
        })
        .catch((error: BusinessError) => {
          this.picked = { state: 'error', name: name, dataUrl: '', reason: `read photo failed: ${error.message}` };
          this.picking = false;
          hilog.error(DOMAIN, TAG, `read photo failed: ${JSON.stringify(error)}`);
        });
    } catch (error) {
      this.picked = { state: 'error', name: name, dataUrl: '', reason: `open photo failed: ${JSON.stringify(error)}` };
      this.picking = false;
      hilog.error(DOMAIN, TAG, `open photo failed: ${JSON.stringify(error)}`);
    } finally {
      if (file !== null) {
        try {
          fs.closeSync(file);
        } catch (closeError) {
          hilog.warn(DOMAIN, TAG, `close photo failed: ${JSON.stringify(closeError)}`);
        }
      }
    }
  }

  private async encodePhoto(buffer: ArrayBuffer, name: string): Promise<string> {
    let bytes: Uint8Array = new Uint8Array(buffer);
    try {
      const source: image.ImageSource = image.createImageSource(buffer.slice(0));
      const info: image.ImageInfo = await source.getImageInfo();
      const width: number = info.size.width;
      const height: number = info.size.height;
      const scale: number = Math.min(1, MAX_PHOTO_SIDE / Math.max(width, height));
      const initOptions: image.InitializationOptions = {
        size: {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale))
        }
      };
      const pixelMap: image.PixelMap = await source.createPixelMap(initOptions);
      const packer: image.ImagePacker = image.createImagePacker();
      const packOptions: image.PackingOption = { format: 'image/jpeg', quality: 88 };
      const packed: ArrayBuffer = await packer.packToData(pixelMap, packOptions);
      bytes = new Uint8Array(packed);
      await pixelMap.release();
      await packer.release();
      await source.release();
    } catch (error) {
      hilog.warn(DOMAIN, TAG, `decode photo failed, fallback to raw bytes: ${JSON.stringify(error)}`);
    }
    const base64: string = new util.Base64Helper().encodeToStringSync(bytes);
    return `data:image/jpeg;base64,${base64}`;
  }
}
