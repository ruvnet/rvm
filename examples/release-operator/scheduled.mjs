// A scheduled runner reads a trusted mission checkpoint and proposes the next
// revision. Its owner publishes that revision using the prior Git blob SHA.
import { readFile, open, link, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { openLedger, reserve, finish, checkOrder } from "./ledger.mjs";
import { probe } from "./probe.mjs";

const purposeSha256 = createHash("sha256")
  .update(await readFile(new URL("./PURPOSE.md", import.meta.url)))
  .digest("hex");

export async function advance(prior, slot, policy, verify = probe, reviewer) {
  if (
    prior?.schema !== 1 ||
    !Number.isSafeInteger(prior.generation) ||
    prior.generation < 0 ||
    !Number.isSafeInteger(prior.lastSlot) ||
    prior.lastSlot < -1 ||
    !Number.isSafeInteger(slot) ||
    slot < 0 ||
    !Array.isArray(prior.receipts) ||
    prior.receipts.length !== Math.min(prior.generation, 64) ||
    typeof prior.paused !== "boolean"
  )
    throw Error("Invalid checkpoint");
  let last = -1;
  for (const r of prior.receipts) {
    const n = Number(r.id?.slice(6));
    if (
      !Number.isSafeInteger(n) ||
      n < 0 ||
      n <= last ||
      r.id !== "audit-" + n ||
      r.mode !== "audit" ||
      r.actualMoneyMovedCents !== 0 ||
      !r.evidence ||
      typeof r.evidence.archive?.ok !== "boolean" ||
      typeof r.evidence.boot?.ok !== "boolean"
    )
      throw Error("Invalid audit history");
    last = n;
  }
  if (prior.lastSlot !== last)
    throw Error("Checkpoint cursor differs from history");
  if (prior.paused || slot <= prior.lastSlot) return prior;
  const db = openLedger(":memory:");
  try {
    const insert = db.prepare(
      "INSERT INTO jobs(id,mode,net,state,receipt) VALUES(?,'audit',0,'delivered',?)",
    );
    for (const r of prior.receipts) insert.run(r.id, JSON.stringify(r));
    const job = reserve(db, policy, "audit-" + slot, "audit");
    const order = checkOrder(db, policy);
    const review = reviewer?.(job.id, order, Math.floor(Date.now() / 1000));
    const evidence = await verify(order);
    const receipt = finish(
      db,
      job,
      review ? { ...evidence, review } : evidence,
    );
    return {
      schema: 1,
      paused: false,
      generation: prior.generation + 1,
      lastSlot: slot,
      receipts: [...prior.receipts.slice(-63), { ...receipt, purposeSha256 }],
    };
  } finally {
    db.close();
  }
}

// Publish only a complete, flushed proposal. The caller retains the prior
// checkpoint until its compare-and-swap update is acknowledged.
export async function publishProposal(output, next) {
  const scratch = output + "." + randomUUID() + ".tmp";
  const file = await open(scratch, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(next) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await link(scratch, output);
    const directory = await open(dirname(output), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(scratch);
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const emit = process.argv[2] === "--events";
  const [input, output, policySource, ...extra] = process.argv.slice(
    emit ? 3 : 2,
  );
  if (!input || !output || input === output || extra.length)
    throw Error(
      "Usage: node scheduled.mjs [--events] PRIOR.json NEXT.json [PINNED_RGI_POLICY.ts]",
    );
  const prior = JSON.parse(await readFile(input, "utf8"));
  const { instance } = await WebAssembly.instantiate(
    await readFile(new URL("./policy.wasm", import.meta.url)),
  );
  const reviewer = policySource
    ? await (await import("./review/index.mjs")).loadReviewer(policySource)
    : undefined;
  const slot = Math.floor(Date.now() / 21600000);
  const receive = (diagnostic, evidence) =>
    new Promise((resolve, reject) => {
      const event = {
        type: "diagnostic",
        id: "audit-" + slot,
        diagnostic,
        evidence,
      };
      process.stdout.write(JSON.stringify(event) + "\n", (error) =>
        error ? reject(error) : resolve(),
      );
    });
  // A fresh scheduled process must rebuild its index from acknowledged receipts.
  // The established reference and the reviewer retain decision authority.
  const rolling =
    process.env.RVM_SOLVER_WASM && !prior.paused && slot > prior.lastSlot
      ? await (await import("./solver/rolling.mjs")).openRollingSolver()
      : undefined;
  const verifyOrder = async (order) => {
    if (rolling) {
      for (const receipt of prior.receipts) rolling.push(receipt);
      if (rolling.plan()[0] !== order[0])
        throw Error("Rolling solver disagrees with the ledger");
    }
    return probe(order, undefined, emit ? receive : undefined);
  };
  const next = await advance(
    prior,
    slot,
    instance.exports,
    verifyOrder,
    reviewer,
  );
  await publishProposal(output, next);
  console.log(
    JSON.stringify({
      generation: next.generation,
      slot: next.lastSlot,
      paused: next.paused,
      advanced: prior !== next,
      passed: next.receipts.at(-1)?.evidence.passed,
    }),
  );
}
