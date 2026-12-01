// Wisp v1 server session (https://github.com/MercuryWorkshop/wisp-protocol),
// TCP only. Runtime-agnostic: the host entry supplies the WebSocket-like
// object and a connect() that dials the target, so the same code runs in a
// Cloudflare Worker and in Node. Every CONNECT is checked by policy.mjs here,
// so no entry can forget to.
import { checkTarget } from "./policy.mjs";
import { checkClientHello } from "./tls.mjs";

const joinChunks = (chunks) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) (out.set(c, at), (at += c.length));
  return out;
};

export const T = Object.freeze({ CONNECT: 1, DATA: 2, CONTINUE: 3, CLOSE: 4 });
export const CLOSE = Object.freeze({
  unspecified: 0x01,
  voluntary: 0x02,
  network: 0x03,
  invalid: 0x41,
  unreachable: 0x42,
  timeout: 0x43,
  refused: 0x44,
  blocked: 0x48,
  throttled: 0x49,
});

export const DEFAULT_LIMITS = Object.freeze({
  maxStreams: 16, // concurrent TCP streams per session
  maxTotalBytes: 256 * 1024 * 1024, // both directions, whole session
  maxSessionMs: 30 * 60 * 1000,
  idleMs: 120 * 1000, // no bytes either way
  maxConnectsPerMin: 60, // new CONNECTs per rolling minute, per session
  connectTimeoutMs: 10 * 1000,
  helloTimeoutMs: 10 * 1000, // a stream must show its TLS ClientHello by then
  // Where ws.bufferedAmount does not exist (Workers), unsent bytes are modelled:
  // everything sent drains at this assumed rate, and upstream reads pause above
  // highWater. It bounds throughput, so memory growth is bounded too.
  assumedDrainBps: 1024 * 1024,
  // Where there is no send buffer to read, nothing says a client ever reads, so
  // an isolate-wide pool counts every byte sent on a live session as possibly
  // still queued, and returns it only when that session ends. A pool is a
  // { bytes, max } object shared by all sessions of the isolate; none = off.
  pool: null,
  streamBuffer: 64, // client->server packets a stream may have unwritten
  maxPacket: 65536, // payload bytes per DATA packet
  highWater: 1024 * 1024, // ws.bufferedAmount that pauses upstream reads
  lowWater: 256 * 1024,
});

export const packet = (type, id, payload) => {
  const out = new Uint8Array(5 + (payload?.length ?? 0));
  out[0] = type;
  new DataView(out.buffer).setUint32(1, id, true);
  if (payload) out.set(payload, 5);
  return out;
};
export const continuePacket = (id, credit) => {
  const p = new Uint8Array(9);
  p[0] = T.CONTINUE;
  new DataView(p.buffer).setUint32(1, id, true);
  new DataView(p.buffer).setUint32(5, credit, true);
  return p;
};
export const closePacket = (id, reason) => packet(T.CLOSE, id, Uint8Array.of(reason));

// Decode one frame, or null when it is not a well-formed Wisp packet.
export function parsePacket(bytes, maxPacket = DEFAULT_LIMITS.maxPacket) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 5) return null;
  if (bytes.length > 5 + Math.max(maxPacket, 1024)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    type: bytes[0],
    id: view.getUint32(1, true),
    payload: bytes.subarray(5),
  };
}

// ws: { send(Uint8Array), close(code, reason), bufferedAmount? }
// connect(target, { onData(u8), onClose(err?) }) -> Promise<{ write, close, pause?, resume? }>
//   A rejected connect may carry err.reason ("blocked" | "timeout" | "refused").
export function createWispSession({
  ws,
  connect,
  limits = {},
  now = () => Date.now(),
  onLog = () => {},
}) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  const startedAt = now();
  const streams = new Map();
  let lastActivity = startedAt;
  let totalBytes = 0;
  let connects = [];
  let ended = false;
  let paused = false;
  let poolBytes = 0; // this session's share of L.pool
  const holder = {
    get bytes() {
      return poolBytes;
    },
    end: () => end(1013, "isolate budget"),
  };
  if (L.pool) (L.pool.holders ??= new Set()).add(holder);
  let modelled = 0; // modelled unsent bytes when ws.bufferedAmount is unavailable
  let modelAt = startedAt;
  const hasBuffer = () => typeof ws.bufferedAmount === "number";
  const buffered = () => {
    if (hasBuffer()) return ws.bufferedAmount;
    const t = now();
    modelled = Math.max(0, modelled - ((t - modelAt) * L.assumedDrainBps) / 1000);
    modelAt = t;
    return modelled;
  };

  const send = (p) => {
    if (!ended) ws.send(p);
  };
  const end = (code, reason) => {
    if (ended) return;
    ended = true;
    for (const s of streams.values()) {
      s.closed = true;
      s.conn?.close();
    }
    streams.clear();
    if (L.pool) {
      L.pool.bytes -= poolBytes;
      L.pool.holders?.delete(holder);
    }
    poolBytes = 0;
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
  };
  const count = (n) => {
    totalBytes += n;
    lastActivity = now();
    if (totalBytes > L.maxTotalBytes) end(1008, "byte cap");
  };
  const refuse = (id, reason, why) => {
    onLog({ event: "refused", why });
    send(closePacket(id, reason));
  };
  const drop = (s, reason) => {
    if (s.closed) return;
    s.closed = true;
    streams.delete(s.id);
    s.conn?.close();
    send(closePacket(s.id, reason));
  };

  async function pump(s) {
    if (s.writing || !s.conn || s.closed) return;
    s.writing = true;
    try {
      while (s.queue.length && !s.closed) {
        await s.conn.write(s.queue.shift());
        s.outstanding--;
        s.sinceContinue++;
        if (s.outstanding === 0 || s.sinceContinue >= L.streamBuffer / 2) {
          s.sinceContinue = 0;
          send(continuePacket(s.id, Math.max(0, L.streamBuffer - s.outstanding)));
        }
      }
    } catch {
      drop(s, CLOSE.network);
    } finally {
      s.writing = false;
    }
  }

  function open(id, payload) {
    if (id === 0 || streams.has(id)) return;
    if (payload.length < 4) return refuse(id, CLOSE.invalid, "short connect");
    const streamType = payload[0];
    const port = new DataView(payload.buffer, payload.byteOffset).getUint16(1, true);
    if (streamType !== 1) return refuse(id, CLOSE.blocked, "non-tcp stream");
    const t = now();
    connects = connects.filter((x) => t - x < 60000);
    if (streams.size >= L.maxStreams || connects.length >= L.maxConnectsPerMin)
      return refuse(id, CLOSE.throttled, "stream or connect rate cap");
    const verdict = checkTarget(payload.subarray(3), port);
    if (!verdict.ok) return refuse(id, CLOSE.blocked, verdict.reason);
    connects.push(t);
    const s = {
      id,
      conn: null,
      queue: [],
      outstanding: 0,
      sinceContinue: 0,
      writing: false,
      closed: false,
      startedAt: t,
      host: verdict.host,
      hello: [], // client bytes held until the TLS ClientHello is verified
      helloOk: false,
    };
    streams.set(id, s);
    lastActivity = t;
    onLog({ event: "connect", host: verdict.host });
    connect(
      { host: verdict.host, port },
      {
        onData(chunk) {
          if (s.closed) return;
          for (let at = 0; at < chunk.length; at += L.maxPacket) {
            const part = chunk.subarray(at, at + L.maxPacket);
            count(part.length);
            if (ended) return; // the byte cap may just have ended the session
            send(packet(T.DATA, id, part));
            if (!hasBuffer()) {
              buffered();
              modelled += part.length;
              if (L.pool && !ended) {
                L.pool.bytes += part.length;
                poolBytes += part.length;
                // Over budget: end whoever holds the most, which may not be the
                // session that tipped it, so one heavy holder cannot starve others.
                while (L.pool.bytes > L.pool.max && L.pool.holders?.size) {
                  let top = null;
                  for (const h of L.pool.holders) if (!top || h.bytes > top.bytes) top = h;
                  top.end(); // returns its share and leaves the set
                }
                if (ended) return;
              }
            }
          }
          if (!paused && buffered() > L.highWater) {
            paused = true;
            for (const o of streams.values()) o.conn?.pause?.();
          }
        },
        onClose(err) {
          if (s.closed) return;
          s.closed = true;
          streams.delete(id);
          send(closePacket(id, err ? CLOSE.network : CLOSE.voluntary));
        },
      },
    ).then(
      (conn) => {
        if (s.closed) return conn.close();
        s.conn = conn;
        pump(s);
      },
      (err) => {
        if (s.closed) return;
        const why = err?.reason ?? err?.code;
        const code =
          why === "blocked" || why === "private-address"
            ? CLOSE.blocked
            : why === "timeout" || why === "ETIMEDOUT"
              ? CLOSE.timeout
              : why === "refused" || why === "ECONNREFUSED"
                ? CLOSE.refused
                : CLOSE.unreachable;
        drop(s, code);
      },
    );
  }

  function onMessage(data) {
    if (ended) return;
    const p = parsePacket(data, L.maxPacket);
    if (!p) return end(1002, "bad packet");
    lastActivity = now();
    switch (p.type) {
      case T.CONNECT:
        return open(p.id, p.payload);
      case T.DATA: {
        const s = streams.get(p.id);
        if (!s || s.closed) return;
        if (p.payload.length > L.maxPacket) return drop(s, CLOSE.invalid);
        count(p.payload.length);
        if (ended) return;
        // Hard bound: honest clients stay under streamBuffer; allow 2x for
        // packets in flight while a CONTINUE crosses them.
        if (s.outstanding >= L.streamBuffer * 2) return drop(s, CLOSE.throttled);
        s.outstanding++;
        const bytes = p.payload.slice();
        if (s.helloOk) {
          s.queue.push(bytes);
          return void pump(s);
        }
        // Nothing reaches the target until the first bytes are a ClientHello
        // whose SNI is exactly the CONNECT host (see tls.mjs).
        s.hello.push(bytes);
        const v = checkClientHello(joinChunks(s.hello), s.host);
        if (v.status === "need-more") return;
        if (v.status === "bad") {
          onLog({ event: "refused", why: "tls-" + v.reason });
          return drop(s, CLOSE.blocked);
        }
        s.helloOk = true;
        s.queue.push(...s.hello);
        s.hello = [];
        return void pump(s);
      }
      case T.CLOSE: {
        const s = streams.get(p.id);
        if (!s) return;
        s.closed = true;
        streams.delete(p.id);
        s.conn?.close();
        return;
      }
      default: // CONTINUE from a client, INFO and unknown types are ignored
    }
  }

  // Called by the entry about every 250 ms: time caps, connect timeouts and
  // resuming upstream reads once the WebSocket send buffer has drained.
  function tick() {
    if (ended) return;
    const t = now();
    if (t - startedAt > L.maxSessionMs) return end(1008, "session time cap");
    if (t - lastActivity > L.idleMs) return end(1001, "idle");
    for (const s of [...streams.values()])
      if (
        (!s.conn && t - s.startedAt > L.connectTimeoutMs) ||
        (!s.helloOk && t - s.startedAt > L.helloTimeoutMs)
      )
        drop(s, CLOSE.timeout);
    if (paused && !(buffered() > L.lowWater)) {
      paused = false;
      for (const o of streams.values()) o.conn?.resume?.();
    }
  }

  send(continuePacket(0, L.streamBuffer));
  return {
    onMessage,
    onClose: () => end(1000, "closed"),
    tick,
    stats: () => ({ streams: streams.size, totalBytes, ended }),
  };
}
