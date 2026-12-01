// Time from navigation to an actionable UI and from activation to verified guest stdout.
import { chromium } from "@playwright/test";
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
  for (let i = 0; i < Number(process.env.RUNS || 7); i++) {
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const start = performance.now();
    await p.goto(process.argv[2] || "http://127.0.0.1:4173");
    await p.waitForFunction(
      () => !!document.querySelector("#try-example")?.onclick,
    );
    const loaded = performance.now();
    await p.click("#try-example");
    await p.waitForFunction(
      () =>
        document
          .querySelector("#run-output")
          ?.textContent.includes("Linux arm64"),
      {},
      { timeout: 90000 },
    );
    console.log(
      JSON.stringify({
        sample: i + 1,
        loadMs: Math.round(loaded - start),
        clickToResultMs: Math.round(performance.now() - loaded),
        boot: await p.locator("#boot-timing").textContent(),
        runner: await p.locator("#run-result").textContent(),
        browser: browser.version(),
      }),
    );
    await p.close();
  }
} finally {
  await browser.close();
}
