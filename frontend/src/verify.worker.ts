// No browser APIs, module loader, filesystem, network or host bindings are
// installed in this interpreter. Each approved run owns a disposable worker.
import variant from "@jitl/quickjs-wasmfile-release-sync";
import wasmLocation from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
} from "quickjs-emscripten-core";

self.onmessage = async ({
  data,
}: {
  data: { source: string; assertion: string };
}) => {
  try {
    const module = await newQuickJSWASMModuleFromVariant(
      newVariant(variant, { wasmLocation }),
    );
    const vm = module.newContext();
    vm.runtime.setMemoryLimit(16 * 1024 * 1024);
    vm.runtime.setMaxStackSize(384 * 1024);
    const end = performance.now() + 1000;
    vm.runtime.setInterruptHandler(() => performance.now() > end);
    try {
      for (const [code, file] of [
        [data.source, "candidate.js"],
        ["(\n" + data.assertion + "\n) === true", "test.js"],
      ]) {
        const result = vm.evalCode(code, file, {
          type: "global",
          strict: true,
        });
        if (result.error) {
          result.error.dispose();
          self.postMessage(
            performance.now() > end
              ? "测试超时，已终止"
              : file === "candidate.js"
                ? "执行失败，请确认代码是独立的普通 JS 脚本"
                : "测试表达式执行失败",
          );
          return;
        }
        const passed = file === "candidate.js" || vm.eq(result.value, vm.true);
        result.value.dispose();
        if (!passed) {
          self.postMessage("测试未通过，表达式需返回 true");
          return;
        }
      }
      self.postMessage("");
    } finally {
      vm.dispose();
    }
  } catch {
    self.postMessage("沙箱不可用，未通过验证");
  }
};
