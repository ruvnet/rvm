// Workbench -> WSS -> synthetic HTTP reply. This fixture never dials a destination.
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const workbench = resolve(process.argv[2] || "");
assert.ok(
  process.argv[2] && process.env.CHROMIUM_PATH,
  "Usage: CHROMIUM_PATH=/path/to/chrome node wisp-fixture.mjs PATH_TO_PREPARED_WORKBENCH",
);
const require = createRequire(join(workbench, "package.json"));
assert.equal(require("playwright-core/package.json").version, "1.65.1");
const { chromium } = require("playwright-core");
const { wsServer: WSS } = require(
  join(
    dirname(require.resolve("playwright-core/package.json")),
    "lib/utilsBundle.js",
  ),
);
const dir = mkdtempSync(join(tmpdir(), "rvm-wisp-fixture-")),
  key = join(dir, "key.pem"),
  cert = join(dir, "cert.pem");
const nonce = randomBytes(12).toString("hex");
const path = "/wisp/" + nonce,
  origin = "http://127.0.0.1:4188";
let server, ws, browser, host;
const counts = { accepted: 0, denied: 0, responses: 0 };
function packet(type, id, payload) {
  const buf = Buffer.alloc(5 + payload.length);
  buf[0] = type;
  buf.writeUInt32LE(id, 1);
  buf.set(payload, 5);
  return buf;
}
try {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const pub = createPublicKey(readFileSync(cert)).export({
    format: "der",
    type: "spki",
  });
  const spki = createHash("sha256").update(pub).digest("base64");
  server = createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (_q, s) => s.writeHead(404).end(),
  );
  ws = new WSS({ noServer: true, maxPayload: 8192 });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== path || req.headers.origin !== origin) {
      socket.destroy();
      return;
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      const streams = new Map();
      client.on("message", (raw) => {
        if (raw.length < 5) {
          client.close();
          return;
        }
        const id = raw.readUInt32LE(1);
        if (raw[0] === 1) {
          if (
            raw.length >= 8 &&
            raw[5] === 1 &&
            raw.readUInt16LE(6) === 8080 &&
            raw.subarray(8).toString() === "192.0.2.101" &&
            streams.size < 2
          ) {
            counts.accepted++;
            streams.set(id, "");
          } else {
            counts.denied++;
            client.send(packet(4, id, [0x48]));
          }
        } else if (raw[0] === 2 && streams.has(id)) {
          const req = streams.get(id) + raw.subarray(5).toString();
          if (req.length > 4096) {
            client.close();
            return;
          }
          if (!req.includes("\r\n\r\n")) {
            streams.set(id, req);
            return;
          }
          streams.delete(id);
          if (req.startsWith("GET /proof HTTP/1.")) {
            // The nonce is never present in the guest command or disk image.
            const body = "RVM_WISP_" + nonce + "\n";
            client.send(
              packet(
                2,
                id,
                Buffer.from(
                  "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: " +
                    body.length +
                    "\r\n\r\n" +
                    body,
                ),
              ),
            );
            counts.responses++;
          }
          client.send(packet(4, id, [2]));
        } else if (raw[0] === 4) {
          streams.delete(id);
        }
      });
      client.send(packet(3, 0, [8, 0, 0, 0]));
    });
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  host = spawn(process.execPath, ["server.mjs"], {
    cwd: workbench,
    env: { ...process.env, PORT: "4188" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await Promise.race([
    once(host.stdout, "data"),
    once(host, "exit").then(() => {
      throw Error("Local workbench failed to start");
    }),
  ]);
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: [
      "--js-flags=--experimental-wasm-jspi",
      "--disable-quic",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--ignore-certificate-errors-spki-list=" + spki,
    ],
  });
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(90000);
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    return u.origin === origin || !["http:", "https:"].includes(u.protocol)
      ? route.continue()
      : route.abort();
  });
  await page.goto(origin + "/#network");
  await page
    .locator("#proxy")
    .fill("wss://127.0.0.1:" + server.address().port + path);
  await page.locator("#boot").click();
  await page.waitForFunction(
    () => document.querySelector("#state").textContent === "Ready",
  );
  await page.goto(origin + "/#terminal");
  await page.locator("#terminal textarea").focus();
  await page.keyboard.type(
    "curl -fsS --noproxy '*' --max-time 5 http://192.0.2.101:8080/proof",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (n) =>
      (
        document.querySelector("#terminal .xterm-accessibility-tree")
          .innerText || ""
      ).includes("RVM_WISP_" + n),
    nonce,
    { timeout: 15000 },
  );
  await page.keyboard.type(
    "curl -fsS --noproxy '*' --max-time 3 http://192.0.2.102:8080/proof; printf 'DENIED_%s\\n' \"$?\"",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () =>
      /DENIED_[1-9]\d*/.test(
        document.querySelector("#terminal .xterm-accessibility-tree")
          .innerText || "",
      ),
    undefined,
    { timeout: 12000 },
  );
  assert.ok(
    counts.accepted >= 1 && counts.responses === 1 && counts.denied >= 1,
  );
  await page.locator("#stop").click();
  await page.waitForFunction(
    () => document.querySelector("#state").textContent === "Stopped",
  );
  console.log(
    JSON.stringify({
      guestWisp: true,
      tlsPinned: true,
      fixtureOnly: true,
      denial: true,
      stopped: true,
      ...counts,
    }),
  );
} finally {
  await browser?.close();
  host?.kill();
  for (const sock of ws?.clients ?? []) sock.terminate();
  ws?.close();
  server?.close();
  rmSync(dir, { recursive: true, force: true });
}
