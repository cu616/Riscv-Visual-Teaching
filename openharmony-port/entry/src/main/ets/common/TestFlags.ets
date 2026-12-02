// 板端验收开关：由 EntryAbility 从启动参数写入，页面加载完成后按需触发自检。
export default class TestFlags {
  static riscvSelfTest: boolean = false;

  static reset(): void {
    TestFlags.riscvSelfTest = false;
  }
}
