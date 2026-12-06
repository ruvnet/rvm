import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { advance } from "../scheduled.mjs";
import { loadReviewer } from "./index.mjs";
import { hash } from "@metaharness/harness";

const review = await loadReviewer(process.env.RGI_POLICY);
const seed = {
  schema: 1,
  generation: 0,
  lastSlot: -1,
  paused: false,
  receipts: [],
};
const { instance } = await WebAssembly.instantiate(
  await readFile(new URL("../policy.wasm", import.meta.url)),
);
const policy = instance.exports;

test("a learned reorder reaches Rust Autogenous admission and returns linked MetaHarness receipts", async () => {
  let prior = seed;
  for (let slot = 0; slot < 32; slot++) {
    prior = await advance(
      prior,
      slot,
      policy,
      async (order) => ({
        order,
        archive: { ok: true },
        boot: { ok: false },
        passed: false,
      }),
      review,
    );
  }
  const evidence = prior.receipts.at(-1).evidence;
  assert.equal(evidence.passed, false);
  assert.deepEqual(evidence.order, ["boot", "archive"]);
  assert.deepEqual(
    evidence.review.steps.map((s) => s.agent),
    ["rGi", "rGi", "autogenous-wasm"],
  );
  let last = "0".repeat(64);
  for (const { thisHash, ...body } of evidence.review.steps) {
    assert.equal(body.prevHash, last);
    assert.equal(hash(body), thisHash);
    last = thisHash;
  }
});

test("unknown policy bytes, expanded plans, and denied review do not reach the probe", async () => {
  await assert.rejects(
    loadReviewer(new URL("./index.mjs", import.meta.url)),
    /Unexpected/,
  );
  assert.throws(() => review("bad", ["archive", "deploy"], 1), /Unsupported/);
  let calls = 0;
  await assert.rejects(
    advance(
      seed,
      1,
      policy,
      () => {
        calls++;
      },
      () => {
        throw Error("denied");
      },
    ),
    /denied/,
  );
  const paused = { ...seed, paused: true };
  assert.equal(
    await advance(
      paused,
      1,
      policy,
      () => {
        calls++;
      },
      () => {
        calls++;
      },
    ),
    paused,
  );
  assert.equal(calls, 0);
});
