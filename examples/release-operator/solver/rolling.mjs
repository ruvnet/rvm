import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export function encodeReceipt({ id, evidence }) {
  const archive = evidence?.archive?.ok;
  const boot = evidence?.boot?.ok;
  if (
    typeof archive !== "boolean" ||
    typeof boot !== "boolean" ||
    (archive && boot)
  )
    return 6;
  const offset = createHash("sha256").update(id).digest()[0] % 4 === 0 ? 3 : 0;
  if (!archive && !boot) return offset + 2;
  return offset + (archive ? 1 : 0);
}

export async function loadKernel() {
  const bytes = await readFile(
    process.env.RVM_SOLVER_WASM || new URL("./rolling.wasm", import.meta.url),
  );
  return (await WebAssembly.instantiate(bytes)).instance.exports;
}

// Each instance belongs to one ordered ledger and mode. The durable ledger
// remains authoritative; replay in rowid order after restart or correction.
export async function openRollingSolver() {
  const kernel = await loadKernel();
  return {
    push(receipt) {
      return kernel.push_decide(encodeReceipt(receipt)) ? "boot" : "archive";
    },
    plan() {
      return kernel.decision() ? ["boot", "archive"] : ["archive", "boot"];
    },
    reset() {
      kernel.reset();
    },
  };
}
