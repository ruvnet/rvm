import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { keyId, ServiceRegistry, signDescriptor } from "./registry.mjs";

const run = promisify(execFile);
test(
  "a loopback TLS seed requires a trusted CA and never follows a redirect",
  { timeout: 20000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "rvm-tls-"));
    let tls, recipient;
    try {
      const openssl = (...args) =>
        execFileSync("openssl", args, {
          cwd: dir,
          stdio: "ignore",
          timeout: 5000,
        });
      openssl(
        "req",
        "-new",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=RVM Fixture CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign",
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
      );
      openssl(
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.csr",
      );
      writeFileSync(
        join(dir, "leaf.ext"),
        "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n",
      );
      openssl(
        "x509",
        "-req",
        "-in",
        "leaf.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "1",
        "-extfile",
        "leaf.ext",
        "-out",
        "leaf.pem",
      );
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const service = {
        service: "audit-status",
        protocol: "api",
        endpoint: "https://127.0.0.1/status",
      };
      const config = {
        mesh: "recovery",
        members: [
          { peer: "source", publicKey: keyId(publicKey), services: [service] },
        ],
      };
      const enrollment = join(dir, "enrollment.json"),
        db = join(dir, "received.sqlite");
      writeFileSync(enrollment, JSON.stringify(config));
      const now = Math.floor(Date.now() / 1000);
      const descriptor = {
        version: 1,
        mesh: "recovery",
        peer: "source",
        ...service,
        issuedAt: now,
        expiresAt: now + 180,
        sequence: 1,
      };
      const data = JSON.stringify({
        schema: "rvm.mesh.services.v1",
        services: [signDescriptor(descriptor, privateKey)],
      });
      let redirect = false,
        requests = 0,
        followed = 0;
      tls = createServer(
        {
          key: readFileSync(join(dir, "leaf.key")),
          cert: readFileSync(join(dir, "leaf.pem")),
        },
        (req, res) => {
          if (req.url !== "/v1/services") {
            followed++;
            res.writeHead(404);
            res.end();
            return;
          }
          requests++;
          if (redirect) {
            res.writeHead(302, { Location: "/moved" });
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(data);
        },
      );
      tls.listen(0, "127.0.0.1");
      await once(tls, "listening");
      const url = "https://127.0.0.1:" + tls.address().port + "/v1/services";
      const pull = (trustCA) =>
        run(
          process.execPath,
          [
            fileURLToPath(new URL("./discovery.mjs", import.meta.url)),
            "pull",
            enrollment,
            db,
            url,
          ],
          {
            env: trustCA ? { NODE_EXTRA_CA_CERTS: join(dir, "ca.pem") } : {},
            timeout: 7000,
          },
        );
      await assert.rejects(
        pull(false),
        (e) => e.code === 1 && /CERT|issuer|certificate/i.test(e.stderr),
      );
      assert.equal(requests, 0);
      const result = await pull(true);
      assert.deepEqual(JSON.parse(result.stdout), { accepted: 1, rejected: 0 });
      recipient = new ServiceRegistry(config, { database: db });
      assert.deepEqual(
        recipient.resolve("source", "audit-status", now),
        descriptor,
      );
      redirect = true;
      await assert.rejects(
        pull(true),
        (e) => e.code === 1 && /redirect/i.test(e.stderr),
      );
      assert.equal(requests, 2);
      assert.equal(followed, 0);
    } finally {
      recipient?.close();
      if (tls) {
        tls.closeAllConnections();
        await new Promise((ok) => tls.close(ok));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
