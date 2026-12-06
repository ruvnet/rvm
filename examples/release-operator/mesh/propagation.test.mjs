import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDiscoveryApi, pullSeed } from "./discovery.mjs";
import { keyId, ServiceRegistry, signDescriptor } from "./registry.mjs";

test(
  "two explicit catalog pulls propagate signed records through three enrolled peers",
  { timeout: 10000 },
  async (t) => {
    const mesh = "catalog-fixture";
    const dir = await mkdtemp(join(tmpdir(), "rvm-catalog-propagation-"));
    const peers = ["A", "B", "C"].map((id) => ({
      id,
      keys: generateKeyPairSync("ed25519"),
      requests: [],
    }));
    const [a, b, c] = peers;
    const epoch = Math.floor(Date.now() / 1000);
    let now = epoch;
    t.mock.method(Date, "now", () => now * 1000);
    try {
      for (const peer of peers) {
        // Reserve each loopback endpoint before signing its exact URL into enrollment.
        peer.server = createDiscoveryApi({
          listEnvelopes: (time) => peer.registry.listEnvelopes(time),
        });
        peer.server.on("request", (req) =>
          peer.requests.push([req.method, req.url, req.socket.remoteAddress]),
        );
        const ready = once(peer.server, "listening");
        peer.server.listen(0, "127.0.0.1");
        await ready;
        peer.grant = {
          service: "catalog",
          protocol: "api",
          endpoint: `http://127.0.0.1:${peer.server.address().port}/v1/services`,
        };
      }
      const enrollment = {
        mesh,
        members: peers.map((p) => ({
          peer: p.id,
          publicKey: keyId(p.keys.publicKey),
          services: [p.grant],
        })),
      };
      const dbPath = join(dir, "c.sqlite");
      for (const peer of peers) {
        peer.registry = new ServiceRegistry(enrollment, {
          database: peer === c ? dbPath : ":memory:",
        });
        peer.record = signDescriptor(
          {
            version: 1,
            mesh,
            peer: peer.id,
            ...peer.grant,
            sequence: 1,
            issuedAt: epoch,
            expiresAt: epoch + (peer === a ? 45 : 120),
          },
          peer.keys.privateKey,
        );
        peer.registry.accept(peer.record);
      }

      const started = performance.now();
      assert.deepEqual(await pullSeed(b.registry, a.grant.endpoint), {
        accepted: 1,
        rejected: 0,
      });
      assert.deepEqual(b.registry.listEnvelopes(), [a.record, b.record]);
      assert.deepEqual(await pullSeed(c.registry, b.grant.endpoint), {
        accepted: 2,
        rejected: 0,
      });
      const elapsed = performance.now() - started;
      const published = await fetch(c.grant.endpoint, {
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(published.status, 200);
      assert.deepEqual(await published.json(), {
        schema: "rvm.mesh.services.v1",
        services: peers.map((p) => p.record),
      });
      assert.deepEqual(a.registry.listEnvelopes(), [a.record]);
      assert.throws(
        () => c.registry.accept({ ...a.record, signature: b.record.signature }),
        /Invalid announcement signature/,
      );
      assert.throws(
        () =>
          c.registry.accept({
            ...a.record,
            descriptor: { ...a.record.descriptor, code: "fixture" },
          }),
        /Invalid record fields/,
      );

      c.registry.revoke("A", "catalog");
      c.registry.close();
      c.registry = new ServiceRegistry(enrollment, { database: dbPath });
      assert.deepEqual(await pullSeed(c.registry, b.grant.endpoint), {
        accepted: 1,
        rejected: 1,
      });
      assert.throws(() => c.registry.resolve("A", "catalog"), /revoked/);
      assert.deepEqual(c.registry.listEnvelopes(), [b.record, c.record]);
      assert.deepEqual(b.registry.resolve("A", "catalog"), a.record.descriptor);

      now = a.record.descriptor.expiresAt;
      const expired = await fetch(b.grant.endpoint, {
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(expired.status, 200);
      assert.deepEqual(await expired.json(), {
        schema: "rvm.mesh.services.v1",
        services: [b.record],
      });
      assert.throws(() => b.registry.accept(a.record), /expired/);

      const get = ["GET", "/v1/services", "127.0.0.1"];
      assert.deepEqual(
        peers.map((p) => p.requests),
        [[get], [get, get, get], [get]],
      );
      assert.deepEqual(await readdir(dir), ["c.sqlite"]);
      t.diagnostic(
        `A to B to C took ${elapsed.toFixed(2)} ms, 2 propagation pulls, 3 new record copies, 1 replay pull, 2 catalog reads`,
      );
    } finally {
      for (const peer of peers) {
        if (peer.server?.listening) {
          peer.server.closeAllConnections();
          await new Promise((done) => peer.server.close(done));
        }
        peer.registry?.close();
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
