import { test, expect } from "@playwright/test";

test("Boot diagnostics show a recoverable input failure and measured shell startup", async ({
  page,
}) => {
  await page.goto("/?delivery=direct");
  await page.locator("#proxy").fill("http://localhost");
  await page.locator("#boot").click();
  const advice = page.locator(".health-advice");
  await expect(advice).toBeVisible();
  await expect(advice).toContainText("boot offline");
  await expect(
    page.locator(".boot-stages li[data-status=failed]"),
  ).toContainText("Browser checks");
  await page.locator("#proxy").fill("");
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await expect(page.locator("#boot-timing")).toHaveText(
    /Shell ready in [\d.]+ (s|ms)/,
  );
  await expect(page.locator(".boot-stages li[data-status=done]")).toHaveCount(
    6,
  );
  await expect(page.locator(".boot-stages li").last()).toContainText(
    "Attach terminal",
  );
  await expect(page.locator("[data-health=worker]")).toHaveText("Available");
  await expect(page.locator("[data-health=isolation]")).toHaveText("Active");
  await expect(page.locator("[data-health=jspi]")).toHaveText("Supported");
  await expect(page.locator("[data-health=delivery]")).toHaveText(
    (await page.locator("meta[name=rvm-release]").count())
      ? "Direct range reads"
      : "Local disk images",
  );
  await expect(advice).toBeHidden();
});
