// Same payload, enrolled identities and audited path; no Internet requests.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { keyId, ServiceRegistry, signDescriptor } from "./registry.mjs";
import { createTransceiver, SERVICE } from "./relay.mjs";

const warmup = 40,
  samples = 240;
const status = Object.freeze({
  state: "ready",
  generation: 11,
  checkpointDigest: "c".repeat(64),
});
function percentile(samples, q) {
  return samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * q) - 1];
}
function stats(times) {
  return {
    n: times.length,
    p50Ms: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
    meanMs: times.reduce((s, v) => s + v, 0) / times.length,
  };
}
export async function benchmark() {
  const dir = await mkdtemp(join(tmpdir(), "rvm-relay-bench-"));
  const servers = [],
    nodes = {},
    peers = ["origin", "middle", "source"],
    registries = [];
  const metrics = {
    direct: { times: [], registry: [], calls: 0 },
    oneHop: { times: [], registry: [], calls: 0 },
  };
  let active = null,
    spent = 0,
    calls = 0,
    clock = 1700000000,
    seq = 0;
  try {
    const keys = Object.fromEntries(
      peers.map((id) => [id, generateKeyPairSync("ed25519")]),
    );
    const members = [];
    for (const peer of peers) {
      const server = createServer((req, res) => nodes[peer].handler(req, res));
      servers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      members.push({
        peer,
        publicKey: keyId(keys[peer].publicKey),
        services: [
          {
            service: SERVICE,
            protocol: "api",
            endpoint:
              "http://127.0.0.1:" + server.address().port + "/mesh/v1/query",
          },
        ],
      });
    }
    for (const peer of peers) {
      const registry = new ServiceRegistry(
        { mesh: "bench", members },
        { database: join(dir, peer + "-registry.sqlite") },
      );
      registries.push(registry);
      const instrumented = {
        publicKey: (id) => registry.publicKey(id),
        resolve(...args) {
          if (!active) return registry.resolve(...args);
          const t = performance.now();
          try {
            return registry.resolve(...args);
          } finally {
            spent += performance.now() - t;
            calls++;
          }
        },
      };
      nodes[peer] = createTransceiver({
        registry: instrumented,
        peer,
        mesh: "bench",
        privateKey: keys[peer].privateKey,
        members,
        readers: peer === "source" ? ["middle", "origin"] : ["origin"],
        dbPath: join(dir, peer + "-nonce.sqlite"),
        upstream: peer === "middle" ? "source" : undefined,
        readStatus: peer === "middle" ? undefined : () => status,
        clock: () => clock,
      });
    }
    function renew() {
      clock += 61;
      seq++;
      for (const member of members) {
        const signed = signDescriptor(
          {
            version: 1,
            mesh: "bench",
            peer: member.peer,
            ...member.services[0],
            issuedAt: clock,
            expiresAt: clock + 180,
            sequence: seq,
          },
          keys[member.peer].privateKey,
        );
        for (const registry of registries) registry.accept(signed, clock);
      }
    }
    for (let i = 0; i < warmup + samples; i++) {
      if (i % 24 === 0) renew();
      for (const name of i % 2 === 0
        ? ["direct", "oneHop"]
        : ["oneHop", "direct"]) {
        active = i >= warmup ? name : null;
        spent = 0;
        calls = 0;
        const start = performance.now();
        const output = await nodes.origin.query(
          name === "direct" ? "source" : "middle",
        );
        const elapsed = performance.now() - start;
        assert.deepEqual(output, status);
        if (active) {
          const m = metrics[name];
          m.times.push(elapsed);
          m.registry.push(spent);
          m.calls += calls;
        }
        active = null;
      }
    }
    return {
      schema: 1,
      environment: {
        runtime: process.version,
        platform: platform(),
        arch: arch(),
        release: release(),
        cpu: cpus()[0]?.model,
        transport: "loopback HTTP, three enrolled nodes in one process",
        storage: "one temporary SQLite registry and replay ledger per peer",
        timing:
          "performance.now; serial requests; alternating direct and one-hop order",
        warmupPerPath: warmup,
        clock:
          "fixture advances 61 seconds every 24 paired queries, outside timed sections; descriptors renewed, normal replay and rate checks enabled",
      },
      payloadBytes: Buffer.byteLength(JSON.stringify(status)),
      paths: Object.fromEntries(
        Object.entries(metrics).map(([k, v]) => [
          k,
          {
            latency: stats(v.times),
            registryResolveMs: stats(v.registry),
            resolvesPerRequest: v.calls / v.times.length,
            registryTimeFraction:
              v.registry.reduce((a, b) => a + b, 0) /
              v.times.reduce((a, b) => a + b, 0),
          },
        ]),
      ),
    };
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    for (const node of Object.values(nodes)) node.close();
    for (const registry of registries) registry.close();
    await rm(dir, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  console.log(JSON.stringify(await benchmark(), null, 2));
