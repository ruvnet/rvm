import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import loadRvf from "@ruvector/rvf-wasm";

async function emptyStore(dimensions) {
  const api = await loadRvf(),
    store = api.rvf_store_create(dimensions, 0);
  const size = Math.abs(api.rvf_store_export(store, 0, 0)),
    ptr = api.rvf_alloc(size);
  try {
    api.rvf_store_export(store, ptr, size);
    return Buffer.from(new Uint8Array(api.memory.buffer, ptr, size));
  } finally {
    api.rvf_free(ptr, size);
    api.rvf_store_close(store);
  }
}

test("Memory validates both stores and detects a changed guest RVF", async ({
  page,
}) => {
  await page.goto("/#memory");
  await page.click("#inspect-stores");
  await expect(page.locator("#rvf-checkpoint [data-summary]")).toHaveText(
    "No device checkpoint",
  );
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.locator('nav a[href="#memory"]').click();
  const original = await emptyStore(2);
  async function importStore(bytes) {
    await page
      .locator("#file")
      .setInputFiles({
        name: "empty.rvf",
        mimeType: "application/octet-stream",
        buffer: bytes,
      });
    await expect(page.locator("#notice")).toHaveText(
      "0 vectors in ~/memory.rvf",
    );
  }
  await importStore(original);
  await page.click("#checkpoint");
  await expect(page.locator("#notice")).toHaveText(
    "RVF checkpoint saved on this device",
  );
  await page.click("#inspect-stores");
  await expect(page.locator("#rvf-comparison")).toContainText("Stores match.");
  for (const id of ["rvf-guest", "rvf-checkpoint"]) {
    await expect(page.locator("#" + id + " [data-vectors]")).toHaveText("0");
    await expect(page.locator("#" + id + " [data-bytes]")).toHaveText(
      String(original.byteLength),
    );
    await expect(page.locator("#" + id + " [data-digest]")).toHaveText(
      createHash("sha256").update(original).digest("hex"),
    );
  }
  await importStore(await emptyStore(3));
  await page.click("#inspect-stores");
  await expect(page.locator("#rvf-comparison")).toContainText("Stores differ.");
});

test("Activity filters actual session events and exports the visible rows", async ({
  page,
}) => {
  await page.goto("/#activity");
  await expect(page.locator("#activity-export")).toBeDisabled();
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.locator('nav a[href="#activity"]').click();
  await page.selectOption("#activity-source", "Runtime");
  await page.fill("#activity-search", "ready");
  await expect(page.locator("#events li:visible")).toHaveCount(1);
  const downloading = page.waitForEvent("download");
  await page.click("#activity-export");
  const file = await downloading;
  const exported = JSON.parse(await readFile(await file.path(), "utf8"));
  expect(exported.events).toEqual([
    { time: expect.any(String), source: "Runtime", message: "Runtime ready" },
  ]);
  expect(Date.parse(exported.events[0].time)).toBeGreaterThan(0);
  await page.fill("#activity-search", "no matches for this filter");
  await expect(page.locator("#activity-export")).toBeDisabled();
});
