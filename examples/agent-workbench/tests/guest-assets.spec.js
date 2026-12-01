import { test, expect } from "@playwright/test";

test("Guest packages use verified bytes and a system PATH during root installation", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const [{ createKernel }, { disksForBoot }, { ensureNpx, ensureWireguard }] =
      await Promise.all([
        import("/kernel/web.mjs"),
        import("/edge.js"),
        import("/guest-assets.js"),
      ]);
    const images = await disksForBoot();
    const vm = await createKernel({
      worker: true,
      memoryMiB: 512,
      distro: images.debian,
      disks: [
        {
          kind: "http",
          url: new URL(images.tools, location.href).href,
          readOnly: true,
          prefetch: false,
        },
      ],
    });
    const path =
      "/home/user/.local/bin:/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin";
    const run = async (file, args, opts = {}) => {
      const r = await vm.exec(file, args, { env: { PATH: path }, ...opts });
      if (r.exitCode !== 0)
        throw Error(r.stderr || r.stdout || "exit " + r.exitCode);
      return r.stdout;
    };
    try {
      await run(
        "/bin/sh",
        [
          "-ec",
          "mkdir -p /opt/rvm; mount -t erofs -o ro /dev/wdb /opt/rvm; mkdir -p /home/user/.local/bin; printf '#!/bin/sh\\nexit 72\\n' >/home/user/.local/bin/mktemp; chmod 755 /home/user/.local/bin/mktemp",
        ],
        { user: "root" },
      );
      await ensureNpx(run);
      await ensureWireguard(run);
      return await run("/bin/sh", [
        "-ec",
        "npx --version; wg --version; wireguard-go --version",
      ]);
    } finally {
      await vm.stop();
    }
  });
  expect(result).toContain("10.9.2");
  expect(result).toMatch(/wireguard-tools v1\.0\.20210914/i);
  expect(result).toContain("wireguard-go");
});
