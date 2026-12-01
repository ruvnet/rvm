import { test, expect } from "@playwright/test";
test("Sidebar pages keep the live shell while navigating, reloading and following old links", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#console");
  await expect(page.locator("#page-terminal")).toBeVisible();
  for (const [slug, title] of [
    ["agents", "Agents"],
    ["swarm", "Swarm"],
    ["memory", "Memory"],
    ["activity", "Activity"],
    ["network", "Network"],
    ["terminal", "Terminal"],
  ]) {
    await page.locator('nav a[href="#' + slug + '"]').click();
    await expect(page.locator("h1")).toHaveText(title);
    await expect(page.locator(".workspace-page:visible")).toHaveCount(1);
    await expect(page.locator("#operations")).toBeHidden();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);
    await page.reload();
    await expect(page.locator("#page-" + slug)).toBeVisible();
  }
  await page.goBack();
  await expect(page.locator("#page-network")).toBeVisible();
  await page.click("#tab-operations");
  await expect(page.locator("#operations #console")).toBeVisible();
  const tab = page.locator("#tab-swarm");
  await page.locator("#tab-operations").press("ArrowRight");
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#page-swarm")).toBeVisible();
  await tab.press("End");
  await expect(page.locator("#tab-changes")).toBeFocused();
  await page.locator("#tab-changes").press("ArrowRight");
  await expect(page.locator("#tab-operations")).toBeFocused();
});
