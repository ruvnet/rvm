import { expect, test } from "@playwright/test";

test("Composer previews the active selection and reports an unavailable guest", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("tab", { name: "Code editor" }).click();
  const code = page.locator("#source-code");
  await code.fill("const first = 1;\nconst second = 2;\nconst third = 3;");
  await code.evaluate((input) => {
    input.setSelectionRange(17, 34);
    input.dispatchEvent(new Event("select"));
  });
  await page.selectOption("#task-intent", "review");
  await page.fill("#instruction", "Check this assignment");
  await page.locator("#task-preview summary").click();
  await expect(page.locator("#task-prompt")).toContainText("Review the code.");
  await expect(page.locator("#task-prompt")).toContainText(
    "Check this assignment",
  );
  await expect(page.locator("#task-prompt")).toContainText("const second = 2;");
  await expect(page.locator("#task-prompt")).not.toContainText("first =");
  await expect(page.locator("#task-context")).toContainText("lines 2–2");
  await page.getByRole("button", { name: "Ask in terminal" }).click();
  await expect(page.locator("#task-handoff")).toHaveAttribute(
    "data-state",
    "blocked",
  );
  await expect(page.locator("#tab-editor")).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("A guest CLI connection produces a contextual task receipt", async ({
  page,
}) => {
  await page.goto("/");
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.click("#tab-editor");
  await page.fill("#source-code", "export const count = 4;");
  await page.fill("#instruction", "Suggest two tests for count.");
  await page.selectOption("#task-intent", "test");
  await page.getByRole("button", { name: "Ask in terminal" }).click();
  await expect(page.locator("#task-handoff")).toHaveAttribute(
    "data-state",
    "connected",
    { timeout: 90000 },
  );
  await expect(page.locator("#tab-operations")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.click("#tab-editor");
  await expect(page.locator("#task-handoff")).toContainText("Codex terminal");
  await expect(page.locator("#task-handoff")).toContainText("notes.md");
});

test("Workspace deep links survive reload, native section links and history traversal", async ({
  page,
}) => {
  await page.goto("/#editor");
  await expect(page.locator("#tab-editor")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.click("#tab-changes");
  await expect(page).toHaveURL(/#changes$/);
  await page.reload();
  await expect(page.locator("#tab-changes")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.click('nav a[href="#memory"]');
  await expect(page).toHaveURL(/#memory$/);
  await expect(page.locator("#tab-operations")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".crumb b")).toHaveText("Memory");
  await page.goBack();
  await expect(page.locator("#tab-changes")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.goBack();
  await expect(page.locator("#tab-editor")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.goForward();
  await expect(page.locator("#tab-changes")).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
