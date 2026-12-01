import { test, expect } from "@playwright/test";

test("Two guest terminal peers exchange authenticated WireGuard traffic and close together", async ({
  page,
}) => {
  await page.goto("/#terminal");
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.click("#wg-create");
  await expect(page.locator("#wg-status")).toContainText(
    "handshakes verified",
    { timeout: 120000 },
  );
  const receipts = page.locator("#wg-receipt li");
  await expect(receipts).toHaveCount(2);
  const first = await receipts.allTextContents();
  const keys = first.map(
    (row) => row.match(/public key ([A-Za-z0-9+/]{43}=)/)?.[1],
  );
  expect(keys.every(Boolean)).toBe(true);
  expect(keys[0]).not.toBe(keys[1]);
  const a = page.getByRole("tab", { name: "Peer A", exact: true }),
    b = page.getByRole("tab", { name: "Peer B", exact: true });
  await expect(b).toHaveAttribute("aria-selected", "true");
  await a.click();
  const input = page.locator("#terminal .xterm-helper-textarea");
  await input.focus();
  await page.keyboard.type(
    "id -u; curl -fsS --noproxy '*' http://10.77.0.2:8080/",
  );
  await page.keyboard.press("Enter");
  const transcript = page.locator("#terminal .xterm-accessibility-tree");
  await expect(transcript).toContainText("1000");
  await expect(transcript).toContainText("Peer-B 10.77.0.1");
  await page.click("#wg-verify");
  await expect(page.locator("#wg-status")).toContainText(
    "Bidirectional traffic",
  );
  const second = await receipts.allTextContents();
  expect(
    second.every(
      (s, i) =>
        Number(s.match(/RX (\d+)/)[1]) > Number(first[i].match(/RX (\d+)/)[1]),
    ),
  ).toBe(true);
  await page.evaluate(() => {
    document.getElementById("wg-verify").click();
    document.getElementById("close-terminal").click();
  });
  await expect(page.locator("#wg-status")).toHaveText(
    "WireGuard peers closed.",
  );
  await expect(a).toHaveCount(0);
  await expect(b).toHaveCount(0);
  await expect(page.locator("#wg-create")).toBeEnabled();
  await page.click("#wg-create");
  await expect(page.locator("#wg-status")).toContainText(
    "handshakes verified",
    { timeout: 90000 },
  );
  expect(await receipts.first().textContent()).not.toContain(keys[0]);
  await page.click("#wg-close");
  await expect(page.locator("#wg-status")).toHaveText(
    "WireGuard peers closed.",
  );
});
