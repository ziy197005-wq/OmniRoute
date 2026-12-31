import { expect, test } from "@playwright/test";

const url = "https://api.anthropic.com/v1";

test("Claude 保留兼容默认值，原生模型选择和协议切换要求重测", async ({
  page,
}) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const protocol = page.getByLabel("传输协议");
  const models = page.getByRole("combobox", { name: "可用模型" });
  const tested: string[] = [];
  const saved: object[] = [];
  // Read the real catalog. Keep this form's new connection in this page only.
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.agents.push(...saved);
    await route.fulfill({ response, json: state });
  });
  await page.route("**/api/models", async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      provider: "Claude",
      protocol: "anthropic",
      url,
    });
    await route.fulfill({ json: { models: ["claude-fixture"] } });
  });
  await page.route("**/api/test", async (route) => {
    const form = route.request().postDataJSON();
    expect(form).toMatchObject({
      provider: "Claude",
      url,
      kind: "vision",
      model: "claude-fixture",
      key: "fixture-02",
    });
    tested.push(form.protocol);
    await route.fulfill({
      json: { ticket: "proof-" + tested.length, elapsed: 0.1 },
    });
  });
  await page.route("**/api/agents", async (route) => {
    const { connection, ticket } = route.request().postDataJSON();
    expect(ticket).toBe("proof-3");
    expect(connection.protocol).toBe("anthropic");
    delete connection.key;
    saved.push({ ...connection, id: "agent-02", hasKey: true });
    await route.fulfill({ json: { id: "agent-02" } });
  });
  await page.goto("/");
  await button("路由控制").click();
  await button("模型与 Agent").click();
  await button("Claude").click();
  await expect(protocol).toHaveValue("openai");
  await expect(page.getByLabel("服务地址")).toHaveValue(url);
  await protocol.selectOption("anthropic");
  await expect(page.getByLabel("模型能力").locator("option")).toHaveCount(2);
  await page.getByLabel("模型能力").selectOption("vision");
  await page.getByLabel("显示名称").fill("原生演示");
  await page.getByLabel("API Key").fill("fixture-02");
  await button("获取可用模型").click();
  await models.selectOption("claude-fixture");
  await expect(page.getByLabel("模型 ID")).toHaveValue("claude-fixture");
  const save = button("保存 Agent");
  await expect(save).toBeDisabled();
  for (const next of ["openai", "anthropic"]) {
    await button("测试连接").click();
    await expect(save).toBeEnabled();
    await protocol.selectOption(next);
    await expect(models).toHaveCount(0);
    await expect(save).toBeDisabled();
  }
  await button("测试连接").click();
  await save.click();
  await expect(page.getByText("已添加到调度名单，请保存配置")).toBeVisible();
  expect(tested).toEqual(["anthropic", "openai", "anthropic"]);
  await button("模型与 Agent").click();
  await button("编辑连接 原生演示").click();
  await expect(protocol).toHaveValue("anthropic");
  await expect(page.getByLabel("API Key")).toHaveValue("");
  await expect(button("保存修改")).toBeDisabled();
});

test("Claude 列表不可用可手填，换主机清除密钥，Claude Code 仍用 CLI", async ({
  page,
}) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await page.route("**/api/models", (route) =>
    route.fulfill({ status: 400, json: { detail: "请手动填写模型 ID" } }),
  );
  await page.route("**/api/test", async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      model: "claude-manual",
      protocol: "anthropic",
      url,
    });
    await route.fulfill({ json: { ticket: "proof", elapsed: 0.1 } });
  });
  await page.goto("/");
  await button("路由控制").click();
  await button("模型与 Agent").click();
  await button("Claude").click();
  const protocol = page.getByLabel("传输协议");
  await protocol.selectOption("anthropic");
  await page.getByLabel("API Key").fill("fixture-02");
  await button("获取可用模型").click();
  await expect(
    page.getByText("请手动填写模型 ID", { exact: true }),
  ).toBeVisible();
  await page.getByLabel("模型 ID").fill("claude-manual");
  await button("测试连接").click();
  await expect(button("保存 Agent")).toBeEnabled();
  await page.getByLabel("服务地址").fill("https://example.invalid/v1");
  await expect(page.getByLabel("API Key")).toHaveValue("");
  await expect(protocol).toHaveValue("openai");
  await expect(protocol.locator('option[value="anthropic"]')).toHaveCount(0);
  await expect(button("保存 Agent")).toBeDisabled();
  await page
    .getByRole("combobox", { name: "服务商", exact: true })
    .selectOption("Claude Code");
  await expect(protocol).toHaveValue("cli");
  await expect(page.getByLabel("API Key")).toHaveCount(0);
  await expect(button("获取可用模型")).toHaveCount(0);
});
