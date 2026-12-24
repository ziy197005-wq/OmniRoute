import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page, request }, info) => {
  const headers = { "X-OmniRoute": "1" };
  const queue = await (await request.get("/api/queue", { headers })).json();
  expect(
    (
      await request.put("/api/queue", {
        headers,
        data: { version: queue.version, items: [] },
      })
    ).ok(),
  ).toBeTruthy();
  async function post(path: string, data: unknown) {
    const r = await request.post("/api/" + path, { headers, data });
    expect(r.ok()).toBeTruthy();
    return r.json();
  }
  const connection = {
    name: "流程 " + info.title,
    model: "fixture-queue",
    provider: "自定义",
    url: "http://127.0.0.1:18767/mock/v1",
  };
  const { ticket } = await post("test", connection);
  const { id } = await post("agents", { ticket, connection });
  await post("settings", {
    pool: [id],
    router: id,
    smart: false,
    checkRule: false,
  });
  await page.goto("/");
});

test("模板与任务队列", async ({ page }) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("输入任务");
  await input.fill("收集反馈");
  await button("任务模板").click();
  await page.getByLabel("模板名称").fill("日报");
  await button("保存模板").click();
  await button("编辑模板 日报").click();
  await page.getByLabel("编辑模板内容").fill("汇总本周反馈");
  await button("保存修改").click();
  await page.screenshot({ path: "test-results/templates.png" });
  await button("关闭").click();
  await page.reload();
  await button("任务模板").click();
  await page.getByText("日报 · 跟随路由").click();
  await expect(input).toHaveValue("汇总本周反馈");
  await button("加入队列").click();
  await button("返回对话").click();
  await input.fill("独立准备周报");
  await button("加入队列").click();
  await button("上移任务 2").click();
  await expect(page.locator(".dependency").first()).toContainText(
    "独立准备周报",
  );
  await button("返回对话").click();
  await input.fill("列出跟进事项");
  await button("加入队列").click();
  await page.getByText("设置前置任务").last().click();
  await page.getByLabel("任务 3 等待 1").click();
  await expect(page.getByLabel("任务 3 等待 1")).toBeChecked();
  await expect(page.getByRole("img", { name: /任务依赖图/ })).toBeVisible();
  await page.getByLabel("任务 3 等待 2").click();
  await expect(page.getByLabel("任务 3 等待 2")).toBeChecked();
  await expect(page.getByText("等待 #1、#2 → #3")).toBeVisible();
  await page.getByLabel("工作流名称").fill("周报流程");
  await button("保存工作流").click();
  await expect(button("载入工作流 周报流程")).toBeVisible();
  await page.screenshot({ path: "test-results/queue.png" });
  await button("返回对话").click();
  await page.reload();
  await expect(button("队列 · 3")).toBeVisible();
  await button("开始队列").click();
  await button("暂停队列").click();
  await expect(page.locator(".answer")).toHaveText("执行完成独立准备周报");
  await expect(button("开始队列")).toBeEnabled();
  await expect(button("队列 · 2")).toBeVisible();
  await button("开始队列").click();
  await expect(page.locator(".answer")).toHaveText("执行完成列出跟进事项", {
    timeout: 10000,
  });
  await expect(button("列出跟进事项")).toBeVisible();
  await expect(button("独立准备周报")).toBeVisible();
  await expect(button("汇总本周反馈")).toBeVisible();
  await expect(button("队列")).toBeVisible();
  await button("任务模板").click();
  page.once("dialog", (d) => d.accept());
  await button("删除模板 日报").click();
  await expect(button("编辑模板 日报")).toHaveCount(0);
  await button("关闭").click();
  await button("队列").click();
  await button("载入工作流 周报流程").click();
  await expect(page.getByText("等待 #1、#2 → #3")).toBeVisible();
  await expect(button("上移任务 3")).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await button("删除工作流 周报流程").click();
  await expect(button("载入工作流 周报流程")).toHaveCount(0);
  await expect(button("开始队列").last()).toBeEnabled();
});

test("空响应暂停后续派发", async ({ page }) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  for (const text of ["模拟空响应", "等待人工恢复"]) {
    await page.getByLabel("输入任务").fill(text);
    await button("加入队列").click();
    await button("返回对话").click();
  }
  await button("开始队列").click();
  await expect(page.locator(".answer")).toHaveText("模型未返回内容");
  await expect(button("队列 · 1")).toBeVisible();
  await expect(button("开始队列")).toBeEnabled();
  await expect(button("等待人工恢复")).toHaveCount(0);
  await button("开始队列").click();
  await expect(page.locator(".answer")).toHaveText("执行完成等待人工恢复");
  await expect(button("等待人工恢复")).toBeVisible();
});

test("正文检索与多文件预览", async ({ page }) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  await page.addInitScript(() => {
    Object.defineProperty(window, "showDirectoryPicker", {
      value: async () => {
        const root = await (
            await navigator.storage.getDirectory()
          ).getDirectoryHandle("Sample", { create: true }),
          src = await root.getDirectoryHandle("src", { create: true });
        for (const [dir, path, text] of [
          [src, "a.py", "a = 1\r\n"],
          [root, "b.py", "b = 1\n"],
          [root, ".password.py", "not shared"],
        ] as const) {
          const writer = await (
            await dir.getFileHandle(path, { create: true })
          ).createWritable();
          await writer.write(text);
          await writer.close();
        }
        return root;
      },
    });
  });
  await page.reload();
  const values = () =>
    page.evaluate(async () => {
      const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle("Sample", { create: true }),
        src = await root.getDirectoryHandle("src");
      return [
        await (await (await src.getFileHandle("a.py")).getFile()).text(),
        await (await (await root.getFileHandle("b.py")).getFile()).text(),
      ];
    });
  await button("项目").click();
  await button("添加项目目录").click();
  await page.getByPlaceholder("搜索文件或路径").fill("= 1");
  await button("搜索正文").click();
  await expect(page.getByText(/命中 2 个/)).toBeVisible();
  await expect(page.getByText(".password.py")).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: /a\.py/ }).check();
  await dialog
    .getByRole("checkbox", { name: /b\.py/, exact: false })
    .first()
    .check();
  await page.getByLabel("允许修改 src/a.py").check();
  await page.getByLabel("允许修改 b.py").check();
  await page.screenshot({ path: "test-results/search.png" });
  await button("使用所选文件").click();
  await expect(dialog).toHaveCount(0);
  await page.getByLabel("输入任务").fill("将两处数值都改成 2");
  await button("发送").click();
  await dialog.getByRole("checkbox", { name: "src/a.py" }).check();
  await dialog.getByRole("checkbox", { name: "b.py" }).check();
  await dialog.getByRole("radio").first().check();
  await expect(button("确认并执行")).toBeDisabled();
  await dialog.getByRole("radio").last().check();
  await button("确认并执行").click();
  await button("预览修改").click();
  await expect(dialog.locator(".added")).toHaveCount(2);
  await page.screenshot({ path: "test-results/batch.png" });
  await dialog.getByRole("checkbox", { name: "b.py" }).uncheck();
  await button("确认写入").click();
  await expect(button("撤销写入")).toBeVisible();
  expect(await values()).toEqual(["a = 2\r\n", "b = 1\n"]);
  await button("撤销写入").click();
  await button("预览修改").click();
  await button("确认写入").click();
  await expect(button("撤销写入")).toBeVisible();
  expect(await values()).toEqual(["a = 2\r\n", "b = 2\n"]);
  await button("撤销写入").click();
  await button("预览修改").click();
  await expect(button("确认写入")).toBeVisible();
  await page.evaluate(async () => {
    const file = await (
      await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("Sample")
    ).getFileHandle("b.py");
    const stream = await file.createWritable();
    await stream.write("external");
    await stream.close();
  });
  await button("确认写入").click();
  await expect(dialog.getByText(/未覆盖磁盘内容/)).toBeVisible();
  expect(await values()).toEqual(["a = 1\r\n", "external"]);
});
