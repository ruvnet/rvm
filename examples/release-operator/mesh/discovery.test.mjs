import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { keyId, signDescriptor, ServiceRegistry } from "./registry.mjs";
import { createDiscoveryApi, pullSeed } from "./discovery.mjs";

test("known seed transfers a signed descriptor to a second registry and a separate MCP process observes revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rvm-mesh-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const service = {
    service: "audit-status",
    protocol: "api",
    endpoint: "https://example.org/status",
  };
  const enroll = {
    mesh: "continuity",
    members: [
      { peer: "alice", publicKey: keyId(publicKey), services: [service] },
    ],
  };
  const file = join(dir, "enroll.json"),
    db = join(dir, "b.sqlite");
  writeFileSync(file, JSON.stringify(enroll));
  const sender = new ServiceRegistry(enroll, {
      database: join(dir, "a.sqlite"),
    }),
    recipient = new ServiceRegistry(enroll, { database: db });
  const stamp = Math.floor(Date.now() / 1000);
  const signed = signDescriptor(
    {
      version: 1,
      mesh: "continuity",
      peer: "alice",
      ...service,
      sequence: 1,
      issuedAt: stamp,
      expiresAt: stamp + 180,
    },
    privateKey,
  );
  sender.accept(signed, stamp);
  const api = createDiscoveryApi(sender),
    client = new Client({ name: "fixture", version: "1" });
  try {
    const ready = once(api, "listening");
    api.listen(0, "127.0.0.1");
    await ready;
    const root = "http://127.0.0.1:" + api.address().port;
    assert.equal(
      (await fetch(root + "/v1/services", { method: "POST" })).status,
      405,
    );
    assert.deepEqual(await pullSeed(recipient, root + "/v1/services"), {
      accepted: 1,
      rejected: 0,
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("discovery.mjs", import.meta.url)),
        "mcp",
        file,
        db,
      ],
    });
    await client.connect(transport);
    const listed = await client.listResources();
    assert.equal(listed.resources.length, 1);
    const read = async () =>
      JSON.parse(
        (await client.readResource({ uri: listed.resources[0].uri }))
          .contents[0].text,
      ).services;
    assert.deepEqual(await read(), [signed]);
    recipient.revoke("alice", "audit-status");
    assert.deepEqual(await read(), []);
    assert.deepEqual(await pullSeed(recipient, root + "/v1/services"), {
      accepted: 0,
      rejected: 1,
    });
    sender.revoke("alice", "audit-status");
    const revokedCatalog = await (await fetch(root + "/v1/services")).json();
    assert.deepEqual(revokedCatalog.services, []);
    await assert.rejects(
      pullSeed(recipient, "http://example.org/v1/services"),
      /HTTPS/,
    );
  } finally {
    await client.close();
    await new Promise((resolve) => api.close(resolve));
    recipient.close();
    sender.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a signed catalog can transfer more than 256 services within the byte budget", async () => {
  const records = [],
    members = [];
  const stamp = Math.floor(Date.now() / 1000);
  for (let i = 0; records.length < 257; i++) {
    const peer = "peer" + i;
    const key = generateKeyPairSync("ed25519");
    const services = [];
    for (let n = 0; n < 32 && records.length < 257; n++) {
      const grant = {
        service: "svc" + n,
        protocol: "api",
        endpoint: "https://example.invalid/" + peer + "/" + n,
      };
      services.push(grant);
      records.push(
        signDescriptor(
          {
            version: 1,
            mesh: "larger",
            peer,
            ...grant,
            sequence: 1,
            issuedAt: stamp,
            expiresAt: stamp + 180,
          },
          key.privateKey,
        ),
      );
    }
    members.push({ peer, publicKey: keyId(key.publicKey), services });
  }
  const source = new ServiceRegistry({ mesh: "larger", members });
  const destination = new ServiceRegistry({ mesh: "larger", members });
  const api = createDiscoveryApi(source);
  try {
    for (const record of records) source.accept(record, stamp);
    const listening = once(api, "listening");
    api.listen(0, "127.0.0.1");
    await listening;
    const result = await pullSeed(
      destination,
      "http://127.0.0.1:" + api.address().port + "/v1/services",
    );
    assert.deepEqual(result, { accepted: 257, rejected: 0 });
    assert.deepEqual(destination.list(stamp), source.list(stamp));
  } finally {
    await new Promise((resolve) => api.close(resolve));
    destination.close();
    source.close();
  }
});
