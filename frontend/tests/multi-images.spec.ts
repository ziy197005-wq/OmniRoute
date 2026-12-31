import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const png = (name: string, data: string) => ({
  name,
  mimeType: "image/png",
  buffer: Buffer.from(data, "base64"),
});
const black = png(
  "甲.png",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
);
const red = png(
  "乙.png",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
);
const third = {
  ...red,
  name: "丙.png",
  buffer: Buffer.concat([red.buffer, Buffer.from("third")]),
};
const uri = (f: typeof black) =>
  "data:image/png;base64," + f.buffer.toString("base64");

test("多图排序、分流、改派和刷新后补齐失败项", async ({
  page,
  request,
}, testInfo) => {
  const pool: string[] = [];
  const upstream: string[][] = [];
  const planning: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const content = body.messages[0].content;
    let answer = "OK";
    if (Array.isArray(content)) {
      upstream.push(content.slice(1).map((part) => part.image_url.url));
      if (body.model === "reject-pair" && content.length > 2) {
        res.writeHead(400).end("private");
        return;
      }
      answer = "已处理" + (content.length - 1) + "张";
    } else if (content.includes("候选模型")) {
      planning.push(content);
      answer = JSON.stringify({
        tasks: pool.map((agent, i) => ({
          agent,
          title: "看图" + i,
          type: "vision",
          instruction: "描述所选图片",
        })),
      });
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const post = async (path: string, data: unknown) => {
      const r = await request.post("/api/" + path, {
        headers: { "X-OmniRoute": "1" },
        data,
      });
      expect(r.ok()).toBeTruthy();
      return r.json();
    };
    for (const model of ["allow-pair", "reject-pair"]) {
      const connection = {
        provider: "自定义",
        kind: "vision",
        name: model,
        model,
        url:
          "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1",
      };
      const { ticket } = await post("test", connection);
      pool.push((await post("agents", { connection, ticket })).id);
    }
    await post("settings", {
      pool,
      router: pool[0],
      smart: true,
      merge: false,
      fallback: pool[0],
    });
    const runs: any[] = [];
    const plans: any[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/api/run")) runs.push(r.postDataJSON());
      if (r.url().endsWith("/api/plan")) plans.push(r.postDataJSON());
    });
    await page.goto("/");
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog");
    const confirm = dialog.getByRole("button", { name: /确认并执行|改用串行/ });
    const input = page.locator('.compose input[type="file"]');
    await input.setInputFiles([black, red, third]);
    await button("预览 乙.png").click();
    await expect(dialog.getByRole("img")).toHaveAttribute("src", uri(red));
    await button("关闭").click();
    await button("移除 丙.png").click();
    await expect(button("预览 丙.png")).toHaveCount(0);
    await input.setInputFiles(third);
    await button("前移 乙.png").click();
    await expect(button("前移 乙.png")).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);
    await page.screenshot({ path: testInfo.outputPath("images.png") });
    await page.setViewportSize({ width: 1366, height: 900 });
    await button("多任务").click();
    await page.getByLabel("输入任务").fill("多图对照");
    await button("发送").click();
    await expect(confirm).toBeDisabled();
    expect(plans[0].attachments.map((f: any) => f.name)).toEqual([
      "乙.png",
      "甲.png",
      "丙.png",
    ]);
    expect(JSON.stringify(plans)).not.toContain("base64");
    expect(planning).toHaveLength(1);
    expect(planning[0]).not.toMatch(/base64|\.png/);
    const select = dialog.getByRole("combobox");
    await select.nth(0).selectOption(pool[0]);
    await select.nth(1).selectOption(pool[1]);
    const grant = (n: number, f: typeof red) =>
      page.getByLabel("任务 " + n + " 接收 " + f.name);
    await grant(1, black).check();
    await grant(2, third).check();
    await expect(confirm).toBeDisabled();
    await grant(2, red).check();
    await expect(confirm).toBeEnabled();
    await select.nth(1).selectOption(pool[0]);
    await expect(grant(2, red)).not.toBeChecked();
    await expect(grant(2, third)).not.toBeChecked();
    await expect(grant(1, black)).toBeChecked();
    await select.nth(1).selectOption(pool[1]);
    await grant(2, third).check();
    await grant(2, red).check();
    await page.screenshot({ path: testInfo.outputPath("grants.png") });
    await confirm.click();
    await expect(button("重试")).toBeVisible();
    await expect(page.getByText(/服务拒绝多图请求/)).toBeVisible();
    expect(upstream).toHaveLength(2);
    expect(upstream).toContainEqual([uri(black)]);
    expect(upstream).toContainEqual([uri(red), uri(third)]);
    await page.reload();
    await button("多图对照").click();
    await button("重试").click();
    await expect(dialog).not.toContainText("甲.png");
    const resend = page.getByLabel("重选原附件");
    await resend.setInputFiles({ ...black, name: red.name });
    await expect(dialog.getByText(/与原附件不符/)).toBeVisible();
    await resend.setInputFiles(third);
    await expect(confirm).toBeDisabled();
    await resend.setInputFiles(red);
    await select.selectOption(pool[0]);
    await button("本项全部勾选").click();
    await confirm.click();
    await expect(page.locator(".answer").last()).toContainText("已处理2张");
    expect(runs.at(-1).delivery.contents).toEqual({
      "0": uri(red),
      "2": uri(third),
    });
    expect(runs.at(-1).delivery.grants).toEqual([[], [0, 2]]);
    expect(upstream).toHaveLength(3);
    expect(upstream[2]).toEqual([uri(red), uri(third)]);
  } finally {
    server.close();
  }
});

test("多图数量、体积和混发限制", async ({ page }) => {
  await page.goto("/");
  const input = page.locator('.compose input[type="file"]');
  const six = Array.from({ length: 6 }, (_, i) => ({
    ...red,
    name: i + ".png",
  }));
  await input.setInputFiles([...six, black]);
  await expect(page.getByText(/一次最多添加 6 张图片/)).toBeVisible();
  await input.setInputFiles([
    black,
    { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("abc") },
  ]);
  await expect(page.getByText(/图片和文档请分开发送/)).toBeVisible();
  const large = Buffer.alloc(3_500_001);
  red.buffer.copy(large);
  await input.setInputFiles([
    { ...red, buffer: large },
    { ...black, buffer: large },
  ]);
  await expect(page.getByText(/图片合计最多 7 MB/)).toBeVisible();
  await input.setInputFiles(six);
  await expect(page.getByRole("button", { name: /预览 .+\.png/ })).toHaveCount(
    6,
  );
});
