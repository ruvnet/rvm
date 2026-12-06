import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [root, workbench] = process.argv.slice(2);
if (!root || !workbench)
  throw Error("Usage: node drill.mjs VERIFIED_ROOT PLAYWRIGHT_WORKBENCH");
const require = createRequire(resolve(workbench, "package.json"));
assert.equal(
  require("playwright-core/package.json").version,
  "1.65.1",
  "Unexpected browser driver version",
);
const { chromium } = require("playwright-core");
const server = spawn(
  "python3",
  [
    fileURLToPath(new URL("blackout.py", import.meta.url)),
    "serve",
    resolve(root),
  ],
  { stdio: ["ignore", "pipe", "inherit"] },
);
const denyProxy = createServer((_req, res) => {
  res.writeHead(403);
  res.end();
});
let rejectedPreview = 0;
denyProxy.on("connect", (req, socket) => {
  if (req.url === "rvm-mcpfs-preview.ruv.workers.dev:443") rejectedPreview++;
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
});
let browser;
try {
  const lines = createInterface({ input: server.stdout });
  const [line] = await Promise.race([
    once(lines, "line"),
    once(server, "exit").then(() => {
      throw Error("Local assets failed verification");
    }),
  ]);
  const { origin, assets, bytes } = JSON.parse(line);
  const listening = once(denyProxy, "listening");
  denyProxy.listen(0, "127.0.0.1");
  await listening;
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    proxy: {
      server: "http://127.0.0.1:" + denyProxy.address().port,
      bypass: "127.0.0.1",
    },
    args: [
      "--js-flags=--experimental-wasm-jspi",
      "--disable-quic",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const control = await context.newPage();
  await assert.rejects(
    control.goto("https://rvm-mcpfs-preview.ruv.workers.dev/", {
      timeout: 10000,
    }),
  );
  assert.ok(
    rejectedPreview > 0,
    "The blocking proxy did not witness the negative control",
  );
  await control.close();
  const offOrigin = new Set();
  context.on("request", (req) => {
    const u = new URL(req.url());
    if (
      ["http:", "https:", "ws:", "wss:"].includes(u.protocol) &&
      u.origin !== origin
    )
      offOrigin.add(u.origin);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  await page.goto(origin + "/?mcpfs=fixture#terminal");
  const pkg = await page.evaluate(async () => {
    const manifest = await (await fetch("/mcpfs/manifest.json")).json();
    const pinned =
      "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382";
    if (manifest.sha256 !== pinned) throw Error("Unexpected fixture release");
    const buf = await (
      await fetch("/mcpfs/" + pinned + ".tar.gz")
    ).arrayBuffer();
    return {
      bytes: buf.byteLength,
      sha256: Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", buf)),
        (n) => n.toString(16).padStart(2, "0"),
      ).join(""),
    };
  });
  assert.equal(pkg.bytes, 4459466);
  assert.equal(
    pkg.sha256,
    "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382",
  );
  const start = performance.now();
  await page.locator("#boot").click();
  await page.waitForFunction(
    () => document.querySelector("#state")?.textContent === "Ready",
  );
  const bootMs = Math.round(performance.now() - start);
  const nonce = randomBytes(8).toString("hex");
  await page.locator("#terminal textarea").focus();
  await page.keyboard.type(
    "printf 'RVM_%s ' " + nonce + "; cat /etc/debian_version",
  );
  await page.keyboard.press("Enter");
  const proof = await page.waitForFunction(
    (n) =>
      (
        document.querySelector("#terminal .xterm-accessibility-tree")
          ?.innerText || ""
      ).match(new RegExp("RVM_" + n + "\\s+(13(?:\\.\\d+)+)"))?.[1],
    nonce,
  );
  await page.locator("#fixture-mount").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#fixture-status")?.textContent ===
      "Mounted at /mnt/cognitum",
  );
  await page.locator("#fixture-verify").click();
  await page.waitForFunction(
    () =>
      document
        .querySelector("#fixture-status")
        ?.textContent.includes('"calls":100'),
    null,
    { timeout: 250000 },
  );
  const fixture = JSON.parse(
    await page.locator("#fixture-status").textContent(),
  );
  assert.equal(fixture.calls, 100);
  assert.equal(fixture.denied, true);
  assert.equal(fixture.resource, true);
  assert.equal(fixture.skill, true);
  await page.locator("#fixture-close").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#fixture-status")?.textContent ===
      "Unmounted. Fixture session ended.",
  );
  await page.locator("#stop").click();
  await page.waitForFunction(
    () => document.querySelector("#state")?.textContent === "Stopped",
  );
  assert.equal(offOrigin.size, 0, [...offOrigin].join(","));
  console.log(
    JSON.stringify({
      schema: 1,
      assets,
      bytes,
      cloudflareControlBlocked: true,
      offOriginRequests: 0,
      package: pkg,
      bootMs,
      debian: await proof.jsonValue(),
      fixture,
      unmounted: true,
      stopped: true,
    }),
  );
} finally {
  try {
    await browser?.close();
  } finally {
    server.kill();
    denyProxy.close();
  }
}
