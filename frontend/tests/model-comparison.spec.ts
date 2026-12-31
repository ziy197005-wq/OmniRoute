import { expect, test, type Page } from "@playwright/test";

async function openComparison(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "路由控制", exact: true }).click();
  await page.getByRole("button", { name: "调用与费用" }).click();
  const panel = page.getByRole("region", { name: "模型对比" });
  await expect(panel).toBeVisible();
  return panel;
}

test("真实账本区分列表检查、手动复测、已知与未知执行费用", async ({
  page,
  request,
  baseURL,
}, info) => {
  const headers = { "X-OmniRoute": "1" };
  async function post(path: string, data: unknown) {
    const response = await request.post("/api/" + path, { headers, data });
    expect(response.ok()).toBeTruthy();
    return response.json();
  }
  const state = async () =>
    (await request.get("/api/state", { headers })).json();
  const previous = await state();
  const ids: string[] = [];
  const chats: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  try {
    for (const name of ["对比甲", "对比乙"]) {
      const connection = {
        name,
        provider: "custom",
        model: "demo",
        url: new URL("/mock/v1", baseURL).href,
        ...(name === "对比甲" && { priceIn: 10, priceOut: 20 }),
      };
      const { ticket } = await post("test", connection);
      ids.push((await post("agents", { connection, ticket })).id);
    }
    await post("settings", { smart: false, pool: ids });
    for (const agent of ids) {
      const plan = await post("plan", { text: "模拟用量", agent });
      chats.push(plan.chat);
      const run = await request.post("/api/run", {
        headers,
        data: { id: plan.id, agents: [agent] },
      });
      expect(run.ok()).toBeTruthy();
    }
    const before = await state();
    const revision = before.logs.find(
      (row: { agent: string }) => row.agent === ids[0],
    ).revision;
    expect(revision).toBeTruthy();
    await post("agents/" + ids[0] + "/health-check", {
      enabled: true,
      revision,
    });
    await expect
      .poll(async () => (await state()).healthChecks[ids[0]].last?.status)
      .toBe("listed");
    const checked = await state();
    expect(checked.comparison).toEqual(before.comparison);
    expect(checked.logs).toEqual(before.logs);
    expect(checked.budget).toEqual(before.budget);
    expect(checked.profiles).toEqual(before.profiles);
    expect((await post("agents/" + ids[0] + "/check", {})).ok).toBe(true);
    const after = await state();
    expect(after.logs[0]).toMatchObject({
      role: "测试",
      agent: ids[0],
      revision,
    });
    expect(after.profiles).toEqual(before.profiles);
    const panel = await openComparison(page);
    const a = panel.locator("tbody tr").filter({ hasText: "对比甲" });
    const b = panel.locator("tbody tr").filter({ hasText: "对比乙" });
    await expect(a).toContainText("修订 " + revision.slice(0, 8));
    await expect(a).toContainText("1 / 1");
    await expect(a.locator('[data-label="已知估算费用"]')).toContainText(
      "$0.00007",
    );
    await expect(a.locator('[data-label="参考单价"]')).toHaveText("$0.03");
    await expect(b).toContainText("1 次未知");
    await expect(b).toContainText("无可比单价");
    await expect(b).not.toContainText("$0");
    await expect(page.locator(".profiles")).toContainText("对比甲");
    await expect(page.getByLabel("按模型筛选")).toBeVisible();
    await panel.getByLabel("用途").selectOption("测试");
    await expect(a).toContainText("1 / 1");
    await expect(a).toContainText("1 次未知");
    await expect(b).toContainText("暂无样本");
    await panel.getByLabel("用途").selectOption("执行");
    await panel.getByRole("button", { name: "清空" }).click();
    await expect(panel.getByRole("table")).toHaveCount(0);
    await panel.getByLabel("对比甲").check();
    await expect(b).toHaveCount(0);
    await panel.getByLabel("对比乙").press("Space");
    await expect(panel.locator("tbody tr")).toHaveCount(2);
    await panel.screenshot({ path: info.outputPath("comparison.png") });
    const filtered = await state();
    for (const key of ["settings", "comparison", "budget", "profiles", "logs"])
      expect(filtered[key]).toEqual(after[key]);
    const connection = {
      name: "对比甲",
      model: "demo-v2",
      provider: "custom",
      url: new URL("/mock/v1", baseURL).href,
    };
    const { ticket } = await post("test", connection);
    await post("agents", { connection, ticket, replace: ids[0] });
    const changed = await state();
    const next = changed.comparison.agents.find(
      (agent: { id: string }) => agent.id === ids[0],
    );
    expect(next.revision).not.toBe(revision);
    await openComparison(page);
    await expect(a.getByTitle(next.revision)).toBeVisible();
    await expect(a).toContainText("暂无样本");
    await expect(b).toContainText("1 / 1");
    expect(errors).toEqual([]);
  } finally {
    await post("settings", previous.settings);
    for (const id of chats)
      await request.delete("/api/chats/" + id, { headers });
    for (const id of ids)
      await request.delete("/api/agents/" + id, { headers });
  }
});

test("同窗口切换、失败和取消分母、窄屏长名称及零费用", async ({
  page,
}, info) => {
  const name = "样本" + "a".repeat(62);
  await page.route("**/api/state", async (route) => {
    const state = await (await route.fetch()).json();
    const { empty } = state.comparison;
    const success = {
      ...empty,
      samples: 1,
      successes: 1,
      attempts: 1,
      successRate: 1,
      timed: 1,
      seconds: 0.5,
      cost: 0,
    };
    state.comparison = {
      empty,
      agents: [
        { id: "a", name, model: "x".repeat(140), revision: null, price: 0 },
        { id: "b", name: "已取消", model: "demo", revision: "v2", price: null },
      ],
      windows: [100, 300, 1000].map((limit) => ({
        limit,
        scanned: Math.min(limit, 101),
        byRole: {
          执行: {
            a:
              limit === 100
                ? success
                : {
                    ...success,
                    samples: 2,
                    failures: 1,
                    attempts: 2,
                    successRate: 0.5,
                    missingCost: 1,
                  },
            b: { ...empty, samples: 1, cancelled: 1, missingCost: 1 },
          },
          路由: {},
        },
      })),
    };
    await route.fulfill({ json: state });
  });
  const panel = await openComparison(page);
  const rows = panel.locator("tbody tr");
  await expect(rows.first()).toContainText("无修订号");
  await expect(rows.first()).toContainText("失败 1 · 取消 0");
  await expect(rows.first()).toContainText("50%");
  await expect(rows.first()).toContainText("1 / 2");
  await expect(rows.last()).toContainText("未取消 0 次");
  await expect(rows.last()).toContainText("失败 0 · 取消 1");
  await expect(rows.last()).not.toContainText("0%");
  await panel.getByLabel("统计窗口").selectOption("100");
  await expect(panel.getByRole("status")).toContainText("共 100 条日志");
  await expect(rows.first()).toContainText("100%");
  await expect(rows.first()).toContainText("0.5 秒");
  await expect(
    rows.first().locator('[data-label="已知估算费用"]'),
  ).toContainText("$0");
  await panel.getByLabel("统计窗口").selectOption("300");
  await expect(rows.first()).toContainText("50%");
  await panel.getByLabel("用途").selectOption("路由");
  await expect(panel.getByText("暂无样本")).toHaveCount(2);
  await panel.getByLabel("用途").selectOption("执行");
  await page.getByRole("button", { name: "切换主题" }).click();
  for (const width of [360, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(panel).toBeVisible();
    expect(
      await panel.evaluate((el) =>
        [
          el,
          ...el.querySelectorAll(
            "table, tbody tr, td, th[scope=row], .mcChoices",
          ),
        ].every((item) => item.scrollWidth <= item.clientWidth + 1),
      ),
    ).toBeTruthy();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    const samples = rows.first().locator('[data-label="样本数"]');
    expect(
      await samples.evaluate((el) => getComputedStyle(el, "::before").content),
    ).toContain("样本数");
    const price = rows.last().getByText("无可比单价");
    await price.scrollIntoViewIfNeeded();
    await expect(price).toBeInViewport();
  }
  await panel.getByLabel(name).uncheck();
  await expect(rows).toHaveCount(1);
  await panel.getByRole("button", { name: "全选" }).click();
  await expect(rows).toHaveCount(2);
  await rows.last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("comparison-mobile.png") });
});
