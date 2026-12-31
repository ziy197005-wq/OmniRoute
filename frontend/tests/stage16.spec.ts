import { test, expect } from "@playwright/test";

const headers = { "X-OmniRoute": "1" };
const doc = (name: string, text: string) => ({
  name,
  mimeType: "text/plain",
  buffer: Buffer.from(text),
});

test("多附件分配与刷新后重试", async ({ page, request, baseURL }, testInfo) => {
  async function post(path: string, data: unknown) {
    const r = await request.post("/api/" + path, { data, headers });
    expect(r.ok()).toBeTruthy();
    return r.json();
  }
  const pool: string[] = [];
  for (const model of ["fixture-files", "fixture-ok"]) {
    const connection = {
      provider: "自定义",
      url: baseURL + "/mock/v1",
      name: model,
      model,
    };
    const { ticket } = await post("test", connection);
    pool.push((await post("agents", { connection, ticket })).id);
  }
  await post("settings", {
    pool,
    router: pool[0],
    smart: true,
    checkMulti: false,
    merge: true,
  });
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  const a = doc("合同.txt", "ALPHA");
  const b = doc("报表.txt", "BRAVO");
  const sends: any[] = [];
  const plans: any[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/run")) sends.push(r.postDataJSON());
    if (r.url().endsWith("/api/plan")) plans.push(r.postDataJSON());
  });
  await page.goto("/");
  await page.locator('.compose input[type="file"]').setInputFiles([a, b]);
  await btn("预览 合同.txt").click();
  await expect(page.getByRole("dialog")).toContainText("ALPHA");
  await btn("关闭").click();
  await btn("多任务").click();
  await page.getByLabel("输入任务").fill("核对两份材料");
  await btn("发送").click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: /确认并执行|改用串行/ });
  await expect(confirm).toBeDisabled();
  expect(JSON.stringify(plans)).not.toMatch(/ALPHA|BRAVO/);
  await expect(dialog.getByText(/尚未分配的附件/)).toBeVisible();
  await btn("本项全部勾选").first().click();
  await expect(page.getByLabel("任务 1 接收 报表.txt")).toBeChecked();
  await btn("清空本项授权").click();
  await page.getByLabel("任务 1 接收 合同.txt").check();
  await page.getByLabel("任务 2 接收 报表.txt").check();
  await expect(confirm).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("file-permission.png") });
  await confirm.click();
  await expect(btn("重试")).toBeVisible();
  await expect(page.locator(".answer").first()).toContainText("ALPHA");
  await expect(page.locator(".answer").first()).not.toContainText("BRAVO");
  expect(sends[0].delivery.grants).toEqual([[0], [1]]);
  expect(sends[0].delivery.merge).toBe(false);
  await btn("重试").click();
  await expect(dialog.getByText("内容一致", { exact: true })).toBeVisible();
  await btn("取消").click();
  await page.reload();
  await btn("核对两份材料").click();
  await btn("重试").click();
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByText("合同.txt", { exact: true })).toHaveCount(0);
  const upload = page.getByLabel("重选原附件");
  await upload.setInputFiles(doc("报表.txt", "changed"));
  await expect(dialog.getByText(/与原附件不符/)).toBeVisible();
  await expect(confirm).toBeDisabled();
  await upload.setInputFiles(b);
  await expect(dialog.getByText("内容一致", { exact: true })).toBeVisible();
  const permission = page.getByLabel("任务 2 接收 报表.txt");
  await permission.check();
  await dialog.getByRole("combobox").selectOption(pool[1]);
  await expect(permission).not.toBeChecked();
  await permission.check();
  await page.screenshot({ path: testInfo.outputPath("file-retry.png") });
  await confirm.click();
  await expect(page.locator(".answer").last()).toContainText("BRAVO");
  await expect(page.locator(".answer").first()).toContainText("ALPHA");
  await expect(btn("重试")).toHaveCount(0);
  expect(sends.length).toBe(2);
  expect(sends[1].delivery.contents).toEqual({ "1": "BRAVO" });
  expect(sends[1].delivery.grants).toEqual([[], [1]]);
});
test("拖放、粘贴、移除及移动端布局", async ({ page, request, baseURL }, testInfo) => {
  const connection = {
    provider: "自定义",
    url: baseURL + "/mock/v1",
    name: "视觉检查",
    model: "fixture-vision",
    kind: "vision",
  };
  const post = async (path: string, data: unknown) =>
    (await request.post("/api/" + path, { headers, data })).json();
  const { ticket } = await post("test", connection);
  const { id } = await post("agents", { connection, ticket });
  await post("settings", { pool: [id], smart: false, checkRule: false });
  await page.goto("/");
  await page.setViewportSize({ width: 390, height: 844 });
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("输入任务");
  await input.evaluate((el) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(
      new File(["short"], "数据.txt", { type: "text/plain" }),
    );
    el.dispatchEvent(
      new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }),
    );
  });
  await expect(btn("移除 数据.txt")).toBeVisible();
  await page
    .locator('.compose input[type="file"]')
    .setInputFiles(doc("数据.txt", "duplicate"));
  await expect(page.getByText(/已添加，请先移除/)).toBeVisible();
  await btn("移除 数据.txt").click();
  await input.evaluate((el) => {
    const clipboardData = new DataTransfer();
    const bytes = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      ),
      (x) => x.charCodeAt(0),
    );
    clipboardData.items.add(
      new File([bytes], "截图.png", { type: "image/png" }),
    );
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(btn("预览 截图.png")).toBeVisible();
  await input.fill("描述图片");
  await page.screenshot({ path: testInfo.outputPath("file-mobile.png") });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await btn("发送").click();
  await page.getByLabel("任务 1 接收 截图.png").check();
  await btn("确认并执行").click();
  await expect(page.locator(".answer")).toContainText("执行完成");
});
