import test from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { generateKeyPairSync } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { announce, listen, selectInterface } from "./lan.mjs";
import { signDescriptor, keyId } from "./registry.mjs";

test("reject public, wildcard and invalid interface addresses before UDP setup", async () => {
  for (const ip of [
    "0.0.0.0",
    "8.8.8.8",
    "::",
    "127.0.0.1",
    "239.255.77.86",
    "example.org",
  ])
    assert.throws(() => selectInterface(ip), /private IPv4/);
  await assert.rejects(
    listen("127.0.0.1", {}, { durationMs: 30001 }),
    /30 seconds/,
  );
});

test("a missing or transient LAN database rejects both operations before opening any socket", async () => {
  for (const database of [
    undefined,
    "",
    "  ",
    ":memory:",
    "file::memory:?cache=shared",
    "file:ephemeral?mode=memory",
  ]) {
    await assert.rejects(
      announce("192.168.1.12", {}, {}, undefined, database),
      /persistent SQLite/,
    );
    await assert.rejects(
      listen("192.168.1.12", {}, { database }),
      /persistent SQLite/,
    );
  }
});

for (const loopbackMulticast of [false, true])
  test(
    `two processes discover an enrolled announcement and reject four invalid frames via loopback ${loopbackMulticast ? "multicast" : "unicast"}`,
    { timeout: 10000 },
    async () => {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const other = generateKeyPairSync("ed25519");
      const mesh = "lab",
        peer = "node-1",
        service = "audit",
        protocol = "api",
        endpoint = "https://example.org/audit";
      const enrollment = {
        mesh,
        members: [
          {
            peer,
            publicKey: keyId(publicKey),
            services: [{ service, protocol, endpoint }],
          },
        ],
      };
      const now = Math.floor(Date.now() / 1000);
      const descriptor = {
        version: 1,
        mesh,
        peer,
        service,
        protocol,
        endpoint,
        sequence: 1,
        issuedAt: now,
        expiresAt: now + 120,
      };
      const frame = signDescriptor(descriptor, privateKey);
      const badKey = signDescriptor(descriptor, other.privateKey);
      const tampered = {
        ...frame,
        descriptor: { ...frame.descriptor, sequence: 2 },
      };
      const source = `
    import { listen } from ${JSON.stringify(new URL("./lan.mjs", import.meta.url).href)};
    const r=await listen("127.0.0.1",JSON.parse(process.argv[1]),{discoveryPort:0,durationMs:1500,loopbackMulticast:${loopbackMulticast}});
    console.log(r.port);
    console.log(JSON.stringify(await r.done));
  `;
      const receiver = spawn(
        process.execPath,
        ["--input-type=module", "-e", source, JSON.stringify(enrollment)],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const exited = once(receiver, "exit");
      const udp = createSocket("udp4");
      try {
        const lines = createInterface({ input: receiver.stdout })[
          Symbol.asyncIterator
        ]();
        const port = Number((await lines.next()).value);
        assert.ok(port > 0);
        await announce(
          "127.0.0.1",
          enrollment,
          frame,
          port,
          ":memory:",
          loopbackMulticast,
        );
        const address = loopbackMulticast ? "239.255.77.86" : "127.0.0.1";
        if (loopbackMulticast) {
          const ready = once(udp, "listening");
          udp.bind(0, "127.0.0.1");
          await ready;
          udp.setMulticastInterface("127.0.0.1");
          udp.setMulticastTTL(0);
          udp.setMulticastLoopback(true);
        }
        for (const text of [
          JSON.stringify(badKey),
          JSON.stringify(tampered),
          "{",
          " ".repeat(4097),
        ]) {
          await new Promise((ok, fail) =>
            udp.send(text, port, address, (e) => (e ? fail(e) : ok())),
          );
        }
        const discovery = JSON.parse((await lines.next()).value);
        assert.equal(discovery.packets, 5);
        assert.equal(discovery.rejected, 4);
        assert.equal(discovery.peers.length, 1);
        assert.equal((await exited)[0], 0);
      } finally {
        udp.close();
        receiver.kill();
      }
    },
  );
