// Offline only. Each observation covers one check from invocation to completion.
import {isDeepStrictEqual} from "node:util";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {orderHeadroomHistory} from "./order-headroom.mjs";
import {attachDuration, durationKey, sameEmbeddedDurations, indexTimingSources, timingArtifacts, timingDelivery, missingTimingRequests, parseReplaySource, parseWindowSlots, receiptWindowCoverage, recordSnapshotGenerations, replay, replayHistory, replayWindow, validateSnapshotForPooling} from "./observed-cost.mjs";

function digest(bytes) {
  // Node replaces unpaired surrogates with U+FFFD when hashing a string.
  if (typeof bytes === "string" && !bytes.isWellFormed())
    throw Error("Unpaired surrogate in replay source");
  return createHash("sha256").update(bytes).digest("hex");
}

function parseBoundSource(bytes, input, source, roundedBootRows, roundedReceiptIndices) {
  try {
    return parseReplaySource(bytes, roundedBootRows, roundedReceiptIndices);
  } catch (error) {
    if (error.durationAboveLimit) {
      error.durationAboveLimit = {...error.durationAboveLimit, input, ...source};
      throw error;
    }
    if (error.durationUnderflow) {
      error.durationUnderflow = {...error.durationUnderflow, input, ...source};
      throw error;
    }
    if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      error.invalidUtf8 = {input, ...source};
      throw error;
    }
    if (error.code === "ERR_REPLAY_DUPLICATE_MEMBER") {
      error.duplicateMember = {input, ...source};
      throw error;
    }
    if (!(error instanceof SyntaxError)) throw error;
    const invalid = new SyntaxError("Invalid JSON in replay input");
    invalid.invalidJson = {input, ...source};
    throw invalid;
  }
}

function timingSource(checkpointBytes, timingBytes) {
  return {checkpointSha256: digest(checkpointBytes), timingsSha256: digest(timingBytes)};
}

function validateRows(rows, input, minimum, source) {
  const count = Array.isArray(rows) ? rows.length : null;
  if (count !== null && count >= minimum && count <= 64) return;
  const error = Error("Invalid replay row collection");
  error.invalidRowCollection = {input, count, minimum, maximum: 64, ...source};
  throw error;
}

function readTimingPair(timingBytes, source) {
  const {checkpointSha256} = source;
  const roundedBootRows = new WeakSet();
  const roundedReceiptIndices = new WeakSet();
  const timings = parseBoundSource(timingBytes, "timings", source, roundedBootRows, roundedReceiptIndices);
  const expectedModel = "full-check-elapsed-ms-v1";
  if (timings?.model !== expectedModel) {
    const error = Error("Unsupported timing model");
    error.unsupportedTimingModel = {expectedModel, ...source};
    throw error;
  }
  const claim = timings.checkpointSha256;
  if (claim !== checkpointSha256) {
    const error = Error("Timing source or checkpoint digest mismatch");
    error.bindingMismatch = {...source, claimedCheckpointSha256:
      typeof claim === "string" && claim.length === 64 && !/[^a-f0-9]/.test(claim) ? claim : null};
    throw error;
  }
  validateRows(timings.rows, "timings", 0, source);
  return {rows: timings.rows, source, roundedBootRows, roundedReceiptIndices};
}

function parseCheckpoint(bytes, source) {
  const checkpoint = parseBoundSource(bytes, "checkpoint", source);
  validateRows(checkpoint?.receipts, "checkpoint", 1, source);

  const firstIndexById = new Map();
  for (const [receiptIndex, receipt] of checkpoint.receipts.entries()) {
    if (typeof receipt?.id !== "string") {
      const error = Error("Expected a checkpoint row with a receipt ID");
      error.invalidReceiptRow = {...source, receiptIndex};
      throw error;
    }
    if (firstIndexById.has(receipt.id)) {
      const error = Error("Timing source has duplicate audit receipt IDs");
      error.duplicateReceipt = {...source, firstReceiptIndex: firstIndexById.get(receipt.id), receiptIndex};
      throw error;
    }
    firstIndexById.set(receipt.id, receiptIndex);
  }
  return checkpoint;
}

function attachTimings(checkpoint, {rows, source, roundedBootRows, roundedReceiptIndices}, timingOrigins) {
  const byId = new Map();
  for (const [rowIndex, row] of rows.entries()) {
    if (typeof row?.id !== "string") {
      const error = Error("Expected a timing row with a receipt ID");
      error.invalidTimingRow = {...source, rowIndex};
      throw error;
    }
    if (byId.has(row.id)) {
      const error = Error("Duplicate timing pair");
      error.duplicateTiming = {...source, firstRowIndex: byId.get(row.id), rowIndex};
      throw error;
    }
    byId.set(row.id, rowIndex);
  }
  for (const [receiptIndex, receipt] of checkpoint.receipts.entries()) {
    const rowIndex = byId.get(receipt.id);
    if (rowIndex === undefined) continue; // Replay validates the receipt's embedded timings.
    const row = rows[rowIndex];
    byId.delete(receipt.id);
    // Older timing files bind by digest and ID alone. If a request was
    // copied into the response, its source must agree even on repeated joins.
    // Optional guest startup identifies the recorded boot. It cannot
    // replace a full check duration or supply evidence missing from the audit.
    const artifacts = timingArtifacts(receipt.evidence);
    const bindings = [
      ["checkpointSha256", source.checkpointSha256],
      ["receiptIndex", receiptIndex],
      // Attempts in the same slot share an ID. A supplied completion time
      // must identify the attempt that produced the committed receipt.
      ["verifiedAt", receipt.verifiedAt],
      // Timings from an attempt with a different outcome cannot describe
      // this receipt, even if only the other duration is being returned.
      ["archiveOk", receipt.evidence?.archive?.ok],
      ["bootOk", receipt.evidence?.boot?.ok],
      // A partial reply also identifies the entire audit attempt.
      // Supplying a version or digest requires a matching success.
      ["archiveSha256", artifacts.archiveSha256],
      ["debianVersion", artifacts.debianVersion],
      ["bootMs", receipt.evidence?.boot?.bootMs]
    ];
    for (const [field, expected] of bindings) {
      if (Object.hasOwn(row, field) && (row[field] !== expected ||
          (field === "receiptIndex" && roundedReceiptIndices.has(row)))) {
        const error = Error("Timing row disagrees with its checkpoint source");
        error.timingSourceMismatch = {...source, field, rowIndex, receiptIndex};
        throw error;
      }
    }
    // Older rows omit these bindings. A supplied identity must match in
    // full, even when a partial reply returns just one duration.
    if (Object.hasOwn(row, "delivery") && !isDeepStrictEqual(row.delivery, timingDelivery(receipt.evidence))) {
      const error = Error("Timing row disagrees with the recorded policy delivery");
      error.timingSourceMismatch = {...source, field: "delivery", rowIndex, receiptIndex};
      throw error;
    }
    // A duration measured under a different order cannot establish the
    // recorded failure delay. Older rows omit the order and use the receipt.
    if (Object.hasOwn(row, "order") && !isDeepStrictEqual(row.order, receipt.evidence?.order)) {
      const error = Error("Timing row disagrees with the recorded diagnostic order");
      error.timingSourceMismatch = {...source, field: "order", rowIndex, receiptIndex};
      throw error;
    }
    // Copied requests can be fulfilled in parts, but a response must never
    // attribute a measurement to a diagnostic outside its declared fields.
    const durationFields = ["archiveElapsedMs", "bootElapsedMs"];
    const supplied = durationFields.filter(field => Object.hasOwn(row, field));
    if (Object.hasOwn(row, "fields")) {
      const {fields} = row;
      if (!Array.isArray(fields) || fields.length < 1 || fields.length > durationFields.length ||
          new Set(fields).size !== fields.length || fields.some(field => !durationFields.includes(field)) ||
          supplied.some(field => !fields.includes(field))) {
        const error = Error("Timing row disagrees with its requested diagnostics");
        error.timingSourceMismatch = {...source, field: "fields", rowIndex, receiptIndex};
        throw error;
      }
    }
    if (!supplied.length) {
      const error = Error("Expected a full check duration in the timing row");
      error.invalidTimingRow = {...source, rowIndex};
      throw error;
    }
    for (const check of ["archive", "boot"]) {
      const result = receipt.evidence?.[check];
      if (typeof result?.ok !== "boolean") {
        const error = Error("Timing row requires a recorded diagnostic outcome");
        error.missingOutcome = {...source, rowIndex, diagnostic: check};
        throw error;
      }
      const field = check + "ElapsedMs";
      if (!Object.hasOwn(row, field)) continue;
      const duration = row[field];
      if (!Number.isFinite(duration) || duration < 0 || duration > 86400000) {
        const error = Error("Invalid full check duration");
        error.invalidDuration = {...source, rowIndex, diagnostic: check};
        throw error;
      }
      if (Object.hasOwn(result, "elapsedMs") &&
          (result.elapsedMs !== duration || durationKey(result, "elapsedMs") !== durationKey(row, field))) {
        const error = Error("Conflicting timing: supplied duration conflicts with recorded duration");
        error.timingConflict = {diagnostic: check, recordedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : null, suppliedMs: duration,
          ...source, rowIndex};
        if (result.elapsedMs === duration) error.timingConflict.precisionConflict = true;
        error.timingConflict.recordedSource = timingOrigins?.get(result) ??
          {checkpointSha256: source.checkpointSha256, receiptIndex};
        throw error;
      }
      // The workbench rounds its nested startup interval to the nearest millisecond.
      if (check === "boot" && Number.isSafeInteger(result.bootMs) &&
          (duration < result.bootMs - 0.5 || (duration === result.bootMs - 0.5 && roundedBootRows.has(row)))) {
        const error = Error("Full boot duration is inconsistent with recorded guest startup");
        error.bootTimingMismatch = {...source, receiptIndex, rowIndex, bootMs: result.bootMs, suppliedMs: duration};
        throw error;
      }
      if (timingOrigins && !Object.hasOwn(result, "elapsedMs"))
        timingOrigins.set(result, {...source, rowIndex});
      attachDuration(result, row, field);
    }
  }
  if (byId.size) {
    const error = Error("Timing pair for unknown receipt");
    error.unmatchedTimings = {...source, rowIndices: [...byId.values()]};
    throw error;
  }
  return {checkpoint, source};
}

function scoreWithSources(score, input, sources, byDigest, ...args) {
  try {
    return score(input, ...args);
  } catch (error) {
    if (error.coverage || error.timingInterval || error.incompleteWindow) error.sources = sources;
    if (error.missingTimingIds) {
      const timingSources = new Map();
      for (const [digest, checkpoint] of byDigest) indexTimingSources(timingSources, digest, checkpoint);
      error.missingTimingRequests = missingTimingRequests(error.missingTimingIds, timingSources);
      error.failureDelayTimingRequests = missingTimingRequests(error.missingFailureDelayTimingIds, timingSources);
      error.orderDifferenceTimingRequests = missingTimingRequests(error.missingOrderDifferenceTimingIds, timingSources);
      error.savingsTimingRequests = missingTimingRequests(error.missingSavingsTimingIds, timingSources);
      error.regressionTimingRequests = missingTimingRequests(error.missingRegressionTimingIds, timingSources);
      error.p95RecoveryRequests = missingTimingRequests(error.p95RecoveryTimingIds, timingSources);
    }
    throw error;
  }
}

export function joinTimingFile(checkpointBytes, timingBytes) {
  const pair = readTimingPair(timingBytes, timingSource(checkpointBytes, timingBytes));
  const joined = attachTimings(parseCheckpoint(checkpointBytes, pair.source), pair);
  const byDigest = new Map([[joined.source.checkpointSha256, joined.checkpoint]]);
  return {...joined, score: scoreWithSources(replay, joined.checkpoint, [joined.source], byDigest)};
}

export function replayTimingFile(checkpointBytes, timingBytes) {
  const {score, source} = joinTimingFile(checkpointBytes, timingBytes);
  return {...score, ...source};
}

function collectTimingHistory(pairs) {
  const checkpoints = new Map();
  const retained = new Map();
  const timingOrigins = new WeakMap();
  const sourcesByTimingDigest = new Map();
  const generationById = new Map();
  const claimByGeneration = new Map();
  for (const [bytes, timings] of pairs) {
    const source = timingSource(bytes, timings);
    const sha = source.checkpointSha256;
    // A repeated timing file paired with different checkpoint bytes must still fail binding.
    if (sourcesByTimingDigest.get(source.timingsSha256)?.checkpointSha256 === sha) continue;
    const pair = readTimingPair(timings, source);
    let checkpoint = checkpoints.get(sha);
    if (!checkpoint) {
      checkpoint = parseCheckpoint(bytes, pair.source);
      // Share timing evidence only between identical original receipt records.
      checkpoint.receipts = checkpoint.receipts.map((receipt, receiptIndex) => {
        const copy = retained.get(receipt.id);
        if (copy) {
          if (!isDeepStrictEqual(copy.original, receipt) || !sameEmbeddedDurations(receipt, copy.joined)) {
            const error = Error("Conflicting copies of receipt " + receipt.id);
            error.receiptConflict = {first: copy.source, conflicting: {checkpointSha256: sha, receiptIndex}};
            throw error;
          }
          return copy.joined;
        }
        if (retained.size >= 360) throw Error("Expected at most 360 unique receipts");
        retained.set(receipt.id, {original: structuredClone(receipt), joined: receipt, source: {checkpointSha256: sha, receiptIndex}});
        return receipt;
      });
    }
    const joined = attachTimings(checkpoint, pair, timingOrigins);
    // Each verified timing file binds exactly one checkpoint digest.
    try {
      validateSnapshotForPooling(joined.checkpoint);
      if (!checkpoints.has(sha) && checkpoint.generation !== undefined) {
        recordSnapshotGenerations(checkpoint, generationById);
        for (const {id} of checkpoint.receipts) {
          const generation = generationById.get(id);
          const first = claimByGeneration.get(generation);
          if (first && first.receiptId !== id) {
            const error = Error("Different audit receipts claim generation " + generation);
            error.generationCollision = {generation, first, conflicting: {receiptId: id, checkpointSha256: sha}};
            throw error;
          }
          if (!first) claimByGeneration.set(generation, {receiptId: id, checkpointSha256: sha});
        }
      }
    } catch (error) {
      if (error.generationConflict) {
        const conflict = error.generationConflict;
        for (const [digest, earlier] of checkpoints) {
          if (earlier.generation !== undefined && earlier.receipts.some(row => row.id === conflict.receiptId)) {
            conflict.previousCheckpointSha256 = digest;
            break;
          }
        }
        conflict.incomingCheckpointSha256 = sha;
      }
      if (error.timingInterval) error.sources = [...sourcesByTimingDigest.values(), source];
      throw error;
    }
    sourcesByTimingDigest.set(source.timingsSha256, source);
    checkpoints.set(sha, checkpoint);
  }
  const snapshots = [...checkpoints.values()];
  const sources = [...sourcesByTimingDigest.values()];
  return {checkpoints: snapshots, sources, byDigest: checkpoints};
}

export function joinTimingHistory(pairs) {
  const {checkpoints, sources, byDigest} = collectTimingHistory(pairs);
  return {checkpoints, score: scoreWithSources(replayHistory, checkpoints, sources, byDigest), sources};
}

export function replayTimingHistory(pairs) {
  const {score, sources} = joinTimingHistory(pairs);
  return {...score, sources};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const headroom = process.argv[2] === "--headroom";
  const scoreWindow = process.argv[2] === "--score-window";
  const slots = (scoreWindow || process.argv[2] === "--window") ? parseWindowSlots(process.argv[3], process.argv[4]) : null;
  const paths = process.argv.slice(slots ? 5 : headroom ? 3 : 2);
  if (!paths.length || paths.length % 2) throw Error("Expected pairs of CHECKPOINT.json TIMINGS.json");
  function* readPairs() {
    for (let i = 0; i < paths.length; i += 2) {
      let checkpoint, timings;
      try {
        checkpoint = readFileSync(paths[i]);
        timings = readFileSync(paths[i + 1]);
      } catch (error) {
        error.unavailableInput = {pairIndex: i / 2, code: error.code, input: "checkpoint"};
        if (checkpoint !== undefined) {
          error.unavailableInput.input = "timings";
          error.unavailableInput.checkpointSha256 = digest(checkpoint);
        }
        throw error;
      }
      yield [checkpoint, timings];
    }
  }
  try {
    const pairs = readPairs();
    let result;
    if (slots) {
      const {checkpoints, sources, byDigest} = collectTimingHistory(pairs);
      const evaluate = scoreWindow ? replayWindow : receiptWindowCoverage;
      result = {...scoreWithSources(evaluate, checkpoints, sources, byDigest, ...slots), sources};
    } else if (headroom) {
      const {checkpoints, sources, byDigest} = collectTimingHistory(pairs);
      result = {...scoreWithSources(orderHeadroomHistory, checkpoints, sources, byDigest), sources};
    } else {
      result = paths.length === 2 ? replayTimingFile(...pairs.next().value) : replayTimingHistory(pairs);
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    if (error.unavailableInput) {
      console.error(JSON.stringify({error: "replay-input-unavailable", ...error.unavailableInput}));
    } else if (error.durationAboveLimit) {
      console.error(JSON.stringify({error: "duration-above-limit", ...error.durationAboveLimit}));
    } else if (error.durationUnderflow) {
      console.error(JSON.stringify({error: "duration-underflow", ...error.durationUnderflow}));
    } else if (error.invalidUtf8) {
      console.error(JSON.stringify({error: "invalid-utf8", ...error.invalidUtf8}));
    } else if (error.duplicateMember) {
      console.error(JSON.stringify({error: "duplicate-json-member", ...error.duplicateMember}));
    } else if (error.invalidJson) {
      console.error(JSON.stringify({error: "invalid-json", ...error.invalidJson}));
    } else if (error.incompleteWindow) {
      console.error(JSON.stringify({error: "missing-audit-slots", ...error.incompleteWindow, sources: error.sources}));
    } else if (error.unsupportedTimingModel) {
      console.error(JSON.stringify({error: "unsupported-timing-model", ...error.unsupportedTimingModel}));
    } else if (error.bindingMismatch) {
      console.error(JSON.stringify({error: "checkpoint-digest-mismatch", ...error.bindingMismatch}));
    } else if (error.invalidRowCollection) {
      console.error(JSON.stringify({error: "invalid-row-collection", ...error.invalidRowCollection}));
    } else if (error.duplicateReceipt) {
      console.error(JSON.stringify({error: "duplicate-receipt-id", ...error.duplicateReceipt}));
    } else if (error.invalidReceiptRow) {
      console.error(JSON.stringify({error: "invalid-receipt-row", ...error.invalidReceiptRow}));
    } else if (error.invalidTimingRow) {
      console.error(JSON.stringify({error: "invalid-timing-row", ...error.invalidTimingRow}));
    } else if (error.timingSourceMismatch) {
      console.error(JSON.stringify({error: "timing-source-mismatch", ...error.timingSourceMismatch}));
    } else if (error.unmatchedTimings) {
      console.error(JSON.stringify({error: "unmatched-timings", ...error.unmatchedTimings}));
    } else if (error.duplicateTiming) {
      console.error(JSON.stringify({error: "duplicate-timing", ...error.duplicateTiming}));
    } else if (error.missingOutcome) {
      console.error(JSON.stringify({error: "invalid-diagnostic-outcome", ...error.missingOutcome}));
    } else if (error.bootTimingMismatch) {
      console.error(JSON.stringify({error: "inconsistent-boot-duration", ...error.bootTimingMismatch}));
    } else if (error.invalidDuration) {
      console.error(JSON.stringify({error: "invalid-full-duration", ...error.invalidDuration}));
    } else if (error.generationCollision) {
      console.error(JSON.stringify({error: "generation-collision", ...error.generationCollision}));
    } else if (error.generationConflict) {
      console.error(JSON.stringify({error: "conflicting-generation", ...error.generationConflict}));
    } else if (error.receiptConflict) {
      console.error(JSON.stringify({error: "conflicting-receipts", ...error.receiptConflict}));
    } else if (error.timingConflict) {
      console.error(JSON.stringify({error: "conflicting-timing", ...error.timingConflict}));
    } else if (error.timingInterval) {
      console.error(JSON.stringify({error: "invalid-timing-interval", ...error.timingInterval, sources: error.sources}));
    } else if (error.coverage) {
      console.error(JSON.stringify({error: "incomplete-timings", coverage: error.coverage, byFirstCheck: error.byFirstCheck,
        ledgerCoverage: error.ledgerCoverage,
        missingTimingRequests: error.missingTimingRequests,
        failureDelayTimingRequests: error.failureDelayTimingRequests,
        orderDifferenceTimingRequests: error.orderDifferenceTimingRequests,
        savingsTimingRequests: error.savingsTimingRequests,
        regressionTimingRequests: error.regressionTimingRequests,
        fixedDurationSwapPenalty: error.fixedDurationSwapPenalty,
        p95RecoveryRequests: error.p95RecoveryRequests,
        missingTimingIds: error.missingTimingIds, outcomes: error.outcomes, timedOutcomes: error.timedOutcomes, timingPriorityIds: error.timingPriorityIds,
        timingCoverageByOutcome: error.timingCoverageByOutcome,
        orderComparisonRecovery: error.orderComparisonRecovery,
        failureDelayComparisonRecovery: error.failureDelayComparisonRecovery,
        widestSavingsInterval: error.widestSavingsInterval,
        widestRegressionInterval: error.widestRegressionInterval,
        widestReportingDelayInterval: error.widestReportingDelayInterval,
        retainedReportingDelayP95: error.retainedReportingDelayP95,
        p95UpperRecovery: error.p95UpperRecovery,
        p95UpperRecoveryByBudget: error.p95UpperRecoveryByBudget,
        p95UpperRecoveryByTimingBudget: error.p95UpperRecoveryByTimingBudget,
        retainedReportingDelayLowerMs: error.retainedReportingDelayLowerMs,
        retainedReportingDelayUpperMs: error.retainedReportingDelayUpperMs,
        retainedFixedDurationSavingsLowerMs: error.retainedFixedDurationSavingsLowerMs,
        fixedDurationBootFirstMinusArchiveFirstMs: error.fixedDurationBootFirstMinusArchiveFirstMs,
        fixedDurationOrderLeaveOneOut: error.fixedDurationOrderLeaveOneOut,
        fixedDurationAlternatingFailureOmissions: error.fixedDurationAlternatingFailureOmissions,
        fixedDurationFailureClusterOmissions: error.fixedDurationFailureClusterOmissions,
        immediateFollowupCoverage: error.immediateFollowupCoverage,
        immediateFollowups: error.immediateFollowups,
        recoveryFollowups: error.recoveryFollowups,
        fixedOrderCrossover: error.fixedOrderCrossover,
        fixedOrderScreens: error.fixedOrderScreens,
        fixedOrderSumScreens: error.fixedOrderSumScreens,
        fixedDuration25PctExclusions: error.fixedDuration25PctExclusions,
        fixedOrder25PctRequirements: error.fixedOrder25PctRequirements,
        fixedOrder25PctOmissions: error.fixedOrder25PctOmissions,
        fixedOrder25PctOmissionBounds: error.fixedOrder25PctOmissionBounds,
        fixedOrder25PctSumRequirements: error.fixedOrder25PctSumRequirements,
        anyOrder25PctRequirement: error.anyOrder25PctRequirement,
        anyOrder25PctSumRequirement: error.anyOrder25PctSumRequirement,
        fixedOrderSavingsLowerMs: error.fixedOrderSavingsLowerMs,
        fixedOrderSavingsUpperMs: error.fixedOrderSavingsUpperMs,
        retainedFixedDurationSavingsUpperMs: error.retainedFixedDurationSavingsUpperMs,
        retainedFixedDurationGainLowerFraction: error.retainedFixedDurationGainLowerFraction,
        retainedFixedDurationGainUpperFraction: error.retainedFixedDurationGainUpperFraction,
        guestStartupTailCoverage: error.guestStartupTailCoverage,
        guestStartupChanges: error.guestStartupChanges,
        guestStartupP95LeavePairOut: error.guestStartupP95LeavePairOut,
        guestStartupWithoutFullBoot: error.guestStartupWithoutFullBoot,
        v1ReportingDelayUnderestimatedCases: error.v1ReportingDelayUnderestimatedCases,
        v1ArchiveUnderestimatedCases: error.v1ArchiveUnderestimatedCases,
        v1BootUnderestimatedCases: error.v1BootUnderestimatedCases,
        largestV1ReportingDelayErrorLower: error.largestV1ReportingDelayErrorLower,
        v1ReportingDelayMeanAbsoluteErrorLowerMs: error.v1ReportingDelayMeanAbsoluteErrorLowerMs,
        v1ReportingDelayAbsoluteErrorP95LowerMs: error.v1ReportingDelayAbsoluteErrorP95LowerMs,
        v1ErrorP95LowerLeaveOneOut: error.v1ErrorP95LowerLeaveOneOut,
        failureReportingDelayP95: error.failureReportingDelayP95,
        elapsedAfterFirstFailure: error.elapsedAfterFirstFailure,
        totalDiagnosticElapsed: error.totalDiagnosticElapsed,
        v1FailureDelayAbsoluteErrorP95: error.v1FailureDelayAbsoluteErrorP95,
        v1ArchiveMeanAbsoluteErrorLowerMs: error.v1ArchiveMeanAbsoluteErrorLowerMs,
        v1BootMeanAbsoluteErrorLowerMs: error.v1BootMeanAbsoluteErrorLowerMs,
        measuredDiagnosticCosts: error.measuredDiagnosticCosts,
        pairedArchiveMinusBoot: error.pairedArchiveMinusBoot,
        pairedGapMeanAbsoluteErrorMs: error.pairedGapMeanAbsoluteErrorMs,
        pairedDurationByFirstCheck: error.pairedDurationByFirstCheck,
        timedObservedDelayMs: error.timedObservedDelayMs,
        unpairedFirstFailureDelay: error.unpairedFirstFailureDelay,
        incompleteFixedDurationSavingsUpperMs: error.incompleteFixedDurationSavingsUpperMs, v1ModeledDelayMs: error.v1ModeledDelayMs, timedV1ModeledDelayMs: error.timedV1ModeledDelayMs,
        missingSlotRanges: error.missingSlotRanges, sources: error.sources}));
    } else {
      throw error;
    }
    process.exitCode = 1;
  }
}
