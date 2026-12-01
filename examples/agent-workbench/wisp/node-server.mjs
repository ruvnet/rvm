// Node entry for the allowlisted Wisp service: for a VM or Cloud Run host that
// can reach Cloudflare-fronted providers (OpenAI/ChatGPT, which a Worker's
// connect() cannot). It resolves the name ONCE, vets every answer against the
// private/loopback/metadata ranges, and dials the vetted IP literal, so DNS
// rebinding between check and connect is not possible. TLS is terminated by
// the platform in front (Cloud Run, a load balancer); bind to loopback by
// default.
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { embedParent } from "../embed-origin.mjs";
import { createNonceBook, createRateLimiter, createSessionBook, gateUpgrade } from "./gate.mjs";
import { RATE, attachSession, createHandler } from "./handler.mjs";
import { vetResolved } from "./policy.mjs";

const blocked = () => Object.assign(new Error("blocked"), { reason: "blocked" });

// resolve/dial are seams for tests only (constructor injection, never env).
export function createNodeConnector({
  resolve = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address),
  dial = (ip, port) => net.connect({ host: ip, port }),
  connectTimeoutMs = 10000,
} = {}) {
  return async ({ host, port }, handlers) => {
    const addrs = await resolve(host);
    if (!vetResolved(addrs).ok) throw blocked();
    let socket, lastErr;
    for (const ip of addrs) {
      try {
        socket = await new Promise((ok, fail) => {
          const s = dial(ip, port);
          const timer = setTimeout(() => {
            s.destroy();
            fail(Object.assign(new Error("timeout"), { reason: "timeout" }));
          }, connectTimeoutMs);
          s.once("connect", () => (clearTimeout(timer), ok(s)));
          s.once("error", (e) => (clearTimeout(timer), fail(e)));
        });
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!socket) throw lastErr ?? blocked();
    socket.setNoDelay(true);
    socket.on("data", (b) => handlers.onData(new Uint8Array(b.buffer, b.byteOffset, b.length)));
    socket.on("error", () => {});
    socket.on("close", (hadError) => handlers.onClose(hadError ? new Error("socket error") : undefined));
    return {
      write: (u8) =>
        new Promise((ok, fail) => socket.write(u8, (e) => (e ? fail(e) : ok()))),
      close: () => socket.destroy(),
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    };
  };
}

// env: WORKBENCH_ORIGIN, EMBED_ORIGIN, WISP_TOKEN_SECRET, WISP_MINT_SECRET,
// ALLOW_BROWSER_MINT, TOKEN_TTL_SECONDS, TRUST_PROXY ("1": use the right-most
// X-Forwarded-For entry, the one the nearest trusted proxy appended).
export function createNodeServer({ env = process.env, connect = createNodeConnector(), limits, now = () => Date.now() } = {}) {
  const rates = new Map();
  const rate = async (key, { limit, windowMs, overflow }) => {
    const id = limit + ":" + windowMs;
    if (!rates.has(id)) rates.set(id, createRateLimiter({ limit, windowMs, now, overflow }));
    return rates.get(id)(key);
  };
  const claim = createNonceBook({ now });
  const sessions = createSessionBook({ now, ttlMs: (limits?.maxSessionMs ?? 30 * 60 * 1000) + 5 * 60 * 1000 });
  const clientIp = (req) => {
    if (env.TRUST_PROXY === "1") {
      const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").pop().trim();
      if (xff) return xff;
    }
    return req.socket.remoteAddress ?? "unknown";
  };
  const deps = {
    rate,
    claim: async (n, e) => claim(n, e),
    peek: async (n) => claim.peek(n),
    acquire: async (key) => sessions.acquire(key),
    release: async (id) => sessions.release(id),
    connect,
    limits,
    now,
    upgrade: () => {
      throw new Error("upgrades are handled by the ws server");
    },
  };
  const handler = createHandler(deps);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 70000 });
  const server = http.createServer(async (req, res) => {
    try {
      await serve(req, res);
    } catch {
      // Never let one request become an unhandled rejection that ends the process.
      if (!res.headersSent) res.writeHead(400, { "Cache-Control": "no-store" });
      res.end();
    }
  });
  async function serve(req, res) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (k !== "cf-connecting-ip") headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    headers.set("CF-Connecting-IP", clientIp(req));
    const chunks = [];
    let bytes = 0;
    for await (const c of req) {
      bytes += c.length;
      if (bytes > 16 * 1024) return res.writeHead(413).end(); // no endpoint takes a body
      chunks.push(c);
    }
    // A fixed base: the Host header is attacker-controlled and unused.
    const request = new Request(new URL(req.url, "http://wisp.local"), {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    const out = await handler.fetch(request, env);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  }
  server.on("upgrade", async (req, socket, head) => {
    const refuse = (status, reason) => {
      socket.end("HTTP/1.1 " + status + " " + reason + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/wisp") return refuse(404, "Not Found");
      const verdict = await gateUpgrade(
        { origin: req.headers.origin, token: url.searchParams.get("t"), ip: clientIp(req) },
        {
          workbenchOrigin: embedParent(env.WORKBENCH_ORIGIN),
          secret: env.WISP_TOKEN_SECRET,
          now,
          rate: (key) => rate(key, RATE.upgrade),
          claim: deps.claim,
          peek: deps.peek,
          acquire: deps.acquire,
          release: deps.release,
        },
      );
      if (!verdict.ok) return refuse(verdict.status, verdict.reason);
      // Release the lease if the client vanishes before the upgrade completes.
      let upgraded = false;
      socket.once("close", () => upgraded || sessions.release(verdict.sessionId));
      wss.handleUpgrade(req, socket, head, (ws) => {
        upgraded = true;
        ws.binaryType = "arraybuffer";
        attachSession(ws, { ...deps, onEnd: () => sessions.release(verdict.sessionId) });
      });
    } catch {
      refuse(500, "Error");
    }
  });
  server.sessions = sessions; // exposed for tests
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createNodeServer();
  const port = Number(process.env.PORT) || 8080;
  server.listen(port, process.env.HOST || "127.0.0.1", () =>
    console.log("wisp egress listening on " + (process.env.HOST || "127.0.0.1") + ":" + port),
  );
}
