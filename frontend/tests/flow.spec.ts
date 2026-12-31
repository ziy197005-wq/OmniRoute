import { test, expect } from "@playwright/test";
test("连接、路由、会话、并行任务和名单编辑", async ({ page }) => {
  const errors: string[] = [];
  await page.route("**/api/local", (r) =>
    r.fulfill({
      json: {
        online: true,
        models: [{ model: "qwen3.5:2b", kind: "vision", size: 2683396812 }],
      },
    }),
  );
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto("/");
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await expect(page.getByRole("heading", { name: "路由控制" })).toBeVisible();
  await expect(button("接入本机模型")).toBeVisible();
  await page.screenshot({ path: "test-results/route.png" });
  await button("接入本机模型").click();
  await expect(page.getByLabel("模型 ID")).toHaveValue("qwen3.5:2b");
  await expect(page.getByLabel("模型能力")).toHaveValue("vision");
  const protocol = page.getByLabel("传输协议");
  await expect(protocol).toHaveValue("ollama");
  await expect(protocol.locator("option")).toHaveText([
    "OpenAI 兼容",
    "Ollama 本机原生",
  ]);
  const mockTest = async (route: import("@playwright/test").Route) => {
    expect(route.request().postDataJSON().protocol).toBe("ollama");
    await route.fulfill({ json: { ticket: "fixture", elapsed: 0.01 } });
  };
  await page.route("**/api/test", mockTest);
  await page.route(
    "**/api/models",
    (route) => route.fulfill({ json: { models: ["demo"] } }),
    { times: 1 },
  );
  await button("获取可用模型").click();
  await expect(page.getByRole("combobox", { name: "可用模型" })).toBeVisible();
  await button("测试连接").click();
  await expect(button("保存 Agent")).toBeEnabled();
  await protocol.selectOption("openai");
  await expect(page.getByRole("combobox", { name: "可用模型" })).toHaveCount(0);
  await expect(button("保存 Agent")).toBeDisabled();
  await protocol.selectOption("ollama");
  await expect(button("保存 Agent")).toBeDisabled();
  await page.unroute("**/api/test", mockTest);
  for (const [name, native] of [
    ["Claude", "anthropic"],
    ["Gemini", "gemini"],
  ]) {
    await page
      .getByRole("combobox", { name: "服务商", exact: true })
      .selectOption(name);
    await expect(protocol).toHaveValue("openai");
    await expect(protocol.locator("option")).toHaveCount(2);
    await expect(protocol.locator('option[value="openai"]')).toHaveText(
      "OpenAI 兼容",
    );
    await expect(protocol.locator(`option[value="${native}"]`)).toHaveCount(1);
  }
  await page
    .getByRole("combobox", { name: "服务商", exact: true })
    .selectOption("Claude Code");
  await expect(protocol).toHaveValue("cli");
  await expect(button("获取可用模型")).toHaveCount(0);
  await button("关闭").click();
  await button("切换主题").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(button("编辑")).toBeVisible();
  await page.screenshot({ path: "test-results/small.png", fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await button("切换主题").click();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.reload();
  await button("编辑").click();
  await button("接入新 Agent").click();
  await page.getByLabel("显示名称").fill("测试模型");
  await page.getByLabel("服务地址").fill("http://127.0.0.1:18767/mock/v1");
  await button("获取可用模型").click();
  await page.getByRole("combobox", { name: "可用模型" }).selectOption("demo");
  await expect(page.getByLabel("模型 ID")).toHaveValue("demo");
  await expect(button("保存 Agent")).toBeDisabled();
  await button("测试连接").click();
  await expect(button("保存 Agent")).toBeEnabled();
  await page.getByLabel("模型 ID").fill("changed");
  await expect(button("保存 Agent")).toBeDisabled();
  await button("测试连接").click();
  await button("保存 Agent").click();
  await button("保存配置").click();
  await expect(page.getByText("路由配置已保存")).toBeVisible();
  await button("模型与 Agent").click();
  page.once("dialog", (d) => d.accept());
  await button("复测").click();
  await expect(page.getByRole("status")).toContainText("测试通过");
  await button("编辑连接 测试模型").click();
  await expect(protocol).toHaveValue("openai");
  await page.getByLabel("显示名称").fill("测试模型 B");
  await expect(button("保存修改")).toBeDisabled();
  await button("测试连接").click();
  await button("保存修改").click();
  await expect(page.getByText("测试模型 B", { exact: true })).toBeVisible();
  await button("多任务设置").click();
  await expect(page.getByRole("progressbar", { name: "CPU" })).toBeVisible();
  await button("路由策略").click();
  await expect(
    page.getByLabel("路由模型").locator("option:checked"),
  ).toHaveText("测试模型 B");
  await button("对话").click();
  const send = async (text: string) => {
    await page.getByLabel("输入任务").fill(text);
    await button("发送").click();
  };
  // Hold the post-run state refresh while inspecting the saved answer.
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/api/state",
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await send("介绍一下路由");
    await expect(button("有帮助")).toBeVisible();
    await expect(page.locator(".answer")).toHaveCount(1);
  } finally {
    release();
  }
  await expect(page.getByText(/执行完成介绍一下路由/)).toBeVisible();
  await expect(button("发送")).toBeVisible();
  await button("多任务").click();
  await send("整理两组任务");
  await expect(page.getByRole("dialog")).toBeVisible();
  if (await button("继续并行").isVisible()) await button("继续并行").click();
  else await button("确认并执行").click();
  await expect(
    page.getByRole("article").last().locator(".answer").last(),
  ).toHaveText(/执行完成[\s\S]*介绍一下路由\s*独立任务：测试任务2\s*子任务2$/);
  await expect(button("发送")).toBeVisible();
  await button("路由控制").click();
  await page.getByText("本地规则路由", { exact: true }).click();
  await button("保存配置").click();
  await expect(page.getByText("路由配置已保存")).toBeVisible();
  await button("对话").click();
  await send("写文案");
  await expect(page.getByRole("dialog")).toBeVisible();
  await button("确认并执行").click();
  await expect(
    page
      .getByRole("article")
      .filter({ has: page.getByText("写文案", { exact: true }) })
      .locator(".answer"),
  ).toHaveText(/执行完成[\s\S]*写文案$/);
  await expect(button("发送")).toBeVisible();
  await button("路由控制").click();
  await button("编辑").click();
  await page.getByRole("dialog").getByText("测试模型").click();
  await button("应用名单").click();
  await expect(page.getByText(/尚未选择执行模型/)).toBeVisible();
  expect(errors).toEqual([]);
});
