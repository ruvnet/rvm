import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { openLedger } from "./ledger.mjs";
import { startMerchant } from "./merchant.mjs";
import { probe } from "./probe.mjs";

const pass = { passed: true, archive: { ok: true }, boot: { ok: true } };
const event = (id, order, type = "available") => ({
  id,
  order,
  type,
  livemode: false,
  currency: "USD",
  grossCents: 2500,
  feesCents: 100,
});
async function setup(verify) {
  const db = openLedger(":memory:");
  const signingKey = randomBytes(32).toString("hex"),
    readerToken = randomBytes(32).toString("hex");
  const server = await startMerchant({
    db,
    signingKey,
    readerToken,
    pollMs: 15,
    verify,
  });
  async function post(
    payload,
    {
      age = 0,
      key = signingKey,
      raw = JSON.stringify(payload),
      signed = raw,
    } = {},
  ) {
    const ts = String(Math.floor(Date.now() / 1000) - age);
    const signature = createHmac("sha256", key)
      .update(ts + ".")
      .update(signed)
      .digest("hex");
    return fetch(server.url + "/sandbox/events", {
      method: "POST",
      headers: { "x-rvm-signature": signature, "x-rvm-timestamp": ts },
      body: raw,
    });
  }
  function read(order, token = readerToken) {
    return fetch(server.url + "/sandbox/orders/" + order, {
      headers: { authorization: "Bearer " + token },
    });
  }
  return {
    db,
    post,
    read,
    stop: async () => {
      await server.stop();
      db.close();
    },
  };
}
async function delivery(ctx, order) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const res = await ctx.read(order);
    assert.equal(res.status, 200);
    const state = await res.json();
    if (state.receipt) return state.receipt;
    await sleep(60);
  }
  throw Error("Timed out waiting for report");
}

test("a signed sandbox settlement autonomously delivers once over HTTP", async () => {
  let calls = 0;
  const live = process.env.RVM_LIVE_PREVIEW === "1";
  const ctx = await setup(async (order) => {
    calls++;
    return live ? probe(order) : pass;
  });
  try {
    const order = "sandbox-http-1",
      settlement = event("evt-1", order);
    assert.equal((await ctx.read(order)).status, 404);
    assert.deepEqual(await (await ctx.post(settlement)).json(), {
      result: "recorded",
    });
    const receipt = await delivery(ctx, order);
    assert.equal(
      receipt.evidence.passed,
      true,
      JSON.stringify(receipt.evidence),
    );
    assert.equal(receipt.actualMoneyMovedCents, 0);
    assert.equal(receipt.simulatedNetCents, 2400);
    assert.equal(receipt.simulatedCostCents, 20);
    assert.equal(receipt.provider, "fixture-standard");
    assert.deepEqual(await (await ctx.post(settlement)).json(), {
      result: "duplicate",
    });
    assert.deepEqual(
      await (await ctx.post({ ...settlement, id: "evt-2" })).json(),
      { result: "recorded" },
    );
    assert.deepEqual((await (await ctx.read(order)).json()).receipt, receipt);
    assert.equal(
      ctx.db.prepare("SELECT sum(net) net FROM jobs").get().net,
      2400,
    );
    assert.equal(calls, 1);
    if (live)
      console.log(
        JSON.stringify({ signedSandboxHttp: true, deliveries: calls, receipt }),
      );
  } finally {
    await ctx.stop();
  }
});

test("reject forged, stale, conflicted, oversized and live mode events before work", async () => {
  let calls = 0;
  const ctx = await setup(async () => {
    calls++;
    return pass;
  });
  try {
    const order = "rejected",
      payload = event("evt-x", order);
    assert.equal((await ctx.read(order, "wrong")).status, 401);
    for (const options of [
      { age: 600 },
      { age: -600 },
      { key: "wrong" },
      { signed: "tampered" },
    ])
      assert.equal((await ctx.post(payload, options)).status, 401);
    for (const changes of [
      { livemode: true },
      { currency: "CAD" },
      { grossCents: 1 },
      { feesCents: 0 },
      { id: null },
      { order: "../invalid" },
      { type: "waiting" },
    ])
      assert.equal((await ctx.post({ ...payload, ...changes })).status, 400);
    assert.equal((await ctx.post(payload, { raw: "not json" })).status, 400);
    assert.equal(
      (await ctx.post(payload, { raw: "a".repeat(4097) })).status,
      413,
    );
    assert.equal(
      (await ctx.post({ ...payload, type: "refunded" })).status,
      200,
    );
    assert.equal((await ctx.post(payload)).status, 400);
    assert.equal((await (await ctx.read(order)).json()).refunded, true);
    assert.equal(calls, 0);
  } finally {
    await ctx.stop();
  }
});

test("refund fences an in flight job and a late settlement cannot resurrect it", async () => {
  const started = Promise.withResolvers(),
    complete = Promise.withResolvers();
  let calls = 0;
  const ctx = await setup(async () => {
    calls++;
    started.resolve();
    await complete.promise;
    return pass;
  });
  try {
    const order = "cancelled-order";
    assert.equal((await ctx.post(event("evt-start", order))).status, 200);
    await started.promise;
    assert.equal(
      (await ctx.post(event("evt-refund", order, "refunded"))).status,
      200,
    );
    assert.equal((await ctx.post(event("evt-late", order))).status, 200);
    const other = "refund-first";
    assert.equal(
      (await ctx.post(event("evt-refund-first", other, "refunded"))).status,
      200,
    );
    assert.equal((await ctx.post(event("evt-settle-last", other))).status, 200);
    complete.resolve();
    await sleep(40);
    for (const id of [order, other]) {
      const result = await (await ctx.read(id)).json();
      assert.equal(result.refunded, true);
      assert.equal(result.receipt, null);
    }
    assert.equal(
      ctx.db.prepare("SELECT sum(quoted) AS n FROM jobs").get().n,
      0,
    );
    assert.equal(calls, 1);
  } finally {
    complete.resolve();
    await ctx.stop();
  }
});
