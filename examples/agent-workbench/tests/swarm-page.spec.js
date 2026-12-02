import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { ReceiptLog } from "../guest/node_modules/@metaharness/harness/dist/index.js";

const roles = ["leader", "worker-1", "worker-2"];
const shellNames = ["Swarm leader", "Swarm worker 1", "Swarm worker 2"];
const startTimeout = { timeout: 120000 };

// Observe throughout the job because a trace only plays when the
// coordinator actually dispatches a shard or receives a response.
async function observeMovingLinks(flow) {
  await flow.evaluate((element) => {
    const seen = new Set();
    const observer = new MutationObserver(() => {
      if (element.dataset.phase !== "running") return;
      for (const link of element.querySelectorAll("[data-flow-link]")) {
        if (
          link.getClientRects().length &&
          link
            .getAnimations({ subtree: true })
            .some((animation) => animation.playState === "running")
        ) {
          seen.add(link.dataset.flowLink);
        }
      }
    });
    observer.observe(element, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-phase", "data-stage"],
    });
    window.finishLinkObservation = () => {
      observer.disconnect();
      return [...seen].sort();
    };
  });
}

test("Swarm manages the same real kernels and verified jobs as Terminal", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Workspace" });
  await nav.getByRole("link", { name: "Swarm", exact: true }).click();
  const desk = page.locator("#page-swarm");
  const flow = desk.locator(".swf-map");
  const start = desk.locator("#swarm-desk-start");
  const run = desk.locator("#swarm-desk-run");
  const verification = desk.getByRole("tab", {
    name: "Verification",
    exact: true,
  });
  const phase = (state) => expect(flow).toHaveAttribute("data-phase", state);
  await expect(page).toHaveURL(/#swarm$/);
  await phase("idle");
  await expect(flow.locator("[data-flow-role]")).toHaveCount(3);
  await expect(
    flow.locator('[data-flow-role][data-online="true"]'),
  ).toHaveCount(0);
  await expect(run).toBeDisabled();
  const bootStart = Date.now();
  await start.click();
  await expect(run).toBeEnabled(startTimeout);
  const bootMs = Date.now() - bootStart;
  await phase("ready");
  await expect(
    flow.locator('[data-flow-role][data-online="true"]'),
  ).toHaveCount(3);
  await expect(page.locator("#state")).toHaveText("Ready");

  // The drawing is an interactive view of the real guests. Inspecting a
  // worker should open the correct live shell without allocating a new one.
  await flow
    .getByRole("button", { name: "Inspect worker 1", exact: true })
    .click();
  const inspector = desk.locator("#swarm-desk-inspector");
  await expect(inspector).toContainText("10.78.0.2");
  await desk.locator("#swarm-desk-peer-terminal").click();
  await expect(page).toHaveURL(/#terminal$/);
  const tabs = page.locator("#session-tabs");
  await expect(tabs.getByRole("tab")).toHaveCount(4);
  for (const name of shellNames)
    await expect(tabs.getByRole("tab", { name, exact: true })).toBeVisible();
  await expect(
    tabs.getByRole("tab", { name: "Swarm worker 1", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await nav.getByRole("link", { name: "Swarm", exact: true }).click();

  await desk.getByText("Configure run", { exact: true }).click();
  await desk.locator("#swarm-desk-seed").fill("17");
  await desk.locator("#swarm-desk-rows").fill("64");
  await observeMovingLinks(flow);
  const runStart = Date.now();
  await run.click();
  await expect(flow).toHaveAttribute("data-phase", "verified", {
    timeout: 90000,
  });
  const runMs = Date.now() - runStart;
  expect(await page.evaluate(() => window.finishLinkObservation())).toEqual([
    "worker-1",
    "worker-2",
  ]);
  await verification.click();
  const resultPanel = desk.locator("#swarm-desk-verification");
  await expect(
    resultPanel.getByRole("heading", { name: "Search verified", exact: true }),
  ).toBeVisible();
  const job = JSON.parse(await desk.locator("#swarm-desk-json").textContent());
  expect(job).toMatchObject({ seed: 17, rows: 128, verified: true });
  expect(job.top[0]).toMatchObject({ id: 127, score: 40918 });
  expect(ReceiptLog.fromJSON(job.harness).verify().ok).toBe(true);
  expect(job.harness.receipts).toHaveLength(3);
  expect(
    new Set([job.leader.bootId, ...job.workers.map((w) => w.bootId)]).size,
  ).toBe(3);
  expect(job.network.map((peer) => peer.role).sort()).toEqual(roles);
  for (const peer of job.network) {
    expect(peer.rxBytes).toBeGreaterThan(0);
    expect(peer.txBytes).toBeGreaterThan(0);
  }
  const downloaded = page.waitForEvent("download");
  await resultPanel.getByRole("button", { name: "Download receipt" }).click();
  const file = await downloaded;
  expect(JSON.parse(await readFile(await file.path(), "utf8"))).toEqual(job);
  const replay = flow.getByRole("button", { name: "Replay flow", exact: true });
  await replay.click();
  await expect(flow).toHaveAttribute("data-replay", "true");
  await phase("verified");
  await expect(flow.locator(".swf-replay-caption")).toContainText(/dispatch/i);
  await expect(flow.locator(".swf-replay-caption")).toContainText(
    /response from/i,
    {
      timeout: 9000,
    },
  );
  await expect(flow).toHaveAttribute("data-replay-stage", "reduce", {
    timeout: 9000,
  });
  await expect(replay).toBeVisible({ timeout: 15000 });
  expect(
    JSON.parse(await desk.locator("#swarm-desk-json").textContent()),
  ).toEqual(job);
  await desk.getByRole("tab", { name: "Events", exact: true }).click();
  await expect(desk.locator("#swarm-desk-events")).toContainText(/verif/i);
  await replay.click();
  await expect(flow).toHaveAttribute("data-replay", "true");
  await nav.getByRole("link", { name: "Terminal", exact: true }).click();
  expect(JSON.parse(await page.locator("#swarm-json").textContent())).toEqual(
    job,
  );

  // An operation from Terminal must update the management page too. Both
  // surfaces clear the previous receipt when the swarm is torn down.
  await page.locator("#swarm-stop").click();
  await expect(tabs.getByRole("tab")).toHaveCount(1, { timeout: 45000 });
  await nav.getByRole("link", { name: "Swarm", exact: true }).click();
  await phase("idle");
  await expect(flow).not.toHaveAttribute("data-replay", "true");
  await expect(replay).toBeHidden();
  await expect(flow.locator('[data-online="true"]')).toHaveCount(0);
  await expect(run).toBeDisabled();
  await expect(start).toBeEnabled();
  await verification.click();
  await expect(
    resultPanel.getByRole("heading", { name: "Search verified" }),
  ).toHaveCount(0);
  await testInfo.attach("verified-swarm-page", {
    body: JSON.stringify({
      bootMs,
      runMs,
      rows: job.rows,
      jobId: job.jobId,
      network: job.network,
    }),
    contentType: "application/json",
  });
});

test("narrow Swarm deep link fits the viewport and respects reduced motion during a job", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#swarm");
  await page.reload();
  const desk = page.locator("#page-swarm");
  const flow = desk.locator(".swf-map");
  const run = desk.locator("#swarm-desk-run");
  await expect(desk).toBeVisible();
  await expect(page.locator(".workspace-page:visible")).toHaveCount(1);
  async function expectMobileFit() {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);
    for (const role of roles) {
      const box = await flow
        .locator('[data-flow-role="' + role + '"]')
        .boundingBox();
      expect(box).not.toBeNull();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(391);
    }
  }
  await expectMobileFit();
  await desk.locator("#swarm-desk-start").click();
  await expect(run).toBeEnabled(startTimeout);
  await observeMovingLinks(flow);
  await run.click();
  await expect(flow).toHaveAttribute("data-phase", "running");
  const animations = await flow.evaluate(
    (element) =>
      element
        .getAnimations({ subtree: true })
        .filter(
          (a) =>
            a.playState === "running" && a.effect.getTiming().duration > 10,
        ).length,
  );
  expect(animations).toBe(0);
  await expect(flow).toHaveAttribute("data-phase", "verified", {
    timeout: 90000,
  });
  expect(await page.evaluate(() => window.finishLinkObservation())).toEqual([]);
  await desk.getByRole("tab", { name: "Verification", exact: true }).click();
  await expectMobileFit();
  await desk.locator("#swarm-desk-stop").click();
  await expect(flow).toHaveAttribute("data-phase", "idle", { timeout: 45000 });
  // The first guest stays available. Cancel the next mesh from the same
  // narrow layout while two workers are still being provisioned.
  await desk.locator("#swarm-desk-start").click();
  await expect(flow).toHaveAttribute("data-phase", "starting");
  await desk.locator("#swarm-desk-stop").click();
  await expect(flow).toHaveAttribute("data-phase", "idle", { timeout: 45000 });
  await expect(page.locator("#state")).toHaveText("Ready");
  await expect(page.locator("#session-tabs [role=tab]")).toHaveCount(1);
});
