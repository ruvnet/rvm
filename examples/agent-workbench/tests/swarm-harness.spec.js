import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { ReceiptLog, hash } from "@metaharness/harness";

// Use the same locked release for host and guest receipt verification.
const harnessRoot = new URL("../", import.meta.resolve("@metaharness/harness"));
const source = await readFile(
  new URL("../public/guest-programs/swarm-harness.mjs", import.meta.url),
  "utf8",
);
const hostModule = source.replaceAll(
  'from "/opt/rvm/node_modules/@metaharness/harness/',
  'from "' + harnessRoot.href,
);
const { runShardHarness } = await import(
  "data:text/javascript;base64," + Buffer.from(hostModule).toString("base64")
);

test("MetaHarness verifies parallel shards before reduction and binds outputs into an ordered receipt chain", async () => {
  const shards = [
    { role: "worker-1", index: 0 },
    { role: "worker-2", index: 1 },
  ];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const order = [];
  const args = {
    runId: "swarm-test",
    shards,
    async executeShard(shard) {
      if (shard.index === 0) await gate;
      else release();
      order.push(shard.index);
      return shard.index;
    },
    verifyShard: (shard, response) => response === shard.index,
    reduce: (outputs) => outputs.reduce((sum, n) => sum + n, 0),
    verifyResult: (sum) => sum === 1,
  };
  const result = await runShardHarness(args);
  expect(order).toEqual([1, 0]);
  expect(result.outputs).toEqual([0, 1]);
  expect(result.result).toBe(1);
  expect(result.engine).toBe("@metaharness/harness@0.2.1");
  expect(result.totalCostUsd).toBe(0);
  expect(result.receipts.map((r) => r.agent)).toEqual([
    "worker-1",
    "worker-2",
    "coordinator",
  ]);
  expect(result.receipts.map((r) => r.outputHash)).toEqual([
    hash(0),
    hash(1),
    hash(1),
  ]);
  expect(result.receipts[0].inputHash).not.toBe(result.receipts[1].inputHash);
  expect(result.headHash).toBe(result.receipts.at(-1).thisHash);
  expect(ReceiptLog.fromJSON(result).verify().ok).toBe(true);
  const changed = structuredClone(result);
  changed.receipts[0].agent = "unknown";
  expect(() => ReceiptLog.fromJSON(changed)).toThrow(/chain broken/);

  let reductions = 0;
  await expect(
    runShardHarness({
      ...args,
      verifyShard: () => false,
      reduce: () => ++reductions,
    }),
  ).rejects.toThrow(/failed MetaHarness verification/);
  expect(reductions).toBe(0);
  await expect(
    runShardHarness({ ...args, verifyResult: () => false }),
  ).rejects.toThrow(/coordinator failed MetaHarness verification/);
});
