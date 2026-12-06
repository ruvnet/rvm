// A scheduled runner reads a trusted mission checkpoint and proposes the next
// revision. Its owner publishes that revision using the prior Git blob SHA.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { openLedger, reserve, finish, checkOrder } from "./ledger.mjs";
import { probe } from "./probe.mjs";

export async function advance(prior, slot, policy, verify = probe) {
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
    const receipt = finish(db, job, await verify(checkOrder(db, policy)));
    return {
      schema: 1,
      paused: false,
      generation: prior.generation + 1,
      lastSlot: slot,
      receipts: [...prior.receipts.slice(-63), receipt],
    };
  } finally {
    db.close();
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || input === output)
    throw Error("Usage: node scheduled.mjs PRIOR.json NEXT.json");
  const prior = JSON.parse(await readFile(input, "utf8"));
  const { instance } = await WebAssembly.instantiate(
    await readFile(new URL("./policy.wasm", import.meta.url)),
  );
  const next = await advance(
    prior,
    Math.floor(Date.now() / 21600000),
    instance.exports,
  );
  await writeFile(output, JSON.stringify(next) + "\n", { flag: "wx" });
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
