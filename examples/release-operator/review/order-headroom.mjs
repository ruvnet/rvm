// Sensitivity analysis only. Reordering assumes each check retains its recorded
// duration and outcome in either position. Only one order was actually observed.
import { replayHistoryWithReceipts } from "./observed-cost.mjs";

export function orderHeadroom(checkpoint) {
  return orderHeadroomHistory([checkpoint]);
}

export function orderHeadroomHistory(snapshots) {
  const { receipts, score } = replayHistoryWithReceipts(snapshots);
  const { observedDelayMs, v1ModeledDelayMs, cases } = score;
  let minimumDelayMs = 0;
  let failingCases = 0;
  for (const { evidence: { archive, boot } } of receipts) {
    if (archive.ok && boot.ok) {
      minimumDelayMs += archive.elapsedMs + boot.elapsedMs;
    } else {
      failingCases++;
      minimumDelayMs += Math.min(archive.ok ? Infinity : archive.elapsedMs,
                                 boot.ok ? Infinity : boot.elapsedMs);
    }
  }
  return {
    model: "fixed-duration-order-headroom-v1", cases, failingCases,
    observedDelayMs, v1ModeledDelayMs, minimumDelayMs,
    maximumGainFraction: observedDelayMs > 0 ? 1 - minimumDelayMs / observedDelayMs : null
  };
}
