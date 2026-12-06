import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceRegistry, keyId, signDescriptor } from "./registry.mjs";

const pair = () => generateKeyPairSync("ed25519"),
  now = 1800000000;
const api = {
  service: "audit-status",
  protocol: "api",
  endpoint: "http://127.0.0.1:4168/mesh/v1/query",
};
const mcp = {
  service: "mcp-status",
  protocol: "mcp",
  endpoint: "https://mcp.example.invalid/rvm",
};
const wisp = {
  service: "wisp-peer",
  protocol: "wisp",
  endpoint: "wss://net.example.invalid/wisp",
};
const wg = {
  service: "vpn",
  protocol: "wireguard",
  endpoint: "udp://10.100.0.2:51820",
  wireguardKey: randomBytes(32).toString("base64"),
};
const member = (pair, services, peer = "alice") => ({
  peer,
  publicKey: keyId(pair.publicKey),
  services,
});
const d = (service, extra = {}) => ({
  version: 1,
  mesh: "local-test",
  peer: "alice",
  ...service,
  issuedAt: now,
  expiresAt: now + 60,
  sequence: 1,
  ...extra,
});

test("all four service protocols are pinned and a seed can relay complete signed records", () => {
  const a = pair(),
    cfg = { mesh: "local-test", members: [member(a, [api, mcp, wisp, wg])] };
  const seed = new ServiceRegistry(cfg),
    peer = new ServiceRegistry(cfg);
  try {
    for (const g of [api, mcp, wisp, wg]) {
      const env = signDescriptor(d(g), a.privateKey);
      seed.accept(env, now);
      seed.accept(
        {
          ...env,
          descriptor: Object.fromEntries(
            Object.entries(env.descriptor).reverse(),
          ),
        },
        now,
      );
    }
    assert.equal(seed.list(now).length, 4);
    for (const env of seed.listEnvelopes(now)) peer.accept(env, now);
    assert.deepEqual(seed.list(now), peer.list(now));
    assert.equal(peer.publicKey("alice"), keyId(a.publicKey));
    assert.ok(Object.isFrozen(peer.resolve("alice", api.service, now)));
    assert.deepEqual(peer.list(now + 60), []);
    assert.throws(
      () => peer.resolve("alice", api.service, now + 60),
      /expired/,
    );
  } finally {
    seed.close();
    peer.close();
  }
});

test("reject forgery, foreign mesh, unpinned protocol/endpoint/key and unsigned extras", () => {
  const a = pair(),
    b = pair(),
    db = new ServiceRegistry({
      mesh: "local-test",
      members: [member(a, [api, wg])],
    });
  try {
    for (const [record, pattern] of [
      [signDescriptor(d(api), b.privateKey), /signature/],
      [signDescriptor(d(api, { mesh: "other" }), a.privateKey), /Foreign/],
      [signDescriptor(d(api, { protocol: "mcp" }), a.privateKey), /static/],
      [
        signDescriptor(
          d(api, { endpoint: "https://public.example.invalid" }),
          a.privateKey,
        ),
        /static/,
      ],
      [
        signDescriptor(
          d(wg, { wireguardKey: randomBytes(32).toString("base64") }),
          a.privateKey,
        ),
        /static/,
      ],
      [signDescriptor(d(api, { issuedAt: now + 1 }), a.privateKey), /not yet/],
      [signDescriptor(d(api, { peer: "unknown" }), b.privateKey), /static/],
      [{ ...signDescriptor(d(api), a.privateKey), action: "deploy" }, /fields/],
    ])
      assert.throws(() => db.accept(record, now), pattern);
    assert.throws(
      () => signDescriptor(d(api, { expiresAt: now + 301 }), a.privateKey),
      /lifetime/,
    );
    assert.throws(
      () =>
        signDescriptor(
          d(api, { endpoint: "http://10.1.1.1/status" }),
          a.privateKey,
        ),
      /TLS/,
    );
    assert.throws(
      () => signDescriptor(d(wg, { wireguardKey: "oops" }), a.privateKey),
      /WireGuard/,
    );
    assert.deepEqual(db.list(now), []);
  } finally {
    db.close();
  }
});

test("sequence watermarks and local revocation survive restarts, transports and renewals", () => {
  const dir = mkdtempSync(join(tmpdir(), "rvm-mesh-registry-")),
    file = join(dir, "services.sqlite");
  const a = pair(),
    cfg = { mesh: "local-test", members: [member(a, [api, wg])] };
  let db = new ServiceRegistry(cfg, { database: file });
  try {
    const first = signDescriptor(d(api), a.privateKey);
    const second = signDescriptor(
      d(api, { sequence: 2, expiresAt: now + 80 }),
      a.privateKey,
    );
    db.accept(first, now);
    db.accept(second, now);
    db.close();
    db = new ServiceRegistry(cfg, { database: file });
    assert.throws(() => db.accept(first, now), /Stale/);
    assert.throws(
      () =>
        db.accept(
          signDescriptor(
            d(api, { sequence: 2, expiresAt: now + 81 }),
            a.privateKey,
          ),
          now,
        ),
      /collision/,
    );
    db.revoke("alice", api.service);
    db.revoke("alice", wg.service); // Revocation can precede an announcement.
    db.close();
    db = new ServiceRegistry(cfg, { database: file });
    assert.throws(() => db.accept(second, now), /revoked/);
    assert.throws(
      () =>
        db.accept(signDescriptor(d(api, { sequence: 3 }), a.privateKey), now),
      /revoked/,
    );
    assert.throws(
      () => db.accept(signDescriptor(d(wg), a.privateKey), now),
      /revoked/,
    );
    assert.deepEqual(db.listEnvelopes(now), []);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reject ambiguous enrollment before any peer advertisement can be accepted", () => {
  const a = pair(),
    b = pair();
  const make = (members) => new ServiceRegistry({ mesh: "x", members });
  assert.throws(
    () => make([member(a, [api]), member(b, [api], "bob")]),
    /Endpoint owner collision/,
  );
  assert.throws(
    () => make([member(a, [api]), member(a, [mcp], "bob")]),
    /identity collision/,
  );
  assert.throws(
    () => make([member(a, [api, { ...mcp, service: api.service }])]),
    /name collision/,
  );
  assert.throws(
    () =>
      make([
        member(a, [{ ...api, endpoint: "https://user:pw@host.invalid/x" }]),
      ]),
    /URL/,
  );
});

import { DatabaseSync } from "node:sqlite";
test("verified cache checks database contents, time, current enrollment and revocation across connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "rvm-verified-cache-")),
    database = join(dir, "r.sqlite");
  const a = pair(),
    cfg = { mesh: "local-test", members: [member(a, [api, mcp])] };
  const r = new ServiceRegistry(cfg, { database }),
    writer = new ServiceRegistry(cfg, { database }),
    raw = new DatabaseSync(database);
  try {
    const e = signDescriptor(d(api), a.privateKey),
      other = signDescriptor(d(mcp), a.privateKey);
    writer.accept(e, now);
    writer.accept(other, now);
    const snapshot = r.listEnvelopes(now);
    assert.equal(snapshot.length, 2);
    assert.throws(() => {
      snapshot[0].descriptor.sequence = 400;
    }, TypeError);
    assert.throws(() => {
      snapshot[0].signature = "garbage";
    }, TypeError);
    const budget = Buffer.byteLength(JSON.stringify(snapshot));
    assert.deepEqual(r.listEnvelopes(now, budget), snapshot);
    assert.throws(() => r.listEnvelopes(now, budget - 1), /too large/);
    assert.deepEqual(r.list(now + 60), []);
    assert.deepEqual(r.list(now - 1), []);
    assert.deepEqual(r.list(now).length, 2);
    const rawUpdate = raw.prepare(
      "UPDATE mesh_services SET envelope=?,sequence=? WHERE peer='alice' AND service=?",
    );
    rawUpdate.run(JSON.stringify(other), 1, api.service);
    assert.throws(() => r.resolve("alice", api.service, now), /row/); // Signed bytes for a different enrolled service.
    assert.equal(r.listEnvelopes(now).length, 1);
    rawUpdate.run(
      JSON.stringify({
        ...e,
        descriptor: { ...e.descriptor, expiresAt: now + 59 },
      }),
      1,
      api.service,
    );
    assert.throws(() => r.resolve("alice", api.service, now), /signature/);
    rawUpdate.run(" ".repeat(9000) + JSON.stringify(e), 1, api.service);
    assert.throws(() => r.resolve("alice", api.service, now)); // Oversized stored values discarded before JSON decoding.
    rawUpdate.run(JSON.stringify(e), 2, api.service);
    assert.throws(() => r.resolve("alice", api.service, now), /row/);
    rawUpdate.run(JSON.stringify(e), 1, api.service);
    const replacement = signDescriptor(d(api, { sequence: 2 }), a.privateKey);
    writer.accept(replacement, now);
    assert.equal(r.resolve("alice", api.service, now).sequence, 2);
    const newIdentity = new ServiceRegistry(
      { mesh: "local-test", members: [member(pair(), [api])] },
      { database },
    );
    try {
      assert.deepEqual(newIdentity.list(now), []);
    } finally {
      newIdentity.close();
    }
    writer.revoke("alice", api.service);
    assert.throws(() => r.resolve("alice", api.service, now), /revoked/);
    assert.deepEqual(
      r.list(now).map((x) => x.service),
      [mcp.service],
    );
  } finally {
    raw.close();
    writer.close();
    r.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
