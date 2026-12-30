// Sensitivity analysis only. Reordering assumes each check retains its recorded
// duration and outcome in either position. Only one order was actually observed.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { v1UnderestimatesCheck, v1UnderestimatesReportingDelay, compareDurations, boundDuration, trainingDifference, sameEmbeddedDurations, trainingCutoff, maximumFixedDurationSavingMs, sumPairedDeltas, recordSnapshotGenerations, validatePooledHistory, validateSnapshotForPooling, replayHistoryWithReceipts, v1Costs, v1ReportingDelayMs } from "./observed-cost.mjs";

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
    ...(score.immediateFollowupCoverage ? {immediateFollowupCoverage: score.immediateFollowupCoverage} : {}),
    ...(score.immediateFollowups ? {immediateFollowups: score.immediateFollowups} : {}),
    ...(score.recoveryFollowups ? {recoveryFollowups: score.recoveryFollowups} : {}),
    ...(score.fixedDurationAlternatingFailureOmissions ?
      {fixedDurationAlternatingFailureOmissions: score.fixedDurationAlternatingFailureOmissions} : {}),
    ...(score.fixedDurationFailureClusterOmissions ?
      {fixedDurationFailureClusterOmissions: score.fixedDurationFailureClusterOmissions} : {}),
    fixedDuration25PctExclusions: score.fixedDuration25PctExclusions,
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
      ? evidence.review.steps.map(step => boundDuration(step, "latencyMs")) : []);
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

function freezeTraining(training) {
  const {selected} = trainingDifference(training.receipts);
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

// A matching order contributes zero but still occupies its slot in the
// holdout. Keep the original rows so decimal evidence survives regrouping.
// Both comparators use the same frozen first check throughout a report.
function measuredSavings(rows, first) {
  const difference = trainingDifference(rows.filter(Boolean));
  const direction = first === "boot" ? 1 : -1;
  return {
    difference,
    sign: direction * difference.sign,
    compare: other => direction * difference.compare(other.difference),
    milliseconds: () => direction * difference.milliseconds() || 0
  };
}

// Omitting the largest saving minimizes what remains. On ties use the first receipt.
function leaveOneOutSavings(receipts, savings, first) {
  if (savings.length < 2) return null;
  let omitted = 0;
  let best = measuredSavings([savings[0]], first);
  for (let i = 1; i < savings.length; i++) {
    const current = measuredSavings([savings[i]], first);
    if (current.compare(best) > 0) {
      best = current;
      omitted = i;
    }
  }
  return {
    omittedReceipt: receipts[omitted].id,
    remainingSavedMs: measuredSavings(savings.filter((_, i) => i !== omitted), first).milliseconds()
  };
}

// A gap or a nonqualifying outcome ends the run. Adjacent failures need
// not share a cause. Compare original terms so rounded totals cannot hide a tie.
function* jointRuns(receipts, include = () => true) {
  function qualifies(index) {
    const {archive, boot} = receipts[index].evidence;
    return !archive.ok && !boot.ok && include(index);
  }
  let start = 0;
  while (start < receipts.length) {
    if (!qualifies(start)) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < receipts.length && qualifies(end) &&
        Number(receipts[end].id.slice(6)) - Number(receipts[end - 1].id.slice(6)) === 1) end++;
    if (end - start >= 2) yield {start, end};
    start = end;
  }
}

function largestJointRun(receipts, savings, first, lossesOnly) {
  let largest;
  const include = i => !lossesOnly || measuredSavings([savings[i]], first).sign < 0;
  for (const {start, end} of jointRuns(receipts, include)) {
    const margin = measuredSavings(savings.slice(start, end), first);
    const difference = largest ? margin.compare(largest.margin) : 0;
    if (!largest || (lossesOnly ? difference < 0 : difference > 0))
      largest = {start, end, margin};
  }
  return largest;
}

function worstJointLossStreak(receipts, savings, first) {
  const run = largestJointRun(receipts, savings, first, true);
  if (!run) return undefined;
  return {first: receipts[run.start].id, last: receipts[run.end - 1].id,
    cases: run.end - run.start, extraMs: -run.margin.milliseconds()};
}

// Sensitivity to omitting one maximal sequence of joint failures in adjacent slots.
function worstJointRunOmission(receipts, savings, first) {
  const worst = largestJointRun(receipts, savings, first, false);
  if (!worst || worst.end - worst.start === receipts.length) return undefined;
  const omittedCases = worst.end - worst.start;
  return {first: receipts[worst.start].id, last: receipts[worst.end - 1].id,
    omittedCases, remainingCases: receipts.length - omittedCases,
    remainingSavedMs: measuredSavings([...savings.slice(0, worst.start), ...savings.slice(worst.end)], first).milliseconds()};
}

// Dropping the largest contribution to the selected order gives its
// smallest remaining advantage. Resolve exact ties by earliest slot.
function trainingSensitivity(receipts, first) {
  const direction = first === "boot" ? 1 : -1;
  const trainingOrderEvidence = {archiveFaster: 0, bootFaster: 0, tied: 0};
  let single, run;
  function larger(previous, start, end, difference) {
    return !previous || direction * difference.compare(previous.difference) > 0
      ? {start, end, difference} : previous;
  }
  for (const [i, row] of receipts.entries()) {
    const difference = trainingDifference([row]);
    if (difference.sign < 0) trainingOrderEvidence.archiveFaster++;
    else if (difference.sign > 0) trainingOrderEvidence.bootFaster++;
    else trainingOrderEvidence.tied++;
    single = larger(single, i, i + 1, difference);
  }
  for (const {start, end} of jointRuns(receipts)) {
    if (end - start < receipts.length)
      run = larger(run, start, end, trainingDifference(receipts.slice(start, end)));
  }
  function omit({start, end}) {
    const remaining = trainingDifference([...receipts.slice(0, start), ...receipts.slice(end)]);
    return {remainingSavedMs: direction * remaining.milliseconds() || 0,
      selectedAfterOmission: remaining.selected};
  }
  return {
    trainingOrderEvidence,
    worstTrainingOmission: receipts.length < 2 ? null :
      {omittedReceipt: receipts[single.start].id, ...omit(single)},
    worstTrainingJointRunOmission: run && {
      first: receipts[run.start].id, last: receipts[run.end - 1].id,
      omittedCases: run.end - run.start, remainingCases: receipts.length - (run.end - run.start),
      ...omit(run)
    }
  };
}

function scoreHoldout(frozen, holdoutSnapshots, {receipts: trainingReceipts, generationById}) {
  const trainingEndSlot = Number(frozen.trainingEnd.slice(6));
  const cutoff = trainingCutoff(trainingReceipts);
  // A slot opening after every recorded completion proves temporal separation.
  // A missing completion has no upper bound; order alone cannot prove it.
  const finalCompletionSlot = trainingReceipts.every(row => row.verifiedAt)
    ? Math.max(...trainingReceipts.map(row => Math.floor(Date.parse(row.verifiedAt) / 21600000)))
    : Infinity;
  const { selected, trainingEnd, trainingCases, trainingInputsSha256 } = frozen;
  const first = selected === "archiveFirst" ? "archive" : "boot";
  const {trainingOrderEvidence, worstTrainingOmission, worstTrainingJointRunOmission} =
    trainingSensitivity(trainingReceipts, first);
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
      ? Date.parse(row.verifiedAt)
      : Number(row.id.slice(6)) * 21600000;
    for (const row of receipts) {
      const end = earliestCompletion(row);
      if (cutoff.completion(end))
        throw Error("Holdout completion must follow all recorded training completions");
      if (row.verifiedAt && cutoff.firstResult(end, row.evidence))
        throw Error("Holdout first diagnostic completed before the training cutoff");
    }
  }, trainingCases, trainingEndSlot, generationById);
  const holdoutStart = holdout.receipts[0].id;
  const missingHoldoutSlotRanges = holdout.score.missingSlotRanges ?? [];
  const comparison = summarize(holdout);
  // Use exact pooled holdout comparisons for both training choices. Rounded
  // totals can hide a miss. A zero recorded delay has no fractional saving.
  const excluded = comparison.fixedDuration25PctExclusions;
  const fixedDurationSaves25PctVsRecorded = excluded === null ? null : {
    selected: !excluded.includes(selected),
    v1TrainingOrder: !excluded.includes(v1Selection)
  };
  if (worstTrainingJointRunOmission) {
    const {selectedAfterOmission} = worstTrainingJointRunOmission;
    worstTrainingJointRunOmission.holdoutDelayMs = comparison.fixedOrderDelayMs[selectedAfterOmission];
  }
  // When both checks fail, the first completed check determines reporting delay.
  const jointFailureSelectedDurations = [], jointFailureRecordedDurations = [];
  const jointFailureRows = [];
  const jointFailureV1Savings = [];
  const bothFailed = { cases: 0, selectedDelayMs: 0, recordedDelayMs: 0, regressedReceiptIds: [], regressionsVsV1Order: [] };
  let reorderedCases = 0;
  let selectedV1ModeledDelayMs = 0;
  const savings = [];
  const v1First = v1Selection === "archiveFirst" ? "archive" : "boot";
  const v1Savings = [];
  const measuredOrderCases = {faster: 0, slower: 0, tied: 0};
  const oppositeTimingPredictions = [];
  const regressionRows = [];
  let worstRegression;
  const regressions = {cases: 0, totalExtraMs: 0, worstExtraMs: 0, worstReceipt: null};
  const startedBeforeTrainingCompletion = [];
  for (const row of holdout.receipts) {
    const {id, evidence, verifiedAt} = row;
    if (verifiedAt && cutoff.start(Date.parse(verifiedAt), evidence))
      startedBeforeTrainingCompletion.push(id);
    const selectedV1 = v1ReportingDelayMs(evidence, first);
    selectedV1ModeledDelayMs += selectedV1;
    const [recordedFirst] = evidence.order;
    const paired = recordedFirst === first ? null : row;
    const vsV1 = v1First === first ? null : row;
    savings.push(paired);
    v1Savings.push(vsV1);
    const margin = measuredSavings([row], first);
    const savedSign = vsV1 ? margin.sign : 0;
    if (savedSign > 0) measuredOrderCases.faster++;
    else if (savedSign < 0) measuredOrderCases.slower++;
    else measuredOrderCases.tied++;
    if (paired) {
      reorderedCases++;
      const modeledExtra = selectedV1 - v1ReportingDelayMs(evidence, recordedFirst);
      if (margin.sign * Math.sign(modeledExtra) > 0) oppositeTimingPredictions.push(id);
      if (margin.sign < 0) {
        regressions.cases++;
        regressionRows.push(row);
        if (!worstRegression || margin.compare(worstRegression) < 0) {
          worstRegression = margin;
          regressions.worstExtraMs = -margin.milliseconds();
          regressions.worstReceipt = id;
        }
      }
    }
    if (evidence.archive.ok || evidence.boot.ok) continue;
    jointFailureV1Savings.push(vsV1);
    if (savedSign < 0) bothFailed.regressionsVsV1Order.push({id, extraMs: -margin.milliseconds()});
    jointFailureRows.push(paired);
    if (paired && margin.sign < 0) bothFailed.regressedReceiptIds.push(id);
    bothFailed.cases++;
    jointFailureSelectedDurations.push(evidence[first].elapsedMs);
    jointFailureRecordedDurations.push(evidence[recordedFirst].elapsedMs);
  }
  bothFailed.selectedDelayMs = sumPairedDeltas(jointFailureSelectedDurations);
  bothFailed.recordedDelayMs = sumPairedDeltas(jointFailureRecordedDurations);
  bothFailed.savedVsV1OrderMs = bothFailed.cases ? measuredSavings(jointFailureV1Savings, first).milliseconds() : null;
  regressions.totalExtraMs = -measuredSavings(regressionRows, first).milliseconds() || 0;
  bothFailed.netExtraMs = -measuredSavings(jointFailureRows, first).milliseconds() || 0;
  const selectedDelayMs = comparison.fixedOrderDelayMs[selected];
  const jointOmission = worstJointRunOmission(holdout.receipts, v1Savings, first);
  const lossStreak = worstJointLossStreak(holdout.receipts, v1Savings, first);
  const v1TrainingComparator = {
    ...(lossStreak && {worstJointLossStreak: lossStreak}),
    ...(jointOmission && {worstJointRunOmission: jointOmission}),
    selected: v1Selection,
    measuredOrderCases,
    holdoutDelayMs: comparison.fixedOrderDelayMs[v1Selection],
    savedByMeasuredOrderMs: measuredSavings(v1Savings, first).milliseconds(),
    worstLeaveOneOut: leaveOneOutSavings(holdout.receipts, v1Savings, first)
  };
  function savingsFor(indices) {
    const total = rows => indices.length ? measuredSavings(indices.map(i => rows[i]), first).milliseconds() : null;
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
  const worstLeaveOneOut = leaveOneOutSavings(holdout.receipts, savings, first);
  // Signed uniform change to reporting delay per reordered case that makes the
  // pooled replay tie the recorded order. An unchanged case has no such penalty.
  const breakEvenDeltaMsPerReorderedCase = reorderedCases
    ? measuredSavings(savings, first).milliseconds() / reorderedCases : null;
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
    fixedDurationSaves25PctVsRecorded,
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
