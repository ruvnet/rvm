import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { ReceiptLog } from "@metaharness/harness";
import { workerEpisode } from "../public/guest-programs/swarm-episode.mjs";

test("workers reject altered mount data and another worker's tool result", () => {
  const jobId = "01230000-1111-4000-8000-123456789012";
  const worker = { index: 0 };
  const plan = workerEpisode(worker, "/v1/episode/plan", { jobId });
  const other = workerEpisode({ index: 1 }, "/v1/episode/plan", { jobId });
  const data = {
    jobId,
    episode: "RVM fixture episode 1\n",
    skill: "# Inspect a fixture episode\n",
    output: "episode:demo:" + plan.sequence,
  };
  expect(workerEpisode(worker, "/v1/episode/check", data).sequence).toBe(
    plan.sequence,
  );
  for (const altered of [
    { episode: "" },
    { skill: "" },
    { output: "episode:demo:" + other.sequence },
  ]) {
    expect(() =>
      workerEpisode(worker, "/v1/episode/check", { ...data, ...altered }),
    ).toThrow("differs");
  }
});

test("two isolated swarm agents check a single mounted fixture over WireGuard", async ({
  page,
}, info) => {
  test.skip(
    process.env.MCPFS_E2E !== "1",
    "Requires the optional ARM64 guest package",
  );
  const archives = [];
  page.on("request", (req) => {
    if (/\/mcpfs\/.*\.tar\.gz$/.test(new URL(req.url()).pathname))
      archives.push(req.url());
  });
  await page.goto("/#swarm");
  const run = page.locator("#swarm-desk-episode");
  await expect(run).toBeDisabled();
  await page.locator("#swarm-desk-start").click();
  const status = page.locator("#swarm-desk-status");
  await expect(status).toContainText("Swarm ready", { timeout: 150000 });
  await expect(run).toBeDisabled();
  await page.locator("#fixture-mount").click();
  await expect(run).toBeEnabled({ timeout: 90000 });
  const start = Date.now();
  await run.click();
  await expect(status).toContainText(
    "Both workers verified the mounted episode",
    { timeout: 120000 },
  );
  const result = JSON.parse(
    await page.locator("#swarm-desk-episode-json").textContent(),
  );
  const elapsedMs = Date.now() - start;
  expect(result).toMatchObject({
    kind: "mounted-episode",
    verified: true,
    denied: true,
    leader: { uid: 1000, address: "10.78.0.1" },
  });
  expect(result.workers).toHaveLength(2);
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  expect(
    new Set([result.leader, ...result.workers].map((p) => p.bootId)).size,
  ).toBe(3);
  expect(new Set(result.workers.map((w) => w.sequence)).size).toBe(2);
  for (const [i, w] of result.workers.entries()) {
    expect(w).toMatchObject({
      role: "worker-" + (i + 1),
      uid: 1000,
      address: "10.78.0." + (i + 2),
      source: result.leader.address,
      output: "episode:demo:" + w.sequence,
      episodeSha256: digest("RVM fixture episode 1\n"),
      skillSha256: digest("# Inspect a fixture episode\n"),
    });
  }
  expect(result.harness.receipts).toHaveLength(3);
  expect(ReceiptLog.fromJSON(result.harness).verify().ok).toBe(true);
  expect(result.network).toHaveLength(3);
  for (const peer of result.network) {
    expect(peer.txBytes).toBeGreaterThan(0);
    expect(peer.rxBytes).toBeGreaterThan(0);
  }
  expect(archives).toHaveLength(1);
  await page.locator("#fixture-close").click();
  await expect(run).toBeDisabled();
  await expect(page.locator("#swarm-desk-episode-json")).toBeEmpty();
  await page.locator("#swarm-desk-stop").click();
  await expect(page.locator("#swarm-desk-start")).toBeEnabled({
    timeout: 60000,
  });
  await expect(page.locator("#session-tabs [role=tab]")).toHaveCount(1);
  await info.attach("mounted-swarm.json", {
    body: JSON.stringify({ elapsedMs, ...result }),
    contentType: "application/json",
  });
  console.log(
    JSON.stringify({
      swarmEpisodeMs: elapsedMs,
      workers: result.workers.length,
      receipts: result.harness.receipts.length,
      denied: result.denied,
    }),
  );
});
