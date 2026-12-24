import { test, expect } from "@playwright/test";
test("项目授权、改派、差异确认、写入与撤销", async ({ page, request }) => {
  const headers = { "X-OmniRoute": "1" };
  const post = async (path: string, data: unknown) => {
    const r = await request.post("/api/" + path, { headers, data });
    expect(r.ok()).toBeTruthy();
    return r.json();
  };
  const pool: string[] = [];
  for (const name of ["Local Fixture", "Code Fixture"]) {
    const connection = {
      provider: "自定义",
      name,
      url: "http://127.0.0.1:18767/mock/v1",
      model: "test",
    };
    const { ticket } = await post("test", connection);
    pool.push((await post("agents", { ticket, connection })).id);
  }
  await post("settings", {
    pool,
    smart: false,
    planner: pool[0],
    distribution: "balanced",
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "showDirectoryPicker", {
      value: async () => {
        const dir = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle("Sample", { create: true });
        for (const path of ["demo.py", ".env", "credentials.json"]) {
          const file = await dir.getFileHandle(path, { create: true });
          const writer = await file.createWritable();
          await writer.write("value = 1\n");
          await writer.close();
        }
        return dir;
      },
    });
  });
  await page.goto("/");
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  const content = () =>
    page.evaluate(async () => {
      const dir = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("Sample");
      return (await (await dir.getFileHandle("demo.py")).getFile()).text();
    });
  await btn("项目").click();
  await btn("添加项目目录").click();
  await page.getByRole("checkbox", { name: "demo.py" }).check();
  await expect(page.getByText("credentials.json")).toHaveCount(0);
  await page.getByLabel("允许提出修改的文件").selectOption("demo.py");
  await btn("使用所选文件").click();
  // The dialog stays modal while the browser reads and fingerprints the file.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(btn("Sample · 1 个文件 · 生成修改建议")).toBeVisible();
  await page.getByLabel("输入任务").fill("将 value 改为 2");
  await expect(btn("发送")).toBeEnabled();
  await btn("发送").click();
  const dialog = page.getByRole("dialog");
  await expect(btn("确认并执行")).toBeDisabled();
  const permit = dialog.getByRole("checkbox", { name: "demo.py" });
  await permit.check();
  await dialog.getByRole("radio").check();
  await dialog.getByRole("combobox").selectOption(pool[1]);
  await expect(permit).not.toBeChecked();
  await permit.check();
  await dialog.getByRole("radio").check();
  await page.screenshot({ path: "test-results/approve.png" });
  await btn("确认并执行").click();
  await btn("预览修改").click();
  await expect(page.locator(".changes .added")).toContainText("value = 2");
  expect(await content()).toBe("value = 1\n");
  await page.screenshot({ path: "test-results/preview.png" });
  await btn("确认写入").click();
  await expect(btn("撤销写入")).toBeVisible();
  expect(await content()).toBe("value = 2\n");
  await btn("撤销写入").click();
  await expect(btn("预览修改")).toBeVisible();
  expect(await content()).toBe("value = 1\n");
  await btn("预览修改").click();
  await expect(btn("确认写入")).toBeVisible();
  await page.evaluate(async () => {
    const dir = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Sample");
    const w = await (await dir.getFileHandle("demo.py")).createWritable();
    await w.write("external edit");
    await w.close();
  });
  await btn("确认写入").click();
  await expect(dialog.getByText("原文件已变化，未覆盖磁盘内容")).toBeVisible();
  expect(await content()).toBe("external edit");
  await btn("取消").click();
  await btn("路由控制").click();
  await btn("多任务设置").click();
  await page.getByLabel("子任务分配策略").selectOption("specialist");
  await page.getByLabel("编程任务优先模型").selectOption(pool[1]);
  await page.screenshot({ path: "test-results/specialist.png" });
  await btn("保存配置").click();
  await expect(page.getByText("路由配置已保存")).toBeVisible();
  await btn("本地工作空间").click();
  page.once("dialog", (d) => d.accept());
  await btn("移除项目 Sample").click();
  await expect(btn("移除项目 Sample")).toHaveCount(0);
  expect(await content()).toBe("external edit");
});
