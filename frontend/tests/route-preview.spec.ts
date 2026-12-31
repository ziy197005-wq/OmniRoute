import { expect, test as base } from "@playwright/test";
import type { State } from "../src/core";

const headers = { "X-OmniRoute": "1" };
const previewPath = "/api/route-preview";
const test = base.extend<{ connections: { text: string; vision: string } }>({
  connections: async ({ page, request, baseURL }, use) => {
    const ids: string[] = [];
    const errors: string[] = [];
    const writes: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (req) => {
      if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
    });
    async function post(path: string, data: unknown) {
      const response = await request.post("/api/" + path, { headers, data });
      expect(response.ok()).toBeTruthy();
      return response.json();
    }
    async function state(): Promise<State> {
      return (await request.get("/api/state", { headers })).json();
    }
    async function snapshot() {
      const { settings, logs, budget, chats, agents, healthChecks } =
        await state();
      const queue = await (await request.get("/api/queue", { headers })).json();
      return { settings, logs, budget, chats, agents, healthChecks, queue };
    }
    try {
      // Setup only. Both test and discovery go to browser_server's loopback mock.
      for (const [name, kind, model] of [
        ["预演文本", "chat", "demo"],
        ["预演视觉", "vision", "fixture-preview"],
      ]) {
        const connection = {
          name,
          kind,
          model,
          provider: "custom",
          url: new URL("/mock/v1", baseURL).href,
        };
        const { ticket } = await post("test", connection);
        ids.push((await post("agents", { connection, ticket })).id);
      }
      const agents = (await state()).agents;
      for (const id of ids) {
        await post("agents/" + id + "/health-check", {
          revision: agents.find((a) => a.id === id)!.revision,
          enabled: true,
          minutes: 5,
        });
      }
      await expect
        .poll(async () => {
          const checks = (await state()).healthChecks;
          return ids.map((id) => checks[id]?.last?.status);
        })
        .toEqual(["listed", "failed"]);
      const before = await snapshot();
      await page.goto("/");
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      await button("路由控制").click();
      await button("编辑").click();
      const dialog = page.getByRole("dialog");
      const selected = dialog.locator('button[aria-pressed="true"]');
      while (await selected.count()) await selected.first().click();
      await button("预演文本").click();
      await button("预演视觉").click();
      await button("应用名单").click();
      await use({ text: ids[0], vision: ids[1] });
      expect(await snapshot()).toEqual(before);
      expect(writes.length).toBeGreaterThan(0);
      expect([...new Set(writes)]).toEqual([previewPath]);
      expect(errors).toEqual([]);
    } finally {
      for (const id of ids) {
        expect(
          (await request.delete("/api/agents/" + id, { headers })).ok(),
        ).toBeTruthy();
      }
    }
  },
});

test("草稿命中、推荐和备用顺序，重载后不保留修改", async ({
  page,
  connections,
}, info) => {
  await page.getByRole("button", { name: /本地规则路由/ }).click();
  await page.getByRole("button", { name: "添加规则" }).click();
  const rule = page.locator(".rule").last();
  await rule.getByPlaceholder("任务类型").fill("预演专用规则");
  await rule.getByLabel("预演专用规则关键词").fill("整理、核对");
  await rule
    .getByLabel("预演专用规则执行模型")
    .selectOption(connections.vision);
  await rule.getByLabel("备用模型").selectOption(connections.text);
  const form = page.getByRole("region", { name: "离线路由预演" });
  await form.getByLabel("样例任务").fill("请核对 Python 代码");
  const response = page.waitForResponse("**" + previewPath);
  await form.getByRole("button", { name: "预演路由" }).click();
  const actual = await response;
  expect(actual.status()).toBe(200);
  expect(actual.request().postDataJSON().draft.rules.at(-1).title).toBe(
    "预演专用规则",
  );
  expect((await actual.json()).stages).toHaveLength(1);
  await expect(form.locator("mark")).toHaveText("核对");
  await expect(form.getByText(/尝试顺序/)).toContainText("预演视觉 → 预演文本");
  await expect(form.getByText(/预演视觉.*列表检查失败/)).toBeVisible();
  await expect(form.getByText(/预演文本.*列表包含此模型 ID/)).toBeVisible();
  await form.screenshot({ path: info.outputPath("rules.png") });
  await rule.getByLabel("预演专用规则关键词").fill("校对");
  await expect(form.locator("mark")).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "路由控制", exact: true }).click();
  await page.getByRole("button", { name: /本地规则路由/ }).click();
  await expect(page.getByLabel("预演专用规则关键词")).toHaveCount(0);
  await expect(form.getByLabel("样例任务")).not.toHaveValue(
    "请核对 Python 代码",
  );
});

test("多图预演区分规划与执行，强制拆分保留资源选择", async ({
  page,
  connections,
}, info) => {
  await page.getByRole("button", { name: /LLM 智能路由/ }).click();
  await page
    .getByLabel("路由模型", { exact: true })
    .selectOption(connections.text);
  const form = page.getByRole("region", { name: "离线路由预演" });
  const run = form.getByRole("button", { name: "预演路由" });
  await form.getByLabel("文件类型").selectOption("picture");
  await form.getByLabel("图片数量").selectOption("3");
  await run.click();
  await expect(form.getByText(/规划模型可见的候选/)).toContainText(
    "预演文本、预演视觉",
  );
  await expect(form.getByText(/图片理解执行候选/)).toContainText("预演视觉");
  await expect(form.getByText(/图片理解执行候选/)).not.toContainText(
    "预演文本",
  );
  await expect(form.getByText(/模拟 3 张图片/)).toBeVisible();
  await expect(form.getByText(/每项图片接收上限/)).toContainText(
    "预演视觉 6 张",
  );
  const manual = form.getByLabel("单次指定");
  await manual.selectOption(connections.text);
  await run.click();
  await expect(form.getByText(/不能自动改派/)).toBeVisible();
  await form.locator("summary").click();
  await expect(form.getByText(/预演文本.*不支持图片理解/)).toBeVisible();
  await form.getByRole("checkbox", { name: "多任务" }).check();
  await expect(manual).toBeDisabled();
  await page.getByRole("button", { name: "切换主题" }).click();
  await page.setViewportSize({ width: 360, height: 800 });
  await run.click();
  await expect(form.getByText(/强制由 LLM.*推荐未知/)).toBeVisible();
  await expect(form.getByText(/继续并行或改用串行/)).toBeVisible();
  await expect(form.locator("ol")).toHaveCount(0);
  expect(
    await form.evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBeTruthy();
  await form.locator(".rp-checks").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("multi.png") });
});

test("修改草稿后忽略迟到的解释，到期自动隐藏列表记录", async ({
  page,
  connections,
}) => {
  await page.clock.install();
  await page.getByRole("button", { name: /本地规则路由/ }).click();
  const form = page.getByRole("region", { name: "离线路由预演" });
  const run = form.getByRole("button", { name: "预演路由" });
  const words = page.getByLabel("编程任务关键词");
  await words.fill("独立样例");
  await form.getByLabel("样例任务").fill("独立样例");
  let resume!: () => void;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(
    "**" + previewPath,
    async (route) => {
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const delayed = page.waitForResponse(
    (r) => r.url().endsWith(previewPath) && !r.request().postDataJSON().agent,
  );
  try {
    await run.click();
    await expect(form.getByRole("button", { name: "预演中…" })).toBeVisible();
    await words.fill("其他关键词");
    await form.getByLabel("单次指定").selectOption(connections.text);
    await run.click();
    await expect(form.getByText("指定执行")).toBeVisible();
  } finally {
    resume();
  }
  await (await delayed).finished();
  await expect(form.getByText("定时列表检查")).toBeVisible();
  await page.clock.fastForward(301000);
  await expect(form.getByText("定时列表检查")).toHaveCount(0);
  await expect(form.getByText("指定执行")).toBeVisible();
  await expect(form.locator("mark")).toHaveCount(0);
});
