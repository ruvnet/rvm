// Host-independent request handling for the Wisp service. The Worker entry
// (worker.mjs) and the Node entry (node-server.mjs) both use these, so the
// admission rules cannot drift between hosts.
import { embedParent } from "../embed-origin.mjs";
import { DEFAULT_TTL_SECONDS, authorizeMint, gateUpgrade, signToken } from "./gate.mjs";
import { createWispSession } from "./wisp.mjs";

export const RATE = Object.freeze({
  upgrade: { limit: 20, windowMs: 60000 }, // WebSocket opens per IP per minute
  // failed or browser-path mints per IP per minute; unknown keys share an overflow
  // bucket at capacity so a flood cannot lock everyone out
  mint: { limit: 10, windowMs: 60000, overflow: true },
});

const baseHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const text = (status, body = "", extra = {}) =>
  new Response(body || null, { status, headers: { ...baseHeaders, ...extra } });

// Wire a WebSocket-like socket (addEventListener, send, close) to a session.
export function attachSession(socket, { connect, limits, now, onLog, onEnd, setTimer = setInterval, clearTimer = clearInterval }) {
  const session = createWispSession({
    ws: socket,
    connect,
    limits,
    now,
    onLog,
  });
  const timer = setTimer(session.tick, 250);
  timer?.unref?.(); // Node: never keep the process alive for a tick
  let finished = false;
  const done = () => {
    clearTimer(timer);
    session.onClose();
    if (!finished) {
      finished = true;
      onEnd?.(); // releases the live-session lease exactly once
    }
  };
  // Workers default to Blob frames; ask for ArrayBuffer (found on workerd: a
  // Blob became an empty packet and every session died with 1002).
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", (e) => {
    // Wisp is binary only; anything but an ArrayBuffer is a protocol violation.
    if (!(e.data instanceof ArrayBuffer)) return socket.close(1003, "binary only");
    session.onMessage(new Uint8Array(e.data));
  });
  socket.addEventListener("close", done);
  socket.addEventListener("error", done);
  return session;
}

// deps: {
//   rate(key, {limit, windowMs}) -> Promise<boolean>,
//   claim(nonce, expSeconds) -> Promise<boolean>, peek(nonce) -> Promise<boolean> (read-only),
//   acquire(ipKey) -> Promise<id|null>, release(id) (live-session caps),
//   upgrade(request) -> { response, socket },   (host-specific WebSocket accept)
//   connect(target, handlers) -> Promise<conn>, (host-specific TCP dial)
//   now?, limits?, onLog?
// }
export function createHandler(deps) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const workbenchOrigin = embedParent(env.WORKBENCH_ORIGIN);
      const embedOrigin = embedParent(env.EMBED_ORIGIN);

      if (url.pathname === "/healthz" && request.method === "GET") return text(200, "ok");

      if (url.pathname === "/token") {
        const origin = request.headers.get("Origin");
        const browserMint = env.ALLOW_BROWSER_MINT === "1";
        const cors =
          browserMint && embedOrigin && origin === embedOrigin
            ? {
                "Access-Control-Allow-Origin": embedOrigin,
                "Access-Control-Allow-Methods": "POST",
                "Access-Control-Allow-Headers": "Authorization",
                Vary: "Origin",
              }
            : { Vary: "Origin" };
        if (request.method === "OPTIONS") return text(204, "", cors);
        if (request.method !== "POST") return text(405, "", { Allow: "POST, OPTIONS" });
        const verdict = await authorizeMint(
          { authorization: request.headers.get("Authorization"), origin, ip },
          {
            // A weak or reused mint secret is a misconfiguration: refuse to mint.
            mintSecret:
              typeof env.WISP_MINT_SECRET === "string" &&
              env.WISP_MINT_SECRET.length >= 32 &&
              env.WISP_MINT_SECRET !== env.WISP_TOKEN_SECRET
                ? env.WISP_MINT_SECRET
                : undefined,
            embedOrigin,
            allowBrowserMint: browserMint,
            rate: (key) => deps.rate(key, RATE.mint),
          },
        );
        if (!verdict.ok) return text(verdict.status, verdict.reason, cors);
        const ttl = Number(env.TOKEN_TTL_SECONDS) || DEFAULT_TTL_SECONDS;
        let signed;
        try {
          signed = await signToken(env.WISP_TOKEN_SECRET, {
            now: deps.now?.(),
            ttlSeconds: ttl,
          });
        } catch {
          return text(503, "not-configured", cors); // missing or short token secret
        }
        const { token, exp } = signed;
        return new Response(JSON.stringify({ token, exp }), {
          status: 200,
          headers: { ...baseHeaders, ...cors, "Content-Type": "application/json" },
        });
      }

      if (url.pathname === "/wisp") {
        if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
          return text(426, "websocket required", { Upgrade: "websocket" });
        const verdict = await gateUpgrade(
          { origin: request.headers.get("Origin"), token: url.searchParams.get("t"), ip },
          {
            workbenchOrigin,
            secret: env.WISP_TOKEN_SECRET,
            now: deps.now,
            rate: (key) => deps.rate(key, RATE.upgrade),
            claim: deps.claim,
            peek: deps.peek,
            acquire: deps.acquire,
            release: deps.release,
          },
        );
        if (!verdict.ok) {
          deps.onLog?.({ event: "upgrade-refused", reason: verdict.reason });
          return text(verdict.status, verdict.reason);
        }
        let upgraded;
        try {
          upgraded = deps.upgrade(request);
        } catch (err) {
          await deps.release(verdict.sessionId);
          throw err;
        }
        attachSession(upgraded.socket, { ...deps, onEnd: () => deps.release(verdict.sessionId) });
        return upgraded.response;
      }

      return text(404, "not found");
    },
  };
}
