import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("npx reuses an exact bundled Ruflo match and executes a changed latest tag from the guest registry", async ({
  page,
}) => {
  const fixture = await readFile(
    new URL("./npx-registry-fixture.mjs", import.meta.url),
    "utf8",
  );
  await page.goto("/");
  const receipt = await page.evaluate(async (source) => {
    const { createKernel } = await import("/kernel/web.mjs");
    const { disksForBoot } = await import("/edge.js");
    const { ensureNpx } = await import("/guest-assets.js");
    const response = await fetch("/guest-programs/ruflo-latest.mjs");
    if (!response.ok) throw Error("Latest launcher source is unavailable");
    const launcher = await response.text();
    const disks = await disksForBoot();
    const guest = await createKernel({
      worker: true,
      memoryMiB: 1024,
      distro: disks.debian,
      disks: [
        {
          kind: "http",
          url: new URL(disks.tools, location.href).href,
          readOnly: true,
          prefetch: false,
        },
      ],
    });
    const run = async (file, args, options = {}) => {
      const result = await guest.exec(file, args, {
        env: { PATH: "/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin" },
        ...options,
      });
      if (result.exitCode !== 0)
        throw Error(result.stderr || result.stdout || "Guest process failed");
      return result.stdout;
    };
    try {
      await run(
        "/bin/sh",
        ["-ec", "mkdir -p /opt/rvm; mount -t erofs -o ro /dev/wdb /opt/rvm"],
        { user: "root" },
      );
      await ensureNpx(run);
      return JSON.parse(
        await run("/opt/rvm/bin/node", ["--input-type=module", "-", launcher], {
          input: source,
        }),
      );
    } finally {
      await guest.stop();
    }
  }, fixture);
  expect(receipt.match.stdout).toContain("ruflo v" + receipt.version);
  expect(receipt.match.requests.length).toBeGreaterThan(0);
  expect([...new Set(receipt.match.requests)]).toEqual(["/ruflo"]);
  expect(receipt.moved.stdout).toBe("test registry release");
  expect(receipt.moved.requests).toContain("/ruflo");
  expect(receipt.moved.requests).toContain("/moved.tgz");
});
