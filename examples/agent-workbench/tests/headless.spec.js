import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("downloaded headless runner verifies Debian and executes a local workflow", async ({ page, baseURL }, info) => {
  await page.goto("/#terminal");
  const link = page.getByRole("link", { name: "Download headless runner", includeHidden: true });
  const runner = await page.request.get(await link.getAttribute("href"));
  expect(runner.ok()).toBe(true);
  const script = info.outputPath("workflow.mjs");
  const screenshot = info.outputPath("terminal.png");
  const entry = fileURLToPath(new URL("../public/headless.mjs", import.meta.url));
  expect(await runner.body()).toEqual(await readFile(entry));
  await writeFile(script, 'export default async ({ page }) => page.title();');
  const { stdout } = await promisify(execFile)(process.execPath, [
    entry,
    "--url", baseURL, "--script", script, "--screenshot", screenshot,
  ], { timeout: 120000 });
  const receipt = JSON.parse(stdout);
  expect(receipt.debianVersion).toMatch(/^\d+\.\d+/);
  expect(receipt.result).toContain("Terminal");
  expect((await stat(screenshot)).size).toBeGreaterThan(1000);
});
