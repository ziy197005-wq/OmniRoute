import { test, expect } from "@playwright/test";
test.beforeEach(async ({ request }, info) => {
  const headers = { "X-OmniRoute": "1" };
  const post = async (path: string, data: unknown) => {
    const r = await request.post("/api/" + path, { headers, data });
    expect(r.ok()).toBeTruthy();
    return r.json();
  };
  const connection = {
    name: info.title,
    provider: "自定义",
    model: "fixture-queue",
    url: "http://127.0.0.1:18767/mock/v1",
  };
  const { ticket } = await post("test", connection);
  const { id } = await post("agents", { connection, ticket });
  await post("settings", {
    pool: [id],
    router: id,
    smart: false,
    checkRule: false,
  });
  const queue = await (await request.get("/api/queue", { headers })).json();
  expect(
    (
      await request.put("/api/queue", {
        headers,
        data: { version: queue.version, items: [] },
      })
    ).ok(),
  ).toBeTruthy();
});
test("沙箱批准、超时拦截和自动复测", async ({ page }) => {
  page.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 240));
  });
  await page.addInitScript(() =>
    Object.defineProperty(window, "showDirectoryPicker", {
      value: async () => {
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle("Sample", { create: true });
        const w = await (
          await root.getFileHandle("calc.js", { create: true })
        ).createWritable();
        await w.write("const x=1;\n");
        await w.close();
        return root;
      },
    }),
  );
  const content = () =>
    page.evaluate(async () => {
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("Sample");
      return (await (await root.getFileHandle("calc.js")).getFile()).text();
    });
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await btn("项目").click();
  await btn("添加项目目录").click();
  await page.getByRole("checkbox", { name: "calc.js" }).check();
  await page.getByLabel("允许提出修改的文件").selectOption("calc.js");
  await btn("使用所选文件").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveCount(0);
  await page.getByLabel("输入任务").fill("生成加法脚本");
  await btn("发送").click();
  await dialog.getByRole("checkbox", { name: "calc.js" }).check();
  await dialog.getByRole("radio").check();
  await btn("确认并执行").click();
  await btn("预览修改").click();
  await page.getByLabel("写入前测试，写入后自动复测").check();
  await page.getByLabel("测试方式 calc.js").selectOption("js");
  const condition = page.getByLabel("测试条件 calc.js");
  await condition.fill("add(1,2)===4");
  page.once("dialog", (d) => d.dismiss());
  await btn("确认写入").click();
  expect(await content()).toBe("const x=1;\n");
  page.on("dialog", (d) => d.accept());
  await btn("确认写入").click();
  await expect(dialog.getByText(/测试未通过/)).toBeVisible();
  await condition.fill("(()=>{while(true){}})()");
  await btn("确认写入").click();
  await expect(dialog.getByText(/测试超时/)).toBeVisible();
  expect(await content()).toBe("const x=1;\n");
  await condition.fill(
    'add(2,3)===5 && typeof fetch==="undefined" && typeof window==="undefined" && typeof process==="undefined"',
  );
  await page.screenshot({ path: "test-results/sandbox.png" });
  await btn("确认写入").click();
  await expect(page.getByText(/写入后复核通过，1 项测试通过/)).toBeVisible();
  expect(await content()).toContain("function add");
  await btn("撤销写入").click();
  await expect(btn("预览修改")).toBeVisible();
  expect(await content()).toBe("const x=1;\n");
});

test("绘制、编辑并载入工作流", async ({ page }) => {
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await btn("队列").click();
  await btn("绘制工作流").click();
  await page.getByLabel("工作流名称").fill("产品审阅");
  await page.getByLabel("节点任务").fill("整理用户访谈");
  await btn("添加节点").click();
  await page.getByLabel("节点任务").fill("整理功能列表");
  await btn("添加节点").click();
  await page.getByLabel("节点任务").fill("核对发布说明");
  await btn("连接前置任务").click();
  await btn("任务节点 1").click();
  await btn("任务节点 2").click();
  await btn("完成连线").click();
  await expect(btn("#2")).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "test-results/designer.png" });
  await btn("保存工作流").click();
  await btn("编辑工作流 产品审阅").click();
  await btn("任务节点 3").click();
  await expect(page.getByLabel("节点任务")).toHaveValue("核对发布说明");
  await btn("#2").click();
  await page.getByLabel("节点任务").fill("最后核对更新日志");
  await btn("保存工作流").click();
  await page.reload();
  await btn("队列").click();
  await btn("载入工作流 产品审阅").click();
  await expect(page.getByText("等待 #1 → #3")).toBeVisible();
  await expect(page.locator(".dependency").last()).toContainText(
    "最后核对更新日志",
  );
});
test("保存月度预算并查看本月统计", async ({ page, request }) => {
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await btn("路由控制").click();
  await btn("高级设置").click();
  await page.getByLabel("每月Token预算").fill("12000");
  await page.getByLabel("每月费用（美元）预算").fill("2.5");
  await page.getByRole("switch", { name: "达到预算后暂停新请求" }).click();
  await btn("保存配置").click();
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get("/api/state", { headers: { "X-OmniRoute": "1" } })
          ).json()
        ).settings.stopBudget,
    )
    .toBe(true);
  await btn("调用与费用").click();
  await expect(page.locator(".limits")).toContainText("12,000");
  await expect(page.locator(".limits")).toContainText("2.5");
});

test("达到预算后，保留下一条排队任务", async ({ page, request }) => {
  const headers = { "X-OmniRoute": "1" };
  const state = await (await request.get("/api/state", { headers })).json();
  expect(
    (
      await request.post("/api/settings", {
        headers,
        data: {
          ...state.settings,
          tokenBudget: state.budget.tokens + 5,
          stopBudget: true,
        },
      })
    ).ok(),
  ).toBe(true);
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  for (const text of ["模拟用量", "预算调整后再执行"]) {
    await page.getByLabel("输入任务").fill(text);
    await btn("加入队列").click();
    await btn("返回对话").click();
  }
  await btn("开始队列").click();
  await expect(page.getByText(/已暂停新请求/)).toBeVisible();
  await expect(btn("队列 · 1")).toBeVisible();
  await expect(btn("开始队列")).toBeEnabled();
  const jobs = await (await request.get("/api/queue", { headers })).json();
  expect(jobs.items).toMatchObject([
    { status: "pending", text: "预算调整后再执行" },
  ]);
  expect(
    (
      await request.post("/api/settings", { headers, data: state.settings })
    ).ok(),
  ).toBe(true);
});
