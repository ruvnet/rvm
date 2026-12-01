import { test, expect } from "@playwright/test";
test("Command palette opens a sample and runs it in the Unkernel guest", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#commands").click();
  await page.getByRole("searchbox", { name: "Find a command" }).fill("example");
  await page.keyboard.press("Enter");
  await expect(page.locator("#source-code")).toHaveValue(/from "node:os"/);
  await page.keyboard.press("Control+k");
  await page.locator("#command-filter").fill("Boot workspace");
  await page.keyboard.press("Enter");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.click("#tab-editor");
  await page.click("#run-js");
  await expect(page.locator("#run-output")).toContainText("Linux arm64", {
    timeout: 45000,
  });
  await expect(page.locator("#run-result")).toContainText("Exit 0");
  await page.fill("#source-code", 'throw Error("runner diagnostic")');
  await page.click("#run-js");
  await expect(page.locator("#run-output")).toContainText("runner diagnostic");
  await expect(page.locator("#run-result")).toContainText("Run failed");
});

test("One click starts a guest and runs the sample, while edited samples await a manual run", async ({
  page,
}) => {
  await page.goto("/");
  await page.click("#try-example");
  await expect(page.locator("#run-output")).toContainText("Linux arm64", {
    timeout: 90000,
  });
  await page.fill("#source-code", 'console.log("edited example")');
  await page.click("#tab-operations");
  await page.click("#try-example");
  await expect(page.locator("#run-result")).toContainText(
    "Your example has edits",
  );
  await expect(page.locator("#run-output")).toBeHidden();
});
