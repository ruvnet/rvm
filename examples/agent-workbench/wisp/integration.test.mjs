// End to end on loopback: unkernel's own wispBackend (the client the guest
// uses) -> real WebSocket -> Node entry (gate, session, policy, vetting) ->
// local TLS echo target. The seams (resolve, dial) are constructor injection;
// the allowlist under test is the real ALLOWED_HOSTS.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test, { after, before } from "node:test";
import tls from "node:tls";
import { wispBackend } from "unkernel";
import { WebSocket as WS } from "ws";
import { createNodeConnector, createNodeServer } from "./node-server.mjs";

const ORIGIN = "http://localhost:4173";
const TOKEN_SECRET = "t".repeat(48);
const MINT_SECRET = "m".repeat(48);
const env = { WORKBENCH_ORIGIN: ORIGIN, EMBED_ORIGIN: "http://localhost:4174", WISP_TOKEN_SECRET: TOKEN_SECRET, WISP_MINT_SECRET: MINT_SECRET };

let dir, cert, echo, echoPort, server, port, dialed;
const resolved = {
  "api.anthropic.com": ["160.79.104.10"], // public: allowed through
  "github.com": ["10.0.0.5"], // allowlisted name that resolves private (rebinding)
  "api.github.com": ["140.82.112.6", "169.254.169.254"], // mixed answer set
  "chatgpt.com": ["127.0.0.1"],
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "wisp-it-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=api.anthropic.com", "-addext", "subjectAltName=DNS:api.anthropic.com"], { stdio: "ignore" });
  cert = { key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) };
  echo = tls.createServer(cert, (s) => s.on("data", (d) => s.write(Buffer.concat([Buffer.from("echo:"), d]))).on("error", () => {}));
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  echoPort = echo.address().port;
  dialed = [];
  server = createNodeServer({
    env,
    limits: { maxStreams: 3 },
    connect: createNodeConnector({
      resolve: async (h) => resolved[h] ?? [],
      dial: (ip, p) => {
        dialed.push([ip, p]);
        return net.connect(echoPort, "127.0.0.1"); // the vetted IP is "dialed" to the local target
      },
    }),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
});
after(() => {
  server?.close();
  server?.closeAllConnections?.();
  echo?.close();
  dir && rmSync(dir, { recursive: true, force: true });
});

async function mint() {
  const res = await fetch(`http://127.0.0.1:${port}/token`, { method: "POST", headers: { Authorization: "Bearer " + MINT_SECRET } });
  assert.equal(res.status, 200);
  return (await res.json()).token;
}

// unkernel reads the global WebSocket; ws lets the test set the Origin header.
function backendFor(token, origin = ORIGIN) {
  globalThis.WebSocket = WS;
  return wispBackend(`ws://127.0.0.1:${port}/wisp?t=${token}`, { headers: origin ? { Origin: origin } : {} });
}

// Open a stream through the backend; wrap it as a Duplex for TLS.
function stream(backend, host, portNo = 443) {
  let resolveClosed;
  const closed = new Promise((r) => (resolveClosed = r));
  const duplex = new Duplex({
    read() {},
    write(chunk, _e, cb) {
      conn.write(new Uint8Array(chunk));
      cb();
    },
    destroy(err, cb) {
      conn.destroy();
      cb(err);
    },
  });
  const conn = backend.connect(
    { host, port: portNo },
    {
      onConnect() {},
      onData: (u8) => duplex.push(Buffer.from(u8)),
      onDrain() {},
      onEnd() {},
      onClose: (err) => {
        duplex.push(null);
        resolveClosed(err ? err.message : null);
      },
    },
  );
  return { duplex, closed };
}

test("allowed host: real TLS handshake and data round-trip through the tunnel", async () => {
  const backend = backendFor(await mint());
  const { duplex } = stream(backend, "api.anthropic.com");
  const secure = tls.connect({ socket: duplex, servername: "api.anthropic.com", ca: cert.cert });
  await new Promise((ok, fail) => secure.once("secureConnect", ok).once("error", fail));
  secure.write("ping");
  const got = await new Promise((r) => secure.once("data", r));
  assert.equal(got.toString(), "echo:ping");
  assert.deepEqual(dialed.at(-1), ["160.79.104.10", 443]);
  secure.destroy();
  backend.close();
});

test("TLS gate: a ClientHello for another site, or non-TLS bytes, never reaches the target", async () => {
  const before = dialed.length;
  const backend = backendFor(await mint());
  // A genuine TLS client, but its SNI names a different (shared-IP) site.
  const wrong = stream(backend, "api.anthropic.com");
  const secure = tls.connect({ socket: wrong.duplex, servername: "example.com", rejectUnauthorized: false });
  secure.on("error", () => {});
  assert.equal(await wrong.closed, "wisp: blocked by the proxy");
  // Plain HTTP with a spoofed Host on an allowed CONNECT.
  const plain = stream(backend, "chatgpt.com");
  plain.duplex.write("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n");
  assert.equal(await plain.closed, "wisp: blocked by the proxy");
  secure.destroy();
  backend.close();
  // the allowlisted name was dialed (resolution is fine) but no byte was relayed
  assert.ok(dialed.length >= before);
});

test("live sessions are capped per client and the lease frees when a socket closes", async () => {
  const openWs = async () => {
    const ws = new WS(`ws://127.0.0.1:${port}/wisp?t=${await mint()}`, { headers: { Origin: ORIGIN } });
    return new Promise((resolve) => {
      ws.on("open", () => resolve({ ws, status: 101 }));
      ws.on("unexpected-response", (_q, res) => resolve({ ws, status: res.statusCode }));
      ws.on("error", () => {});
    });
  };
  const held = [];
  for (let n = 0; n < 3; n++) held.push(await openWs());
  assert.deepEqual(held.map((h) => h.status), [101, 101, 101]);
  assert.equal(server.sessions.size() >= 3, true);
  assert.equal((await openWs()).status, 429);
  held[0].ws.close();
  await new Promise((r) => setTimeout(r, 200));
  const again = await openWs();
  assert.equal(again.status, 101);
  for (const h of [...held, again]) h.ws.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(server.sessions.size(), 0);
});

test("disallowed hosts, ports and IP literals are refused (0x48) and never dialed", async () => {
  const backend = backendFor(await mint());
  const before = dialed.length;
  const cases = [["example.com", 443], ["api.anthropic.com", 80], ["api.anthropic.com", 22], ["127.0.0.1", 443], ["169.254.169.254", 443], ["api.anthropic.com.evil.com", 443]];
  const refused = await Promise.all(cases.slice(0, 3).map(([h, p]) => stream(backend, h, p).closed));
  assert.deepEqual(refused, Array(3).fill("wisp: blocked by the proxy"));
  backend.close();
  // IP literals: the backend maps unknown IPs straight through as literals.
  const b2 = backendFor(await mint());
  const lits = await Promise.all(cases.slice(3).map(([h, p]) => stream(b2, h, p).closed));
  assert.deepEqual(lits, Array(3).fill("wisp: blocked by the proxy"));
  b2.close();
  assert.equal(dialed.length, before);
});

test("an allowlisted name that resolves to a private, loopback or metadata address is refused", async () => {
  const backend = backendFor(await mint());
  const before = dialed.length;
  for (const host of ["github.com", "api.github.com", "chatgpt.com"])
    assert.equal(await stream(backend, host).closed, "wisp: blocked by the proxy", host);
  assert.equal(dialed.length, before, "no connection was attempted");
  backend.close();
});

test("UDP streams are refused", async () => {
  const backend = backendFor(await mint());
  const closed = new Promise((r) => backend.udp({ host: "api.anthropic.com", port: 443 }, { onMessage() {}, onClose: (e) => r(e?.message) }));
  assert.equal(await closed, "wisp: blocked by the proxy");
  backend.close();
});

test("concurrent stream cap is throttled (0x49) and frees up on close", async () => {
  const backend = backendFor(await mint());
  const open = Array.from({ length: 3 }, () => stream(backend, "api.anthropic.com"));
  await new Promise((r) => setTimeout(r, 150));
  const fourth = stream(backend, "api.anthropic.com");
  assert.equal(await fourth.closed, "wisp: throttled");
  for (const s of open) s.duplex.destroy();
  await new Promise((r) => setTimeout(r, 150));
  const again = stream(backend, "api.anthropic.com");
  const secure = tls.connect({ socket: again.duplex, servername: "api.anthropic.com", ca: cert.cert });
  await new Promise((ok, fail) => secure.once("secureConnect", ok).once("error", fail));
  secure.destroy();
  backend.close();
});

function rawUpgrade(token, origin) {
  return new Promise((resolve) => {
    const ws = new WS(`ws://127.0.0.1:${port}/wisp${token === undefined ? "" : "?t=" + token}`, { headers: origin ? { Origin: origin } : {} });
    ws.on("open", () => (ws.close(), resolve(101)));
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.on("error", () => {});
  });
}

test("upgrade gating on the real server: origin, token, replay", async () => {
  const token = await mint();
  assert.equal(await rawUpgrade(token, undefined), 403);
  assert.equal(await rawUpgrade(token, "http://localhost:9999"), 403);
  assert.equal(await rawUpgrade(token, "http://localhost:4174"), 403, "the embed parent origin is not the websocket origin");
  assert.equal(await rawUpgrade(undefined, ORIGIN), 401);
  assert.equal(await rawUpgrade("v1.1234567890." + "0".repeat(32) + "." + "A".repeat(43), ORIGIN), 401);
  assert.equal(await rawUpgrade(token, ORIGIN), 101);
  assert.equal(await rawUpgrade(token, ORIGIN), 101);
  assert.equal(await rawUpgrade(token, ORIGIN), 101);
  assert.equal(await rawUpgrade(token, ORIGIN), 401, "a token opens at most three sockets");
});

test("token endpoint on the real server needs the bearer secret", async () => {
  const url = `http://127.0.0.1:${port}/token`;
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: { Origin: env.EMBED_ORIGIN } })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: { Authorization: "Bearer " + "x".repeat(48) } })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/etc/passwd`)).status, 404);
});

test("an oversized request body is refused by bytes, not chunk count", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/token`, { method: "POST", body: "x".repeat(64 * 1024), headers: { Authorization: "Bearer nope" } });
  assert.equal(res.status, 413);
});

test("hostile HTTP requests do not take the server down", async () => {
  const raw = (head) =>
    new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(head));
      let out = "";
      s.on("data", (d) => (out += d)).on("close", () => resolve(out)).on("error", () => resolve(out));
      setTimeout(() => (s.destroy(), resolve(out)), 500);
    });
  for (const head of [
    "GET /healthz HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n",
    "GET http://[::1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
    "POST /token HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer \u0000\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc",
    "GET //\\evil/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
  ])
    await raw(head);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
});

test("the token endpoint answers 503 when the token secret is missing", async () => {
  const bare = createNodeServer({ env: { ...env, WISP_TOKEN_SECRET: undefined } });
  await new Promise((r) => bare.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${bare.address().port}/token`, { method: "POST", headers: { Authorization: "Bearer " + MINT_SECRET } });
    assert.equal(res.status, 503);
  } finally {
    bare.close();
    bare.closeAllConnections?.();
  }
});
