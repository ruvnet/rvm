import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("Agents inspects a guest binary and Terminal searches and exports the PTY scrollback", async ({
  page,
}) => {
  await page.goto("/#agents");
  await expect(page.locator("#inspect-client")).toBeDisabled();
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.click("#inspect-client");
  await expect(page.locator("#client-version")).toContainText(/\d+\.\d+\.\d+/, {
    timeout: 45000,
  });
  await expect(page.locator("#client-path")).toContainText(/\/codex$/);
  await page.selectOption("#agent", "claude");
  await expect(page.locator("#client-inspection")).toBeHidden();
  await page.click("#inspect-client");
  await expect(page.locator("#client-path")).toContainText(/\/claude$/, {
    timeout: 45000,
  });
  await page.locator('nav a[href="#terminal"]').click();
  const terminal = page.locator(".xterm-helper-textarea");
  await terminal.focus();
  await page.keyboard.type("printf 'trace-%s\\n' first second");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-accessibility-tree")).toContainText(
    "trace-second",
  );
  await page.fill("#terminal-query", "trace-");
  await page.getByRole("button", { name: "Find next" }).click();
  await page.getByRole("button", { name: "Find previous" }).click();
  await expect(page.locator("#terminal-match-line")).toHaveText("trace-second");
  await terminal.focus();
  await page.keyboard.type("printf 'wrap-%0200d-finish\\n' 1");
  await page.keyboard.press("Enter");
  const wrapped = "wrap-" + "0".repeat(199) + "1-finish";
  await page.fill("#terminal-query", wrapped);
  await expect(async () => {
    await page.getByRole("button", { name: "Find next" }).click();
    await expect(page.locator("#terminal-match-line")).toHaveText(wrapped, {
      timeout: 250,
    });
  }).toPass({ timeout: 5000 });
  const waiting = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download transcript" }).click();
  const download = await waiting;
  expect(download.suggestedFilename()).toBe("rvm-terminal.txt");
  expect(await readFile(await download.path(), "utf8")).toContain(
    "trace-first\ntrace-second",
  );
});
