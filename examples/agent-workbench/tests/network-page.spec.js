import { test, expect } from "@playwright/test";

test("Network page validates the relay and reads the offline guest kernel tables", async ({
  page,
}) => {
  await page.goto("/#network");
  const inspect = page.getByRole("button", { name: "Inspect guest network" });
  await expect(inspect).toBeDisabled();
  await expect(page.locator("#net-mode")).toHaveText("Offline");
  await page.locator("#proxy").fill("https://relay.example");
  await expect(page.locator("#net-mode")).toHaveText("Invalid endpoint");
  await page.locator("#proxy").fill("wss://relay.example/path?token=test");
  await expect(page.locator("#net-config")).toHaveText(
    "Configured relay host: relay.example",
  );
  await page.locator("#proxy").fill("");
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.goto("#network");
  await inspect.click();
  await expect(page.locator("#net-status")).toContainText("Captured at");
  const loopback = page
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: "lo", exact: true }) })
    .first();
  await expect(loopback.getByRole("cell")).toHaveCount(3);
  await expect(loopback.getByRole("cell").nth(1)).toHaveText(/^[\d,.\s]+$/);
  await expect(page.locator("#net-routes tr").first()).toBeVisible();
  await page.click("#stop");
  await expect(inspect).toBeDisabled();
  await expect(page.locator("#net-snapshot")).toBeHidden();
});
