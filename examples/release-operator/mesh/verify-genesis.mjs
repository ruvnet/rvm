// One-shot read-only acceptance check for the steward's fixed public Worker.
// Node 24+, from the checkout: node examples/release-operator/mesh/verify-genesis.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createDiscoveryApi, pullSeed } from "./discovery.mjs";
import { ServiceRegistry } from "./registry.mjs";

const origin = "https://rvm-genesis.ruv.workers.dev";
const genesisPath = "/v1/genesis.json";
const bootstrapPath = "/.well-known/rvm-mesh.json";
const catalogPath = "/v1/services";
const missingPath = "/v1/acceptance-path-does-not-exist";
// Built from the tracked release genesis/build.mjs and inputs at d70a2585bf3a56d7d18dc4b031dc4fbf9eb873d7.
const genesisDigest =
  "79cfe85092072e658517088562c1e2ca8fdf8e2fc868c4d064982cd30d78af48";
const grant = {
  service: "release-origin",
  protocol: "api",
  endpoint: origin + genesisPath,
};
const mesh = "rvm-release",
  peer = "rvm-genesis",
  samples = 20;
const creator = { name: "Reuven Cohen", handle: "rUv" };
const report = {
  startedAt: new Date().toISOString(),
  origin,
  publicRequests: 0,
  publicGets: 0,
  loopbackGets: 0,
  checks: [],
};
const digest = (value) => createHash("sha256").update(value).digest("hex");
let phase = "startup",
  status = null;

async function request(path, { method = "GET", etag } = {}) {
  assert.ok(
    [genesisPath, bootstrapPath, catalogPath, missingPath].includes(path),
  );
  assert.ok(["GET", "HEAD", "POST"].includes(method));
  if (method === "GET") assert.ok(++report.publicGets <= 28);
  report.publicRequests++;
  status = null;
  const response = await fetch(origin + path, {
    method,
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(5000),
    headers: {
      "accept-encoding": "identity",
      ...(etag && { "if-none-match": etag }),
    },
  });
  status = response.status;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    assert.ok(size <= 16 * 1024);
    chunks.push(chunk);
  }
  return { status, headers: response.headers, bytes: Buffer.concat(chunks) };
}

function json(response) {
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /^application\/json\b/i,
  );
  return JSON.parse(response.bytes.toString("utf8"));
}
function validateETag(response) {
  assert.equal(
    response.headers.get("etag"),
    '"' + digest(response.bytes) + '"',
  );
}
function cacheSeconds(headers, max, revalidate) {
  const pieces = (headers.get("cache-control") ?? "")
    .toLowerCase()
    .split(",")
    .map((piece) => piece.trim());
  assert.ok(pieces.includes("public"));
  assert.ok(pieces.includes(revalidate ? "must-revalidate" : "immutable"));
  const ages = pieces.filter((p) => /^max-age=\d+$/.test(p));
  assert.equal(ages.length, 1);
  const age = Number(ages[0].slice(8));
  assert.ok(age <= max);
  return age;
}
function verifyCatalog(response, registry) {
  const catalog = json(response);
  validateETag(response);
  assert.deepEqual(Object.keys(catalog).sort(), ["schema", "services"]);
  assert.equal(catalog.schema, "rvm.mesh.services.v1");
  assert.equal(catalog.services.length, 1);
  const envelope = catalog.services[0];
  const d = registry.accept(envelope);
  assert.equal(d.issuedAt % 60, 0);
  assert.equal(d.sequence, d.issuedAt / 60 + 1);
  assert.equal(d.expiresAt, d.issuedAt + 120);
  const lifetime = cacheSeconds(response.headers, 30, true);
  const serverStamp = Date.parse(response.headers.get("date")) / 1000;
  assert.ok(Number.isFinite(serverStamp));
  assert.ok(serverStamp + lifetime < d.expiresAt);
  return envelope;
}
function percentiles(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const nearestRank = (p) =>
    Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
  return { p50: nearestRank(0.5), p95: nearestRank(0.95) };
}

async function main() {
  assert.equal(process.argv.length, 2);
  phase = "read-independent-public-key";
  const pin = JSON.parse(
    await readFile(
      new URL("../genesis/mesh-public-key.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(pin), ["publicKey"]);
  const enrollment = {
    mesh,
    members: [{ peer, publicKey: pin.publicKey, services: [grant] }],
  };
  const mirror = new ServiceRegistry(enrollment),
    recipient = new ServiceRegistry(enrollment);
  let local;
  try {
    phase = "historic-genesis";
    const genesis = await request(genesisPath);
    assert.equal(json(genesis).schema, "ruvnet.rvm.genesis.v1");
    assert.equal(digest(genesis.bytes), genesisDigest);
    validateETag(genesis);
    assert.equal(cacheSeconds(genesis.headers, 86400, false), 86400);
    report.genesis = { sha256: genesisDigest, bytes: genesis.bytes.length };
    report.checks.push(phase);

    phase = "bootstrap-and-pinned-enrollment";
    const bootstrap = await request(bootstrapPath);
    assert.deepEqual(json(bootstrap), {
      schema: "rvm.mesh.bootstrap.v1",
      creator,
      enrollment,
      catalog: origin + catalogPath,
    });
    validateETag(bootstrap);
    assert.equal(cacheSeconds(bootstrap.headers, 60, true), 60);
    report.bootstrap = {
      bytes: bootstrap.bytes.length,
      creator,
      publicKeySha256: digest(Buffer.from(pin.publicKey, "base64")),
    };
    report.checks.push(phase);

    phase = "warmup-and-signed-samples";
    const warmup = await request(catalogPath);
    const first = verifyCatalog(warmup, mirror);
    const httpTimes = [],
      verifiedTimes = [],
      sizes = [];
    let last, latest;
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      last = await request(catalogPath);
      httpTimes.push(performance.now() - start);
      latest = verifyCatalog(last, mirror);
      verifiedTimes.push(performance.now() - start);
      sizes.push(last.bytes.length);
    }
    report.benchmark = {
      samples,
      warmupGets: 1,
      sample:
        "One sequential Node fetch from this client to the public catalog, no redirect. HTTP time ends after the full body. Verified time also includes JSON parsing, Ed25519 verification and in-memory SQLite acceptance. Nearest-rank percentiles, no warmup sample.",
      httpMs: percentiles(httpTimes),
      verifiedMs: percentiles(verifiedTimes),
      minBodyBytes: Math.min(...sizes),
      maxBodyBytes: Math.max(...sizes),
      firstSequence: first.descriptor.sequence,
      lastSequence: latest.descriptor.sequence,
    };
    report.checks.push(phase);

    phase = "catalog-head-conditional-methods";
    const head = await request(catalogPath, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.bytes.length, 0);
    cacheSeconds(head.headers, 30, true);
    // A new signing minute legitimately changes the body and ETag.
    let conditional = await request(catalogPath, {
      etag: last.headers.get("etag"),
    });
    if (conditional.status === 200) {
      const rotated = verifyCatalog(conditional, mirror);
      assert.ok(rotated.descriptor.sequence > latest.descriptor.sequence);
      latest = rotated;
      last = conditional;
      conditional = await request(catalogPath, {
        etag: last.headers.get("etag"),
      });
    }
    assert.equal(conditional.status, 304);
    assert.equal(conditional.headers.get("etag"), last.headers.get("etag"));
    assert.equal(conditional.bytes.length, 0);
    cacheSeconds(conditional.headers, 30, true);
    assert.equal((await request(missingPath)).status, 404);
    const denied = await request(catalogPath, { method: "POST" });
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get("allow"), "GET, HEAD");
    report.checks.push(phase);

    phase = "public-to-mirror-to-recipient";
    local = createDiscoveryApi(mirror);
    const listening = once(local, "listening");
    local.listen(0, "127.0.0.1");
    await listening;
    const loopback = "http://127.0.0.1:" + local.address().port + catalogPath;
    report.loopbackGets++;
    assert.deepEqual(await pullSeed(recipient, loopback), {
      accepted: 1,
      rejected: 0,
    });
    assert.deepEqual(recipient.listEnvelopes(), [latest]);
    report.propagation = {
      hops: 2,
      publicOrigins: 1,
      localReceiverInstances: 2,
      sequence: latest.descriptor.sequence,
    };
    report.checks.push(phase);

    phase = "recipient-revocation-with-online-source";
    recipient.revoke(peer, grant.service);
    const online = verifyCatalog(await request(catalogPath), mirror);
    assert.ok(online.descriptor.sequence >= latest.descriptor.sequence);
    report.loopbackGets++;
    assert.deepEqual(await pullSeed(recipient, loopback), {
      accepted: 0,
      rejected: 1,
    });
    assert.deepEqual(recipient.listEnvelopes(), []);
    assert.throws(() => recipient.resolve(peer, grant.service), /revoked/);
    report.checks.push(phase);
  } finally {
    if (local?.listening) {
      local.closeAllConnections();
      await new Promise((done) => local.close(done));
    }
    mirror.close();
    recipient.close();
  }
}

try {
  await main();
  console.log(
    JSON.stringify(
      { ok: true, ...report, finishedAt: new Date().toISOString() },
      null,
      2,
    ),
  );
} catch {
  console.log(
    JSON.stringify(
      {
        ok: false,
        ...report,
        failure: phase,
        lastPublicHttpStatus: status,
        finishedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
}
