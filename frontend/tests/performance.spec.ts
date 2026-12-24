import { test, expect } from "@playwright/test";

test("跨服务商分配、执行时间轴、评价和成本偏好", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const headers = { "X-OmniRoute": "1" };
  async function post(path: string, data: unknown) {
    const res = await request.post("/api/" + path, { headers, data });
    expect(res.ok()).toBeTruthy();
    return res.json();
  }
  const pool: string[] = [];
  for (const [provider, model, price] of [
    ["OpenAI", "fixture-east", 5],
    ["DeepSeek", "fixture-west", 1],
  ] as const) {
    const connection = {
      name: provider + " 测试",
      model,
      provider,
      priceIn: price,
      priceOut: price,
      url: "http://127.0.0.1:18767/mock/v1",
    };
    const { ticket } = await post("test", connection);
    pool.push((await post("agents", { connection, ticket })).id);
  }
  await post("settings", {
    pool,
    router: pool[0],
    distribution: "providers",
    checkSmart: true,
  });
  await page.goto("/");
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const send = async (text: string) => {
    await page.getByLabel("输入任务").fill(text);
    await button("发送").click();
    await expect(page.getByRole("dialog")).toBeVisible();
  };
  await button("多任务").click();
  await send("规划一次团队活动");
  const picks = page.getByLabel("选择执行者");
  await expect(picks.nth(0)).toHaveValue(pool[0]);
  await expect(picks.nth(1)).toHaveValue(pool[1]);
  if (await button("继续并行").isVisible()) await button("继续并行").click();
  else await button("确认并执行").click();
  const lanes = page.locator(".lane");
  await expect(lanes).toHaveCount(2);
  await expect(button("发送")).toBeVisible();
  await expect(page.locator(".track i")).toHaveCount(2);
  await lanes.last().click();
  await expect(page.locator(".result").last()).toBeFocused();
  const like = button("有帮助").last();
  await like.click();
  await expect(like).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "test-results/trace.png" });
  await button("路由控制").click();
  await page.getByLabel("单任务选模偏好").selectOption("cost");
  await expect(page.getByText("参考成本 65%")).toBeVisible();
  await button("多任务设置").click();
  await page.getByLabel("子任务分配策略").selectOption("quality");
  await expect(page.getByText("用户评价 65%")).toBeVisible();
  await page.screenshot({ path: "test-results/weights.png" });
  await button("保存配置").click();
  await expect(page.getByText("路由配置已保存")).toBeVisible();
  await button("调用与费用").click();
  await expect(page.getByLabel("DeepSeek 测试 好评率")).toHaveAttribute(
    "value",
    "1",
  );
  await page.screenshot({ path: "test-results/stats.png" });
  await button("对话").click();
  await send("分析开销");
  await expect(picks).toHaveValue(pool[1]);
  await expect(page.getByText(/成本优先 ·/)).toBeVisible();
  await button("取消").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await button("切换主题").click();
  await page.reload();
  await page.getByRole("button", { name: "展开侧栏" }).click();
  await button("规划一次团队活动").click();
  await expect(like).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".timeline")).toBeInViewport();
  expect(
    await page
      .locator(".timeline")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBeTruthy();
  await page.screenshot({ path: "test-results/trace-mobile.png" });
  await like.click();
  await expect(like).toHaveAttribute("aria-pressed", "false");
  expect(errors).toEqual([]);
});
