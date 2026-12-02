import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("input typed before PTY attachment stays ordered and belongs to its tab", async ({
  page,
}) => {
  // Gate the next real Linux spawn while leaving xterm and tab switching live.
  await page.route("**/kernel/web.mjs", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
        export * from "/kernel/web.mjs?real";
        import { createKernel as boot } from "/kernel/web.mjs?real";
        export async function createKernel(options) {
          const vm = await boot(options);
          const spawn = vm.spawn.bind(vm);
          vm.spawn = (...args) => {
            window.lastSpawn = Promise.resolve(window.holdPty).then(() => spawn(...args));
            return window.lastSpawn;
          };
          return vm;
        }
      `,
    }),
  );
  await page.goto("/#terminal");
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.evaluate(() => {
    window.holdPty = new Promise((release) => (window.releasePty = release));
  });
  await page.locator("#new-terminal").click();
  const tabs = page.locator("#session-tabs").getByRole("tab");
  const screen = page.locator("#terminal .xterm-accessibility-tree");
  await page.keyboard.type("value='Queued  left");
  await tabs.first().click();
  await page.keyboard.type("printf 'ACTIVE_%s\\n' only");
  await page.keyboard.press("Enter");
  await expect(screen).toContainText("ACTIVE_only");
  await tabs.nth(1).click();
  await page.keyboard.type(" Right!x");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(`'; printf 'READ[%s]\\n' "$value"`);
  await page.keyboard.press("Enter");
  // Attach while a different tab owns focus. A shared queue would leak input.
  await tabs.first().click();
  await page.evaluate(async () => {
    window.releasePty();
    await window.lastSpawn;
  });
  await tabs.nth(1).click();
  await expect(screen).toContainText(/READ\[Queued[ \u00a0]{2}left[ \u00a0]Right!\]/);
  await expect(screen).not.toContainText("ACTIVE_only");
  await tabs.first().click();
  await expect(screen).not.toContainText("READ[Queued");
  await page.locator("#stop").click();
});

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
