import { test, expect } from "@playwright/test";

test("repeat, compare, interrupt, recover and benchmark real searches", async ({
  page,
}) => {
  await page.goto("/?view=swarm#swarm");
  const desk = page.locator("#page-swarm");
  await desk.getByRole("button", { name: "Start swarm", exact: true }).click();
  const run = desk.locator("#swarm-desk-run");
  const lab = desk.locator(".swarm-lab");
  await expect(run).toBeEnabled({ timeout: 120000 });
  const receipt = async () => {
    await expect(desk.locator("#swarm-desk-phase")).toHaveText(
      "Search verified",
      { timeout: 90000 },
    );
    return JSON.parse(await desk.locator("#swarm-desk-json").textContent());
  };
  await run.click();
  const first = await receipt();
  expect(first.top[0].id).toBe(485);
  expect(first.rows).toBe(512);
  await lab.getByText("Rerun selected").click();
  expect((await receipt()).resultHash).toBe(first.resultHash);
  await lab.getByText("Compare receipts").click();
  await expect(lab.getByRole("dialog")).toContainText(
    "Matching result digests",
  );
  await lab.getByText("Close", { exact: true }).click();
  await lab.getByText("Run failure drill").click();
  await expect(desk.locator("#swarm-desk-status")).toContainText(
    "worker-1 shard unavailable",
    { timeout: 90000 },
  );
  await expect(desk.locator("#swarm-desk-json")).toHaveText("");
  await lab.getByText("Restart and rerun").click();
  await expect(
    lab.getByRole("status").filter({ hasText: "Recovery search verified" }),
  ).toBeVisible({ timeout: 150000 });
  expect((await receipt()).resultHash).toBe(first.resultHash);
  await lab.getByText("Benchmark 3 runs").click();
  await expect(lab.locator("output")).toContainText("Search median", {
    timeout: 120000,
  });
  console.log(await lab.locator("output").textContent());
  await page.reload();
  await expect(lab.locator('[data-id="a"] option')).toHaveCount(6);
});
