import assert from "node:assert/strict";
import test from "node:test";
import {
  CLOSE,
  T,
  closePacket,
  continuePacket,
  createWispSession,
  packet,
  parsePacket,
} from "./wisp.mjs";
import { hello } from "./tls-fixture.mjs";
const HELLO = hello("api.anthropic.com");

const enc = new TextEncoder();
const connectPacket = (id, host, port = 443, type = 1) => {
  const h = enc.encode(host);
  const p = new Uint8Array(3 + h.length);
  p[0] = type;
  new DataView(p.buffer).setUint16(1, port, true);
  p.set(h, 3);
  return packet(T.CONNECT, id, p);
};
const dataPacket = (id, bytes) => packet(T.DATA, id, bytes);
const settle = () => new Promise((r) => setImmediate(r));

function rig(limits = {}, opts = {}) {
  let t = 0;
  const sent = [];
  const closes = [];
  const dialed = [];
  const conns = [];
  const ws = {
    ...(opts.noBuffer ? {} : { bufferedAmount: 0 }),
    send: (p) => sent.push(p),
    close: (code, reason) => closes.push([code, reason]),
  };
  const connect = async (target, handlers) => {
    dialed.push(target);
    if (opts.fail) throw Object.assign(new Error("x"), { reason: opts.fail });
    const conn = {
      written: [],
      closed: false,
      paused: 0,
      resumed: 0,
      handlers,
      write: async (u8) => {
        if (opts.slowWrite) await opts.slowWrite();
        conn.written.push(u8);
      },
      close: () => (conn.closed = true),
      pause: () => conn.paused++,
      resume: () => conn.resumed++,
    };
    conns.push(conn);
    return conn;
  };
  const session = createWispSession({ ws, connect, limits, now: () => t });
  return { session, sent, closes, dialed, conns, ws, advance: (ms) => (t += ms) };
}
const closeReasons = (sent) =>
  sent.filter((p) => p[0] === T.CLOSE).map((p) => [new DataView(p.buffer, p.byteOffset).getUint32(1, true), p[5]]);

test("packet framing round-trips and rejects malformed frames", () => {
  const p = dataPacket(7, Uint8Array.of(1, 2, 3));
  assert.deepEqual(parsePacket(p), { type: 2, id: 7, payload: Uint8Array.of(1, 2, 3) });
  assert.deepEqual([...continuePacket(0, 64)], [3, 0, 0, 0, 0, 64, 0, 0, 0]);
  assert.deepEqual([...closePacket(5, 0x48)], [4, 5, 0, 0, 0, 0x48]);
  assert.equal(parsePacket(new Uint8Array(4)), null);
  assert.equal(parsePacket("text"), null);
  assert.equal(parsePacket(new Uint8Array(70000)), null);
  // little endian stream id
  assert.equal(packet(2, 0x01020304)[1], 4);
});

test("session opens with a stream-0 CONTINUE carrying the buffer size", () => {
  const { sent } = rig({ streamBuffer: 64 });
  assert.deepEqual([...sent[0]], [3, 0, 0, 0, 0, 64, 0, 0, 0]);
});

test("an allowed host is dialed by its allowlisted name; data flows both ways", async () => {
  const { session, sent, dialed, conns } = rig();
  session.onMessage(connectPacket(1, "API.Anthropic.com"));
  session.onMessage(dataPacket(1, HELLO)); // sent before the dial finished
  await settle();
  assert.deepEqual(dialed, [{ host: "api.anthropic.com", port: 443 }]);
  assert.deepEqual([...conns[0].written[0]], [...HELLO]);
  conns[0].handlers.onData(enc.encode("world"));
  const out = sent.filter((p) => p[0] === T.DATA).at(-1);
  assert.equal(new TextDecoder().decode(out.subarray(5)), "world");
});

test("disallowed host, port, IP literal and UDP are refused with 0x48 and never dialed", async () => {
  const { session, sent, dialed } = rig();
  session.onMessage(connectPacket(1, "evil.com"));
  session.onMessage(connectPacket(2, "api.anthropic.com", 80));
  session.onMessage(connectPacket(3, "169.254.169.254"));
  session.onMessage(connectPacket(4, "api.anthropic.com", 443, 2)); // UDP type
  session.onMessage(connectPacket(5, "[::ffff:10.0.0.1]"));
  await settle();
  assert.deepEqual(dialed, []);
  assert.deepEqual(closeReasons(sent), [
    [1, CLOSE.blocked], [2, CLOSE.blocked], [3, CLOSE.blocked], [4, CLOSE.blocked], [5, CLOSE.blocked],
  ]);
});

test("a short connect payload and stream id 0 are refused or ignored", async () => {
  const { session, sent, dialed } = rig();
  session.onMessage(packet(T.CONNECT, 9, Uint8Array.of(1, 187)));
  session.onMessage(connectPacket(0, "api.anthropic.com"));
  await settle();
  assert.deepEqual(dialed, []);
  assert.deepEqual(closeReasons(sent), [[9, CLOSE.invalid]]);
});

test("dial failures map to Wisp close reasons", async () => {
  for (const [reason, code] of [["blocked", 0x48], ["timeout", 0x43], ["refused", 0x44], ["other", 0x42]]) {
    const { session, sent } = rig({}, { fail: reason });
    session.onMessage(connectPacket(1, "api.anthropic.com"));
    await settle();
    assert.deepEqual(closeReasons(sent), [[1, code]], reason);
  }
});

test("max concurrent streams is enforced with 0x49 and frees on close", async () => {
  const { session, sent, conns } = rig({ maxStreams: 2 });
  for (const id of [1, 2, 3]) session.onMessage(connectPacket(id, "api.anthropic.com"));
  await settle();
  assert.deepEqual(closeReasons(sent), [[3, CLOSE.throttled]]);
  session.onMessage(closePacket(1, CLOSE.voluntary));
  assert.equal(conns[0].closed, true);
  session.onMessage(connectPacket(4, "api.anthropic.com"));
  await settle();
  assert.equal(closeReasons(sent).length, 1);
});

test("new connections per minute are capped on a rolling window", async () => {
  const r = rig({ maxConnectsPerMin: 3, maxStreams: 100 });
  for (let id = 1; id <= 4; id++) r.session.onMessage(connectPacket(id, "api.anthropic.com"));
  await settle();
  assert.deepEqual(closeReasons(r.sent), [[4, CLOSE.throttled]]);
  r.advance(61000);
  r.session.onMessage(connectPacket(5, "api.anthropic.com"));
  await settle();
  assert.equal(r.dialed.length, 4);
});

test("total byte cap closes the whole session (both directions count)", async () => {
  const r = rig({ maxTotalBytes: 100 });
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  r.conns[0].handlers.onData(new Uint8Array(60));
  assert.equal(r.closes.length, 0);
  r.session.onMessage(dataPacket(1, new Uint8Array(60)));
  assert.deepEqual(r.closes, [[1008, "byte cap"]]);
  assert.equal(r.conns[0].closed, true);
  // nothing more is accepted afterwards
  r.session.onMessage(connectPacket(2, "api.anthropic.com"));
  await settle();
  assert.equal(r.dialed.length, 1);
});

test("session time cap and idle timeout fire from tick()", async () => {
  const a = rig({ maxSessionMs: 1000, idleMs: 99999 });
  a.advance(1001);
  a.session.tick();
  assert.deepEqual(a.closes, [[1008, "session time cap"]]);

  const b = rig({ idleMs: 500 });
  b.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  b.advance(400);
  b.conns[0].handlers.onData(Uint8Array.of(1)); // traffic resets the idle clock
  b.advance(400);
  b.session.tick();
  assert.equal(b.closes.length, 0);
  b.advance(200);
  b.session.tick();
  assert.deepEqual(b.closes, [[1001, "idle"]]);
});

test("a dial that never finishes times out with 0x43", async () => {
  const sent = [];
  let t = 0;
  const session = createWispSession({
    ws: { send: (p) => sent.push(p), close() {} },
    connect: () => new Promise(() => {}),
    limits: { connectTimeoutMs: 1000 },
    now: () => t,
  });
  session.onMessage(connectPacket(1, "api.anthropic.com"));
  t = 1500;
  session.tick();
  assert.deepEqual(closeReasons(sent), [[1, CLOSE.timeout]]);
});

test("back-pressure: CONTINUE credit is returned as writes drain, and an overrun is throttled", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const r = rig({ streamBuffer: 4 }, { slowWrite: () => gate });
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  const continues = () => r.sent.filter((p) => p[0] === T.CONTINUE && p[1] === 1);
  r.session.onMessage(dataPacket(1, HELLO));
  for (let i = 1; i < 4; i++) r.session.onMessage(dataPacket(1, Uint8Array.of(i)));
  await settle();
  assert.equal(continues().length, 0, "no credit while the target is not draining");
  release();
  await settle();
  await settle();
  const last = continues().at(-1);
  assert.ok(last, "credit returned after drain");
  assert.equal(new DataView(last.buffer, last.byteOffset).getUint32(5, true), 4);
  assert.equal(r.conns[0].written.length, 4);

  // A client that ignores credit entirely is cut off at 2x the buffer.
  const o = rig({ streamBuffer: 2 }, { slowWrite: () => new Promise(() => {}) });
  o.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  o.session.onMessage(dataPacket(1, HELLO));
  for (let i = 1; i < 6; i++) o.session.onMessage(dataPacket(1, Uint8Array.of(i)));
  assert.deepEqual(closeReasons(o.sent), [[1, CLOSE.throttled]]);
});

test("upstream reads pause above the high-water mark and resume below the low-water mark", async () => {
  const r = rig({ highWater: 1000, lowWater: 100 });
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  r.ws.bufferedAmount = 5000;
  r.conns[0].handlers.onData(new Uint8Array(10));
  assert.equal(r.conns[0].paused, 1);
  r.session.tick();
  assert.equal(r.conns[0].resumed, 0);
  r.ws.bufferedAmount = 0;
  r.session.tick();
  assert.equal(r.conns[0].resumed, 1);
});

test("a malformed frame ends the session; duplicate ids and unknown types are harmless", async () => {
  const r = rig();
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  r.session.onMessage(packet(0x7f, 1));
  r.session.onMessage(dataPacket(99, Uint8Array.of(1))); // unknown stream
  await settle();
  assert.equal(r.dialed.length, 1);
  assert.equal(r.closes.length, 0);
  r.session.onMessage(new Uint8Array(3));
  assert.deepEqual(r.closes, [[1002, "bad packet"]]);
});

test("target close and ws close tear everything down", async () => {
  const r = rig();
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  r.session.onMessage(connectPacket(2, "api.anthropic.com"));
  await settle();
  r.conns[0].handlers.onClose();
  assert.deepEqual(closeReasons(r.sent), [[1, CLOSE.voluntary]]);
  r.session.onClose();
  assert.equal(r.conns[1].closed, true);
  assert.equal(r.session.stats().streams, 0);
});

test("TLS gate: a ClientHello for another site, no SNI, ECH or non-TLS bytes is blocked and never written", async () => {
  const bads = [
    ["other site", hello("example.com")],
    ["no sni", hello(null)],
    ["ech", hello("api.anthropic.com", { extra: [0xfe, 0x0d, 0, 1, 0] })],
    ["plain http", enc.encode("GET / HTTP/1.1\r\nHost: x\r\n\r\n")],
    ["junk", Uint8Array.of(1, 2, 3)],
  ];
  for (const [name, bytes] of bads) {
    const r = rig();
    r.session.onMessage(connectPacket(1, "api.anthropic.com"));
    await settle();
    r.session.onMessage(dataPacket(1, bytes));
    await settle();
    assert.deepEqual(closeReasons(r.sent), [[1, CLOSE.blocked]], name);
    assert.equal(r.conns[0].written.length, 0, name + ": nothing reached the target");
    assert.equal(r.conns[0].closed, true, name);
  }
});

test("TLS gate: the mismatch is judged against the CONNECT host, case-insensitively", async () => {
  const r = rig();
  r.session.onMessage(connectPacket(1, "API.ANTHROPIC.COM"));
  r.session.onMessage(dataPacket(1, hello("Api.Anthropic.Com")));
  await settle();
  assert.deepEqual(closeReasons(r.sent), []);
  assert.equal(r.conns[0].written.length, 1);
  const o = rig();
  o.session.onMessage(connectPacket(1, "chatgpt.com"));
  o.session.onMessage(dataPacket(1, hello("example.com")));
  await settle();
  assert.deepEqual(closeReasons(o.sent), [[1, CLOSE.blocked]]);
});

test("TLS gate: a ClientHello split across Wisp packets is held, then released whole", async () => {
  const r = rig();
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  const cut = [5, 40, 90];
  let from = 0;
  for (const c of cut) (r.session.onMessage(dataPacket(1, HELLO.subarray(from, c))), (from = c));
  await settle();
  assert.equal(r.conns[0].written.length, 0, "held while incomplete");
  r.session.onMessage(dataPacket(1, HELLO.subarray(from)));
  r.session.onMessage(dataPacket(1, enc.encode("after"))); // later bytes pass freely
  await settle();
  await settle();
  const written = r.conns[0].written.flatMap((u) => [...u]);
  assert.deepEqual(written, [...HELLO, ...enc.encode("after")]);
  assert.deepEqual(closeReasons(r.sent), []);
});

test("TLS gate: a stream that never sends a ClientHello times out", async () => {
  const r = rig({ helloTimeoutMs: 1000 });
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  r.advance(1500);
  r.session.tick();
  assert.deepEqual(closeReasons(r.sent), [[1, CLOSE.timeout]]);
});

test("where ws.bufferedAmount is missing (Workers) unsent bytes are modelled and reads pause then resume", async () => {
  const r = rig({ highWater: 1000, lowWater: 100, assumedDrainBps: 1000 }, { noBuffer: true });
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  r.conns[0].handlers.onData(new Uint8Array(600));
  assert.equal(r.conns[0].paused, 0);
  r.conns[0].handlers.onData(new Uint8Array(600)); // 1200 modelled > highWater
  assert.equal(r.conns[0].paused, 1, "paused although the socket reports nothing");
  r.session.tick();
  assert.equal(r.conns[0].resumed, 0);
  r.advance(1000); // drains 1000 -> 200 left, above lowWater
  r.session.tick();
  assert.equal(r.conns[0].resumed, 0);
  r.advance(200); // 0 left
  r.session.tick();
  assert.equal(r.conns[0].resumed, 1);
});

test("isolate pool: bytes sent on live sessions are counted until the session ends; over budget ends the session", async () => {
  const pool = { bytes: 0, max: 1000 };
  const a = rig({ pool }, { noBuffer: true });
  const b = rig({ pool }, { noBuffer: true });
  for (const r of [a, b]) {
    r.session.onMessage(connectPacket(1, "api.anthropic.com"));
    await settle();
  }
  a.conns[0].handlers.onData(new Uint8Array(400));
  b.conns[0].handlers.onData(new Uint8Array(400));
  assert.equal(pool.bytes, 800);
  // time passing does not forgive the pool: a client may simply never read
  a.advance(60000);
  a.session.tick();
  assert.equal(pool.bytes, 800);
  b.conns[0].handlers.onData(new Uint8Array(400)); // 1200 > 1000
  assert.deepEqual(b.closes, [[1013, "isolate budget"]]);
  assert.equal(pool.bytes, 400, "the ended session returned its share");
  a.session.onClose();
  assert.equal(pool.bytes, 0);
  // sessions with a real send buffer (Node) never touch the pool
  const n = rig({ pool });
  n.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  n.conns[0].handlers.onData(new Uint8Array(5000));
  assert.equal(pool.bytes, 0);
});

test("P1: a session ended by the byte cap mid-chunk returns every pool byte", async () => {
  const pool = { bytes: 0, max: 10 ** 9 };
  const r = rig({ pool, maxTotalBytes: 100000 }, { noBuffer: true });
  r.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  r.conns[0].handlers.onData(new Uint8Array(512 * 1024));
  assert.deepEqual(r.closes.at(-1), [1008, "byte cap"]);
  assert.equal(pool.bytes, 0);
  assert.equal(pool.holders.size, 0);
});

test("P2: when the pool is exhausted the session holding the most is ended, not the one that tipped it", async () => {
  const MiB = 1024 * 1024;
  const pool = { bytes: 0, max: 48 * MiB };
  const hog = [];
  for (let i = 0; i < 3; i++) {
    const r = rig({ pool, maxTotalBytes: 100 * MiB }, { noBuffer: true });
    r.session.onMessage(connectPacket(1, "api.anthropic.com"));
    await settle();
    for (let k = 0; k < 15; k++) r.conns[0].handlers.onData(new Uint8Array(MiB));
    r.conns[0].handlers.onData(new Uint8Array(0.9 * MiB));
    hog.push(r);
  }
  const innocent = rig({ pool, maxTotalBytes: 100 * MiB }, { noBuffer: true });
  innocent.session.onMessage(connectPacket(1, "api.anthropic.com"));
  await settle();
  innocent.conns[0].handlers.onData(new Uint8Array(MiB));
  assert.deepEqual(innocent.closes, [], "the innocent session survives");
  assert.equal(hog.filter((r) => r.closes.some(([c]) => c === 1013)).length, 1, "one hog was ended");
  assert.ok(pool.bytes <= pool.max);
});
