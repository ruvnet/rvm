// Paired loopback benchmark. Supply a local checkout of the comparison registry.
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { createDiscoveryApi } from "./discovery.mjs";
import * as current from "./registry.mjs";

const [baselinePath, sampleCount = "31"] = process.argv.slice(2);
if (!baselinePath)
  throw Error(
    "Usage: node catalog-benchmark.mjs BASELINE_REGISTRY.mjs [PAIRS]",
  );
const baseline = await import(pathToFileURL(resolve(baselinePath)));
const pairs = Number(sampleCount);
if (!Number.isSafeInteger(pairs) || pairs < 5 || pairs > 60)
  throw Error("Use 5 to 60 sample pairs");
const percentile = (a, p) =>
  a.slice().sort((x, y) => x - y)[Math.ceil(a.length * p) - 1];
const summary = (a) => ({
  p50Ms: percentile(a, 0.5),
  p95Ms: percentile(a, 0.95),
});
async function inspect(n) {
  const dir = mkdtempSync(join(tmpdir(), "rvm-catalog-")),
    database = join(dir, "cache.sqlite");
  const members = [],
    signed = [],
    now = Math.floor(Date.now() / 1000),
    mesh = "bench";
  for (let i = 0; i < n; i++) {
    const peer = "node" + String(i).padStart(4, "0"),
      keys = generateKeyPairSync("ed25519");
    const g = {
      service: "audit",
      protocol: "api",
      endpoint: "https://" + peer + ".example.invalid/status",
    };
    members.push({
      peer,
      publicKey: current.keyId(keys.publicKey),
      services: [g],
    });
    signed.push(
      current.signDescriptor(
        {
          version: 1,
          mesh,
          peer,
          ...g,
          sequence: 1,
          issuedAt: now,
          expiresAt: now + 300,
        },
        keys.privateKey,
      ),
    );
  }
  let active;
  const server = createDiscoveryApi({
    listEnvelopes: (...args) => active.listEnvelopes(...args),
  });
  const seen = {
    baseline: { cold: [], warm: [] },
    current: { cold: [], warm: [] },
  };
  try {
    const config = { mesh, members },
      registry = new current.ServiceRegistry(config, { database });
    try {
      for (const entry of signed) registry.accept(entry, now);
    } finally {
      registry.close();
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/v1/services";
    let expected, totalBytes;
    async function request() {
      const start = performance.now(),
        res = await fetch(url),
        body = await res.text(),
        elapsed = performance.now() - start;
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(body).services.length, n);
      const sha = createHash("sha256").update(body).digest("hex");
      if (expected === undefined) {
        expected = sha;
        totalBytes = Buffer.byteLength(body);
      } else assert.equal(sha, expected);
      return elapsed;
    }
    for (let i = -2; i < pairs; i++) {
      for (const key of i % 2 === 0
        ? ["baseline", "current"]
        : ["current", "baseline"]) {
        const model = key === "baseline" ? baseline : current;
        active = new model.ServiceRegistry(config, { database });
        try {
          const cold = await request(),
            warm = await request();
          if (i >= 0) {
            seen[key].cold.push(cold);
            seen[key].warm.push(warm);
          }
        } finally {
          active.close();
        }
      }
    }
    return {
      records: n,
      bytes: totalBytes,
      pairs,
      baseline: {
        cold: summary(seen.baseline.cold),
        warm: summary(seen.baseline.warm),
      },
      current: {
        cold: summary(seen.current.cold),
        warm: summary(seen.current.warm),
      },
      medianPairedWarmSpeedup: percentile(
        seen.baseline.warm.map((x, i) => x / seen.current.warm[i]),
        0.5,
      ),
    };
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
}
const rows = [];
for (const n of [1, 64, 256]) rows.push(await inspect(n));
console.log(
  JSON.stringify(
    { schema: 1, node: process.versions.node, cpu: cpus()[0].model, rows },
    null,
    2,
  ),
);
