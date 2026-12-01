// Measure click to verified result inside the browser, excluding driver polling.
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
  for (let trial = 0; trial < Number(process.env.RUNS || 3); trial++) {
    const page = await browser.newPage();
    await page.goto(process.argv[2] || "http://127.0.0.1:4173");
    await page.click("#boot");
    await page.waitForFunction(
      () => document.querySelector("#state").textContent === "Ready",
      null,
      { timeout: 120000 },
    );
    const samples = await page.evaluate(
      async (count) => {
        const button = document.querySelector("#probe"),
          notice = document.querySelector("#notice"),
          rows = [];
        for (let i = 0; i < count; i++) {
          const start = performance.now();
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              observer.disconnect();
              reject(Error("Ruflo timeout"));
            }, 140000);
            const observer = new MutationObserver(() => {
              if (button.disabled) return;
              clearTimeout(timer);
              observer.disconnect();
              if (notice.textContent === "Ruflo tool call verified") resolve();
              else reject(Error(notice.textContent));
            });
            observer.observe(notice, {
              childList: true,
              subtree: true,
              characterData: true,
            });
            observer.observe(button, {
              attributes: true,
              attributeFilter: ["disabled"],
            });
            button.click();
          });
          rows.push({
            ms: Math.round((performance.now() - start) * 100) / 100,
            requestId: button.dataset.requestId || null,
          });
        }
        return rows;
      },
      Number(process.env.CALLS || 11),
    );
    console.log(JSON.stringify({ trial: trial + 1, samples }));
    await page.context().close();
  }
} finally {
  await browser.close();
}
