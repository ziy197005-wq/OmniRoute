import { expect, test, type Page } from "@playwright/test";

const native = "https://generativelanguage.googleapis.com/v1beta";
const compatible = native + "/openai";
const fixture = "fixture-only-03";

async function openGemini(page: Page) {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await page.route("**/api/local", (r) =>
    r.fulfill({ json: { online: false, models: [] } }),
  );
  await page.goto("/");
  await button("路由控制").click();
  await button("模型与 Agent").click();
  await button("Gemini").click();
  return {
    button,
    address: page.getByLabel("服务地址"),
    protocol: page.getByLabel("传输协议"),
    key: page.getByLabel("API Key"),
    model: page.getByLabel("模型 ID"),
    kind: page.getByLabel("模型能力"),
    list: page.getByRole("combobox", { name: "可用模型" }),
    save: button("保存 Agent"),
  };
}

test("Gemini 默认兼容，原生发现、重测、保存与编辑保持协议和地址一致", async ({
  page,
}) => {
  const saved: object[] = [];
  const tested: string[] = [];
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.agents.push(...saved);
    await route.fulfill({ response, json: state });
  });
  await page.route("**/api/models", async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      provider: "Gemini",
      protocol: "gemini",
      url: native,
      key: fixture,
    });
    await route.fulfill({ json: { models: ["gemini-demo"] } });
  });
  await page.route("**/api/test", async (route) => {
    const form = route.request().postDataJSON();
    expect(form).toMatchObject({
      provider: "Gemini",
      kind: "vision",
      key: fixture,
      model: "gemini-demo",
      url: form.protocol === "gemini" ? native : compatible,
    });
    tested.push(form.protocol);
    await route.fulfill({
      json: { elapsed: 0.1, ticket: "proof-" + tested.length },
    });
  });
  await page.route("**/api/agents", async (route) => {
    const { connection, ticket } = route.request().postDataJSON();
    expect(ticket).toBe("proof-3");
    expect(connection).toMatchObject({ protocol: "gemini", url: native });
    delete connection.key;
    saved.push({ ...connection, hasKey: true, id: "saved-03" });
    await route.fulfill({ json: { id: "saved-03" } });
  });
  const { button, protocol, address, model, kind, key, list, save } =
    await openGemini(page);
  await expect(protocol).toHaveValue("openai");
  await expect(address).toHaveValue(compatible);
  await kind.selectOption("image");
  await expect(protocol.locator('option[value="gemini"]')).toHaveCount(0);
  await kind.selectOption("vision");
  await key.fill(fixture);
  await protocol.selectOption("gemini");
  await expect(address).toHaveValue(native);
  await expect(kind.locator("option")).toHaveText([
    "文本对话",
    "文本与图片理解",
  ]);
  await page.getByLabel("显示名称").fill("原生测试三");
  await button("获取可用模型").click();
  await list.selectOption("gemini-demo");
  await expect(model).toHaveValue("gemini-demo");
  for (const next of ["openai", "gemini"]) {
    await button("测试连接").click();
    await expect(save).toBeEnabled();
    await protocol.selectOption(next);
    await expect(address).toHaveValue(next === "gemini" ? native : compatible);
    await expect(save).toBeDisabled();
    await expect(list).toHaveCount(0);
  }
  await button("测试连接").click();
  await save.click();
  await expect(page.getByText("已添加到调度名单，请保存配置")).toBeVisible();
  expect(tested).toEqual(["gemini", "openai", "gemini"]);
  await button("模型与 Agent").click();
  await button("编辑连接 原生测试三").click();
  await expect(protocol).toHaveValue("gemini");
  await expect(address).toHaveValue(native);
  await expect(key).toHaveValue("");
  await expect(button("保存修改")).toBeDisabled();
  await protocol.selectOption("openai");
  await expect(address).toHaveValue(compatible);
  await expect(button("测试连接")).toBeDisabled();
});

test("Gemini 手填代理地址保持不变，跨主机更改清空密钥，发现失败可手填", async ({
  page,
}) => {
  const proxy = "https://gateway.invalid/team/v1beta/";
  await page.route("**/api/models", async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      protocol: "gemini",
      url: proxy,
      key: "proxy-only",
    });
    await route.fulfill({ status: 400, json: { detail: "请手动填写模型 ID" } });
  });
  await page.route("**/api/test", async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      url: proxy,
      model: "models/models/gemini-demo",
      key: "proxy-only",
      protocol: "gemini",
    });
    await route.fulfill({ json: { ticket: "manual-proof", elapsed: 0.01 } });
  });
  const { button, protocol, address, key, model, save } =
    await openGemini(page);
  await key.fill(fixture);
  await address.fill(proxy);
  await expect(key).toHaveValue("");
  await key.fill("proxy-only");
  for (const next of ["gemini", "openai", "gemini"]) {
    await protocol.selectOption(next);
    await expect(address).toHaveValue(proxy);
  }
  await button("获取可用模型").click();
  await expect(
    page.getByText("请手动填写模型 ID", { exact: true }),
  ).toBeVisible();
  await model.fill("models/models/gemini-demo");
  await button("测试连接").click();
  await expect(save).toBeEnabled();
  await address.fill(native);
  await expect(key).toHaveValue("");
  await expect(save).toBeDisabled();
  await key.fill(fixture);
  await page
    .getByRole("combobox", { name: "服务商", exact: true })
    .selectOption("Claude");
  await expect(protocol).toHaveValue("openai");
  await expect(address).toHaveValue("https://api.anthropic.com/v1");
  await expect(key).toHaveValue("");
  await expect(protocol.locator('option[value="gemini"]')).toHaveCount(0);
});

test("旧协议目录不展示未注册的原生选项，Claude Code 仍走 CLI", async ({
  page,
}) => {
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    delete state.protocols.gemini;
    delete state.protocols.anthropic;
    state.agents = [];
    await route.fulfill({ response, json: state });
  });
  const { protocol, address, key } = await openGemini(page);
  await expect(protocol.locator("option")).toHaveText(["OpenAI 兼容"]);
  await expect(address).toHaveValue(compatible);
  const provider = page.getByRole("combobox", { name: "服务商", exact: true });
  await provider.selectOption("Claude");
  await expect(protocol.locator("option")).toHaveText(["OpenAI 兼容"]);
  await provider.selectOption("Claude Code");
  await expect(protocol).toHaveValue("cli");
  await expect(key).toHaveCount(0);
});
