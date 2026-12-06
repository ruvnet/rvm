// Authenticated, one-hop transport for release audit status. A peer supplies a
// service name, never an upstream URL, HTTP headers or an arbitrary tool call.
import { createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const SERVICE = "audit-status";
const LIMIT = 8192;
const TTL = 30;
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9._-]{1,64}$/;
const reject = () => {
  throw Error("Relay request rejected");
};
function statusView(value) {
  if (
    !value ||
    !["ready", "paused", "degraded"].includes(value.state) ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 0 ||
    typeof value.checkpointDigest !== "string" ||
    !digestPattern.test(value.checkpointDigest)
  )
    reject();
  return {
    state: value.state,
    generation: value.generation,
    checkpointDigest: value.checkpointDigest,
  };
}
function wire(array) {
  return Buffer.from(JSON.stringify(array));
}
function signed(key, array) {
  return sign(null, wire(array), key).toString("base64");
}
function verified(key, array, sig) {
  if (
    typeof sig !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(sig) ||
    !verify(null, wire(array), key, Buffer.from(sig, "base64"))
  )
    reject();
}
async function bounded(stream) {
  const chunks = [];
  let n = 0;
  if (!stream) reject();
  for await (const chunk of stream) {
    n += chunk.length;
    if (n > LIMIT) reject();
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function message(q) {
  return [
    "rvm-mesh-query-v1",
    q.mesh,
    q.from,
    q.to,
    SERVICE,
    q.nonce,
    q.issuedAt,
    q.hop,
  ];
}
function fresh(issuedAt, now) {
  return (
    Number.isSafeInteger(issuedAt) &&
    issuedAt <= now + 3 &&
    issuedAt >= now - TTL
  );
}
function answer(q, s) {
  return [
    "rvm-mesh-answer-v1",
    ...message(q),
    s.state,
    s.generation,
    s.checkpointDigest,
  ];
}
function targetURL(endpoint) {
  const u = new URL(endpoint);
  const local =
    u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname);
  if (
    (!local && u.protocol !== "https:") ||
    u.username ||
    u.password ||
    u.hash ||
    u.search
  )
    reject();
  return u;
}
export function createTransceiver({
  registry,
  mesh,
  peer,
  privateKey,
  members,
  readers,
  dbPath,
  readStatus,
  upstream,
  clock = () => Math.floor(Date.now() / 1000),
}) {
  if (
    !idPattern.test(mesh) ||
    !idPattern.test(peer) ||
    privateKey?.asymmetricKeyType !== "ed25519" ||
    !dbPath ||
    (typeof readStatus === "function") === Boolean(upstream) ||
    upstream === peer
  )
    reject();
  const keys = new Map(
    members.map((m) => [
      m.peer,
      createPublicKey({
        key: Buffer.from(m.publicKey, "base64"),
        format: "der",
        type: "spki",
      }),
    ]),
  );
  for (const m of members)
    if (
      m.publicKey !== registry.publicKey(m.peer) ||
      keys.get(m.peer).asymmetricKeyType !== "ed25519"
    )
      reject();
  const permitted = new Set(readers);
  if (
    !keys.get(peer)?.equals(createPublicKey(privateKey)) ||
    [...permitted].some((id) => !keys.has(id))
  )
    reject();
  const db = new DatabaseSync(dbPath);
  db.exec(
    "PRAGMA busy_timeout=1500; CREATE TABLE IF NOT EXISTS relay_nonce(mesh TEXT, receiver TEXT, sender TEXT, nonce TEXT, seen INTEGER, UNIQUE(mesh,receiver,sender,nonce)); CREATE INDEX IF NOT EXISTS relay_seen ON relay_nonce(seen)",
  );
  function consume(q, now) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM relay_nonce WHERE seen < ?").run(now - 60);
      if (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM relay_nonce WHERE mesh=? AND receiver=? AND sender=?",
          )
          .get(mesh, peer, q.from).n >= 32
      )
        reject();
      db.prepare("INSERT INTO relay_nonce VALUES(?,?,?,?,?)").run(
        mesh,
        peer,
        q.from,
        q.nonce,
        now,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function resolve(id) {
    const d = registry.resolve(id, SERVICE, clock());
    if (
      d.mesh !== mesh ||
      d.peer !== id ||
      d.service !== SERVICE ||
      !["api", "mcp"].includes(d.protocol)
    )
      reject();
    return d;
  }
  async function query(id, hop = 0) {
    const d = resolve(id);
    resolve(peer);
    if (!keys.has(id) || id === peer || ![0, 1].includes(hop)) reject();
    const dest = targetURL(d.endpoint);
    const q = {
      mesh,
      from: peer,
      to: id,
      nonce: randomBytes(16).toString("hex"),
      issuedAt: clock(),
      hop,
    };
    const packet = { ...q, signature: signed(privateKey, message(q)) };
    const payload =
      d.protocol === "api"
        ? packet
        : {
            jsonrpc: "2.0",
            id: q.nonce,
            method: "tools/call",
            params: { name: "audit_status_read", arguments: packet },
          };
    const res = await fetch(dest, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(3500),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (
      !res.ok ||
      !res.headers.get("content-type")?.startsWith("application/json")
    ) {
      await res.body?.cancel();
      reject();
    }
    const json = await bounded(res.body);
    if (
      d.protocol === "mcp" &&
      (json.id !== q.nonce ||
        json.jsonrpc !== "2.0" ||
        json.error ||
        json.result?.isError)
    )
      reject();
    const reply = d.protocol === "api" ? json : json.result.structuredContent;
    const status = statusView(reply?.status);
    verified(keys.get(id), answer(q, status), reply?.signature);
    resolve(peer);
    if (resolve(id).endpoint !== d.endpoint || !fresh(q.issuedAt, clock()))
      reject();
    return status;
  }
  async function handler(req, res) {
    const send = (code, obj) => {
      res.writeHead(code, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(obj));
    };
    try {
      const own = resolve(peer);
      if (req.url !== targetURL(own.endpoint).pathname) {
        send(404, {});
        return;
      }
      if (req.method !== "POST") {
        send(405, {});
        return;
      }
      if (
        req.headers["content-type"]?.split(";")[0] !== "application/json" ||
        Number(req.headers["content-length"]) > LIMIT
      ) {
        send(400, {});
        return;
      }
      const data = await bounded(req),
        mcp = own.protocol === "mcp";
      if (
        mcp &&
        (data.jsonrpc !== "2.0" ||
          data.method !== "tools/call" ||
          data.params?.name !== "audit_status_read")
      )
        reject();
      const q = mcp ? data.params.arguments : data;
      const now = clock();
      if (
        !q ||
        !permitted.has(q.from) ||
        q.mesh !== mesh ||
        q.to !== peer ||
        !fresh(q.issuedAt, now) ||
        ![0, 1].includes(q.hop) ||
        typeof q.nonce !== "string" ||
        !/^[a-f0-9]{32}$/.test(q.nonce) ||
        (mcp && data.id !== q.nonce)
      )
        reject();
      resolve(q.from);
      verified(keys.get(q.from), message(q), q.signature);
      consume(q, now);
      if (upstream && q.hop !== 0) reject();
      const status = statusView(
        upstream ? await query(upstream, 1) : await readStatus(),
      );
      resolve(q.from);
      resolve(peer);
      if (!fresh(q.issuedAt, clock())) reject();
      const reply = {
        status,
        signature: signed(privateKey, answer(q, status)),
      };
      send(
        200,
        mcp
          ? {
              jsonrpc: "2.0",
              id: q.nonce,
              result: {
                content: [{ type: "text", text: JSON.stringify(status) }],
                structuredContent: reply,
              },
            }
          : reply,
      );
    } catch {
      send(403, { error: "Relay request rejected" });
    }
  }
  return { query: (id) => query(id), handler, close: () => db.close() };
}
