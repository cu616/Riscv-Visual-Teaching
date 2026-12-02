import AbilityConstant from '@ohos.app.ability.AbilityConstant';
import hilog from '@ohos.hilog';
import UIAbility from '@ohos.app.ability.UIAbility';
import Want from '@ohos.app.ability.Want';
import window from '@ohos.window';
import TestFlags from '../common/TestFlags';

const DOMAIN = 0x0001;

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    // 板端验收开关：aa start ... --ps riscvSelfTest 1
    const selfTest = want.parameters?.['riscvSelfTest'];
    TestFlags.riscvSelfTest = selfTest === '1' || selfTest === 1;
    hilog.info(DOMAIN, 'RiscVTeaching', `EntryAbility onCreate, selfTest=${TestFlags.riscvSelfTest}`);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, 'RiscVTeaching', `loadContent failed: ${JSON.stringify(err)}`);
      }
    });
    // 教学演示场景：应用在前台时保持屏幕常亮，避免演示中途自动休眠黑屏。
    windowStage.getMainWindow()
      .then((mainWindow: window.Window) => {
        mainWindow.setWindowKeepScreenOn(true)
          .then(() => hilog.info(DOMAIN, 'RiscVTeaching', 'setWindowKeepScreenOn(true) ok'))
          .catch((error: BusinessError) => {
            hilog.warn(DOMAIN, 'RiscVTeaching', `setWindowKeepScreenOn failed: ${JSON.stringify(error)}`);
          });
      })
      .catch((error: BusinessError) => {
        hilog.warn(DOMAIN, 'RiscVTeaching', `getMainWindow failed: ${JSON.stringify(error)}`);
      });
  }
}
