import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { ReceiptLog, hash } from "@metaharness/harness";
import { admitMutation } from "autogenous";

const policyDigest =
  "b00a48aafd1b1d70ed968085b57eaa171cb2294cd69925143a665d269b33a5a5";
const archiveFirst = ["archive", "boot"];
const bootFirst = ["boot", "archive"];
const invariants = [
  { name: "check-both", holds: true },
  { name: "zero-spend", holds: true },
];
const parent = {
  hash: hash(archiveFirst),
  identity: "rvm-release-audit",
  constitution: "bounded-audit-v1",
  capability_ceiling: "auto_reversible",
  hard_invariants: invariants,
  lineage: [],
};

// Hash the exact bytes being loaded. The pinned rGi policy has no runtime imports.
export async function loadReviewer(source) {
  const bytes = await readFile(source);
  if (createHash("sha256").update(bytes).digest("hex") !== policyDigest)
    throw Error("Unexpected rGi policy source");
  const js = stripTypeScriptTypes(bytes.toString("utf8"));
  const { evaluatePolicy } = await import(
    "data:text/javascript;base64," + Buffer.from(js).toString("base64")
  );
  return function review(id, order, now) {
    if (
      ![JSON.stringify(archiveFirst), JSON.stringify(bootFirst)].includes(
        JSON.stringify(order),
      )
    )
      throw Error("Unsupported diagnostic plan");
    const log = new ReceiptLog();
    function record(step, agent, input, output, allowed, started) {
      log.append({
        runId: id,
        step,
        input,
        output,
        agent,
        model: "deterministic",
        costUsd: 0,
        latencyMs: performance.now() - started,
        verdict: allowed ? "pass" : "gated",
      });
      if (!allowed) throw Error(step + " denied");
    }
    for (const name of order) {
      const input = {
        capability: "release." + name,
        allowedCapabilities: ["release.archive", "release.boot"],
        spentMicros: 0,
        reservedMicros: 0,
        requestedMicros: 0,
        budgetMicros: 0,
        confidence: 1,
        minConfidence: 1,
        stopped: false,
      };
      const started = performance.now();
      const decision = evaluatePolicy(input);
      record(name, "rGi", input, decision, decision.allowed, started);
    }
    if (order[0] === "boot") {
      const mutation = {
        id,
        parent_genome_hash: parent.hash,
        scope: "routing_budget",
        requested_authority: "auto_reversible",
        applicability: {
          workloads: ["release-audit"],
          environments: ["preview"],
          jurisdictions: [],
        },
        preserved_invariants: invariants,
        rollback_target: parent.hash,
        expires_at: now + 300,
        signature: null,
      };
      const started = performance.now();
      const decision = admitMutation(mutation, parent, now);
      record(
        "admit-reorder",
        "autogenous-wasm",
        { mutation, parent, order },
        decision,
        decision.admissible,
        started,
      );
    }
    if (!log.verify().ok)
      throw Error("MetaHarness receipt verification failed");
    return {
      version: 1,
      policyDigest,
      planHash: hash(order),
      steps: log.entries(),
    };
  };
}
