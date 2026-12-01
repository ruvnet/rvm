import { test, expect } from "@playwright/test";

test("Tool tabs run the actual guest AI Defense engine, train ruv-fann and provision npm offline", async ({
  page,
}) => {
  await page.goto("/#terminal");
  const button = page.locator("#launch-terminal-tool");
  await expect(button).toBeDisabled();
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  const tabs = page.locator("#session-tabs").getByRole("tab");
  const output = page.locator("#terminal .xterm-accessibility-tree");
  async function launch(key, label) {
    await page.selectOption("#terminal-tool", key);
    await button.click();
    await expect(tabs.filter({ hasText: label })).toHaveAttribute(
      "aria-selected",
      "true",
      { timeout: 90000 },
    );
  }
  async function send(line) {
    await page.locator("#terminal .xterm-helper-textarea").focus();
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await launch("defense", "Ruflo AI Defense");
  await expect(output).toContainText("Ruflo AI Defense ready", {
    timeout: 45000,
  });
  await send("Review this example.");
  await expect(output).toContainText('"safe":true');
  await send("Contact test@example.com.");
  await expect(output).toContainText('"piiFound":true');
  await launch("fann", "ruv-fann");
  await expect(output).toContainText("ruv-fann ready (wasm", {
    timeout: 45000,
  });
  await send("predict 1 2 3");
  await expect(output).toContainText("Prediction: [3,5,7]");
  await send("train [[1,2],[2,4]]");
  await expect(output).toContainText('"initialLoss":1,"finalLoss":0.', {
    timeout: 30000,
  });
  await launch("latest", "npx ruflo@latest");
  await expect(output).toContainText("npx version 10.9.2", { timeout: 60000 });
  await expect(output).toContainText("Offline guest.");
  await send("command -v npx");
  await expect(output).toContainText("/usr/local/bin/npx");
  await expect(tabs).toHaveCount(4);
});
