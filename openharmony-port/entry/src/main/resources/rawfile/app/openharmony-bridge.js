(function () {
  // 注意：ArkWeb 注入 javaScriptProxy 的时机可能晚于本脚本执行，
  // 因此必须每次调用时再读取 window.OpenHarmonyBridge，不能在这里缓存。
  function bridge() {
    return window.OpenHarmonyBridge || null;
  }

  function isArkWeb() {
    const userAgent = String(navigator.userAgent || "");
    return Boolean(bridge()) || /OpenHarmony|ArkWeb/i.test(userAgent);
  }

  window.RiscVOpenHarmony = {
    get available() {
      return isArkWeb();
    },
    getRuntimeInfo() {
      const proxy = bridge();
      if (!proxy?.getRuntimeInfo) {
        return isArkWeb()
          ? { platform: "OpenHarmony", shell: "ArkWeb", targetDisplay: "1920x1080" }
          : { platform: "web", shell: "browser", targetDisplay: "responsive" };
      }
      try {
        return JSON.parse(proxy.getRuntimeInfo());
      } catch {
        return { platform: "OpenHarmony", shell: "ArkWeb", targetDisplay: "1920x1080" };
      }
    },
    saveCase(payload) {
      const proxy = bridge();
      if (!proxy?.saveCase) return { ok: false, reason: "OpenHarmony bridge is unavailable." };
      try {
        return JSON.parse(proxy.saveCase(JSON.stringify(payload)));
      } catch (error) {
        return { ok: false, reason: String(error) };
      }
    },
    loadCase() {
      const proxy = bridge();
      if (!proxy?.loadCase) return { ok: false, reason: "OpenHarmony bridge is unavailable." };
      try {
        return JSON.parse(proxy.loadCase());
      } catch (error) {
        return { ok: false, reason: String(error) };
      }
    }
  };
})();
