import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { build } from "./build.mjs";
import { keyId, ServiceRegistry } from "../mesh/registry.mjs";

const origin = "https://rvm-genesis.ruv.workers.dev";
const seed = origin + "/v1/services";

async function stage() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = keyId(pair.publicKey);
  const secret = pair.privateKey
    .export({ type: "pkcs8", format: "der" })
    .toString("base64");
  const { source } = await build({ publicKey });
  assert.ok(!source.includes(secret));
  const worker = (
    await import(
      "data:text/javascript;base64," + Buffer.from(source).toString("base64")
    )
  ).default;
  return {
    publicKey,
    secret,
    fetch: (path, options = {}, env = { MESH_DESCRIPTOR_SIGNER: secret }) =>
      worker.fetch(new Request(origin + path, options), env),
  };
}

test("genesis publishes a fixed grant, creator credit and a fresh independently verifiable signature", async () => {
  const worker = await stage();
  const meta = await (await worker.fetch("/.well-known/rvm-mesh.json")).json();
  assert.deepEqual(meta.creator, { name: "Reuven Cohen", handle: "rUv" });
  assert.equal(meta.catalog, seed);
  const grant = {
    service: "release-origin",
    protocol: "api",
    endpoint: origin + "/v1/genesis.json",
  };
  assert.deepEqual(meta.enrollment, {
    mesh: "rvm-release",
    members: [
      { peer: "rvm-genesis", publicKey: worker.publicKey, services: [grant] },
    ],
  });
  const registry = new ServiceRegistry(meta.enrollment);
  try {
    const response = await worker.fetch("/v1/services");
    assert.equal(response.status, 200);
    const etag = response.headers.get("etag");
    assert.ok(etag);
    const text = await response.text();
    assert.ok(!text.includes(worker.secret));
    const catalog = JSON.parse(text);
    assert.equal(catalog.schema, "rvm.mesh.services.v1");
    assert.equal(catalog.services.length, 1);
    const d = registry.accept(catalog.services[0]);
    assert.equal(d.endpoint, grant.endpoint);
    assert.equal(d.expiresAt - d.issuedAt, 120);
    assert.equal(d.issuedAt % 60, 0);
    const maxAge = Number(
      /max-age=(\d+)/.exec(response.headers.get("cache-control"))?.[1],
    );
    assert.ok(maxAge >= 0 && maxAge <= 60);
    const head = await worker.fetch("/v1/services", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    const conditional = await worker.fetch("/v1/services", {
      headers: { "if-none-match": etag },
    });
    assert.ok(
      conditional.status === 304 ||
        (conditional.status === 200 &&
          conditional.headers.get("etag") !== etag),
    );
    registry.revoke("rvm-genesis", "release-origin");
    assert.throws(() => registry.accept(catalog.services[0]), /revoked/);
  } finally {
    registry.close();
  }
});

test("unauthorized signing material fails closed and the historical records remain readable", async () => {
  for (const secret of [
    undefined,
    "malformed",
    generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "der" })
      .toString("base64"),
  ]) {
    const worker = await stage();
    const env = { MESH_DESCRIPTOR_SIGNER: secret };
    const invalid = await worker.fetch("/v1/services", {}, env);
    assert.equal(invalid.status, 503);
    if (secret) assert.ok(!(await invalid.text()).includes(secret));
    assert.equal((await worker.fetch("/", {}, env)).status, 200);
    assert.equal(
      (await worker.fetch("/.well-known/rvm-mesh.json", {}, env)).status,
      200,
    );
    assert.equal(
      (await worker.fetch("/v1/services", { method: "POST" }, env)).status,
      405,
    );
    assert.equal(
      (await worker.fetch("/v1/services/unknown", {}, env)).status,
      404,
    );
    assert.equal((await worker.fetch("/v1/services")).status, 200);
  }
});
