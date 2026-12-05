import { test, expect } from "@playwright/test";

test("ordinary boots fetch no fixture package", async ({ page }) => {
  const fixtureRequests = [];
  page.on("request", request => {
    if (/\/mcpfs(?:\/|-fixture\.js)/.test(new URL(request.url()).pathname))
      fixtureRequests.push(request.url());
  });
  await page.goto("/#terminal");
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await expect(page.locator("#fixture-mount")).toHaveCount(0);
  expect(fixtureRequests).toEqual([]);
});

test("the opt in fixture reads, invokes, denies and tears down inside Debian", async ({ page }, info) => {
  test.skip(process.env.MCPFS_E2E !== "1", "Requires the optional ARM64 package");
  await page.goto("/?mcpfs=fixture#terminal");
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  const mount = page.locator("#fixture-mount");
  const status = page.locator("#fixture-status");
  await mount.click();
  await expect(status).toHaveText("Mounted at /mnt/cognitum", { timeout: 60000 });
  await page.locator("#fixture-verify").click();
  await expect(status).toContainText('"calls":100', { timeout: 250000 });
  const result = JSON.parse(await status.textContent());
  expect(result).toMatchObject({ calls: 100, resource: true, skill: true, denied: true, runtime: "rust-wasmi-wasip1" });
  expect(result.p50Ms).toBeGreaterThan(0);
  expect(result.p95Ms).toBeGreaterThanOrEqual(result.p50Ms);
  await page.locator("#fixture-close").click();
  await expect(status).toHaveText("Unmounted. Fixture session ended.");
  await mount.click();
  await expect(status).toHaveText("Mounted at /mnt/cognitum", { timeout: 60000 });
  await page.locator("#stop").click();
  await expect(page.locator("#state")).toHaveText("Stopped");
  await expect(page.locator("#notice")).toBeEmpty();
  console.log(JSON.stringify({ ...result, unmounted: true, stoppedAfterRemount: true }));
  await info.attach("fixture.json", { body: JSON.stringify(result), contentType: "application/json" });
});
