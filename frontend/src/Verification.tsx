export type TestSpec = { kind: "contains" | "js"; assertion: string };
export type CheckFile = { path: string; after: string };

export async function verifyCandidate(file: CheckFile, spec: TestSpec) {
  if (!spec.assertion.trim()) throw Error("请填写测试条件");
  if (spec.kind === "contains") {
    if (!file.after.includes(spec.assertion)) throw Error("未找到预期文本");
    return;
  }
  if (!/\.js$/i.test(file.path)) throw Error("只能执行独立 JavaScript 脚本");
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL("./verify.worker.ts", import.meta.url), {
      type: "module",
    });
    function done(error: string) {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(Error(error));
      else resolve();
    }
    const timer = setTimeout(() => done("沙箱启动或执行超时，已终止"), 5000);
    worker.onerror = () => done("验证进程异常退出");
    worker.onmessage = (e) => done(e.data);
    worker.postMessage({ source: file.after, assertion: spec.assertion });
  });
}

export function Verification({
  file,
  spec,
  change,
  busy,
}: {
  file: CheckFile;
  spec?: TestSpec;
  change: (s?: TestSpec) => void;
  busy: boolean;
}) {
  const js = /\.js$/i.test(file.path);
  return (
    <div className="verifyOptions">
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={!!spec}
          onChange={(e) =>
            change(
              e.target.checked
                ? { kind: "contains", assertion: "" }
                : undefined,
            )
          }
        />
        写入前测试，写入后自动复测
      </label>
      {spec && (
        <>
          {js && (
            <select
              disabled={busy}
              value={spec.kind}
              aria-label={"测试方式 " + file.path}
              onChange={(e) =>
                change({
                  kind: e.target.value as TestSpec["kind"],
                  assertion: "",
                })
              }
            >
              <option value="contains">检查包含指定文本</option>
              <option value="js">QuickJS 沙箱执行脚本与断言</option>
            </select>
          )}
          {spec.kind === "js" && (
            <small>
              请先核对完整脚本。仅运行当前 .js
              文件和下方表达式，不支持模块、网络或文件访问。每次最多 1 秒，JS
              堆限制 16 MiB。
            </small>
          )}
          {spec.kind === "js" && (
            <details>
              <summary>查看待执行的完整脚本</summary>
              <pre className="changes">{file.after}</pre>
            </details>
          )}
          <textarea
            disabled={busy}
            maxLength={2000}
            aria-label={"测试条件 " + file.path}
            rows={2}
            value={spec.assertion}
            onChange={(e) => change({ ...spec, assertion: e.target.value })}
            placeholder={
              spec.kind === "js"
                ? "输入返回 true 的同步表达式，如 add(2, 3) === 5"
                : "填写应出现在文件中的文本"
            }
          />
        </>
      )}
    </div>
  );
}
