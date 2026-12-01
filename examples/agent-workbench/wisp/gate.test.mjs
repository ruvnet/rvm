import assert from "node:assert/strict";
import test from "node:test";
import { TOKEN_RE } from "../public/net-config.js";
import {
  MAX_OPENS_PER_TOKEN,
  MAX_TTL_SECONDS,
  authorizeMint,
  createNonceBook,
  createRateLimiter,
  createSessionBook,
  gateUpgrade,
  ipKey,
  safeEqual,
  signToken,
  verifyToken,
} from "./gate.mjs";
import { attachSession, createHandler } from "./handler.mjs";

const SECRET = "s".repeat(40);
const WB = "https://workbench.example.com";
const EMBED = "https://pro.example.com";

test("tokens round-trip, match the shared format, and expire", async () => {
  const { token, exp, nonce } = await signToken(SECRET, { now: 1_800_000_000_000, ttlSeconds: 60 });
  assert.match(token, TOKEN_RE);
  assert.equal(exp, 1_800_000_060);
  assert.deepEqual(await verifyToken(SECRET, token, 1_800_000_030_000), { ok: true, nonce, exp });
  assert.equal((await verifyToken(SECRET, token, 1_800_000_060_000)).reason, "expired");
});

test("tokens: tampering, wrong secret, garbage and short secrets are rejected", async () => {
  const { token } = await signToken(SECRET, { now: 1_800_000_000_000 });
  const [v, exp, nonce, sig] = token.split(".");
  const now = 1_800_000_001_000;
  assert.equal((await verifyToken("t".repeat(40), token, now)).reason, "bad-signature");
  assert.equal((await verifyToken(SECRET, [v, Number(exp) + 100, nonce, sig].join("."), now)).reason, "bad-signature");
  assert.equal((await verifyToken(SECRET, [v, exp, "0".repeat(32), sig].join("."), now)).reason, "bad-signature");
  // every alternative spelling of the last char (non-canonical or wrong) fails
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
    if (c !== sig.at(-1))
      assert.equal((await verifyToken(SECRET, [v, exp, nonce, sig.slice(0, -1) + c].join("."), now)).ok, false, c);
  for (const bad of ["", "v1", "v1.1.2.3", token + "x", " " + token, null, undefined, 5, {}])
    assert.equal((await verifyToken(SECRET, bad, now)).reason, "malformed", String(bad));
  assert.equal((await verifyToken("short", token, now)).reason, "no-secret");
  await assert.rejects(() => signToken("short"));
});

test("token lifetime is capped", async () => {
  const { exp } = await signToken(SECRET, { now: 0, ttlSeconds: 10 ** 9 });
  assert.equal(exp, MAX_TTL_SECONDS);
});

test("safeEqual compares by value", async () => {
  assert.equal(await safeEqual("abc", "abc"), true);
  assert.equal(await safeEqual("abc", "abd"), false);
  assert.equal(await safeEqual("abc", "abcd"), false);
});

test("rate limiter is a rolling window per key; at capacity it fails closed instead of evicting", () => {
  let t = 0;
  const hit = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t, maxKeys: 3 });
  assert.deepEqual([hit("a"), hit("a"), hit("a"), hit("b")], [true, true, false, true]);
  t = 1001;
  assert.equal(hit("a"), true);
  // Churn of new keys cannot reset a limit: a is still counted.
  hit("b");
  hit("c");
  assert.equal(hit("d"), false, "full: new keys are refused, nobody is evicted");
  assert.equal(hit("a"), true);
  assert.equal(hit("a"), false, "a's window survived the churn");
  t = 5000; // windows expire, room appears
  assert.equal(hit("e"), true);
});

test("ipKey keys IPv6 on the /64 and unwraps IPv4-mapped addresses", () => {
  assert.equal(ipKey("1.2.3.4"), "1.2.3.4");
  assert.equal(ipKey("::ffff:1.2.3.4"), "1.2.3.4");
  const a = ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
  assert.equal(a, ipKey("2001:db8:1:2::1"));
  assert.equal(a, ipKey("2001:0db8:0001:0002:0:0:0:9"));
  assert.notEqual(a, ipKey("2001:db8:1:3::1"));
  assert.match(a, /\/64$/);
  assert.equal(ipKey(undefined), "unknown");
});

test("session book caps live sessions per key and overall, releases, and expires leases", () => {
  let t = 0;
  const book = createSessionBook({ perKey: 2, global: 3, ttlMs: 1000, now: () => t });
  const a1 = book.acquire("a"), a2 = book.acquire("a");
  assert.ok(a1 && a2);
  assert.equal(book.acquire("a"), null, "per key");
  const b1 = book.acquire("b");
  assert.ok(b1);
  assert.equal(book.acquire("c"), null, "global");
  book.release(a1);
  book.release(a1); // idempotent
  assert.ok(book.acquire("c"));
  t = 1001; // leases that were never released expire by themselves
  assert.ok(book.acquire("a") && book.acquire("a"));
  assert.equal(book.size(), 2);
});

test("a nonce book that is full refuses new nonces rather than forgetting old ones", () => {
  const claim = createNonceBook({ now: () => 0, maxEntries: 2 });
  assert.deepEqual([claim("a", 100), claim("b", 100), claim("c", 100)], [true, true, false]);
  for (let i = 0; i < MAX_OPENS_PER_TOKEN; i++) claim("a", 100);
  assert.equal(claim("a", 100), false, "a is still remembered as spent");
});

test("a token cannot be replayed after its reuse window, even before it expires", () => {
  let t = 0;
  const claim = createNonceBook({ now: () => t });
  assert.equal(claim("n", 10 ** 9), true);
  t = 4 * 60 * 1000;
  assert.equal(claim("n", 10 ** 9), true);
  t = 5 * 60 * 1000 + 1;
  assert.equal(claim("n", 10 ** 9), false);
});

test("the probe from review: flooding the book cannot make a spent token usable again", () => {
  const claim = createNonceBook({ now: () => 0, maxEntries: 10000 });
  for (let i = 0; i < MAX_OPENS_PER_TOKEN; i++) assert.equal(claim("victim", 100), true);
  assert.equal(claim("victim", 100), false);
  for (let i = 0; i < 10001; i++) claim("other" + i, 100);
  assert.equal(claim("victim", 100), false);
});

test("handler: a short, missing or reused mint secret refuses to mint", async () => {
  for (const env of [{ WISP_MINT_SECRET: "short" }, { WISP_MINT_SECRET: SECRET }]) {
    const r = handlerRig(env);
    const bearer = env.WISP_MINT_SECRET;
    const res = await r.fetch("/token", { method: "POST", headers: { Authorization: "Bearer " + bearer } });
    assert.equal(res.status, 503, bearer);
  }
});

test("tokens that claim a life beyond the maximum are refused even with a valid signature", async () => {
  const now = 1_800_000_000_000;
  const far = await signToken(SECRET, { now: now + 2 * 3600_000, ttlSeconds: 60 });
  assert.equal((await verifyToken(SECRET, far.token, now)).reason, "ttl-too-long");
  const edge = await signToken(SECRET, { now, ttlSeconds: MAX_TTL_SECONDS });
  assert.equal((await verifyToken(SECRET, edge.token, now)).ok, true);
});

test("a token opens at most MAX_OPENS_PER_TOKEN websockets", () => {
  const claim = createNonceBook({ now: () => 0 });
  const results = Array.from({ length: MAX_OPENS_PER_TOKEN + 1 }, () => claim("n1", 100));
  assert.deepEqual(results, [...Array(MAX_OPENS_PER_TOKEN).fill(true), false]);
  assert.equal(claim("n2", 100), true);
});

function upgradeCtx(extra = {}) {
  const claim = createNonceBook();
  const sessions = createSessionBook();
  return {
    workbenchOrigin: WB,
    secret: SECRET,
    rate: () => true,
    claim,
    peek: (n) => claim.peek(n),
    acquire: (k) => sessions.acquire(k),
    release: (id) => sessions.release(id),
    sessions,
    ...extra,
  };
}

test("websocket upgrade: origin, token, rate and replay gating", async () => {
  const { token } = await signToken(SECRET);
  const ok = { origin: WB, token, ip: "1.1.1.1" };
  const ctx = upgradeCtx();
  assert.equal((await gateUpgrade(ok, ctx)).ok, true);
  // wrong, missing, null and lookalike origins
  for (const origin of [undefined, null, "null", EMBED, "https://evil.example.com", WB + ".evil.com", WB + "/", "http://workbench.example.com", WB.toUpperCase()])
    assert.deepEqual(
      (await gateUpgrade({ ...ok, origin }, upgradeCtx())).status,
      403,
      String(origin),
    );
  // missing / garbage / foreign-secret / expired token
  assert.equal((await gateUpgrade({ ...ok, token: undefined }, upgradeCtx())).status, 401);
  assert.equal((await gateUpgrade({ ...ok, token: "nope" }, upgradeCtx())).status, 401);
  const foreign = (await signToken("x".repeat(40))).token;
  assert.equal((await gateUpgrade({ ...ok, token: foreign }, upgradeCtx())).status, 401);
  const old = (await signToken(SECRET, { now: Date.now() - 7_200_000, ttlSeconds: 60 })).token;
  assert.equal((await gateUpgrade({ ...ok, token: old }, upgradeCtx())).reason, "token-expired");
  // per-IP rate limit
  assert.equal((await gateUpgrade(ok, upgradeCtx({ rate: () => false }))).status, 429);
  // replay beyond the open budget
  const shared = upgradeCtx();
  const outcomes = [];
  for (let i = 0; i < MAX_OPENS_PER_TOKEN + 1; i++) outcomes.push((await gateUpgrade(ok, shared)).ok);
  assert.deepEqual(outcomes, [...Array(MAX_OPENS_PER_TOKEN).fill(true), false]);
  // unconfigured service fails closed, before looking at anything else
  assert.equal((await gateUpgrade(ok, upgradeCtx({ secret: undefined }))).status, 503);
  assert.equal((await gateUpgrade(ok, upgradeCtx({ workbenchOrigin: "" }))).status, 403);
});

test("upgrade holds a live-session lease: capped per IP /64, released on refusal", async () => {
  const ok = async () => ({ origin: WB, token: (await signToken(SECRET)).token, ip: "9.9.9.9" });
  const ctx = upgradeCtx();
  const leases = [];
  for (let i = 0; i < 3; i++) leases.push((await gateUpgrade(await ok(), ctx)).sessionId);
  assert.ok(leases.every(Boolean));
  const fourth = await gateUpgrade(await ok(), ctx);
  assert.deepEqual([fourth.status, fourth.reason], [429, "sessions"]);
  // another client is unaffected; the same IPv6 /64 is not
  assert.equal((await gateUpgrade({ ...(await ok()), ip: "8.8.8.8" }, ctx)).ok, true);
  const v6 = upgradeCtx();
  for (let i = 0; i < 3; i++) await gateUpgrade({ ...(await ok()), ip: "2001:db8::" + (i + 1) }, v6);
  assert.equal((await gateUpgrade({ ...(await ok()), ip: "2001:db8::ffff" }, v6)).status, 429);
  // releasing frees a slot
  ctx.release(leases[0]);
  assert.equal((await gateUpgrade(await ok(), ctx)).ok, true);
  // a refused token does not keep its lease
  const before = ctx.sessions.size();
  assert.equal((await gateUpgrade({ origin: WB, token: "nope", ip: "7.7.7.7" }, ctx)).status, 401);
  assert.equal(ctx.sessions.size(), before);
});

test("mint authorization: bearer by default, browser origin only when enabled", async () => {
  const base = { mintSecret: "m".repeat(32), embedOrigin: EMBED, allowBrowserMint: false, rate: () => true };
  const bearer = { authorization: "Bearer " + "m".repeat(32), origin: undefined, ip: "1.1.1.1" };
  assert.deepEqual(await authorizeMint(bearer, base), { ok: true, via: "bearer" });
  assert.equal((await authorizeMint({ ...bearer, authorization: "Bearer " + "x".repeat(32) }, base)).status, 401);
  assert.equal((await authorizeMint({ ...bearer, authorization: "m".repeat(32) }, base)).status, 401);
  assert.equal((await authorizeMint({ ...bearer, authorization: undefined }, base)).status, 401);
  // the embed origin alone is not enough while browser minting is off
  const browser = { authorization: undefined, origin: EMBED, ip: "1.1.1.1" };
  assert.equal((await authorizeMint(browser, base)).status, 401);
  assert.deepEqual(await authorizeMint(browser, { ...base, allowBrowserMint: true }), { ok: true, via: "browser-origin" });
  assert.equal((await authorizeMint({ ...browser, origin: "https://evil.example.com" }, { ...base, allowBrowserMint: true })).status, 401);
  // The trusted backend is never throttled; wrong secrets and the browser path are.
  assert.equal((await authorizeMint(bearer, { ...base, rate: () => false })).via, "bearer");
  const wrong = { ...bearer, authorization: "Bearer " + "x".repeat(32) };
  assert.equal((await authorizeMint(wrong, { ...base, rate: () => false })).status, 429);
  assert.equal((await authorizeMint(browser, { ...base, allowBrowserMint: true, rate: () => false })).status, 429);
  assert.equal((await authorizeMint(bearer, { ...base, mintSecret: undefined })).status, 503);
});

function handlerRig(env = {}) {
  const nonces = createNonceBook();
  const sessions = createSessionBook();
  const deps = {
    acquire: async (k) => sessions.acquire(k),
    release: async (id) => sessions.release(id),
    rate: async () => true,
    claim: async (n, e) => nonces(n, e),
    peek: async (n) => nonces.peek(n),
    upgrade: () => ({
      response: new Response(null, { status: 200, headers: { "x-upgraded": "1" } }),
      socket: { addEventListener() {}, send() {}, close() {}, bufferedAmount: 0 },
    }),
    connect: async () => {
      throw new Error("not used");
    },
  };
  const e = {
    WORKBENCH_ORIGIN: WB,
    EMBED_ORIGIN: EMBED,
    WISP_TOKEN_SECRET: SECRET,
    WISP_MINT_SECRET: "m".repeat(32),
    ...env,
  };
  const h = createHandler(deps);
  return { fetch: (path, init) => h.fetch(new Request("https://wisp.example.com" + path, init), e), sessions, deps };
}

test("handler: POST /token with the bearer secret mints a token that opens the websocket", async () => {
  const { fetch } = handlerRig();
  const res = await fetch("/token", { method: "POST", headers: { Authorization: "Bearer " + "m".repeat(32) } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  const { token } = await res.json();
  assert.match(token, TOKEN_RE);
  const ws = (origin, t) =>
    fetch("/wisp?t=" + t, { headers: { Upgrade: "websocket", ...(origin && { Origin: origin }) } });
  assert.equal((await ws(WB, token)).headers.get("x-upgraded"), "1");
  assert.equal((await ws(EMBED, token)).status, 403);
  assert.equal((await ws(undefined, token)).status, 403);
  assert.equal((await ws(WB, "bad")).status, 401);
});

test("handler: token endpoint refuses everything else; wisp refuses non-upgrades; unknown paths 404", async () => {
  const { fetch } = handlerRig();
  assert.equal((await fetch("/token", { method: "POST" })).status, 401);
  assert.equal((await fetch("/token", { method: "POST", headers: { Origin: EMBED } })).status, 401);
  assert.equal((await fetch("/token", { method: "GET" })).status, 405);
  assert.equal((await fetch("/wisp")).status, 426);
  assert.equal((await fetch("/wisp", { method: "POST", headers: { Upgrade: "websocket" } })).status, 426);
  assert.equal((await fetch("/anything")).status, 404);
  assert.equal((await fetch("/healthz")).status, 200);
});

test("handler: browser mint needs ALLOW_BROWSER_MINT=1 and then answers CORS only for the embed origin", async () => {
  const off = handlerRig();
  assert.equal((await off.fetch("/token", { method: "POST", headers: { Origin: EMBED } })).status, 401);
  const on = handlerRig({ ALLOW_BROWSER_MINT: "1" });
  const res = await on.fetch("/token", { method: "POST", headers: { Origin: EMBED } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), EMBED);
  const evil = await on.fetch("/token", { method: "POST", headers: { Origin: "https://evil.example.com" } });
  assert.equal(evil.status, 401);
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
  const pre = await on.fetch("/token", { method: "OPTIONS", headers: { Origin: EMBED } });
  assert.equal(pre.status, 204);
});

test("handler: a mint secret without a usable token secret is 503, not a crash", async () => {
  for (const WISP_TOKEN_SECRET of [undefined, "short"]) {
    const r = handlerRig({ WISP_TOKEN_SECRET });
    const res = await r.fetch("/token", { method: "POST", headers: { Authorization: "Bearer " + "m".repeat(32) } });
    assert.equal(res.status, 503);
  }
});

test("handler: unconfigured service fails closed and never echoes a secret", async () => {
  const bare = handlerRig({ WORKBENCH_ORIGIN: "", EMBED_ORIGIN: "", WISP_TOKEN_SECRET: undefined, WISP_MINT_SECRET: undefined });
  const mint = await bare.fetch("/token", { method: "POST", headers: { Authorization: "Bearer " + "m".repeat(32) } });
  assert.equal(mint.status, 503);
  const up = await bare.fetch("/wisp?t=x", { headers: { Upgrade: "websocket", Origin: WB } });
  assert.equal(up.status, 503);
  for (const res of [mint, up]) assert.doesNotMatch(await res.text(), /m{16}|s{16}/);
});

test("attachSession asks for ArrayBuffer frames and refuses anything else (Blob frames were a workerd bug)", () => {
  const listeners = {};
  const closes = [];
  const socket = {
    bufferedAmount: 0,
    send() {},
    close: (c, r) => closes.push([c, r]),
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  attachSession(socket, { connect: async () => ({}), setTimer: () => 0, clearTimer() {} });
  assert.equal(socket.binaryType, "arraybuffer");
  listeners.message({ data: new Blob([new Uint8Array(9)]) });
  listeners.message({ data: "text" });
  assert.deepEqual(closes, [[1003, "binary only"], [1003, "binary only"]]);
});

test("handler: the lease is held for the life of the socket, capped per client, released on close", async () => {
  const listeners = [];
  const r = handlerRig();
  r.deps.upgrade = () => {
    const l = {};
    listeners.push(l);
    return {
      response: new Response(null, { status: 200, headers: { "x-upgraded": "1" } }),
      socket: { bufferedAmount: 0, send() {}, close() {}, addEventListener: (t, fn) => (l[t] = fn) },
    };
  };
  const open = async () =>
    r.fetch("/wisp?t=" + (await signToken(SECRET)).token, {
      headers: { Upgrade: "websocket", Origin: WB, "CF-Connecting-IP": "5.5.5.5" },
    });
  for (let i = 0; i < 3; i++) assert.equal((await open()).headers.get("x-upgraded"), "1");
  assert.equal(r.sessions.size(), 3);
  assert.equal((await open()).status, 429);
  listeners[0].close(); // the socket ends
  listeners[0].close(); // a second close event must not double-release
  assert.equal(r.sessions.size(), 2);
  assert.equal((await open()).headers.get("x-upgraded"), "1");
  for (const l of listeners) l.error?.();
  assert.equal(r.sessions.size(), 0);
});

test("N1: unauthenticated upgrades cannot fill the limiter or the lease book and lock everyone out", async () => {
  const rate = createRateLimiter({ limit: 20, windowMs: 60000, maxKeys: 10000 });
  const sessions = createSessionBook({ perKey: 3, global: 50 });
  const ctx = upgradeCtx({ rate: async (k) => rate(k), acquire: (k) => sessions.acquire(k), release: (id) => sessions.release(id), sessions });
  const real = (await signToken(SECRET)).token;
  const [v, exp, nonce, sig] = real.split(".");
  const forged = [v, exp, nonce, "A".repeat(43)].join("."); // well formed, wrong signature
  for (let i = 0; i < 10001; i++) {
    const ip = "10." + ((i >> 8) & 255) + "." + (i & 255) + ".1";
    const r = await gateUpgrade({ origin: WB, token: i % 2 ? forged : "junk", ip: i % 3 ? ip : "2001:db8:" + i.toString(16) + "::1" }, ctx);
    assert.equal(r.ok, false);
  }
  assert.equal(sessions.size(), 0, "no lease was taken by an unauthenticated client");
  const fresh = await gateUpgrade({ origin: WB, token: (await signToken(SECRET)).token, ip: "203.0.113.77" }, ctx);
  assert.equal(fresh.ok, true);
});

test("N1: an overflow limiter shares one bucket at capacity instead of refusing every new key", () => {
  let t = 0;
  const hit = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t, maxKeys: 2, overflow: true });
  assert.deepEqual([hit("a"), hit("b")], [true, true]);
  assert.deepEqual([hit("x"), hit("y"), hit("z")], [true, true, false], "new keys share the overflow bucket");
  assert.equal(hit("a"), true, "existing keys keep their own budget");
  t = 1500;
  assert.equal(hit("q"), true);
});

test("N1b: replaying one spent token from 10,000 addresses creates no limiter state and locks nobody out", async () => {
  const rate = createRateLimiter({ limit: 20, windowMs: 60000, maxKeys: 10000 });
  const sessions = createSessionBook({ perKey: 3, global: 50 });
  const claim = createNonceBook();
  const ctx = upgradeCtx({ rate: async (k) => rate(k), claim, peek: async (n) => claim.peek(n), acquire: (k) => sessions.acquire(k), release: (id) => sessions.release(id), sessions });
  const leaked = (await signToken(SECRET)).token;
  const results = [];
  for (let i = 0; i < 10001; i++) {
    const ip = i % 2 ? "10." + ((i >> 8) & 255) + "." + (i & 255) + ".1" : "2001:db8:" + i.toString(16) + "::1";
    const r = await gateUpgrade({ origin: WB, token: leaked, ip }, ctx);
    if (i < 3) sessions.release(r.sessionId);
    results.push(r.ok);
  }
  assert.equal(results.filter(Boolean).length, MAX_OPENS_PER_TOKEN, "only the open budget was honoured");
  assert.equal(sessions.size(), 0);
  const fresh = await gateUpgrade({ origin: WB, token: (await signToken(SECRET)).token, ip: "203.0.113.77" }, ctx);
  assert.equal(fresh.ok, true);
});

test("nonce book peek is read-only and agrees with claim", () => {
  let t = 0;
  const claim = createNonceBook({ now: () => t });
  assert.equal(claim.peek("n"), true);
  for (let i = 0; i < MAX_OPENS_PER_TOKEN; i++) assert.equal(claim.peek("n") && claim("n", 10 ** 9), true);
  assert.equal(claim.peek("n"), false);
  const late = createNonceBook({ now: () => t });
  late("m", 10 ** 9);
  t = 5 * 60 * 1000 + 1;
  assert.equal(late.peek("m"), false);
});
