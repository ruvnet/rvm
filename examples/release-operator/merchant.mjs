import { createServer } from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  openLedger,
  recordMerchantEvent,
  reserve,
  finish,
  release,
  checkOrder,
} from "./ledger.mjs";
import { probe } from "./probe.mjs";

export async function startMerchant({
  db,
  signingKey,
  readerToken,
  port = 0,
  pollMs = 2000,
  verify = probe,
}) {
  if (
    !signingKey ||
    signingKey.length < 32 ||
    !readerToken ||
    readerToken.length < 32 ||
    readerToken === signingKey
  )
    throw Error(
      "Set separate test signing and report keys of at least 32 characters",
    );
  const { instance } = await WebAssembly.instantiate(
    await readFile(new URL("./policy.wasm", import.meta.url)),
  );
  const policy = instance.exports;
  let running,
    stopped = false;
  async function tick() {
    const row = db
      .prepare(
        "SELECT id FROM jobs WHERE mode='merchant-test' AND net>0 AND receipt IS NULL AND expires<=? ORDER BY rowid LIMIT 1",
      )
      .get(Date.now());
    if (!row || db.prepare("SELECT paused FROM control").get().paused) return;
    let job;
    try {
      job = reserve(db, policy, row.id, "merchant-test");
    } catch (error) {
      if (["Budget exhausted", "Job is leased"].includes(error.message)) return;
      throw error;
    }
    if (job.receipt) return;
    try {
      finish(db, job, await verify(checkOrder(db, policy, job.mode)));
    } catch (error) {
      release(db, job);
      if (!["Operator paused", "Expired lease"].includes(error.message))
        throw error;
    }
  }
  function wake() {
    if (stopped || running) return;
    running = tick()
      .catch(() =>
        console.error("Sandbox fulfillment failed; queued orders will retry."),
      )
      .finally(() => {
        running = undefined;
      });
  }
  const server = createServer(async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.method === "POST" && req.url === "/sandbox/events") {
        const signature = req.headers["x-rvm-signature"],
          ts = req.headers["x-rvm-timestamp"];
        if (
          typeof signature !== "string" ||
          !/^[a-f0-9]{64}$/.test(signature) ||
          typeof ts !== "string" ||
          !/^\d{10}$/.test(ts) ||
          Math.abs(Date.now() / 1000 - Number(ts)) > 300
        )
          return reply(401, { error: "authentication failed" });
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 4096) return reply(413, { error: "event too large" });
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        const expected = createHmac("sha256", signingKey)
          .update(ts + ".")
          .update(raw)
          .digest();
        if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
          return reply(401, { error: "authentication failed" });
        const result = recordMerchantEvent(
          db,
          JSON.parse(raw),
          createHash("sha256").update(raw).digest("hex"),
        );
        reply(200, { result });
        wake();
        return;
      }
      const order = req.url?.match(
        /^\/sandbox\/orders\/([A-Za-z0-9][A-Za-z0-9_.-]{0,95})$/,
      );
      if (req.method === "GET" && order) {
        if (req.headers.authorization !== "Bearer " + readerToken)
          return reply(401, { error: "authentication failed" });
        const row = db
          .prepare(
            "SELECT state,net,receipt FROM jobs WHERE id=? AND mode='merchant-test'",
          )
          .get(order[1]);
        return row
          ? reply(200, {
              state: row.state,
              refunded: row.net === 0,
              receipt: row.receipt ? JSON.parse(row.receipt) : null,
            })
          : reply(404, { error: "unknown order" });
      }
      reply(404, { error: "unknown route" });
    } catch {
      reply(400, { error: "test event rejected" });
    }
  });
  server.requestTimeout = 10000;
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  const timer = setInterval(wake, pollMs);
  wake();
  return {
    url: "http://127.0.0.1:" + server.address().port,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await new Promise((ok) => server.close(ok));
      await running;
    },
  };
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw Error("Usage: node merchant.mjs LEDGER.sqlite");
  const db = openLedger(process.argv[2]);
  const service = await startMerchant({
    db,
    signingKey: process.env.RVM_TEST_SIGNING_KEY,
    readerToken: process.env.RVM_TEST_REPORT_TOKEN,
    port: Number(process.env.PORT || 0),
  });
  console.log(service.url);
  process.once("SIGTERM", async () => {
    await service.stop();
    db.close();
  });
}
