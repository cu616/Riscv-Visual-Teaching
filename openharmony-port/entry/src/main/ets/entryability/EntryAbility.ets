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
  }
}
