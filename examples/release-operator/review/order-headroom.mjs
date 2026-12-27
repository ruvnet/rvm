// Sensitivity analysis only. Reordering assumes each check retains its recorded
// duration and outcome in either position. Only one order was actually observed.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { v1UnderestimatesCheck, v1UnderestimatesReportingDelay, compareDurations, durationKey, sameEmbeddedDurations, bootDurationLowerMs, maximumFixedDurationSavingMs, sumPairedDeltas, recordSnapshotGenerations, validatePooledHistory, validateSnapshotForPooling, replayHistoryWithReceipts, v1Costs, v1ReportingDelayMs } from "./observed-cost.mjs";

export function orderHeadroom(checkpoint) {
  return orderHeadroomHistory([checkpoint]);
}

export function orderHeadroomHistory(snapshots) {
  return summarize(replayHistoryWithReceipts(snapshots));
}

// Descriptive only: even within one outcome the cases observed in each order can differ.
function meanTimingsByFirstCheck(receipts) {
  const result = {};
  for (const first of ["archive", "boot"]) {
    const group = receipts.filter(({evidence}) => evidence.order[0] === first);
    const cases = group.length;
    result[first] = {
      cases,
      archiveMeanMs: cases ? sumPairedDeltas(group.map(row => row.evidence.archive.elapsedMs)) / cases : null,
      bootMeanMs: cases ? sumPairedDeltas(group.map(row => row.evidence.boot.elapsedMs)) / cases : null
    };
  }
  return result;
}

// Apply the full sample's outcome frequencies to both observed order groups.
// If either group lacks an observed outcome, its full-sample mean is unidentified.
function standardizeObservedTimings(groups, cases) {
  const observed = Object.entries(groups).filter(([, group]) => group.archive.cases + group.boot.cases > 0);
  if (observed.some(([, group]) => !group.archive.cases || !group.boot.cases)) return {means: null, support: null};
  const means = {};
  const support = {};
  for (const first of ["archive", "boot"]) {
    const squaredWeightSums = [];
    let maxReceiptWeight = 0;
    const terms = {archive: [], boot: [], reportingDelay: []};
    const second = first === "archive" ? "boot" : "archive";
    const onlySecondFailed = first === "archive" ? "bootFailedOnly" : "archiveFailedOnly";
    for (const [outcome, group] of observed) {
      const count = group.archive.cases + group.boot.cases;
      const orderCases = group[first].cases;
      const receiptWeight = count / (cases * orderCases);
      maxReceiptWeight = Math.max(maxReceiptWeight, receiptWeight);
      squaredWeightSums.push(orderCases * receiptWeight ** 2);
      for (const check of [first, second]) {
        const weightedMs = count * group[first][check + "MeanMs"];
        terms[check].push(weightedMs);
        if (check === first || outcome === "bothPassed" || outcome === onlySecondFailed)
          terms.reportingDelay.push(weightedMs);
      }
    }
    // Kish effective sample size describes weight concentration only.
    support[first + "First"] = {maxReceiptWeight, effectiveSampleSize: 1 / sumPairedDeltas(squaredWeightSums)};
    means[first + "First"] = Object.fromEntries(Object.entries(terms)
      .map(([metric, values]) => [metric, sumPairedDeltas(values) / cases]));
  }
  return {means, support};
}

function summarize({ receipts, score }) {
  const { observedDelayMs, v1ModeledDelayMs, cases } = score;
  const archiveDurations = [], bootDurations = [], minimumDurations = [];
  const measuredDurations = [];
  const absoluteReportingErrors = [];
  const jointFailureV1Order = {cases: 0, agreed: 0, reversed: 0, tied: 0};
  const jointFailurePenalties = [];
  let largestV1ReportingDelayError = null;
  let largestMagnitudeTerms = [];
  let underestimatedReportingDelays = 0;
  const durationsAfterFirstFailure = [];
  const hindsightPenalties = {archive: [], boot: []};
  const fixedSavings = {archive: [], boot: []};
  const savings = [];
  const failureReportingTerms = [];
  let failureModeledMs = 0;
  let failingCases = 0;
  const slowestFailureByFirstCheck = {archive: null, boot: null};
  const slowestTerms = {archive: [], boot: []};
  for (const { id, evidence } of receipts) {
    const {archive, boot, order: [first, second]} = evidence;
    if (!archive.ok && !boot.ok) {
      // Either check reports a failure immediately upon completion.
      const archiveFirst = v1ReportingDelayMs(evidence, "archive") < v1ReportingDelayMs(evidence, "boot");
      const comparison = archiveFirst ? compareDurations(archive, boot) : compareDurations(boot, archive);
      jointFailureV1Order.cases++;
      if (comparison > 0) {
        jointFailureV1Order.reversed++;
        // Count using source precision, but report milliseconds at replay precision.
        jointFailurePenalties.push(Math.abs(archive.elapsedMs - boot.elapsedMs));
      } else if (comparison < 0) jointFailureV1Order.agreed++;
      else jointFailureV1Order.tied++;
    }
    const modeledDelay = v1ReportingDelayMs(evidence, first);
    const errorTerms = [
      evidence[first].elapsedMs,
      evidence[first].ok ? evidence[second].elapsedMs : 0,
      -modeledDelay
    ];
    const reportingError = sumPairedDeltas(errorTerms);
    if (v1UnderestimatesReportingDelay(evidence)) underestimatedReportingDelays++;
    const magnitude = Math.abs(reportingError);
    absoluteReportingErrors.push(magnitude);
    const magnitudeTerms = reportingError < 0 ? errorTerms.map(ms => -ms) : errorTerms;
    // Compare the paired terms so rounding for display cannot create a false tie.
    // Exact ties retain the earlier receipt in this chronological stream.
    if (sumPairedDeltas([...magnitudeTerms, ...largestMagnitudeTerms.map(ms => -ms)]) > 0) {
      largestV1ReportingDelayError = {receiptId: id, observedMinusV1Ms: reportingError};
      largestMagnitudeTerms = magnitudeTerms;
    }
    // Both diagnostics execute even when the first one reveals a failure.
    measuredDurations.push(archive.elapsedMs, boot.elapsedMs);
    if (!evidence[first].ok) durationsAfterFirstFailure.push(evidence[second].elapsedMs);
    // The slower fixed order pays the paired difference from the hindsight choice.
    // Common costs cancel within each receipt before pooling.
    const [gain, loss] = savingTerms(evidence, "archive", "boot");
    if (gain > -loss) hindsightPenalties.boot.push(gain, loss);
    else if (gain < -loss) hindsightPenalties.archive.push(-gain, -loss);
    // Only switching the recorded order contributes a paired difference.
    fixedSavings[second].push(...savingTerms(evidence, second, first));
    savings.push(maximumFixedDurationSavingMs(evidence[first], evidence[second]));
    archiveDurations.push(archive.elapsedMs);
    if (archive.ok) archiveDurations.push(boot.elapsedMs);
    bootDurations.push(boot.elapsedMs);
    if (boot.ok) bootDurations.push(archive.elapsedMs);

    // Both passes require both durations. Otherwise the fastest possible
    // first report comes from running the quickest failing diagnostic first.
    if (archive.ok && boot.ok) minimumDurations.push(archive.elapsedMs, boot.elapsedMs);
    else minimumDurations.push(Math.min(archive.ok ? Infinity : archive.elapsedMs,
                                        boot.ok ? Infinity : boot.elapsedMs));
    if (!archive.ok || !boot.ok) {
      failingCases++;
      const terms = [evidence[first].elapsedMs];
      if (evidence[first].ok) terms.push(evidence[second].elapsedMs);
      failureReportingTerms.push(...terms);
      const previous = slowestTerms[first];
      if (!previous.length || sumPairedDeltas([...terms, ...previous.map(ms => -ms)]) > 0) {
        slowestTerms[first] = terms;
        slowestFailureByFirstCheck[first] = {receiptId: id, delayMs: sumPairedDeltas(terms)};
      }
      failureModeledMs += modeledDelay;
    }
  }
  const byOutcome = {bothPassed: [], archiveFailedOnly: [], bootFailedOnly: [], bothFailed: []};
  for (const row of receipts) {
    const {archive, boot} = row.evidence;
    const outcome = archive.ok ? (boot.ok ? "bothPassed" : "bootFailedOnly")
                               : (boot.ok ? "archiveFailedOnly" : "bothFailed");
    byOutcome[outcome].push(row);
  }
  const v1DiagnosticMeanAbsoluteErrorMs = {};
  for (const check of ["archive", "boot"]) {
    const errors = receipts.map(({evidence}) => Math.abs(evidence[check].elapsedMs - v1Costs[check]));
    v1DiagnosticMeanAbsoluteErrorMs[check] = sumPairedDeltas(errors) / cases;
  }
  const measuredByOutcomeAndFirstCheck = Object.fromEntries(Object.entries(byOutcome)
    .map(([outcome, rows]) => [outcome, meanTimingsByFirstCheck(rows)]));
  const standardized = standardizeObservedTimings(measuredByOutcomeAndFirstCheck, cases);
  const {archiveFailedOnly, bootFailedOnly, bothFailed} = measuredByOutcomeAndFirstCheck;
  const failureMeans = failingCases
    ? standardizeObservedTimings({archiveFailedOnly, bootFailedOnly, bothFailed}, failingCases).means
    : null;
  const underestimatedArchives = receipts.filter(({evidence}) => v1UnderestimatesCheck(evidence, "archive")).length;
  const underestimatedBoots = receipts.filter(({evidence}) => v1UnderestimatesCheck(evidence, "boot")).length;
  return {
    v1ArchiveUnderestimatedCases: {lower: underestimatedArchives, upper: underestimatedArchives},
    v1BootUnderestimatedCases: {lower: underestimatedBoots, upper: underestimatedBoots},
    v1DiagnosticMeanAbsoluteErrorMs,
    measuredByFirstCheck: meanTimingsByFirstCheck(receipts),
    measuredByOutcomeAndFirstCheck,
    slowestFailureByFirstCheck,
    outcomeStandardizedMeanMs: standardized.means,
    outcomeStandardizedWeightSupport: standardized.support,
    outcomeStandardizedFailureDelay: failureMeans ? {
      cases: failingCases,
      archiveFirstMs: failureMeans.archiveFirst.reportingDelay,
      bootFirstMs: failureMeans.bootFirst.reportingDelay
    } : null,
    jointFailureV1Order: jointFailureV1Order.cases
      ? {...jointFailureV1Order, excessDelayMs: sumPairedDeltas(jointFailurePenalties)} : null,
    model: "fixed-duration-order-headroom-v1", cases, failingCases,
    failureReportingDelay: failingCases ? {
      cases: failingCases, observedMs: sumPairedDeltas(failureReportingTerms), v1ModeledMs: failureModeledMs
    } : null,
    totalDiagnosticElapsedMs: sumPairedDeltas(measuredDurations),
    elapsedAfterFirstFailureMs: sumPairedDeltas(durationsAfterFirstFailure),
    measuredDiagnosticCosts: score.measuredDiagnosticCosts,
    pairedArchiveMinusBoot: score.pairedArchiveMinusBoot,
    pairedGapMeanAbsoluteErrorMs: score.pairedGapMeanAbsoluteErrorMs,
    pairedDurationByFirstCheck: score.pairedDurationByFirstCheck,
    elapsedMsByDiagnostic: {
      archive: score.measuredDiagnosticCosts.archive.observedMs,
      boot: score.measuredDiagnosticCosts.boot.observedMs
    },
    largestV1ReportingDelayError,
    v1ReportingDelayUnderestimatedCases: {lower: underestimatedReportingDelays, upper: underestimatedReportingDelays},
    v1ReportingDelayMeanAbsoluteErrorMs: sumPairedDeltas(absoluteReportingErrors) / cases,
    observedDelayMs, v1ModeledDelayMs, minimumDelayMs: sumPairedDeltas(minimumDurations),
    fixedDurationBootFirstMinusArchiveFirstMs: score.fixedDurationBootFirstMinusArchiveFirstMs,
    fixedDurationOrderLeaveOneOut: score.fixedDurationOrderLeaveOneOut,
    fixedOrderDelayMs: {archiveFirst: sumPairedDeltas(archiveDurations),
                       bootFirst: sumPairedDeltas(bootDurations)},
    bestFixedExcessOverHindsightMs: Math.min(sumPairedDeltas(hindsightPenalties.archive),
      sumPairedDeltas(hindsightPenalties.boot)),
    bestFixedOrderGainFraction: observedDelayMs > 0
      ? Math.max(sumPairedDeltas(fixedSavings.archive), sumPairedDeltas(fixedSavings.boot)) / observedDelayMs
      : null,
    maximumGainFraction: observedDelayMs > 0 ? sumPairedDeltas(savings) / observedDelayMs : null
  };
}

// Keep historical numeric digests when the JSON number round trips.
// Otherwise bind the exact normalized decimal as a string in the hash input.
function boundDuration(check) {
  const {elapsedMs} = check;
  const source = durationKey(check, "elapsedMs");
  const rounded = durationKey({elapsedMs}, "elapsedMs");
  return source === rounded ? elapsedMs : source;
}

// Bind the inputs used for scoring in canonical slot order after deduplication.
function inputsSha256(receipts, bindReviewTime = false, frozenGenerations) {
  const hasReviewTime = bindReviewTime && receipts.some(({evidence: {review}}) =>
    review?.version === 1 && review.steps.some(step => step.latencyMs > 0));
  const hasCompletionTimes = receipts.some(row => Object.hasOwn(row, "verifiedAt"));
  const rows = receipts.map(({id, verifiedAt, evidence}) => {
    const {order, archive, boot} = evidence;
    const fields = [id, order[0], archive.ok, boundDuration(archive), boot.ok, boundDuration(boot)];
    if (hasCompletionTimes || hasReviewTime) fields.push(verifiedAt ?? null);
    // Holdout admission uses the individual terms. A rounded total can bind
    // two distinct training cutoffs to the same freeze.
    if (hasReviewTime) fields.push(evidence.review?.version === 1
      ? evidence.review.steps.map(step => step.latencyMs) : []);
    return fields;
  });
  const version = hasReviewTime ? "fixed-order-inputs-v4" : hasCompletionTimes ? "fixed-order-inputs-v2" : "fixed-order-inputs-v1";
  const inputs = [version, rows];
  // Bind the ledger claims available at freeze time in deduplicated receipt order.
  if (frozenGenerations?.size) inputs.push(["training-generations-v1",
    receipts.map(row => frozenGenerations.get(row.id) ?? null)]);
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

// This descriptor can be recorded before any holdout receipts exist.
export function freezeFixedOrder(trainingSnapshots) {
  return freezeTraining(replayHistoryWithReceipts(trainingSnapshots));
}

function archiveMinusBootDelayMs({archive, boot}) {
  return (boot.ok ? 0 : archive.elapsedMs) - (archive.ok ? 0 : boot.elapsedMs);
}

function freezeTraining(training) {
  // Keep gains and losses separate until compensated summation, including
  // when both checks fail and their durations have very different magnitudes.
  const differences = [];
  for (const {evidence: {archive, boot}} of training.receipts) {
    if (!boot.ok) differences.push(archive.elapsedMs);
    if (!archive.ok) differences.push(-boot.elapsedMs);
  }
  const selected = sumPairedDeltas(differences) <= 0 ? "archiveFirst" : "bootFirst";
  return Object.freeze({
    model: "fixed-order-freeze-v1", selected,
    trainingEnd: training.receipts.at(-1).id, trainingCases: training.receipts.length,
    trainingInputsSha256: inputsSha256(training.receipts, true, training.generationById)
  });
}

// A rolling checkpoint can retain training rows. Only identical copies may
// be removed, and only observations after the frozen cutoff can be scored.
export function rollingFixedOrderHoldout(trainingSnapshots, rollingSnapshots, expectedFreeze) {
  const training = replayHistoryWithReceipts(trainingSnapshots);
  const frozen = freezeTraining(training);
  if (!isDeepStrictEqual(expectedFreeze, frozen))
    throw Error("Training inputs or order differ from the expected freeze");
  const byId = new Map(training.receipts.map(row => [row.id, row]));
  function* laterSnapshots() {
    let foundLater = false;
    for (const snapshot of rollingSnapshots) {
      validateSnapshotForPooling(snapshot);
      // Compare generation claims before removing repeated training receipts.
      recordSnapshotGenerations(snapshot, training.generationById);
      const receipts = snapshot.receipts.filter(row => {
        if (!byId.has(row.id)) return true;
        if (!isDeepStrictEqual(byId.get(row.id), row) || !sameEmbeddedDurations(row, byId.get(row.id)))
          throw Error("Conflicting copy of training receipt " + row.id);
        return false;
      });
      if (receipts.length) {
        foundLater = true;
        yield {schema: snapshot.schema, receipts};
      }
    }
    if (!foundLater) throw Error("Expected a later holdout receipt");
  }
  return scoreHoldout(frozen, laterSnapshots(), training);
}

export function fixedOrderHoldout(trainingSnapshots, holdoutSnapshots, expectedFreeze) {
  const training = replayHistoryWithReceipts(trainingSnapshots);
  const frozen = freezeTraining(training);
  if (expectedFreeze !== undefined && !isDeepStrictEqual(expectedFreeze, frozen))
    throw Error("Training inputs or order differ from the expected freeze");
  return scoreHoldout(frozen, holdoutSnapshots, training);
}

// Keep the two timing terms separate until the final sum. Even a correctly
// rounded per-receipt difference can erase a residual from the pooled result.
function savingTerms(evidence, selectedFirst, comparatorFirst) {
  if (selectedFirst === comparatorFirst) return [0, 0];
  const selected = evidence[selectedFirst];
  const comparator = evidence[comparatorFirst];
  return [selected.ok ? 0 : comparator.elapsedMs, comparator.ok ? 0 : -selected.elapsedMs];
}

// Omitting the largest saving minimizes what remains. On ties use the first receipt.
function leaveOneOutSavings(receipts, savings) {
  if (savings.length < 2) return null;
  let omitted = 0;
  for (let i = 1; i < savings.length; i++) {
    const [gain, loss] = savings[i];
    const [bestGain, bestLoss] = savings[omitted];
    if (sumPairedDeltas([gain, loss, -bestGain, -bestLoss]) > 0) omitted = i;
  }
  return {
    omittedReceipt: receipts[omitted].id,
    remainingSavedMs: sumPairedDeltas(savings.filter((_, i) => i !== omitted).flat())
  };
}

// A gap or a nonqualifying outcome ends the run. Adjacent failures need
// not share a cause. Compare original terms so rounded totals cannot hide a tie.
function largestJointRun(receipts, savings, lossesOnly) {
  function qualifies(index) {
    const {archive, boot} = receipts[index].evidence;
    return !archive.ok && !boot.ok && (!lossesOnly || sumPairedDeltas(savings[index]) < 0);
  }
  let largest;
  let start = 0;
  while (start < receipts.length) {
    if (!qualifies(start)) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < receipts.length && qualifies(end) &&
        Number(receipts[end].id.slice(6)) - Number(receipts[end - 1].id.slice(6)) === 1) end++;
    if (end - start >= 2) {
      const terms = savings.slice(start, end).flat();
      const difference = largest ? sumPairedDeltas([...terms, ...largest.terms.map(ms => -ms)]) : 0;
      if (!largest || (lossesOnly ? difference < 0 : difference > 0))
        largest = {start, end, terms};
    }
    start = end;
  }
  return largest;
}

function worstJointLossStreak(receipts, savings) {
  const run = largestJointRun(receipts, savings, true);
  if (!run) return undefined;
  return {first: receipts[run.start].id, last: receipts[run.end - 1].id,
    cases: run.end - run.start, extraMs: -sumPairedDeltas(run.terms)};
}

// Sensitivity to omitting one maximal sequence of joint failures in adjacent slots.
function worstJointRunOmission(receipts, savings) {
  const worst = largestJointRun(receipts, savings, false);
  if (!worst || worst.end - worst.start === receipts.length) return undefined;
  const omittedCases = worst.end - worst.start;
  return {first: receipts[worst.start].id, last: receipts[worst.end - 1].id,
    omittedCases, remainingCases: receipts.length - omittedCases,
    remainingSavedMs: sumPairedDeltas([...savings.slice(0, worst.start), ...savings.slice(worst.end)].flat())};
}

function scoreHoldout(frozen, holdoutSnapshots, {receipts: trainingReceipts, generationById}) {
  // Work relative to the final training slot so epoch-sized numbers do not
  // discard the fractional milliseconds in measured durations.
  const trainingEndSlot = Number(frozen.trainingEnd.slice(6));
  const originMs = trainingEndSlot * 21600000;
  // A slot opening after every recorded completion proves temporal separation.
  // A missing completion has no upper bound; order alone cannot prove it.
  const finalCompletionSlot = trainingReceipts.every(row => row.verifiedAt)
    ? Math.max(...trainingReceipts.map(row => Math.floor(Date.parse(row.verifiedAt) / 21600000)))
    : Infinity;
  const trainingTimestamps = trainingReceipts.filter(row => row.verifiedAt)
    .map(row => Date.parse(row.verifiedAt) - originMs);
  const lastRecordedTrainingMs = Math.max(...trainingTimestamps);
  const latestInterval = trainingReceipts.map(({id, evidence}) => ({
    slotStart: (Number(id.slice(6)) - trainingEndSlot) * 21600000,
    durations: [evidence.archive.elapsedMs, evidence.boot.elapsedMs,
      ...(evidence.review?.version === 1 ? evidence.review.steps.map(step => step.latencyMs) : [])]
  })).reduce((latest, row) =>
    sumPairedDeltas([row.slotStart - latest.slotStart, ...row.durations,
      ...latest.durations.map(ms => -ms)]) > 0 ? row : latest);
  const trainingTerms = latestInterval.durations.map(ms => -ms);
  // Compare signed terms before rounding so the exclusive millisecond boundary
  // is identical for admission and for reporting overlap.
  function atOrBeforeTraining(end, terms) {
    return (Number.isFinite(lastRecordedTrainingMs) &&
      sumPairedDeltas([end - lastRecordedTrainingMs, ...terms]) <= 0) ||
      sumPairedDeltas([end - latestInterval.slotStart, ...terms, ...trainingTerms]) <= 0;
  }
  const { selected, trainingEnd, trainingCases, trainingInputsSha256 } = frozen;
  const first = selected === "archiveFirst" ? "archive" : "boot";
  const alternate = first === "archive" ? "boot" : "archive";
  const trainingSavings = [];
  const trainingOrderEvidence = {archiveFaster: 0, bootFaster: 0, tied: 0};
  for (const {evidence} of trainingReceipts) {
    trainingSavings.push(savingTerms(evidence, first, alternate));
    const difference = archiveMinusBootDelayMs(evidence);
    if (difference < 0) trainingOrderEvidence.archiveFaster++;
    else if (difference > 0) trainingOrderEvidence.bootFaster++;
    else trainingOrderEvidence.tied++;
  }
  const worstTrainingOmission = leaveOneOutSavings(trainingReceipts, trainingSavings);
  // Adjacent failures can jointly drive the freeze even when each alone is dispensable.
  const worstTrainingJointRunOmission = worstJointRunOmission(trainingReceipts, trainingSavings);
  for (const omission of [worstTrainingOmission, worstTrainingJointRunOmission]) {
    if (!omission) continue;
    const margin = omission.remainingSavedMs;
    // The frozen selector chooses archive first on a tie.
    const keepSelected = margin > 0 || (margin === 0 && first === "archive");
    omission.selectedAfterOmission = keepSelected ? selected : alternate + "First";
  }
  // Use the same training outcomes and tie rule, but choose this comparator
  // using only the original v1 costs. Both orders are fixed before holdout.
  const v1Difference = trainingReceipts.reduce((sum, {evidence}) =>
    sum + v1ReportingDelayMs(evidence, "archive") - v1ReportingDelayMs(evidence, "boot"), 0);
  const v1Selection = v1Difference <= 0 ? "archiveFirst" : "bootFirst";
  const holdout = replayHistoryWithReceipts(holdoutSnapshots, receipts => {
    if (trainingEndSlot >= Number(receipts[0].id.slice(6)))
      throw Error("Holdout slots must follow all training slots");
    validatePooledHistory([...trainingReceipts, ...receipts], generationById);
    // Without a completion timestamp, slot opening is the earliest possible completion.
    const earliestCompletion = row => row.verifiedAt
      ? Date.parse(row.verifiedAt) - originMs
      : (Number(row.id.slice(6)) - trainingEndSlot) * 21600000;
    for (const row of receipts) {
      const end = earliestCompletion(row);
      if (atOrBeforeTraining(end, []))
        throw Error("Holdout completion must follow all recorded training completions");
      // Sequential checks: the first result existed before the second check ran.
      // Allow the full 1 ms omitted by the holdout's ISO timestamp.
      const secondLower = row.evidence.order[1] === "boot"
        ? bootDurationLowerMs(row.evidence.boot) : (row.evidence.archive.elapsedMs ?? 0);
      if (row.verifiedAt && atOrBeforeTraining(end, [1, -secondLower]))
        throw Error("Holdout first diagnostic completed before the training cutoff");
    }
  }, trainingCases, trainingEndSlot, generationById);
  const holdoutStart = holdout.receipts[0].id;
  const missingHoldoutSlotRanges = holdout.score.missingSlotRanges ?? [];
  const comparison = summarize(holdout);
  if (worstTrainingJointRunOmission) {
    const {selectedAfterOmission} = worstTrainingJointRunOmission;
    worstTrainingJointRunOmission.holdoutDelayMs = comparison.fixedOrderDelayMs[selectedAfterOmission];
  }
  // When both checks fail, the first completed check determines reporting delay.
  const jointFailureSelectedDurations = [], jointFailureRecordedDurations = [];
  const jointFailureDeltas = [];
  const jointFailureV1Savings = [];
  const bothFailed = { cases: 0, selectedDelayMs: 0, recordedDelayMs: 0, regressedReceiptIds: [], regressionsVsV1Order: [] };
  let reorderedCases = 0;
  let selectedV1ModeledDelayMs = 0;
  const savings = [];
  const v1First = v1Selection === "archiveFirst" ? "archive" : "boot";
  const v1Savings = [];
  const measuredOrderCases = {faster: 0, slower: 0, tied: 0};
  const oppositeTimingPredictions = [];
  const regressionDeltas = [];
  let worstRegressionTerms = [0, 0];
  const regressions = {cases: 0, totalExtraMs: 0, worstExtraMs: 0, worstReceipt: null};
  const startedBeforeTrainingCompletion = [];
  for (const { id, evidence, verifiedAt } of holdout.receipts) {
    // Plan review precedes both probes. Bound the start of the whole audit
    // using its sequential timings and the exclusive completion boundary.
    if (verifiedAt) {
      const end = Date.parse(verifiedAt) - originMs;
      const reviewTerms = evidence.review?.version === 1 ? evidence.review.steps.map(step => -step.latencyMs) : [];
      if (atOrBeforeTraining(end, [1, -evidence.archive.elapsedMs, -evidence.boot.elapsedMs, ...reviewTerms]))
        startedBeforeTrainingCompletion.push(id);
    }
    const selectedV1 = v1ReportingDelayMs(evidence, first);
    selectedV1ModeledDelayMs += selectedV1;
    const [recordedFirst] = evidence.order;
    const paired = savingTerms(evidence, first, recordedFirst);
    savings.push(paired);
    const terms = savingTerms(evidence, first, v1First);
    v1Savings.push(terms);
    const savedMs = terms[0] + terms[1];
    if (savedMs > 0) measuredOrderCases.faster++;
    else if (savedMs < 0) measuredOrderCases.slower++;
    else measuredOrderCases.tied++;
    const extra = -(paired[0] + paired[1]);
    if (recordedFirst !== first) {
      reorderedCases++;
      const modeledExtra = selectedV1 - v1ReportingDelayMs(evidence, recordedFirst);
      if (Math.sign(extra) * Math.sign(modeledExtra) < 0) oppositeTimingPredictions.push(id);
      if (extra > 0) {
        regressions.cases++;
        regressionDeltas.push(-paired[0], -paired[1]);
        // Compare the original paired durations before rounding each penalty.
        if (sumPairedDeltas([...worstRegressionTerms, -paired[0], -paired[1]]) > 0) {
          worstRegressionTerms = paired;
          regressions.worstExtraMs = extra;
          regressions.worstReceipt = id;
        }
      }
    }
    if (evidence.archive.ok || evidence.boot.ok) continue;
    jointFailureV1Savings.push(...terms);
    if (savedMs < 0) bothFailed.regressionsVsV1Order.push({id, extraMs: -savedMs});
    jointFailureDeltas.push(-paired[0], -paired[1]);
    if (extra > 0) bothFailed.regressedReceiptIds.push(id);
    bothFailed.cases++;
    jointFailureSelectedDurations.push(evidence[first].elapsedMs);
    jointFailureRecordedDurations.push(evidence[recordedFirst].elapsedMs);
  }
  bothFailed.selectedDelayMs = sumPairedDeltas(jointFailureSelectedDurations);
  bothFailed.recordedDelayMs = sumPairedDeltas(jointFailureRecordedDurations);
  bothFailed.savedVsV1OrderMs = bothFailed.cases ? sumPairedDeltas(jointFailureV1Savings) : null;
  regressions.totalExtraMs = sumPairedDeltas(regressionDeltas);
  bothFailed.netExtraMs = sumPairedDeltas(jointFailureDeltas);
  const selectedDelayMs = comparison.fixedOrderDelayMs[selected];
  const jointOmission = worstJointRunOmission(holdout.receipts, v1Savings);
  const lossStreak = worstJointLossStreak(holdout.receipts, v1Savings);
  const v1TrainingComparator = {
    ...(lossStreak && {worstJointLossStreak: lossStreak}),
    ...(jointOmission && {worstJointRunOmission: jointOmission}),
    selected: v1Selection,
    measuredOrderCases,
    holdoutDelayMs: comparison.fixedOrderDelayMs[v1Selection],
    savedByMeasuredOrderMs: sumPairedDeltas(v1Savings.flat()),
    worstLeaveOneOut: leaveOneOutSavings(holdout.receipts, v1Savings)
  };
  function savingsFor(indices) {
    const total = terms => indices.length ? sumPairedDeltas(indices.flatMap(i => terms[i])) : null;
    return {cases: indices.length, savedVsRecordedMs: total(savings), savedVsV1OrderMs: total(v1Savings)};
  }
  const indices = Array.from(holdout.receipts.keys());
  // A joint failure sequence can span the split even if each side has
  // only one such receipt. Keep both orders frozen. Adjacency alone does
  // not establish a shared cause, so report this sensitivity separately.
  const jointFailure = ({evidence}) => !evidence.archive.ok && !evidence.boot.ok;
  let omittedCases = 0;
  if (jointFailure(trainingReceipts.at(-1))) {
    for (const row of holdout.receipts) {
      if (!jointFailure(row) || Number(row.id.slice(6)) !== trainingEndSlot + omittedCases + 1) break;
      omittedCases++;
    }
  }
  const afterTraining = indices.filter(i => Number(holdout.receipts[i].id.slice(6)) > finalCompletionSlot);
  const afterTrainingJointFailures = afterTraining.filter(i => jointFailure(holdout.receipts[i]));
  function withRecordedDelay(indices) {
    const durations = indices.flatMap(i => {
      const evidence = holdout.receipts[i].evidence;
      const [first, second] = evidence.order;
      return evidence[first].ok
        ? [evidence[first].elapsedMs, evidence[second].elapsedMs]
        : [evidence[first].elapsedMs];
    });
    return {...savingsFor(indices), recordedDelayMs: indices.length ? sumPairedDeltas(durations) : null};
  }
  let excludingProvenOverlap;
  if (startedBeforeTrainingCompletion.length) {
    const excluded = new Set(startedBeforeTrainingCompletion);
    excludingProvenOverlap = savingsFor(indices.filter(i => !excluded.has(holdout.receipts[i].id)));
  }
  const worstLeaveOneOut = leaveOneOutSavings(holdout.receipts, savings);
  // Signed uniform change to reporting delay per reordered case that makes the
  // pooled replay tie the recorded order. An unchanged case has no such penalty.
  const breakEvenDeltaMsPerReorderedCase = reorderedCases
    ? sumPairedDeltas(savings.flat()) / reorderedCases : null;
  const holdoutInputsSha256 = inputsSha256(holdout.receipts, true);
  const generations = holdout.receipts.map(row => holdout.generationById.get(row.id) ?? null);
  // Keep the timing digest comparable across exports with different ledger metadata.
  const ledger = generations.some(generation => generation !== null)
    ? {holdoutLedgerSha256: createHash("sha256").update(JSON.stringify([
        "holdout-ledger-v1", holdoutInputsSha256, generations
      ])).digest("hex")}
    : {};
  return {
    model: "fixed-order-holdout-v1", selected, trainingEnd, holdoutStart, bothFailed,
    ...(omittedCases && {excludingJointRunAtFreeze: {omittedCases, ...savingsFor(indices.slice(omittedCases))}}),
    slotsOpenedAfterTraining: afterTraining.map(i => holdout.receipts[i].id),
    afterTrainingJointFailureSavings: withRecordedDelay(afterTrainingJointFailures),
    afterTrainingSavings: withRecordedDelay(afterTraining),
    reorderedCases, breakEvenDeltaMsPerReorderedCase, regressions, worstLeaveOneOut, oppositeTimingPredictions,
    trainingInputsSha256,
    holdoutInputsSha256, ...ledger,
    trainingCases, trainingOrderEvidence, worstTrainingOmission, holdoutCases: comparison.cases,
    ...(worstTrainingJointRunOmission && {worstTrainingJointRunOmission}),
    ...(excludingProvenOverlap ? {startedBeforeTrainingCompletion, excludingProvenOverlap} : {}),
    ...(missingHoldoutSlotRanges.length ? {missingHoldoutSlotRanges} : {}),
    selectedDelayMs, selectedV1ModeledDelayMs, v1TrainingComparator,
    recordedDelayMs: comparison.observedDelayMs, v1ModeledDelayMs: comparison.v1ModeledDelayMs
  };
}
