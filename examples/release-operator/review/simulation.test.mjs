import test from "node:test";
import assert from "node:assert/strict";
import { decide, simulate } from "./simulation.mjs";
import { advance } from "../scheduled.mjs";
import { readFileSync } from "node:fs";
const { instance } = await WebAssembly.instantiate(
  readFileSync(new URL("../policy.wasm", import.meta.url)),
);
test("the learned order is reproducible from bounded history after an interruption", async () => {
  const seed = {
    schema: 1,
    generation: 0,
    lastSlot: -1,
    paused: false,
    receipts: [],
  };
  let state = seed;
  const failures = [];
  for (let slot = 1; slot <= 48; slot++) {
    const archive = slot > 36,
      boot = !archive;
    const obs = { archive, boot };
    const saved = JSON.parse(JSON.stringify(state));
    const fromCheckpoint = saved.receipts
      .slice(-32)
      .map((r) => ({
        archive: !r.evidence.archive.ok,
        boot: !r.evidence.boot.ok,
      }));
    assert.equal(decide(fromCheckpoint, 32), decide(failures, 32));
    const held = { ...saved, paused: true };
    assert.equal(
      await advance(held, slot, instance.exports, () =>
        assert.fail("paused probe"),
      ),
      held,
    );
    state = await advance(saved, slot, instance.exports, async (order) => ({
      order,
      archive: { ok: !archive },
      boot: { ok: !boot },
      passed: false,
    }));
    assert.equal(
      await advance(state, slot, instance.exports, () =>
        assert.fail("duplicate probe"),
      ),
      state,
    );
    failures.push(obs);
  }
  assert.equal(decide(failures.slice(0, 36), 32), "boot");
  assert.equal(decide(failures, 32), "archive");
});

test("held-out comparison is replayable and covers every policy on the same traces", () => {
  const a = simulate(),
    b = simulate();
  assert.deepEqual(a, b);
  assert.equal(a.trials, 64);
  assert.equal(a.holdoutSeeds[0] > 8, true);
  for (const world of Object.values(a.byWorld)) {
    for (const cost of Object.values(world.meanWork))
      assert.ok(cost >= 1 && cost <= 6);
  }
});
