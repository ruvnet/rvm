import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTransceiver, SERVICE } from "./relay.mjs";
import { keyId, ServiceRegistry, signDescriptor } from "./registry.mjs";

const mesh = "fixture",
  output = { generation: 7, checkpointDigest: "b".repeat(64), state: "ready" };
function make({
  members,
  advertisements,
  key,
  peer,
  readers,
  upstream,
  dbPath,
  clock,
  readStatus = () => output,
}) {
  const registry = new ServiceRegistry({ mesh, members });
  for (const entry of advertisements)
    registry.accept(entry, Math.floor(Date.now() / 1000));
  const node = createTransceiver({
    registry,
    mesh,
    peer,
    privateKey: createPrivateKey(key),
    members,
    readers,
    upstream,
    readStatus: upstream ? undefined : readStatus,
    dbPath,
    clock,
  });
  return { registry, node };
}
async function port(s) {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
}
const ids = ["observer", "middle", "source"];
function cluster(ports, lifetimes = {}) {
  const keys = Object.fromEntries(
    ids.map((id) => [id, generateKeyPairSync("ed25519")]),
  );
  const now = Math.floor(Date.now() / 1000);
  const members = ids.map((peer, i) => ({
    peer,
    publicKey: keyId(keys[peer].publicKey),
    services: [
      {
        service: SERVICE,
        protocol: i === 2 ? "mcp" : "api",
        endpoint:
          "http://127.0.0.1:" +
          ports[i] +
          (i === 2 ? "/mcp" : "/mesh/v1/query"),
      },
    ],
  }));
  const advertisements = members.map((m) =>
    signDescriptor(
      {
        version: 1,
        mesh,
        peer: m.peer,
        ...m.services[0],
        sequence: 1,
        issuedAt: now,
        expiresAt: now + (lifetimes[m.peer] ?? 120),
      },
      keys[m.peer].privateKey,
    ),
  );
  const config = (peer, options) => ({
    peer,
    members,
    advertisements,
    key: keys[peer].privateKey.export({ format: "pem", type: "pkcs8" }),
    dbPath: ":memory:",
    ...options,
  });
  return { keys, members, config };
}
function packet(key, overrides = {}) {
  const q = {
    mesh,
    from: "observer",
    to: "source",
    hop: 0,
    issuedAt: Math.floor(Date.now() / 1000),
    nonce: "a".repeat(32),
    ...overrides,
  };
  q.signature = sign(
    null,
    Buffer.from(
      JSON.stringify([
        "rvm-mesh-query-v1",
        mesh,
        q.from,
        q.to,
        SERVICE,
        q.nonce,
        q.issuedAt,
        q.hop,
      ]),
    ),
    key,
  ).toString("base64");
  return q;
}
function rpc(q, method = "audit_status_read") {
  return {
    jsonrpc: "2.0",
    id: q.nonce,
    method: "tools/call",
    params: { name: method, arguments: q },
  };
}
async function post(url, body) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

if (process.argv.includes("--relay-fixture")) {
  let node;
  const http = createServer((a, b) => node.handler(a, b));
  process.send({ port: await port(http) });
  process.on("message", (cfg) => {
    node = make(cfg).node;
    process.send("ready");
  });
} else {
  test("in-flight status requires current grants, a fresh query and a string digest", async (t) => {
    for (const {
      name,
      revoke,
      lifetimes,
      receiveDelay = 0,
      sourceDelay = 0,
      status = output,
    } of [
      { name: "caller revoked", revoke: "observer" },
      { name: "destination revoked", revoke: "source" },
      {
        name: "caller grant expires",
        lifetimes: { observer: 5 },
        receiveDelay: 6,
      },
      {
        name: "destination grant expires",
        lifetimes: { source: 5 },
        receiveDelay: 6,
      },
      { name: "expired query on receipt", receiveDelay: 31 },
      { name: "expired query before signing", sourceDelay: 31 },
      {
        name: "array digest",
        status: { ...output, checkpointDigest: [output.checkpointDigest] },
      },
    ]) {
      await t.test(name, async () => {
        let client, source;
        const http = createServer((req, res) => source.node.handler(req, res));
        try {
          const p = await port(http);
          const { config } = cluster([31001, 31002, p], lifetimes);
          const issuedAt = Math.floor(Date.now() / 1000);
          let callerTime = issuedAt,
            sourceTime = issuedAt,
            reads = 0;
          client = make(
            config("observer", { readers: [], clock: () => callerTime }),
          );
          source = make(
            config("source", {
              readers: ["observer"],
              clock: () => sourceTime,
              readStatus() {
                reads++;
                if (revoke) client.registry.revoke(revoke, SERVICE);
                callerTime += receiveDelay;
                sourceTime += sourceDelay;
                return status;
              },
            }),
          );
          await assert.rejects(client.node.query("source"));
          assert.equal(
            reads,
            1,
            "source accepted and processed the enrolled request",
          );
        } finally {
          http.closeAllConnections();
          await new Promise((ok) => http.close(ok));
          for (const entry of [source, client]) {
            entry?.node.close();
            entry?.registry.close();
          }
        }
      });
    }
  });
  test(
    "enrolled transceiver crosses an API relay process to a fixed MCP status source",
    { timeout: 12000 },
    async () => {
      let source;
      const http = createServer((a, b) => source.node.handler(a, b));
      const port3 = await port(http);
      const child = fork(fileURLToPath(import.meta.url), ["--relay-fixture"], {
        execArgv: [],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      let client;
      try {
        const [{ port: port2 }] = await once(child, "message");
        const { config, members, keys } = cluster([31001, port2, port3]);
        source = make(config("source", { readers: ["middle"] }));
        client = make(config("observer", { readers: [] }));
        const ready = once(child, "message");
        child.send(
          config("middle", { readers: ["observer"], upstream: "source" }),
        );
        await ready;
        assert.deepEqual(await client.node.query("middle"), output);
        const doubleRelay = packet(keys.observer.privateKey, {
          to: "middle",
          hop: 1,
        });
        assert.equal(
          (await post(members[1].services[0].endpoint, doubleRelay)).status,
          403,
        );
        await assert.rejects(client.node.query("source"));
        await assert.rejects(client.node.query("unknown"));
      } finally {
        const exited = once(child, "exit");
        child.kill();
        await exited;
        http.closeAllConnections();
        await new Promise((ok) => http.close(ok));
        source?.node.close();
        source?.registry.close();
        client?.node.close();
        client?.registry.close();
      }
    },
  );
  test("deny tampered, replayed, expired, revoked, excessive and wrong-tool requests", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "rvm-mesh-relay-"));
    let server;
    const http = createServer((a, b) => server.node.handler(a, b));
    try {
      const p = await port(http),
        { keys, config, members } = cluster([31001, 31002, p]);
      const cfg = config("source", {
        dbPath: join(tmp, "replay.db"),
        readers: ["observer"],
      });
      server = make(cfg);
      const url = members[2].services[0].endpoint,
        k = keys.observer.privateKey,
        q = packet(k);
      assert.equal(
        (
          await post(
            url,
            rpc({ ...q, signature: Buffer.alloc(64).toString("base64") }),
          )
        ).status,
        403,
      );
      assert.equal((await post(url, rpc(q, "arbitrary_tool"))).status, 403);
      assert.equal(
        (await post(url, rpc(packet(k, { issuedAt: q.issuedAt - 90 })))).status,
        403,
      );
      assert.equal((await post(url, rpc(q))).status, 200);
      server.node.close();
      server.registry.close();
      server = make(cfg);
      assert.equal((await post(url, rpc(q))).status, 403);
      for (let i = 0; i < 31; i++)
        assert.equal(
          (
            await post(
              url,
              rpc(packet(k, { nonce: i.toString(16).padStart(32, "0") })),
            )
          ).status,
          200,
        );
      assert.equal(
        (await post(url, rpc(packet(k, { nonce: "c".repeat(32) })))).status,
        403,
      );
      // A fresh receiver store isolates revocation from the rate limit.
      server.node.close();
      server.registry.close();
      server = make({ ...cfg, dbPath: ":memory:" });
      server.registry.revoke("observer", SERVICE);
      assert.equal((await post(url, rpc(q))).status, 403);
    } finally {
      http.closeAllConnections();
      await new Promise((ok) => http.close(ok));
      server?.node.close();
      server?.registry.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
}
