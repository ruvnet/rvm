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

test("one verified installation serves concurrent callers and rotated mount generations", async ({ page }, info) => {
  test.skip(process.env.MCPFS_E2E !== "1", "Requires the optional ARM64 package");
  let rejectFirst = true;
  let downloads = 0;
  await page.route("**/mcpfs/manifest.json", async route => {
    if (rejectFirst) {
      rejectFirst = false;
      await route.fulfill({ status: 503 });
    } else await route.continue();
  });
  page.on("request", request => {
    if (/\/mcpfs\/[a-f0-9]{64}\.tar\.gz$/.test(new URL(request.url()).pathname)) downloads++;
  });
  await page.goto("/?delivery=direct");
  const result = await page.evaluate(async () => {
    const { createKernel } = await import("/kernel/web.mjs");
    const { disksForBoot } = await import("/edge.js");
    const { mountFixture } = await import("/mcpfs-fixture.js");
    const disks = await disksForBoot();
    const vm = await createKernel({ worker: true, memoryMiB: 1024, distro: disks.debian,
      disks: [{ kind: "http", url: new URL(disks.tools, location.href).href, readOnly: true, prefetch: false }] });
    const shell = async (command, opts) => {
      const r = await vm.exec("/bin/sh", ["-ec", command], opts);
      if (r.exitCode !== 0) throw Error(r.stderr || "Guest shell check failed");
      return r.stdout.trim();
    };
    try {
      const failure = await mountFixture(vm).then(() => "", e => e.message);
      const [first, duplicate] = await Promise.all([mountFixture(vm), mountFixture(vm)]);
      const firstToken = await shell("cat /usr/local/lib/rvm-mcpfs/current-generation");
      const firstId = await shell("awk '$5 == \"/mnt/cognitum\" { print $1 }' /proc/self/mountinfo");
      const closing = first.close();
      const [second, concurrentRemount] = await Promise.all([mountFixture(vm), mountFixture(vm)]);
      await closing;
      const secondToken = await shell("cat /usr/local/lib/rvm-mcpfs/current-generation");
      const expired = await first.verify().then(() => false, () => true);
      await first.close();
      const stillMounted = await shell("cat /mnt/cognitum/resources/episode/fixture/demo");
      await second.close();
      await shell("test ! -e /usr/local/lib/rvm-mcpfs/current-generation");
      // A damaged install is repaired from a freshly verified archive on the next mount.
      await shell("printf X >> /usr/local/lib/rvm-mcpfs/fixture.wasm", { user: "root" });
      const repaired = await mountFixture(vm);
      const repairedResource = await shell("cat /mnt/cognitum/resources/episode/fixture/demo");
      await repaired.close();
      return { failure, shared: first === duplicate && second === concurrentRemount, expired,
        identitiesValid: firstToken === first.generation && firstId === first.mountId &&
          secondToken === second.generation && firstToken !== secondToken,
        coldMs: first.startupMs, warmMs: second.startupMs, reused: second.packageReused,
        repaired: !repaired.packageReused && repairedResource === stillMounted, stillMounted };
    } finally { await vm.stop(); }
  });
  expect(result).toMatchObject({ failure: "The fixture package is unavailable in this release.",
    shared: true, expired: true, identitiesValid: true, reused: true, repaired: true,
    stillMounted: "RVM fixture episode 1" });
  expect(downloads).toBe(2);
  console.log(JSON.stringify({ fixtureLifecycle: result, downloads }));
  await info.attach("mount-lifecycle.json", { body: JSON.stringify({ ...result, downloads }), contentType: "application/json" });
});
