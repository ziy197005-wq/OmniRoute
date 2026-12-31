import { expect, test } from "@playwright/test";

test("逐连接定时检查、重新载入、手动复测与停用", async ({
  page,
  request,
  baseURL,
}, info) => {
  const headers = { "X-OmniRoute": "1" };
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  async function post(path: string, data: unknown) {
    const response = await request.post("/api/" + path, { headers, data });
    expect(response.ok()).toBeTruthy();
    return response.json();
  }
  const state = async () =>
    (await request.get("/api/state", { headers })).json();
  const ids: string[] = [];
  for (const name of ["检查甲", "检查乙"]) {
    const connection = {
      provider: "custom",
      model: "demo",
      name,
      url: new URL("/mock/v1", baseURL).href,
    };
    const { ticket } = await post("test", connection);
    ids.push((await post("agents", { connection, ticket })).id);
  }
  const before = await state();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  async function open() {
    await page.goto("/");
    await button("路由控制").click();
    await button("模型与 Agent").click();
  }
  const select = page.getByLabel("定时查列表 检查甲");
  const row = page.locator(".agentRow").filter({ hasText: "检查甲" });
  await open();
  await expect(select).toHaveValue("0");
  await page.getByText("检查时间、费用与恢复方式").click();
  await expect(page.getByText(/最长等待 12 秒/)).toBeVisible();
  await select.selectOption("5");
  await expect(select).toHaveValue("5");
  await expect(page.getByLabel("定时查列表 检查乙")).toHaveValue("0");
  await expect(row.getByText(/上次测试通过/)).toBeVisible();
  await expect(row.getByText(/列表包含此模型 ID/)).toBeVisible({
    timeout: 10000,
  });
  expect((await state()).logs).toEqual(before.logs);
  await page.screenshot({ path: info.outputPath("desktop.png") });
  await open();
  await expect(select).toHaveValue("5");
  await select.selectOption("30");
  await expect(select).toHaveValue("30");
  const manual = row.getByRole("button", { name: "复测" });
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("不受预算拦截");
    await dialog.accept();
  });
  await manual.click();
  await expect(page.getByRole("status")).toContainText("测试通过");
  const after = await state();
  expect(after.logs).toHaveLength(before.logs.length + 1);
  expect(after.logs[0]).toMatchObject({ agent: ids[0], role: "测试" });
  expect(after.healthChecks[ids[0]].minutes).toBe(30);
  await button("切换主题").click();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(select).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    360,
  );
  await page.screenshot({ path: info.outputPath("mobile.png") });
  await select.selectOption("0");
  await expect(select).toHaveValue("0");
  expect((await state()).healthChecks[ids[0]]).toBeUndefined();
  for (const id of ids) {
    expect(
      (await request.delete("/api/agents/" + id, { headers })).ok(),
    ).toBeTruthy();
  }
  expect(errors).toEqual([]);
});

test("过期列表失败与 CLI 仅手动提示", async ({ page }) => {
  const agent = {
    provider: "custom",
    name: "模拟连接",
    model: "demo",
    id: "sample",
    kind: "chat",
    protocol: "openai",
    revision: "r",
    health: { ok: true, elapsed: 1, at: 1000 },
  };
  const checks = {
    sample: {
      minutes: 5,
      nextAt: 1300,
      last: {
        status: "failed",
        errorCode: "not_listed",
        at: 1000,
        expiresAt: 1300,
      },
      revision: "r",
      fresh: false,
    },
  };
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.agents = [
      agent,
      { ...agent, id: "cli", name: "本地", kind: "codex", protocol: "cli" },
    ];
    state.healthChecks = checks;
    state.settings.pool = [];
    await route.fulfill({ json: state });
  });
  await page.route("**/api/health-checks", (route) =>
    route.fulfill({ json: checks }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "模型与 Agent" }).click();
  await expect(page.getByText(/已过期 · 列表未包含此模型 ID/)).toBeVisible();
  await expect(page.getByText(/仅支持手动复测/)).toBeVisible();
  await expect(page.getByLabel("定时查列表 本地")).toHaveCount(0);
  await expect(page.getByText(/上次测试通过/)).toHaveCount(2);
});
