import { writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { performance } from "node:perf_hooks";

const url = process.argv[2] || "http://127.0.0.1:4173";
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: [
    "--js-flags=--experimental-wasm-jspi",
    ...(process.env.BENCH_PROXY_SPKI
      ? [
          "--ignore-certificate-errors-spki-list=" +
            process.env.BENCH_PROXY_SPKI,
        ]
      : []),
  ],
  ...(process.env.BENCH_PROXY && {
    proxy: { server: process.env.BENCH_PROXY },
  }),
});
try {
  for (let i = 0; i < Number(process.env.RUNS || 3); i++) {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error(e.message));
    page.on("worker", (worker) =>
      worker
        .evaluate(() => performance.setResourceTimingBufferSize(30000))
        .catch(() => {}),
    );
    if (process.env.RVM_PHASE) writeFileSync(process.env.RVM_PHASE, "boot");
    await page.goto(url);
    const start = performance.now();
    await page.click("#boot");
    await page.waitForFunction(
      () => document.querySelector("#state").textContent === "Ready",
      null,
      { timeout: 360000 },
    );
    const boot = performance.now() - start;
    if (process.env.RVM_PHASE) writeFileSync(process.env.RVM_PHASE, "mcp");
    const probe = performance.now();
    await page.click("#probe");
    await page.waitForFunction(
      () =>
        document.querySelector("#notice").textContent ===
        "Ruflo tool call verified",
      null,
      { timeout: 600000 },
    );
    const workers = [...page.workers(), ...page.context().serviceWorkers()];
    const timings = (
      await Promise.all(
        workers.map((w) =>
          w.evaluate(() =>
            performance
              .getEntriesByType("resource")
              .filter(
                (e) =>
                  /^\/(images|hot)\//.test(new URL(e.name).pathname) &&
                  !e.workerStart &&
                  e.transferSize > 0,
              )
              .map((e) => e.transferSize),
          ),
        ),
      )
    ).flat();
    console.log(
      JSON.stringify({
        run: i + 1,
        bootMs: Math.round(boot),
        rufloMs: Math.round(performance.now() - probe),
        diskRequests: timings.length,
        diskBytes: timings.reduce((a, b) => a + b, 0),
      }),
    );
    await page.context().close();
  }
} finally {
  await browser.close();
}
