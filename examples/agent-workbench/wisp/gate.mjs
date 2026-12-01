// Admission control for the Wisp service: session tokens, origin checks, mint
// authorization and rate limits. Pure functions plus injected state, so the
// Worker (Durable Object state) and Node (in-memory state) share one gate.
import { TOKEN_RE } from "../public/net-config.js";

export const MAX_TTL_SECONDS = 3600;
export const DEFAULT_TTL_SECONDS = 1800;
// One token may open the WebSocket this many times (the guest network layer
// reconnects after a drop). Per-session caps apply to each open.
export const MAX_OPENS_PER_TOKEN = 3;

const enc = new TextEncoder();
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (u8) =>
  btoa(String.fromCharCode(...u8))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

// secret: a string from a Worker secret binding or a process variable. It is
// never logged, returned or embedded in an error.
export async function signToken(secret, { now = Date.now(), ttlSeconds = DEFAULT_TTL_SECONDS } = {}) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("token secret too short");
  const ttl = Math.min(MAX_TTL_SECONDS, Math.max(1, Math.floor(ttlSeconds)));
  const exp = Math.floor(now / 1000) + ttl;
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const body = "v1." + exp + "." + nonce;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body)));
  return { token: body + "." + b64url(sig), exp, nonce };
}

export async function verifyToken(secret, token, now = Date.now()) {
  if (typeof secret !== "string" || secret.length < 32) return { ok: false, reason: "no-secret" };
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return { ok: false, reason: "malformed" };
  const [v, exp, nonce, sig] = token.split(".");
  const raw = Uint8Array.from(
    atob(sig.replace(/-/g, "+").replace(/_/g, "/") + "="),
    (c) => c.charCodeAt(0),
  );
  if (b64url(raw) !== sig) return { ok: false, reason: "malformed" }; // non-canonical encoding
  const good = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    raw,
    enc.encode(v + "." + exp + "." + nonce),
  );
  if (!good) return { ok: false, reason: "bad-signature" };
  if (Number(exp) * 1000 <= now) return { ok: false, reason: "expired" };
  return { ok: true, nonce, exp: Number(exp) };
}

// Constant-time string compare via equal-length digests.
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all(
    [a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(s))))),
  );
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Sliding-window limiter. hit(key) is true when the call is within the limit.
export function createRateLimiter({ limit, windowMs, now = () => Date.now(), maxKeys = 10000 }) {
  const seen = new Map();
  return (key) => {
    const t = now();
    let stamps = (seen.get(key) ?? []).filter((x) => t - x < windowMs);
    if (stamps.length >= limit) {
      seen.set(key, stamps);
      return false;
    }
    stamps.push(t);
    seen.delete(key);
    seen.set(key, stamps);
    while (seen.size > maxKeys) seen.delete(seen.keys().next().value); // oldest first
    return true;
  };
}

// In-memory nonce book for tokens (Node entry; the Worker uses a Durable Object).
export function createNonceBook({ now = () => Date.now(), maxEntries = 10000 } = {}) {
  const opens = new Map();
  return (nonce, expSeconds) => {
    const t = now();
    for (const [k, v] of opens) if (v.exp * 1000 <= t) opens.delete(k);
    const entry = opens.get(nonce) ?? { exp: expSeconds, n: 0 };
    if (entry.n >= MAX_OPENS_PER_TOKEN) return false;
    entry.n++;
    opens.set(nonce, entry);
    while (opens.size > maxEntries) opens.delete(opens.keys().next().value);
    return true;
  };
}

// The WebSocket opens from the /bridge page, so its Origin is the WORKBENCH
// origin (where the bridge is served), not the embedding parent. Browsers set
// Origin truthfully, so this stops drive-by pages; a non-browser can forge it,
// which is why the signed token below is the real gate.
export function originMatches(origin, allowed) {
  return typeof origin === "string" && !!allowed && origin === allowed;
}

// ctx: { workbenchOrigin, secret, now, rate(key)->bool|Promise, claim(nonce,exp)->bool|Promise }
export async function gateUpgrade({ origin, token, ip }, ctx) {
  if (!ctx.secret) return { ok: false, status: 503, reason: "not-configured" };
  if (!originMatches(origin, ctx.workbenchOrigin))
    return { ok: false, status: 403, reason: "origin" };
  if (!(await ctx.rate("ws:" + ip))) return { ok: false, status: 429, reason: "rate" };
  const v = await verifyToken(ctx.secret, token, ctx.now?.() ?? Date.now());
  if (!v.ok) return { ok: false, status: 401, reason: "token-" + v.reason };
  if (!(await ctx.claim(v.nonce, v.exp))) return { ok: false, status: 401, reason: "token-spent" };
  return { ok: true, nonce: v.nonce };
}

// Mint authorization. The strong path is a bearer secret held only by the pro
// backend, which mints after it has authenticated its own user. The browser
// path (Origin == EMBED_ORIGIN, CORS) is OFF unless allowBrowserMint is set,
// and proves nothing against a script that forges Origin: it only rate-limits.
// The bearer path is trusted and unthrottled; failures and the browser path are
// limited per IP.
// ctx: { mintSecret, embedOrigin, allowBrowserMint, rate }
export async function authorizeMint({ authorization, origin, ip }, ctx) {
  if (!ctx.mintSecret) return { ok: false, status: 503, reason: "not-configured" };
  // A valid bearer is the pro backend minting for all its users from one IP, so
  // it is not rate limited here. Everything else (wrong secret, browser path)
  // counts against the per-IP budget, which bounds guessing the secret.
  const m = /^Bearer (\S{16,512})$/.exec(authorization ?? "");
  if (m && (await safeEqual(m[1], ctx.mintSecret))) return { ok: true, via: "bearer" };
  if (!(await ctx.rate("mint:" + ip))) return { ok: false, status: 429, reason: "rate" };
  if (ctx.allowBrowserMint && originMatches(origin, ctx.embedOrigin))
    return { ok: true, via: "browser-origin" };
  return { ok: false, status: 401, reason: "unauthorized" };
}
