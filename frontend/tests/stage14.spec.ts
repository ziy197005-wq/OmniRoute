import { test, expect } from "@playwright/test";
const headers = { "X-OmniRoute": "1" };
test.beforeEach(async ({ request }, info) => {
  const post = async (path: string, data: unknown) => {
    const r = await request.post("/api/" + path, { headers, data });
    expect(r.ok()).toBeTruthy();
    return r.json();
  };
  const connection = {
    name: "测试 " + info.title,
    provider: "自定义",
    model: "fixture-queue",
    url: "http://127.0.0.1:18767/mock/v1",
    tools: "check",
  };
  const { ticket } = await post("test", connection);
  const { id } = await post("agents", { connection, ticket });
  await post("settings", {
    pool: [id],
    router: id,
    smart: false,
    checkRule: false,
  });
});
test("路由备份和导入草稿", async ({ page, request }) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const settings = async () =>
    (await (await request.get("/api/state", { headers })).json()).settings
      .timeout;
  await page.goto("/");
  await button("路由控制").click();
  await button("高级设置").click();
  await button("立即备份").click();
  await expect(page.getByText("已备份保存的路由配置")).toBeVisible();
  const dl = page.waitForEvent("download");
  await button("导出配置").click();
  const file = await (await dl).createReadStream();
  let content = "";
  file.setEncoding("utf8");
  for await (const chunk of file) content += chunk;
  expect(content).not.toContain("127.0.0.1");
  const config = JSON.parse(content);
  expect(config.links[0].protocol).toBe("openai");
  delete config.links[0].protocol;
  config.settings.timeout = 88;
  await page.getByLabel("配置文件", { exact: true }).setInputFiles({
    name: "routes.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(config)),
  });
  await expect(page.getByText(/旧备份，请手动确认协议/)).toBeVisible();
  await expect(button("载入草稿")).toBeDisabled();
  await page
    .getByLabel("映射 " + config.links[0].name)
    .selectOption(config.links[0].id);
  await expect(button("载入草稿")).toBeEnabled();
  await page.screenshot({ path: "test-results/backup.png" });
  await button("载入草稿").click();
  await expect(page.getByText(/已载入草稿/)).toBeVisible();
  expect(await settings()).toBe(120);
  await button("保存配置").click();
  await expect.poll(settings).toBe(88);
  await page.getByText(/本机备份 ·/).click();
  await button("预览恢复").first().click();
  await button("载入草稿").click();
  await button("保存配置").click();
  await expect.poll(settings).toBe(120);
});
test("授权静态检查并阻止错误写入", async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "showDirectoryPicker", {
      value: async () => {
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle("Sample", { create: true });
        const w = await (
          await root.getFileHandle("demo.ts", { create: true })
        ).createWritable();
        await w.write("const a: number = 2;\n");
        await w.close();
        return root;
      },
    }),
  );
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await button("项目").click();
  await button("添加项目目录").click();
  await page.getByRole("checkbox", { name: "demo.ts" }).check();
  await page.getByLabel("允许提出修改的文件").selectOption("demo.ts");
  await button("使用所选文件").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveCount(0);
  await page.getByText(/本机代码分析/).click();
  await expect(
    page.getByText(/TypeScript · 1 行 · 语法检查通过/),
  ).toBeVisible();
  await page.getByLabel("输入任务").fill("生成错误语法");
  await button("发送").click();
  await dialog.getByRole("checkbox", { name: "demo.ts" }).check();
  await dialog.getByRole("radio").check();
  await page.getByLabel("本次工具授权").selectOption("check");
  await button("确认并执行").click();
  await expect(page.getByText(/已调用静态检查/)).toBeVisible();
  await button("预览修改").click();
  await expect(page.getByText(/已阻止写入此文件/)).toBeVisible();
  await expect(button("确认写入")).toBeDisabled();
  await page.screenshot({ path: "test-results/invalid.png" });
});
test("失败阻塞依赖并允许人工重新排入", async ({ page, request }) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const queue = async () =>
    await (await request.get("/api/queue", { headers })).json();
  expect(
    (
      await request.put("/api/queue", {
        headers,
        data: {
          version: (await queue()).version,
          items: [
            { id: "a", text: "模拟空响应" },
            { id: "b", text: "依赖成功后执行", after: ["a"] },
          ],
        },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto("/");
  await button("开始队列").click();
  await expect(page.locator(".answer")).toHaveText("模型未返回内容");
  await expect(button("队列 · 1")).toBeVisible();
  await page.reload();
  await button("队列 · 1").click();
  await expect(button("开始队列").last()).toBeDisabled();
  expect(
    (await queue()).items.map((j: { status: string }) => j.status),
  ).toEqual(["failed", "pending"]);
  page.once("dialog", (d) => d.accept());
  await button("重新排入").click();
  await expect(button("开始队列").last()).toBeEnabled();
  expect(
    (await queue()).items.map((j: { status: string }) => j.status),
  ).toEqual(["pending", "pending"]);
});
