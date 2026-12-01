// Admission control for the Wisp service: session tokens, origin checks, mint
// authorization and rate limits. Pure functions plus injected state, so the
// Worker (Durable Object state) and Node (in-memory state) share one gate.
import { TOKEN_RE } from "../public/net-config.js";

export const MAX_TTL_SECONDS = 3600;
export const DEFAULT_TTL_SECONDS = 600;
// One token may open the WebSocket this many times (the guest network layer
// reconnects after a drop). Per-session caps apply to each open.
export const MAX_OPENS_PER_TOKEN = 3;
// ...and only within this long after its first open: a token that shows up in a
// log later cannot be replayed even while its expiry is still ahead.
export const REUSE_WINDOW_MS = 5 * 60 * 1000;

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
  // Tokens are minted with at most MAX_TTL_SECONDS; a longer life means a bug or
  // a key misuse, so refuse it rather than honour it.
  if (Number(exp) * 1000 > now + MAX_TTL_SECONDS * 1000) return { ok: false, reason: "ttl-too-long" };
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

// Per-IP key: IPv6 clients are limited per /64 (one subscriber holds the whole
// /64, so per-address keys would let one host rotate through 2^64 identities);
// IPv4-mapped IPv6 is keyed as the IPv4 address.
export function ipKey(ip) {
  const s = String(ip ?? "unknown").toLowerCase().split("%")[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return mapped[1];
  if (!s.includes(":")) return s;
  const [head, tail = ""] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = s.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((x) => x.padStart(4, "0")).join(":") + "::/64";
}

// Sliding-window limiter. hit(key) is true when the call is within the limit.
// At capacity it FAILS CLOSED for new keys (after dropping expired windows)
// rather than evicting old keys, so churn cannot reset anyone's limit.
// overflow: instead of refusing new keys at capacity, they share one bucket
// (for endpoints reachable without credentials, so a flood cannot lock out others).
export function createRateLimiter({ limit, windowMs, now = () => Date.now(), maxKeys = 10000, overflow = false }) {
  const seen = new Map();
  return (key) => {
    const t = now();
    if (!seen.has(key) && seen.size >= maxKeys) {
      for (const [k, v] of seen) if (!v.some((x) => t - x < windowMs)) seen.delete(k);
      if (seen.size >= maxKeys) {
        if (!overflow) return false;
        key = "\0overflow";
      }
    }
    const stamps = (seen.get(key) ?? []).filter((x) => t - x < windowMs);
    if (stamps.length >= limit) {
      seen.set(key, stamps);
      return false;
    }
    stamps.push(t);
    seen.set(key, stamps);
    return true;
  };
}

// In-memory nonce book for tokens (Node entry; the Worker persists these in
// Durable Object storage). Fails closed when full instead of evicting, which
// would let an old token be replayed.
export function createNonceBook({ now = () => Date.now(), maxEntries = 10000 } = {}) {
  const opens = new Map();
  const spent = (e, t) => e.n >= MAX_OPENS_PER_TOKEN || t - e.first > REUSE_WINDOW_MS;
  const claim = (nonce, expSeconds) => {
    const t = now();
    if (!opens.has(nonce) && opens.size >= maxEntries)
      for (const [k, v] of opens) if (v.exp * 1000 <= t) opens.delete(k);
    const entry = opens.get(nonce);
    if (!entry && opens.size >= maxEntries) return false;
    const e = entry ?? { exp: expSeconds, n: 0, first: t };
    if (spent(e, t)) return false;
    e.n++;
    opens.set(nonce, e);
    return true;
  };
  // Read-only: false when the token is already spent or past its reuse window.
  claim.peek = (nonce) => {
    const e = opens.get(nonce);
    return !e || !spent(e, now());
  };
  return claim;
}

// Live-session book: caps concurrent WebSockets per client key and overall.
// Each lease expires after ttlMs even if release() is never called (a Worker
// can die without running close handlers), so a leak heals itself.
export function createSessionBook({ perKey = 3, global = 50, ttlMs = 35 * 60 * 1000, now = () => Date.now() } = {}) {
  const leases = new Map();
  let next = 1;
  const prune = (t) => {
    for (const [id, l] of leases) if (l.exp <= t) leases.delete(id);
  };
  return {
    acquire(key) {
      const t = now();
      prune(t);
      let mine = 0;
      for (const l of leases.values()) if (l.key === key) mine++;
      if (mine >= perKey || leases.size >= global) return null;
      const id = "s" + next++;
      leases.set(id, { key, exp: t + ttlMs });
      return id;
    },
    release: (id) => void leases.delete(id),
    size: () => leases.size,
  };
}

// The WebSocket opens from the /bridge page, so its Origin is the WORKBENCH
// origin (where the bridge is served), not the embedding parent. Browsers set
// Origin truthfully, so this stops drive-by pages; a non-browser can forge it,
// which is why the signed token below is the real gate.
export function originMatches(origin, allowed) {
  return typeof origin === "string" && !!allowed && origin === allowed;
}

// ctx: { workbenchOrigin, secret, now, rate(key), peek(nonce), claim(nonce,exp), acquire(key)->id|null,
//        release(id) }. On ok the caller owns { sessionId } and must release it
// when the socket ends.
export async function gateUpgrade({ origin, token, ip }, ctx) {
  if (!ctx.secret) return { ok: false, status: 503, reason: "not-configured" };
  if (!originMatches(origin, ctx.workbenchOrigin))
    return { ok: false, status: 403, reason: "origin" };
  // Stateless checks first (origin, then signature and expiry): only a holder of
  // a validly signed token can create a limiter key or a lease, so unauthenticated
  // clients cannot fill the limiter or the session book and lock others out.
  const v = await verifyToken(ctx.secret, token, ctx.now?.() ?? Date.now());
  if (!v.ok) return { ok: false, status: 401, reason: "token-" + v.reason };
  // A spent token is refused before it can create limiter state, so replaying one
  // leaked token from many addresses cannot fill the limiter either.
  if (ctx.peek && !(await ctx.peek(v.nonce))) return { ok: false, status: 401, reason: "token-spent" };
  const key = ipKey(ip);
  if (!(await ctx.rate("ws:" + key))) return { ok: false, status: 429, reason: "rate" };
  const sessionId = await ctx.acquire(key);
  if (!sessionId) return { ok: false, status: 429, reason: "sessions" };
  const fail = async (status, reason) => {
    await ctx.release(sessionId);
    return { ok: false, status, reason };
  };
  if (!(await ctx.claim(v.nonce, v.exp))) return fail(401, "token-spent");
  return { ok: true, nonce: v.nonce, sessionId };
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
  if (!(await ctx.rate("mint:" + ipKey(ip)))) return { ok: false, status: 429, reason: "rate" };
  if (ctx.allowBrowserMint && originMatches(origin, ctx.embedOrigin))
    return { ok: true, via: "browser-origin" };
  return { ok: false, status: 401, reason: "unauthorized" };
}
