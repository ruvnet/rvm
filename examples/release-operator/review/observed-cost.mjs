// Offline replay of recorded diagnostic order. The only accepted duration is
// full per-check elapsedMs, measured from invocation through completion.
// Guest bootMs, review latency, and total job wall time have different scopes.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

export function replay(checkpoint) {
  if (checkpoint?.schema !== 1 || !Array.isArray(checkpoint.receipts) ||
      !checkpoint.receipts.length || checkpoint.receipts.length > 64)
    throw Error("Expected 1 to 64 retained audit receipts");
  let observedDelayMs = 0, v1ModeledDelayMs = 0, previous = -1;
  for (const receipt of checkpoint.receipts) {
    const slot = Number(/^audit-(0|[1-9][0-9]*)$/.exec(receipt?.id)?.[1]);
    if (!Number.isSafeInteger(slot) || slot <= previous || receipt.mode !== "audit" ||
        receipt.actualMoneyMovedCents !== 0) throw Error("Invalid audit sequence");
    previous = slot;
    const e = receipt.evidence;
    const order = JSON.stringify(e?.order);
    if (!['["archive","boot"]','["boot","archive"]'].includes(order))
      throw Error("Invalid diagnostic order");
    for (const check of e.order) {
      const result = e[check];
      if (typeof result?.ok !== "boolean" || !Number.isFinite(result.elapsedMs) ||
          result.elapsedMs < 0 || result.elapsedMs > 86400000)
        throw Error("Full paired check durations and outcomes required");
    }
    const [first, second] = e.order;
    const fixed = { archive: 24, boot: 5 };
    observedDelayMs += e[first].elapsedMs + (e[first].ok ? e[second].elapsedMs : 0);
    v1ModeledDelayMs += fixed[first] + (e[first].ok ? fixed[second] : 0);
  }
  return {model:"observed-cost-replay-v1", cases:checkpoint.receipts.length,
    observedDelayMs, v1ModeledDelayMs};
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw Error("Usage: node observed-cost.mjs CHECKPOINT.json");
  const input = readFileSync(process.argv[2]);
  const result = replay(JSON.parse(input));
  console.log(JSON.stringify({...result, inputSha256:createHash("sha256").update(input).digest("hex")}));
}
