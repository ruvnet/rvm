import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkOrder, openLedger } from "../ledger.mjs";
import { encodeReceipt, loadKernel, openRollingSolver } from "./rolling.mjs";

const { instance: policy } = await WebAssembly.instantiate(
  await readFile(new URL("../policy.wasm", import.meta.url)),
);
const record = (id, a, b) => ({
  id,
  evidence: { archive: { ok: a }, boot: { ok: b } },
});
test("streaming and replay agree with the SQLite production policy at every prefix", async () => {
  const db = openLedger(":memory:");
  const solver = await openRollingSolver();
  const independent = await openRollingSolver();
  const insert = db.prepare(
    "INSERT INTO jobs(id,mode,net,state,receipt) VALUES(?,'audit',0,'delivered',?)",
  );
  const history = [];
  const seen = new Set();
  let n = 0;
  try {
    for (const [length, a, b] of [
      [80, true, false],
      [2, false, true],
      [1, true, true],
      [96, true, false],
      [10, false, false],
      [70, undefined, false],
      [10, true, false],
      [3, false, true],
    ]) {
      for (let i = 0; i < length; i++) {
        const receipt = record("receipt-" + ++n, a, b);
        history.push(receipt);
        insert.run(receipt.id, JSON.stringify(receipt));
        solver.push(receipt);
        const plan = solver.plan();
        seen.add(plan[0]);
        assert.deepEqual(plan, checkOrder(db, policy.exports));
        assert.deepEqual(independent.plan(), ["archive", "boot"]);
      }
    }
    assert.deepEqual([...seen].sort(), ["archive", "boot"]);
    solver.reset();
    assert.deepEqual(solver.plan(), ["archive", "boot"]);
    for (const receipt of history.slice(-64)) solver.push(receipt);
    assert.deepEqual(solver.plan(), checkOrder(db, policy.exports));
  } finally {
    db.close();
  }
});
test("thresholds, recent override, wrap, rejection, and 64th-slot eviction", async () => {
  const k = await loadKernel();
  for (const code of [1, 1, 1, 4]) assert.equal(k.push_decide(code), 0);
  assert.equal(k.push_decide(4), 1);
  assert.equal(k.push_decide(99), -1);
  assert.equal(k.decision(), 1);
  for (let i = 0; i < 59; i++) k.push_decide(6);
  assert.equal(k.decision(), 1);
  assert.equal(k.push_decide(6), 0);
  assert.equal(encodeReceipt(record("bad", true, null)), 6);
});
