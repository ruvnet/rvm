import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import loadRvf from "@ruvector/rvf-wasm";
test("Debian PTY, binary RVF round trip, Ruflo discovery and actual tool call", async ({
  page,
}) => {
  page.on("pageerror", (e) => console.error(e));
  await page.goto("/");
  await page.getByRole("button", { name: "Boot workspace" }).click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  const api = await loadRvf();
  const store = api.rvf_store_create(2, 0);
  const vec = api.rvf_alloc(8),
    id = api.rvf_alloc(8);
  new Float32Array(api.memory.buffer, vec, 2).set([1, 0]);
  new DataView(api.memory.buffer).setBigUint64(id, 1n, true);
  api.rvf_store_ingest(store, vec, id, 1);
  const size = Math.abs(api.rvf_store_export(store, 0, 0));
  const ptr = api.rvf_alloc(size);
  api.rvf_store_export(store, ptr, size);
  const fixture = Buffer.from(new Uint8Array(api.memory.buffer, ptr, size));
  api.rvf_store_close(store);
  for (const [p, n] of [
    [vec, 8],
    [id, 8],
    [ptr, size],
  ])
    api.rvf_free(p, n);
  await page.locator("#file").setInputFiles({
    name: "fixture.rvf",
    mimeType: "application/octet-stream",
    buffer: fixture,
  });
  await expect(page.locator("#notice")).toHaveText("1 vector in ~/memory.rvf");
  await page.click("#checkpoint");
  await expect(page.locator("#notice")).toHaveText(
    "RVF checkpoint saved on this device",
  );
  await page.reload();
  await page.click("#boot");
  await expect(page.locator("#notice")).toHaveText("RVF checkpoint restored", {
    timeout: 90000,
  });
  const downloading = page.waitForEvent("download");
  await page.getByText("Export guest RVF").click();
  const download = await downloading;
  expect(await readFile(await download.path())).toEqual(fixture);
  await page.getByText("Test Ruflo MCP").click();
  await expect(page.locator("#notice")).not.toHaveText(
    "Calling Ruflo agent_list…",
    { timeout: 240000 },
  );
  await expect(page.locator("#notice")).toHaveText("Ruflo tool call verified");
  const probe = page.locator("#probe");
  await expect(probe).toHaveAttribute("data-request-id", "3");
  await probe.click();
  await expect(probe).toHaveAttribute("data-request-id", "4");
  await expect(page.locator("#calls")).toHaveText("2");
  await expect(page.locator("#latency")).toHaveText(/^\d+(?:\.\d+)? (?:ms|s)$/);
  await expect(page.locator("#events")).toContainText(
    "Ruflo tool call verified",
  );
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.locator("#state")).toHaveText("Stopped");
});

for (const [agent, label] of [
  ["codex", "OpenAI Codex"],
  ["claude", "Claude Code"],
  ["copilot", "GitHub Copilot"],
]) {
  test(
    label + " registers Ruflo and opens an interactive guest terminal",
    async ({ page }) => {
      await page.goto("/");
      await page.click("#boot");
      await expect(page.locator("#state")).toHaveText("Ready", {
        timeout: 90000,
      });
      await page.selectOption("#agent", agent);
      await page.click("#launch");
      await expect(page.locator("#notice")).toHaveText(
        agent + " terminal connected",
        { timeout: 90000 },
      );
      await page.click("#stop");
      await expect(page.locator("#state")).toHaveText("Stopped");
    },
  );
}

test("Claude calls Ruflo and writes its response through the guest terminal", async ({
  page,
}) => {
  const fixture = await readFile(
    new URL("./provider-fixture.mjs", import.meta.url),
  );
  await page.goto("/");
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  const lines = fixture
    .toString("base64")
    .match(/.{1,76}/g)
    .join("\n");
  const script =
    "base64 -d > /tmp/provider.mjs <<'RVM_EOF'\n" +
    lines +
    "\nRVM_EOF\nnode /tmp/provider.mjs\n";
  await page.locator(".xterm-helper-textarea").evaluate((input, script) => {
    const data = new DataTransfer();
    data.setData("text/plain", script);
    input.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
    );
  }, script);
  await expect(page.locator(".xterm-accessibility-tree")).toContainText(
    "Verified Claude → Ruflo → agents.json",
    { timeout: 220000 },
  );
});

test("Cloudflare embed boots with isolation and supports immutable range reads", async ({
  page,
  request,
}) => {
  test.skip(
    !process.env.E2E_BASE_URL,
    "The embed uses the Cloudflare delivery manifest.",
  );
  await page.goto("/embed");
  const frame = page.frameLocator('iframe[title="RVM Linux agent workspace"]');
  await frame.getByRole("button", { name: "Boot workspace" }).click();
  await expect(frame.locator("#state")).toHaveText("Ready", {
    timeout: 120000,
  });
  expect(await frame.locator("body").evaluate(() => crossOriginIsolated)).toBe(
    true,
  );
  const release = await frame
    .locator('meta[name="rvm-release"]')
    .getAttribute("content");
  // Browser fetch uses the same transport as the embedded application.
  const ranges = await page.evaluate(async (release) => {
    const { disks } = await (await fetch(release)).json();
    const url = disks.tools.url + "?direct=1";
    const r = await fetch(url, { headers: { Range: "bytes=100-199" } });
    const invalid = await fetch(url, {
      headers: { Range: "bytes=" + disks.tools.size + "-" },
    });
    return [
      r.status,
      r.headers.get("Content-Range"),
      (await r.arrayBuffer()).byteLength,
      invalid.status,
      disks.tools.size,
    ];
  }, release);
  expect(ranges.slice(0, 4)).toEqual([
    206,
    "bytes 100-199/" + ranges[4],
    100,
    416,
  ]);
});

test("Editor drafts, tab navigation, guest saves and external edit detection", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("tab", { name: "Code editor" }).click();
  const buffer = await page.locator("#source-code").boundingBox();
  const toolbar = await page.locator(".editor-actions").boundingBox();
  expect(toolbar.y).toBeGreaterThanOrEqual(buffer.y + buffer.height - 1);
  await page.locator("#source-code").fill("const answer = 42;\n");
  await page.getByRole("tab", { name: "Changes" }).click();
  await expect(page.locator("#patch")).toContainText("+ const answer = 42;");
  await page.reload();
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.click("#tab-editor");
  await expect(page.locator("#source-code")).toHaveValue(
    "const answer = 42;\n",
  );
  await page.click("#write-file");
  await expect(page.locator("#editor-status")).toHaveText(
    "Saved ~/workspace/notes.md",
  );
  await page.click("#refresh-files");
  await page
    .locator("#guest-files")
    .getByRole("button", { name: "notes.md" })
    .click();
  await expect(page.locator("#editor-status")).toHaveText(
    "Opened ~/workspace/notes.md",
  );
  await page.fill("#filename", "other.txt");
  await page.locator("#open-form button").click();
  await expect(page.locator("#file-tabs")).toContainText("other.txt");
  await page
    .locator("#file-tabs button")
    .filter({ hasText: "notes.md" })
    .click();
  await page.click("#tab-operations");
  const terminal = page.locator(".xterm-helper-textarea");
  await terminal.focus();
  await page.keyboard.type("echo external > workspace/notes.md; echo edited");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-accessibility-tree")).toContainText(
    /edited\s*[$#]/,
  );
  await page.click("#tab-editor");
  await page.fill("#source-code", "local draft");
  await page.click("#write-file");
  await expect(page.locator("#editor-status")).toContainText(
    "Guest file changed",
  );
});

test("Editor sends a selected snippet to a guest coding client", async ({
  page,
}) => {
  await page.goto("/");
  await page.click("#boot");
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.click("#tab-editor");
  await page.fill("#source-code", "alpha beta");
  await page
    .locator("#source-code")
    .evaluate((el) => el.setSelectionRange(0, 5));
  await page.fill("#instruction", "Explain this selection");
  await page.selectOption("#editor-agent", "claude");
  await page.getByRole("button", { name: "Ask in terminal" }).click();
  await expect(page.locator("#notice")).toHaveText(
    "claude terminal connected",
    { timeout: 90000 },
  );
  await expect(page.locator("#tab-operations")).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
