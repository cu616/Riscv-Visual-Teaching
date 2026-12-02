import web_webview from '@ohos.web.webview';
import hilog from '@ohos.hilog';
import common from '@ohos.app.ability.common';
import { BusinessError } from '@ohos.base';
import photoAccessHelper from '@ohos.file.photoAccessHelper';
import OhCameraBridge from '../common/OhCameraBridge';
import TestFlags from '../common/TestFlags';

const DOMAIN = 0x0001;
const TAG = 'RiscVTeaching';
const WEB_ENTRY = 'app/index.html';

class RiscVTeachingBridge {
  getRuntimeInfo(): string {
    return JSON.stringify({
      platform: 'OpenHarmony',
      shell: 'ArkWeb',
      targetDisplay: '1920x1080',
      storage: 'web-local',
      cameraBridge: 'OpenHarmonyCamera',
      note: 'ArkWeb rawfile port for the 1920x1080 teaching screen. Physical block vision uses getUserMedia or the board-side ohcamera helper.'
    });
  }

  saveCase(payload: string): string {
    hilog.info(DOMAIN, TAG, `saveCase requested, bytes=${payload.length}`);
    return JSON.stringify({
      ok: false,
      reason: 'Native file save is reserved for the next OpenHarmony iteration.'
    });
  }

  loadCase(): string {
    hilog.info(DOMAIN, TAG, 'loadCase requested');
    return JSON.stringify({
      ok: false,
      reason: 'Native file load is reserved for the next OpenHarmony iteration.'
    });
  }
}

@Entry
@Component
struct Index {
  private controller: web_webview.WebviewController = new web_webview.WebviewController();
  private bridge: RiscVTeachingBridge = new RiscVTeachingBridge();
  private cameraBridge: OhCameraBridge = new OhCameraBridge();

  aboutToAppear(): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.cameraBridge.setContext(context);
    this.cameraBridge.refreshPermissionState();
    hilog.info(DOMAIN, TAG, 'Index aboutToAppear: camera bridge ready');
  }

  private handlePermissionRequest(event: OnPermissionRequestEvent): void {
    const resources: Array<string> = event.request.getAccessibleResource();
    const videoResources: Array<string> = resources.filter((item: string): boolean => {
      return item === 'TYPE_VIDEO_CAPTURE';
    });
    hilog.info(DOMAIN, TAG, `web permission request resources=${JSON.stringify(resources)}`);
    if (videoResources.length === 0) {
      event.request.deny();
      return;
    }
    this.cameraBridge.ensureCameraPermission()
      .then((granted: boolean) => {
        if (granted) {
          hilog.info(DOMAIN, TAG, 'grant camera capture to ArkWeb');
          event.request.grant(videoResources);
        } else {
          hilog.warn(DOMAIN, TAG, 'camera permission denied by user');
          event.request.deny();
        }
      })
      .catch((error: BusinessError) => {
        hilog.error(DOMAIN, TAG, `permission request failed: ${JSON.stringify(error)}`);
        event.request.deny();
      });
  }

  /* `<input type="file">` 在 ArkWeb 里通过系统文件/照片选择器回填，
   * 这样"上传积木照片"在板端也可用，不再依赖浏览器文件对话框。 */
  private handleShowFileSelector(event: OnShowFileSelectorEvent): void {
    const picker = new photoAccessHelper.PhotoViewPicker();
    const options: photoAccessHelper.PhotoSelectOptions = {
      MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE,
      maxSelectNumber: 1,
      isPhotoTakingSupported: false
    };
    picker.select(options)
      .then((result: photoAccessHelper.PhotoSelectResult) => {
        hilog.info(DOMAIN, TAG, `file selector picked ${result.photoUris.length} photo(s)`);
        event.result.handleFileList(result.photoUris);
      })
      .catch((error: BusinessError) => {
        hilog.error(DOMAIN, TAG, `file selector failed: ${JSON.stringify(error)}`);
        event.result.handleFileList([]);
      });
  }

  /* 板端验收自检：aa start ... --ps riscvSelfTest 1 时，页面加载后自动用随包
   * 样例照片跑一遍视觉识别管线，把耗时与识别结果打印到 hilog。 */
  private runAcceptanceSelfTestIfRequested(): void {
    if (!TestFlags.riscvSelfTest) return;
    TestFlags.reset();
    hilog.info(DOMAIN, TAG, 'running vision acceptance self test');
    this.controller.runJavaScript('window.RiscVVisionSelfTest ? window.RiscVVisionSelfTest() : "self-test-missing"')
      .then((value: string) => {
        hilog.info(DOMAIN, TAG, `vision self test script finished: ${value}`);
      })
      .catch((error: BusinessError) => {
        hilog.error(DOMAIN, TAG, `vision self test failed: ${JSON.stringify(error)}`);
      });
  }

  build() {
    Column() {
      Web({
        src: $rawfile(WEB_ENTRY),
        controller: this.controller
      })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(true)
        /* 板端 ArkWeb 4.1 在原生同层渲染可见性变化时会递归崩溃（SIGSEGV），
         * 本项目不需要同层渲染，显式关闭以避开该缺陷。 */
        .enableNativeEmbedMode(false)
        .onRenderExited((event: OnRenderExitedEvent) => {
          hilog.error(DOMAIN, TAG, `render exited, reason=${event.renderExitReason}, reloading web content`);
          // 渲染进程崩溃后页面会黑屏，自动刷新恢复，避免演示中断。
          setTimeout(() => {
            try {
              this.controller.refresh();
            } catch (error) {
              hilog.error(DOMAIN, TAG, `refresh after render exit failed: ${JSON.stringify(error)}`);
            }
          }, 400);
        })
        .onPermissionRequest((event: OnPermissionRequestEvent) => {
          this.handlePermissionRequest(event);
        })
        .onShowFileSelector((event: OnShowFileSelectorEvent) => {
          this.handleShowFileSelector(event);
          return true;
        })
        .onConsole((event: OnConsoleEvent) => {
          hilog.info(DOMAIN, TAG, `console: ${event.message.getMessage()}`);
          return false;
        })
        .onPageEnd((event: OnPageEndEvent) => {
          hilog.info(DOMAIN, TAG, `page end: ${event.url}`);
          this.runAcceptanceSelfTestIfRequested();
        })
        .javaScriptProxy({
          object: this.bridge,
          name: 'OpenHarmonyBridge',
          methodList: ['getRuntimeInfo', 'saveCase', 'loadCase'],
          controller: this.controller
        })
        .javaScriptProxy({
          object: this.cameraBridge,
          name: 'OpenHarmonyCamera',
          methodList: ['getCameraCapabilities', 'listCameras', 'getCameraDiagnostics', 'pickPhoto', 'readPickedPhoto', 'resetPickedPhoto'],
          controller: this.controller
        })
        .width('100%')
        .height('100%');
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#F8FAFC');
  }
}
