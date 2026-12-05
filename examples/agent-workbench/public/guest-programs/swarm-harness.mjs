// Executed by the coordinator inside Debian. The MIT-licensed MetaHarness
// implementation and its license are on the immutable tools disk.
import {
  AgentPool,
  AlgorithmRouter,
  allowTools,
  HarnessKernel,
  PolicyGate,
  ReceiptLog,
  VerifierRegistry,
} from "/opt/rvm/node_modules/@metaharness/harness/dist/index.js";
import pkg from "/opt/rvm/node_modules/@metaharness/harness/package.json" with { type: "json" };

const engine = pkg.name + "@" + pkg.version;

async function verifiedStep(runId, role, kind, input, execute, verify) {
  const worker = {
    id: role,
    model: "deterministic-node",
    handles: [kind],
    async run() {
      const start = performance.now();
      const output = await execute();
      return {
        output,
        latencyMs: Math.round(performance.now() - start),
        costUsd: 0,
        confidence: 1,
        risk: 0,
        quality: 1,
      };
    },
  };
  const verifiers = new VerifierRegistry().register({
    id: "independent-reference",
    kind: "unit",
    async check(output) {
      const pass = (await verify(output)) === true;
      return {
        pass,
        score: pass ? 1 : 0,
        reasons: pass ? [] : ["Output differs from reference"],
      };
    },
  });
  const kernel = new HarnessKernel({
    router: new AlgorithmRouter({
      swarm: { intent: "swarm", steps: [{ kind }] },
    }),
    pool: new AgentPool([worker]),
    policy: new PolicyGate([allowTools([kind])]),
    // MetaHarness binds the chosen action into its inputHash. Include the
    // actual shard assignment, or the reducer inputs, in that commitment.
    actionFor: () => ({ tool: kind, input }),
    verifiers,
    budget: { retries: 0, costUsd: 0, risk: 0.1, confidence: 1 },
  });
  const run = await kernel.run({ intent: "swarm", text: kind }, runId);
  if (!run.success || !run.receiptsValid)
    throw Error(
      role +
        " failed MetaHarness verification: " +
        run.steps[0].verdict.reasons.join(", "),
    );
  return run;
}

export async function runShardHarness({
  runId,
  shards,
  executeShard,
  verifyShard,
  reduce,
  verifyResult,
  workerKind = "rank-shard",
  reduceKind = "reduce-top-k",
}) {
  const pending = shards.map((shard) =>
    verifiedStep(
      runId,
      shard.role,
      workerKind,
      shard,
      () => executeShard(shard),
      (output) => verifyShard(shard, output),
    ),
  );
  // Drain both in-flight requests before reporting a failed run or admitting
  // the reduce step. Receipt order follows the plan, not network timing.
  const settled = await Promise.allSettled(pending);
  const runs = settled.map((entry) => {
    if (entry.status === "rejected") throw entry.reason;
    return entry.value;
  });
  const outputs = runs.map((run) => run.result);
  const reduced = await verifiedStep(
    runId,
    "coordinator",
    reduceKind,
    outputs,
    () => reduce(outputs),
    (result) => verifyResult(result, outputs),
  );

  const log = new ReceiptLog();
  for (const run of [...runs, reduced])
    log.merge(ReceiptLog.fromJSON({ receipts: run.receipts }));
  if (!log.verify().ok)
    throw Error("MetaHarness receipt chain failed verification");
  const receipts = log.entries();
  return {
    runId,
    engine,
    success: true,
    outputs,
    result: reduced.result,
    receipts,
    receiptsValid: true,
    headHash: receipts.at(-1).thisHash,
    totalCostUsd: log.totalCostUsd(),
  };
}
