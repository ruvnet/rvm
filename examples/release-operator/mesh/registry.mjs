// Read-only service descriptors for a single operator-enrolled mesh.
// This module has no networking. All endpoints and identity keys are local grants.
import { createPublicKey, sign, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const MAX_TTL = 300;
// Static descriptors are smaller than this even at the maximum endpoint length.
const MAX_RECORD_BYTES = 8192;
const storedColumns = `sequence,revoked,CASE WHEN length(CAST(envelope AS BLOB)) <= ${MAX_RECORD_BYTES}
  THEN envelope ELSE NULL END AS envelope`;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const domain = "rvm-enrolled-mesh/service/v1";

function requireValue(ok, message) {
  if (!ok) throw Error(message);
}
function id(value) {
  requireValue(
    typeof value === "string" && idPattern.test(value),
    "Invalid identifier",
  );
}
function fields(value, keys) {
  requireValue(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
    "Invalid record fields",
  );
}
function encoded(value, length) {
  if (typeof value !== "string" || value.length !== Math.ceil(length / 3) * 4)
    return false;
  const buf = Buffer.from(value, "base64");
  return buf.length === length && buf.toString("base64") === value;
}
export function keyId(pub) {
  requireValue(
    pub?.type === "public" && pub.asymmetricKeyType === "ed25519",
    "Expected Ed25519 public key",
  );
  return pub.export({ format: "der", type: "spki" }).toString("base64");
}
function parseKey(s) {
  requireValue(
    typeof s === "string" && s.length <= 128,
    "Invalid signing identity",
  );
  const k = createPublicKey({
    key: Buffer.from(s, "base64"),
    format: "der",
    type: "spki",
  });
  requireValue(keyId(k) === s, "Invalid signing identity");
  return k;
}

function serviceFields(protocol) {
  return protocol === "wireguard"
    ? ["service", "protocol", "endpoint", "wireguardKey"]
    : ["service", "protocol", "endpoint"];
}
function grantShape(g) {
  id(g.service);
  requireValue(
    typeof g.endpoint === "string" &&
      g.endpoint.length <= 1024 &&
      !/[\s\\]/.test(g.endpoint),
    "Invalid service URL",
  );
  const u = new URL(g.endpoint);
  requireValue(
    !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.hostname &&
      !u.hostname.includes("*") &&
      !/[?#]/.test(g.endpoint),
    "Invalid service URL",
  );
  const local = u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  switch (g.protocol) {
    case "api":
    case "mcp":
      requireValue(
        u.protocol === "https:" || (u.protocol === "http:" && local),
        "API and MCP require TLS off loopback",
      );
      break;
    case "wisp":
      requireValue(
        u.protocol === "wss:" || (u.protocol === "ws:" && local),
        "Wisp requires TLS off loopback",
      );
      break;
    case "wireguard":
      requireValue(
        u.protocol === "udp:" &&
          u.port &&
          Number(u.port) > 0 &&
          Number(u.port) <= 65535 &&
          (u.pathname === "" || u.pathname === "/") &&
          encoded(g.wireguardKey, 32),
        "Invalid WireGuard endpoint or tunnel key",
      );
      break;
    default:
      throw Error("Unsupported protocol");
  }
  return u;
}
function descriptorShape(d) {
  fields(d, [
    "version",
    "mesh",
    "peer",
    ...serviceFields(d?.protocol),
    "sequence",
    "issuedAt",
    "expiresAt",
  ]);
  requireValue(d.version === 1, "Unknown descriptor version");
  id(d.mesh);
  id(d.peer);
  grantShape(d);
  requireValue(
    Number.isSafeInteger(d.sequence) && d.sequence >= 1,
    "Invalid sequence",
  );
  requireValue(
    Number.isSafeInteger(d.issuedAt) &&
      d.issuedAt >= 0 &&
      Number.isSafeInteger(d.expiresAt) &&
      d.expiresAt > d.issuedAt &&
      d.expiresAt - d.issuedAt <= MAX_TTL,
    "Invalid descriptor lifetime",
  );
}
function bytes(d) {
  return Buffer.from(
    JSON.stringify([
      domain,
      d.version,
      d.mesh,
      d.peer,
      d.service,
      d.protocol,
      d.endpoint,
      d.wireguardKey ?? null,
      d.sequence,
      d.issuedAt,
      d.expiresAt,
    ]),
  );
}
export function signDescriptor(descriptor, privateKey) {
  descriptorShape(descriptor);
  requireValue(
    privateKey?.type === "private" &&
      privateKey.asymmetricKeyType === "ed25519",
    "Expected private Ed25519 key",
  );
  return {
    descriptor: Object.freeze({ ...descriptor }),
    signature: sign(null, bytes(descriptor), privateKey).toString("base64"),
  };
}
function seconds(now) {
  requireValue(Number.isSafeInteger(now) && now >= 0, "Expected Unix seconds");
  return now;
}
const utcSeconds = () => Math.floor(Date.now() / 1000);
const rowId = (peer, service) => peer + "/" + service;

export class ServiceRegistry {
  #mesh;
  #members = new Map();
  #grants = new Map();
  #db;
  #lookup;
  #scan;
  #verified = new Map();
  constructor(config, { database = ":memory:" } = {}) {
    fields(config, ["mesh", "members"]);
    id(config.mesh);
    this.#mesh = config.mesh;
    requireValue(
      Array.isArray(config.members) && config.members.length <= 256,
      "Invalid enrollment size",
    );
    const usedKeys = new Set(),
      endpoints = new Map();
    for (const m of config.members) {
      fields(m, ["peer", "publicKey", "services"]);
      id(m.peer);
      requireValue(
        !this.#members.has(m.peer) && !usedKeys.has(m.publicKey),
        "Peer or identity collision",
      );
      requireValue(
        Array.isArray(m.services) && m.services.length <= 32,
        "Invalid service count",
      );
      this.#members.set(m.peer, parseKey(m.publicKey));
      usedKeys.add(m.publicKey);
      for (const g of m.services) {
        fields(g, serviceFields(g?.protocol));
        const u = grantShape(g);
        // One endpoint cannot be claimed by different peers, including URL aliases.
        const endpoint = u.href;
        requireValue(
          !endpoints.has(endpoint) || endpoints.get(endpoint) === m.peer,
          "Endpoint owner collision",
        );
        endpoints.set(endpoint, m.peer);
        const name = rowId(m.peer, g.service);
        requireValue(!this.#grants.has(name), "Service name collision");
        this.#grants.set(name, Object.freeze({ ...g }));
      }
    }
    this.#db = new DatabaseSync(database);
    this.#db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS mesh_services(
        mesh TEXT NOT NULL,peer TEXT NOT NULL,service TEXT NOT NULL,
        sequence INTEGER NOT NULL,revoked INTEGER NOT NULL,envelope TEXT,
        PRIMARY KEY(mesh,peer,service)
      );`);
    this.#lookup = this.#db.prepare(
      `SELECT ${storedColumns} FROM mesh_services WHERE mesh=? AND peer=? AND service=?`,
    );
    this.#scan = this.#db.prepare(
      `SELECT peer,service,${storedColumns} FROM mesh_services WHERE mesh=? AND revoked=0 ORDER BY peer,service`,
    );
  }
  publicKey(peer) {
    const k = this.#members.get(peer);
    requireValue(k, "Unenrolled peer");
    return keyId(k);
  }
  #verify(env, now) {
    seconds(now);
    fields(env, ["descriptor", "signature"]);
    const d = env.descriptor;
    descriptorShape(d);
    requireValue(d.mesh === this.#mesh, "Foreign mesh");
    const g = this.#grants.get(rowId(d.peer, d.service));
    requireValue(
      g &&
        g.protocol === d.protocol &&
        g.endpoint === d.endpoint &&
        g.wireguardKey === d.wireguardKey,
      "Service outside static enrollment",
    );
    requireValue(
      d.issuedAt <= now && now < d.expiresAt,
      "Announcement expired or not yet valid",
    );
    requireValue(
      encoded(env.signature, 64) &&
        verify(
          null,
          bytes(d),
          this.#members.get(d.peer),
          Buffer.from(env.signature, "base64"),
        ),
      "Invalid announcement signature",
    );
    return d;
  }
  accept(envelope, now = utcSeconds()) {
    const d = this.#verify(envelope, now);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#row(d.peer, d.service);
      requireValue(!row?.revoked, "Service revoked");
      if (row && row.sequence === d.sequence) {
        // Same signed canonical message can be delivered through multiple seeds.
        requireValue(
          this.#stored(d.peer, d.service, row, now).env.signature ===
            envelope.signature,
          "Sequence collision",
        );
      } else {
        requireValue(!row || d.sequence > row.sequence, "Stale sequence");
        this.#db
          .prepare(
            `INSERT INTO mesh_services VALUES(?,?,?,?,0,?)
          ON CONFLICT(mesh,peer,service) DO UPDATE SET sequence=excluded.sequence,envelope=excluded.envelope`,
          )
          .run(
            this.#mesh,
            d.peer,
            d.service,
            d.sequence,
            JSON.stringify(envelope),
          );
      }
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
    return Object.freeze({ ...d });
  }
  #row(peer, service) {
    return this.#lookup.get(this.#mesh, peer, service);
  }
  revoke(peer, service) {
    requireValue(this.#grants.has(rowId(peer, service)), "Unenrolled service");
    this.#db
      .prepare(
        `INSERT INTO mesh_services VALUES(?,?,?,0,1,NULL)
      ON CONFLICT(mesh,peer,service) DO UPDATE SET revoked=1`,
      )
      .run(this.#mesh, peer, service);
  }
  #stored(peer, service, row, now) {
    const name = rowId(peer, service);
    requireValue(
      this.#grants.has(name) && row && !row.revoked && row.envelope,
      "Unannounced or revoked service",
    );
    const cached = this.#verified.get(name);
    if (
      cached &&
      cached.encoded === row.envelope &&
      cached.env.descriptor.sequence === row.sequence
    ) {
      const d = cached.env.descriptor;
      requireValue(
        d.issuedAt <= now && now < d.expiresAt,
        "Announcement expired or not yet valid",
      );
      return cached;
    }
    const env = JSON.parse(row.envelope);
    const d = this.#verify(env, now);
    requireValue(
      d.peer === peer && d.service === service && d.sequence === row.sequence,
      "Stored descriptor does not match its row",
    );
    // No mutable objects or arrays inside the descriptor. These are the exact
    // bytes verified for this instance's immutable out-of-band enrollment.
    Object.freeze(d);
    Object.freeze(env);
    const result = {
      encoded: row.envelope,
      env,
      byteLength: Buffer.byteLength(JSON.stringify(env)),
    };
    this.#verified.set(name, result);
    return result;
  }
  resolve(peer, service, now = utcSeconds()) {
    seconds(now);
    return this.#stored(peer, service, this.#row(peer, service), now).env
      .descriptor;
  }
  listEnvelopes(now = utcSeconds(), maxBytes = Infinity) {
    seconds(now);
    requireValue(
      maxBytes === Infinity ||
        (Number.isSafeInteger(maxBytes) && maxBytes >= 0),
      "Invalid catalog byte budget",
    );
    const active = [];
    let bytes = 2; // JSON array delimiters; the HTTP/MCP adapter budgets its own wrapper.
    requireValue(bytes <= maxBytes, "Catalog too large");
    for (const row of this.#scan.iterate(this.#mesh)) {
      let entry;
      try {
        entry = this.#stored(row.peer, row.service, row, now);
      } catch {
        continue;
      }
      bytes += entry.byteLength + (active.length ? 1 : 0);
      requireValue(bytes <= maxBytes, "Catalog too large");
      active.push(entry.env);
    }
    return active;
  }
  list(now = utcSeconds()) {
    return this.listEnvelopes(now).map((e) => Object.freeze(e.descriptor));
  }
  close() {
    this.#db.close();
  }
}
