// Cloudflare Worker entry for the allowlisted Wisp service. Not exercised by
// the Node tests (it needs workerd); everything it calls is: see handler.mjs.
import { DurableObject } from "cloudflare:workers";
import { connect as dial } from "cloudflare:sockets";
import { createHandler } from "./handler.mjs";
import { createNonceBook, createRateLimiter } from "./gate.mjs";

// One global instance holds the per-IP windows and the token open counts.
// Counters live in memory only: an eviction resets them, which loosens limits
// briefly but never opens the allowlist.
export class EgressGate extends DurableObject {
  limiters = new Map();
  nonces = createNonceBook();
  rate(key, { limit, windowMs }) {
    const id = limit + ":" + windowMs;
    if (!this.limiters.has(id)) this.limiters.set(id, createRateLimiter({ limit, windowMs }));
    return this.limiters.get(id)(key);
  }
  claim(nonce, exp) {
    return this.nonces(nonce, exp);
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
      upgrade,
      connect,
    }).fetch(request, env, ctx);
  },
};
