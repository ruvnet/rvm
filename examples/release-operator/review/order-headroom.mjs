// Sensitivity analysis only. Reordering assumes each check retains its recorded
// duration and outcome in either position. Only one order was actually observed.
import { replayHistoryWithReceipts } from "./observed-cost.mjs";

export function orderHeadroom(checkpoint) {
  return orderHeadroomHistory([checkpoint]);
}

export function orderHeadroomHistory(snapshots) {
  const { receipts, score } = replayHistoryWithReceipts(snapshots);
  const { observedDelayMs, v1ModeledDelayMs, cases } = score;
  const fixedOrderDelayMs = {archiveFirst: 0, bootFirst: 0};
  let minimumDelayMs = 0;
  let failingCases = 0;
  for (const { evidence: { archive, boot } } of receipts) {
    const archiveFirst = archive.elapsedMs + (archive.ok ? boot.elapsedMs : 0);
    const bootFirst = boot.elapsedMs + (boot.ok ? archive.elapsedMs : 0);
    fixedOrderDelayMs.archiveFirst += archiveFirst;
    fixedOrderDelayMs.bootFirst += bootFirst;
    minimumDelayMs += Math.min(archiveFirst, bootFirst);
    if (!archive.ok || !boot.ok) failingCases++;
  }
  return {
    model: "fixed-duration-order-headroom-v1", cases, failingCases,
    observedDelayMs, v1ModeledDelayMs, minimumDelayMs, fixedOrderDelayMs,
    maximumGainFraction: observedDelayMs > 0 ? 1 - minimumDelayMs / observedDelayMs : null
  };
}
