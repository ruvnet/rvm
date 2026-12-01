import { test, expect } from "@playwright/test";
import {
  ReceiptLog,
  hash,
} from "../guest/node_modules/@metaharness/harness/dist/index.js";

const roles = ["Swarm leader", "Swarm worker 1", "Swarm worker 2"];
// Fixed answers from a separate exhaustive calculation of the 128 integer vectors.
const expected = {
  17: [
    [127, 40918],
    [90, 34040],
    [34, 33926],
    [10, 33074],
    [111, 30832],
  ],
  29: [
    [109, 46687],
    [97, 37818],
    [24, 37018],
    [26, 36144],
    [6, 34447],
  ],
};
const uuid = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi;

test("three independent Linux guests verify distributed search over WireGuard", async ({
  page,
}, testInfo) => {
  await page.goto("/#terminal");
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  const tabs = page.locator("#session-tabs").getByRole("tab");
  const originalName = await tabs.first().textContent();
  const original = page.getByRole("tab", { name: originalName, exact: true });
  const screen = page.locator("#terminal .xterm-accessibility-tree");
  const tab = (name) => page.getByRole("tab", { name, exact: true });
  async function enter(command) {
    const input = page.locator("#terminal .xterm-helper-textarea");
    await input.focus();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
  }
  await enter("export SWARM_QA_SHELL=original");
  const start = page.locator("#swarm-start");
  const run = page.locator("#swarm-run");
  const createdAt = Date.now();
  await start.click();
  await expect(run).toBeEnabled({ timeout: 120000 });
  const setupMs = Date.now() - createdAt;
  await expect(tabs).toHaveCount(4);
  const roster = await page.locator("#swarm-nodes").textContent();
  const bootIds = new Set(roster.match(uuid));
  expect(bootIds.size).toBe(3);

  // Writing the same pathname in each peer must preserve three different values.
  // Read the kernel's own boot ID in each PTY independently of the UI roster.
  const actualBootIds = new Set();
  for (const [index, role] of roles.entries()) {
    await tab(role).click();
    await enter(
      `printf guest${index} >/tmp/swarm-qa-owner; cat /proc/sys/kernel/random/boot_id`,
    );
    await expect
      .poll(async () =>
        (await screen.innerText()).match(uuid)?.some((id) => bootIds.has(id)),
      )
      .toBe(true);
    for (const id of (await screen.innerText()).match(uuid) || [])
      actualBootIds.add(id);
  }
  for (const [index, role] of roles.entries()) {
    await tab(role).click();
    await enter(
      'printf \'OWNER_%s_UID_%s\\n\' "$(cat /tmp/swarm-qa-owner)" "$(id -u)"',
    );
    await expect(screen).toContainText(`OWNER_guest${index}_UID_1000`);
  }

  expect(actualBootIds).toEqual(bootIds);
  const rowsPerShard = 64;
  await page.locator("#swarm-rows").fill(String(rowsPerShard));
  async function search(seed) {
    await page.locator("#swarm-seed").fill(String(seed));
    const at = Date.now();
    await run.click();
    const output = page.locator("#swarm-json");
    await expect(page.locator("#swarm-status")).toHaveText(
      "Oracle and receipt chain verified.",
      { timeout: 90000 },
    );
    const result = JSON.parse(await output.textContent());
    expect(result.verified).toBe(true);
    expect(result.seed).toBe(seed);
    expect(result.rowsPerShard).toBe(rowsPerShard);
    expect(result.rows).toBe(rowsPerShard * 2);
    expect(result.k).toBe(5);
    expect(result.workers).toHaveLength(2);
    expect(result.top.map((r) => [r.id, r.score])).toEqual(expected[seed]);
    expect(result.harness.receiptsValid).toBe(true);
    expect(result.harness.engine).toBe("@metaharness/harness@0.2.1");
    expect(ReceiptLog.fromJSON(result.harness).verify().ok).toBe(true);
    expect(result.harness.receipts.map((r) => r.outputHash)).toEqual([
      ...result.workers.map((worker) => hash(worker)),
      hash(result.top),
    ]);
    expect(
      new Set([result.leader.bootId, ...result.workers.map((w) => w.bootId)]),
    ).toEqual(bootIds);
    for (const [index, worker] of result.workers.entries()) {
      expect(worker).toMatchObject({
        address: "10.78.0." + (index + 2),
        source: "10.78.0.1",
        uid: 1000,
        rows: rowsPerShard,
        jobId: result.jobId,
      });
    }
    expect(result.network).toHaveLength(3);
    for (const peer of result.network) {
      expect(peer.rxBytes).toBeGreaterThan(0);
      expect(peer.txBytes).toBeGreaterThan(0);
      expect(peer.handshake).toBeGreaterThan(0);
    }
    return { result, elapsedMs: Date.now() - at };
  }
  const first = await search(17);
  const repeat = await search(17);
  expect(repeat.result.jobId).toBe(first.result.jobId);
  expect(repeat.result.top).toEqual(first.result.top);
  const changed = await search(29);
  expect(changed.result.jobId).not.toBe(repeat.result.jobId);
  expect(changed.result.top).not.toEqual(first.result.top);
  await testInfo.attach("swarm-execution", {
    body: JSON.stringify({
      setupMs,
      bootIds: [...bootIds],
      first,
      repeat,
      changed,
    }),
    contentType: "application/json",
  });
  // A real worker outage must invalidate the result. Stop only this guest's
  // unprivileged test service, using the PID it returned for the successful run.
  await tab(roles[2]).click();
  await enter(
    `kill -TERM ${changed.result.workers[1].pid} && printf 'SERVICE_%s\\n' stopped`,
  );
  await expect(screen).toContainText("SERVICE_stopped");
  await run.click();
  await expect(page.locator("#swarm-status")).toContainText("Search failed.", {
    timeout: 45000,
  });
  await expect(page.locator("#swarm-result")).toBeHidden();
  await page.locator("#swarm-stop").click();
  await expect(tabs).toHaveCount(1, { timeout: 45000 });
  await expect(start).toBeEnabled();
  await original.click();
  await enter("printf 'SURVIVOR_%s\\n' \"$SWARM_QA_SHELL\"");
  await expect(screen).toContainText("SURVIVOR_original");
  await page.locator("#stop").click();
  await expect(page.locator("#state")).toHaveText("Stopped");
});
