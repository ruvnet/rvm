// Cloudflare Worker entry for the allowlisted Wisp service. Not exercised by
// the Node tests (it needs workerd); everything it calls is: see handler.mjs.
import { DurableObject } from "cloudflare:workers";
import { connect as dial } from "cloudflare:sockets";
import { createHandler } from "./handler.mjs";
import { MAX_OPENS_PER_TOKEN, REUSE_WINDOW_MS, createRateLimiter, createSessionBook } from "./gate.mjs";

// One global instance. Token open counts are persisted in the DO's SQLite
// storage, so an eviction cannot make a spent token usable again. Rate windows
// and live-session leases are in memory: an eviction resets them (leases also
// expire on their own), which loosens limits briefly but never opens the
// allowlist.
// Shared by every session in this isolate (see wisp.mjs, limits.pool). 48 MiB of
// possibly-queued data plus a 128 MiB isolate leaves room for everything else.
const pool = { bytes: 0, max: 48 * 1024 * 1024 };

export class EgressGate extends DurableObject {
  limiters = new Map();
  sessions = createSessionBook({ perKey: 3, global: 100 });
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL, n INTEGER NOT NULL, first INTEGER NOT NULL)");
  }
  rate(key, { limit, windowMs, overflow }) {
    const id = limit + ":" + windowMs;
    if (!this.limiters.has(id)) this.limiters.set(id, createRateLimiter({ limit, windowMs, overflow }));
    return this.limiters.get(id)(key);
  }
  claim(nonce, exp) {
    const now = Date.now();
    this.sql.exec("DELETE FROM nonces WHERE exp < ?", Math.floor(now / 1000));
    const row = this.sql
      .exec("INSERT INTO nonces (nonce, exp, n, first) VALUES (?, ?, 1, ?) ON CONFLICT(nonce) DO UPDATE SET n = n + 1 RETURNING n, first", nonce, exp, now)
      .one();
    return row.n <= MAX_OPENS_PER_TOKEN && now - row.first <= REUSE_WINDOW_MS;
  }
  peek(nonce) {
    const rows = this.sql.exec("SELECT n, first FROM nonces WHERE nonce = ?", nonce).toArray();
    return !rows.length || (rows[0].n < MAX_OPENS_PER_TOKEN && Date.now() - rows[0].first <= REUSE_WINDOW_MS);
  }
  acquire(key) {
    return this.sessions.acquire(key);
  }
  release(id) {
    this.sessions.release(id);
  }
}

// Workers connect() dials by HOSTNAME: Cloudflare resolves it, we cannot pin or
// inspect the address, so DNS-rebinding defense is the exact-host allowlist
// plus Cloudflare blocking loopback, private and Cloudflare ranges (documented
// in the Workers TCP sockets docs). It also cannot reach Cloudflare-fronted
// hosts, which includes OpenAI/ChatGPT: those need the Node entry.
async function connect({ host, port }, handlers) {
  const socket = dial({ hostname: host, port }, { secureTransport: "off", allowHalfOpen: false });
  await socket.opened;
  const writer = socket.writable.getWriter();
  let hold = null;
  let release = () => {};
  (async () => {
    const reader = socket.readable.getReader();
    try {
      for (;;) {
        if (hold) await hold;
        const { value, done } = await reader.read();
        if (done) break;
        handlers.onData(value);
      }
      handlers.onClose();
    } catch (err) {
      handlers.onClose(err);
    }
  })();
  return {
    write: (u8) => writer.write(u8),
    close: () => void socket.close().catch(() => {}),
    pause() {
      hold ??= new Promise((r) => (release = r));
    },
    resume() {
      release();
      hold = null;
    },
  };
}

function upgrade() {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  return { response: new Response(null, { status: 101, webSocket: client }), socket: server };
}

export default {
  fetch(request, env, ctx) {
    const gate = env.GATE.get(env.GATE.idFromName("gate"));
    return createHandler({
      rate: (key, cfg) => gate.rate(key, cfg),
      claim: (nonce, exp) => gate.claim(nonce, exp),
      peek: (nonce) => gate.peek(nonce),
      acquire: (key) => gate.acquire(key),
      // The close handler runs after fetch() returned; without waitUntil the
      // runtime cancels this call and the lease would only expire by itself.
      release: (id) => {
        const done = gate.release(id);
        ctx.waitUntil(done.catch(() => {}));
        return done;
      },
      // Worker WebSockets give no send buffer, so a client that never reads could
      // make the isolate queue everything: per-session and isolate-wide budgets.
      limits: { maxTotalBytes: 16 * 1024 * 1024, pool },
      upgrade,
      connect,
    }).fetch(request, env, ctx);
  },
};
