import { test, expect } from "@playwright/test";

for (const width of [390, 1440]) {
  test("sticky navigation and readable peer inspection at " + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/?view=swarm#swarm");
    const header = page.locator(".shell > header");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect.poll(async () => Math.round((await header.boundingBox()).y)).toBe(0);
    const jump = page.getByRole("combobox", { name: "Switch workspace page" });
    if (width === 390) {
      await jump.selectOption("memory");
      await expect(page.locator(".heading h1")).toHaveText("Memory");
      await jump.selectOption("swarm");
    } else await expect(jump).toBeHidden();
    await page.getByRole("button", { name: "Inspect worker 1", exact: true }).click();
    const drawer = page.locator("#swarm-desk-inspector");
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(drawer.locator("dt")).toHaveCSS("color", "rgb(88, 102, 93)");
    const box = await drawer.boundingBox();
    if (width === 390) {
      expect(box.width).toBe(390);
      expect(box.height).toBeLessThan(844);
      expect(Math.round(box.y + box.height)).toBe(844);
    } else expect(Math.round(box.x + box.width)).toBe(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await info.attach("peer-inspector", { body: await page.screenshot(), contentType: "image/png" });
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();
  });
}
