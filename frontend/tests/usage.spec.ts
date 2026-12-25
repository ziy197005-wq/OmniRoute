import { test, expect } from "@playwright/test";
test("显存条与已占用比例一致，容量单独标明", async ({ page }) => {
  let gpu: object | null = null;
  await page.route("**/api/resources", (route) =>
    route.fulfill({
      json: {
        cpu: 20,
        memory: 60,
        free: 8,
        low: false,
        gpu,
      },
    }),
  );
  await page.goto("/");
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("路由控制").click();
  const meter = page.getByRole("progressbar", { name: "显存", exact: true });
  for (const [free, ratio] of [
    [6, 25],
    [2, 75],
    [0, 100],
    [8, 0],
    [6.1, 24.2],
  ]) {
    gpu = { total: 8, free, usedPercent: ratio, low: free < 1 };
    await button("多任务设置").click();
    await expect(meter).toHaveJSProperty("value", ratio);
    const row = meter.locator("..");
    await expect(row).toContainText("已占用 " + ratio + "%");
    await expect(row).toContainText("可用 " + free + " GiB");
    if (free === 6) {
      await page
        .locator(".usage")
        .screenshot({ path: "test-results/resources.png" });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect
        .poll(() => row.evaluate((e) => e.scrollWidth <= e.clientWidth))
        .toBe(true);
      await page
        .locator(".usage")
        .screenshot({ path: "test-results/resources-mobile.png" });
    }
    await button("高级设置").click();
  }
  for (gpu of [{ total: 0, free: 0 }, null]) {
    await button("多任务设置").click();
    await expect(page.getByRole("progressbar", { name: "CPU" })).toBeVisible();
    await expect(meter).toHaveCount(0);
    await button("高级设置").click();
  }
});
