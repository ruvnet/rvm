import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";
const url = process.argv[2];
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--js-flags=--experimental-wasm-jspi"],
});
try {
  for (const agent of ["codex", "claude"]) {
    const p = await browser.newPage();
    writeFileSync(process.env.RVM_PHASE, "boot");
    await p.goto(url);
    await p.click("#boot");
    await p.waitForFunction(
      () => document.querySelector("#state").textContent === "Ready",
    );
    writeFileSync(process.env.RVM_PHASE, agent);
    await p.selectOption("#agent", agent);
    await p.click("#launch");
    await p.waitForFunction(
      (a) =>
        document.querySelector("#notice").textContent ===
        a + " terminal connected",
      agent,
      { timeout: 120000 },
    );
    // Include initial PTY render. An offline client may then return to its shell.
    await p.waitForTimeout(3500);
    await p.context().close();
  }
} finally {
  await browser.close();
}
