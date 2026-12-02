import { parseArgs } from "node:util";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const usage = `Run the RVM workbench in headless Chromium.
  node headless.mjs [--url URL] [--script workflow.mjs] [--screenshot result.png]
  npm install --save-dev @playwright/test@1.65.1 && npx playwright install chromium

A local workflow exports an async default function receiving { page, terminal }.
Return JSON serializable data, or throw to signal failure. The guest is ready
before the workflow runs. CHROMIUM_PATH optionally selects a Chromium binary.`;

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: "string", default: "https://rvm.cognitum.one/" },
    script: { type: "string" }, screenshot: { type: "string" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) { console.log(usage); return; }
  const target = new URL(values.url);
  if (!["https:", "http:"].includes(target.protocol)) throw Error("Expected an HTTP or HTTPS workbench URL.");
  target.hash = "terminal";
  const workflow = values.script && (await import(pathToFileURL(resolve(values.script)).href)).default;
  if (values.script && typeof workflow !== "function") throw Error("The workflow must export a default function.");
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ["--js-flags=--experimental-wasm-jspi", ...(process.env.BENCH_PROXY_SPKI
      ? ["--ignore-certificate-errors-spki-list=" + process.env.BENCH_PROXY_SPKI] : [])],
    ...(process.env.BENCH_PROXY && { proxy: { server: process.env.BENCH_PROXY } }),
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(90000);
    await page.goto(target.href, { waitUntil: "domcontentloaded" });
    const start = performance.now();
    await page.locator("#boot").click();
    await page.waitForFunction(() => ["Ready", "Stopped"].includes(document.querySelector("#state")?.textContent));
    if ((await page.locator("#state").textContent()) !== "Ready")
      throw Error("Guest boot failed: " + (await page.locator(".health-advice").textContent()));
    const bootMs = Math.round(performance.now() - start);
    const terminal = page.locator("#terminal");
    const nonce = randomBytes(6).toString("hex");
    await terminal.locator("textarea").focus();
    await page.keyboard.type("printf 'RVM_%s ' " + nonce + "; cat /etc/debian_version");
    await page.keyboard.press("Enter");
    const proof = await page.waitForFunction((nonce) => {
      const screen = document.querySelector("#terminal .xterm-accessibility-tree")?.innerText || "";
      return screen.match(new RegExp("RVM_" + nonce + "\\s+(\\d+[.\\d]*)"))?.[1];
    }, nonce);
    const debianVersion = await proof.jsonValue();
    const result = workflow ? await workflow({ page, terminal }) : undefined;
    if (values.screenshot) await page.screenshot({ path: values.screenshot });
    console.log(JSON.stringify({ bootMs, debianVersion, result, screenshot: values.screenshot }));
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
