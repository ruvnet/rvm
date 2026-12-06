import assert from "node:assert/strict";
import test from "node:test";
import { orderHeadroom } from "./order-headroom.mjs";

function fixture(first, archiveOK, bootOK) {
  const order = first === "archive" ? ["archive", "boot"] : ["boot", "archive"];
  const evidence = { order, archive: {ok: archiveOK, elapsedMs: 12}, boot: {ok: bootOK, elapsedMs: 3} };
  return {schema: 1, receipts: [{id: "audit-1", mode: "audit", actualMoneyMovedCents: 0, evidence}]};
}

test("the bound equals exhaustive two-order replay for every outcome", () => {
  for (const a of [true, false]) for (const b of [true, false]) {
    const archiveFirst = 12 + (a ? 3 : 0);
    const bootFirst = 3 + (b ? 12 : 0);
    for (const first of ["archive", "boot"]) {
      const result = orderHeadroom(fixture(first, a, b));
      assert.equal(result.observedDelayMs, first === "archive" ? archiveFirst : bootFirst);
      assert.equal(result.minimumDelayMs, Math.min(archiveFirst, bootFirst));
      assert.equal(result.failingCases, Number(!a || !b));
    }
  }
});

test("gain is pooled across receipts and undefined for zero total delay", () => {
  const data = fixture("archive", false, false);
  data.receipts.push({...fixture("boot", true, true).receipts[0], id: "audit-2"});
  assert.equal(orderHeadroom(data).maximumGainFraction, 1 - 18 / 27);
  for (const {evidence} of data.receipts) evidence.archive.elapsedMs = evidence.boot.elapsedMs = 0;
  assert.equal(orderHeadroom(data).maximumGainFraction, null);
  delete data.receipts[1].evidence.boot.elapsedMs;
  assert.throws(() => orderHeadroom(data), /paired/);
});
