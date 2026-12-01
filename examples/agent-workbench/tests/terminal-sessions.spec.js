import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("Terminal tabs keep independent live PTYs, scrollbacks and transcripts", async ({
  page,
}) => {
  await page.goto("/#terminal");
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  const tabs = page.locator("#session-tabs").getByRole("tab");
  await expect(tabs).toHaveCount(1);
  const screen = page.locator("#terminal .xterm-accessibility-tree");
  async function enter(line) {
    const input = page.locator("#terminal .xterm-helper-textarea");
    await input.focus();
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  // A blocked read in the first shell unblocks only after a different PTY writes to its pipe.
  await enter(
    "export OWNER=first; mkfifo /tmp/tab-test; read msg < /tmp/tab-test; echo received-$msg-$OWNER",
  );
  await page.click("#new-terminal");
  await expect(tabs).toHaveCount(2);
  await enter("echo hello > /tmp/tab-test; echo second=${OWNER:-unset}");
  await expect(screen).toContainText("second=unset", { timeout: 10000 });
  await expect(screen).not.toContainText("received-hello-first");
  await tabs.first().click();
  await expect(screen).toContainText("received-hello-first");
  const downloadPromise = page.waitForEvent("download");
  await page.click("#terminal-transcript");
  const download = await downloadPromise;
  expect(await readFile(await download.path(), "utf8")).not.toContain(
    "second=unset",
  );
  await page.click("#close-terminal");
  await expect(tabs).toHaveCount(1);
  await expect(screen).toContainText("second=unset");
  await page.click("#close-terminal");
  await expect(tabs).toHaveCount(0);
  await expect(page.locator("#state")).toHaveText("Ready");
  await page.click("#new-terminal");
  await enter("echo fresh-shell");
  await expect(screen).toContainText("fresh-shell");
  await page.click("#stop");
  await expect(tabs).toHaveCount(0);
  await expect(page.locator("#new-terminal")).toBeDisabled();
});
