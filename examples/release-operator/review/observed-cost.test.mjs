import {orderHeadroomHistory, fixedOrderHoldout, rollingFixedOrderHoldout, freezeFixedOrder} from "./order-headroom.mjs";
import { ReceiptLog } from "@metaharness/harness";
import {replayTimingFile, replayTimingHistory} from "./replay-timing-file.mjs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {parseReplaySource, receiptWindowCoverage, replay, replayHistory, replayWindow} from "./observed-cost.mjs";

test("a declared audit window exposes absent leading and trailing slots", () => {
  const rows = [1, 3, 5, 8].map(slot => ({...receipt("boot", true, true), id: "audit-" + slot}));
  delete rows[1].evidence.archive.elapsedMs;
  const history = [rows.slice(0, 3), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  assert.deepEqual(receiptWindowCoverage(history, 2, 6), {
    missingTimingSlots: {archive: [3], boot: []},
    missingReportingDelayTimingSlots: {archive: [3], boot: []},
    missingOrderDifferenceTimingSlots: {archive: [], boot: []},
    failingCases: {recorded: 0, timed: 0},
    jointFailureCases: {recorded: 0, timed: 0},
    recordedJointFailureV1Reversals: null,
    swapBenefitSlots: {positiveAtRecordedDurations: [], secondFailureMissingTiming: [], unresolvedWithMissingTiming: []},
    beneficialSwapCountBounds: {lower: 0, upper: 3},
    committedBeneficialSwapCountBounds: {lower: 0, upper: 3},
    committedHarmfulSwapCountBounds: {lower: 0, upper: 3},
    slotsWithoutCommittedReceipt: [], missingCommittedSlots: [],
    missingCommittedCountBounds: {lower: 0, upper: 3},
    timingPairs: {both: 1, archiveOnly: 0, bootOnly: 1, neither: 0},
    timingCoverageByOutcome: {
      bothPassed: {archive: {recorded: 0, timed: 0}, boot: {recorded: 2, timed: 1}},
      archiveFailedOnly: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}},
      bootFailedOnly: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}},
      bothFailed: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}}
    },
    firstSlot: 2, lastSlot: 6, expected: 5, recorded: 2, missingSlots: [2, 4, 6],
    byFirstCheck: {archive: {recorded: 0, timed: 0}, boot: {recorded: 2, timed: 1}}
  });
  assert.throws(() => receiptWindowCoverage(history, 0, 360), /window/);
  assert.throws(() => replayHistory(history), /paired/);
});
test("a window without snapshots reports every slot missing and cannot be scored", () => {
  assert.deepEqual(receiptWindowCoverage([], 40, 42), {
    missingTimingSlots: {archive: [], boot: []},
    missingReportingDelayTimingSlots: {archive: [], boot: []},
    missingOrderDifferenceTimingSlots: {archive: [], boot: []},
    failingCases: {recorded: 0, timed: 0},
    jointFailureCases: {recorded: 0, timed: 0},
    recordedJointFailureV1Reversals: null,
    swapBenefitSlots: {positiveAtRecordedDurations: [], secondFailureMissingTiming: [], unresolvedWithMissingTiming: []},
    beneficialSwapCountBounds: {lower: 0, upper: 3},
    committedBeneficialSwapCountBounds: {lower: 0, upper: 3},
    committedHarmfulSwapCountBounds: {lower: 0, upper: 3},
    slotsWithoutCommittedReceipt: [], missingCommittedSlots: [],
    missingCommittedCountBounds: {lower: 0, upper: 3},
    timingCoverageByOutcome: {
      bothPassed: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}},
      archiveFailedOnly: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}},
      bootFailedOnly: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}},
      bothFailed: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}}
    },
    firstSlot: 40, lastSlot: 42, expected: 3, recorded: 0, missingSlots: [40, 41, 42],
    byFirstCheck: {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}},
    timingPairs: {both: 0, archiveOnly: 0, bootOnly: 0, neither: 0}
  });
  assert.throws(() => replayHistory([]), /at least one retained audit receipt/);
  assert.throws(() => receiptWindowCoverage([{schema: 1, receipts: []}], 40, 42), /receipt/i);
  assert.throws(() => receiptWindowCoverage("", 40, 42));
});
test("timing coverage follows the executed order across overlapping snapshots", () => {
  const rows = ["archive", "archive", "boot", "boot"].map((first, slot) =>
    ({...receipt(first, true, true), id: "audit-" + slot}));
  rows[1].evidence.archive.elapsedMs = 0;
  delete rows[2].evidence.boot.elapsedMs;
  rows[2].evidence.boot.bootMs = 1200;
  const snapshots = [rows.slice(0, 3), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const result = receiptWindowCoverage(snapshots, 1, 3);
  assert.deepEqual(result.byFirstCheck, {archive: {recorded: 1, timed: 1}, boot: {recorded: 2, timed: 1}});
  assert.equal(result.recorded, 3);
  assert.throws(() => replayHistory(snapshots), error => {
    assert.deepEqual(error.byFirstCheck, {archive: {recorded: 2, timed: 2}, boot: {recorded: 2, timed: 1}});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});
test("window distinguishes fixed duration swap benefits from second failures missing timings", () => {
  const rows = [
    receipt("archive", false, true), // moving the passing boot first delays reporting
    receipt("boot", false, true),   // moving the failing archive first saves boot time
    receipt("archive", false, false), // first failure was already faster
    receipt("boot", false, false),    // both failed and the second failure was faster
    receipt("archive", true, false)
  ].map((row, i) => ({...row, id: "audit-" + (i + 1)}));
  delete rows[4].evidence.boot.elapsedMs;
  const snapshots = [{schema: 1, receipts: rows}];
  assert.deepEqual(receiptWindowCoverage(snapshots, 1, 6).swapBenefitSlots, {
    positiveAtRecordedDurations: [2, 4], secondFailureMissingTiming: [5], unresolvedWithMissingTiming: []
  });
  assert.throws(() => replayHistory(snapshots), /paired/);
});

test("a rolling history can span the full 90 day trial", () => {
  const rows = Array.from({length: 361}, (_, i) => ({
    ...receipt("archive", false, true), id: "audit-" + i
  }));
  const snapshot = receipts => ({schema: 1, receipts});
  const history = [];
  for (let start = 0; start < 360; start += 60)
    history.push(snapshot(rows.slice(start, Math.min(start + 64, 360))));
  assert.throws(() => replay(snapshot(rows.slice(0, 65))), /64/);
  assert.deepEqual(replayHistory(history), {
    model: "observed-cost-replay-v1", cases: 360,
    immediateFollowupCoverage: [{previousFailure: "archive", exclusiveFailures: 360, comparable: 359,
      gapIds: [], planChangeIds: [], windowEndIds: ["audit-359"]}],
    immediateFollowups: [{
      previousFailure: "archive", followupIds: rows.slice(1, 360).map(row => row.id), pairedCases: 359,
      outcomes: {bothPassed: 0, archiveFailedOnly: 359, bootFailedOnly: 0, bothFailed: 0},
      v1BootFirstMinusArchiveFirstMs: 359 * 5, fixedDurationBootFirstMinusArchiveFirstMs: 359 * 45.75,
      disjoint: {maxWindows: 180, v1BootFirstMinusArchiveFirstMs: {lower: 900, upper: 900},
        fixedDurationBootFirstMinusArchiveFirstMs: {lower: 180 * 45.75, upper: 180 * 45.75}}
    }],
    fixedDuration25PctExclusions: ["archiveFirst", "bootFirst", "anyOrder"],
    fixedDurationSwapPenalty: {lowerMs: 16470, extraMs: 16470, v1ExtraMs: 1800},
    totalDiagnosticElapsed: {lowerMs: 21240, upperMs: 21240, observedMs: 21240, v1ModeledMs: 10440},
    reportingDelayP95: {rank: 342, observedMs: 13.25, v1ModeledMs: 24},
    elapsedAfterFirstFailure: {cases: 360, measuredCases: 360, lowerMs: 16470, upperMs: 16470,
      observedMs: 16470, v1ModeledMs: 1800},
    v1ReportingDelayAbsoluteErrorP95Ms: 10.75,
    failureReportingDelayP95: {cases: 360, rank: 342, lowerMs: 13.25, upperMs: 13.25, observedMs: 13.25, v1ModeledMs: 24},
    v1FailureDelayAbsoluteErrorP95: {cases: 360, rank: 342, lowerMs: 10.75, observedMs: 10.75},
    fixedDurationBootFirstMinusArchiveFirstMs: {lower: 360 * 45.75, upper: 360 * 45.75},
    fixedDurationOrderLeaveOneOut: {
      remainingCases: 359, minimumLowerMs: 359 * 45.75, maximumUpperMs: 359 * 45.75,
      lostStrictPreferenceByOmitting: []
    },
    measuredDiagnosticCosts: {
      archive: {cases: 360, observedMs: 4770, v1ModeledMs: 8640},
      boot: {cases: 360, observedMs: 16470, v1ModeledMs: 1800}
    },
    pairedArchiveMinusBoot: {cases: 360, observedMs: -11700, v1ModeledMs: 6840},
    pairedGapMeanAbsoluteErrorMs: 51.5,
    pairedDurationByFirstCheck: {
      archive: {archiveFaster: 360, bootFaster: 0, tied: 0},
      boot: {archiveFaster: 0, bootFaster: 0, tied: 0}
    },
    observedDelayMs: 360 * 13.25, v1ModeledDelayMs: 360 * 24
  });
  assert.throws(() => replayHistory([...history, snapshot(rows.slice(360))]), /360/);
  delete rows[359].evidence.boot.elapsedMs;
  assert.throws(() => replayHistory(history), e => e.coverage?.total === 360 && e.coverage.complete === 359);
});
test("overlapping snapshots count identical receipts once and reject conflicts", () => {
  const a = receipt("archive", true, false);
  const b = {...receipt("boot", false, true), id: "audit-10"};
  const c = {...receipt("archive", false, true), id: "audit-11"};
  const checkpoint = (...receipts) => ({schema: 1, receipts});
  const left = checkpoint(a, b), right = checkpoint(structuredClone(b), c);
  assert.deepEqual(replayHistory([right, left]), replay(checkpoint(a, b, c)));
  assert.throws(() => replayHistory([checkpoint(b, b)]), /sequence/);
  delete b.evidence.archive.elapsedMs;
  assert.throws(() => replayHistory([left, right]), /Conflicting/);
  delete right.receipts[0].evidence.archive.elapsedMs;
  assert.throws(() => replayHistory([left, right]), error => {
    assert.deepEqual(error.coverage, {total: 3, complete: 2, missingArchive: 1, missingBoot: 0});
    return true;
  });
});
test("a recorded overall verdict must agree with the individual diagnostics", () => {
  for (const archiveOK of [false, true]) {
    for (const bootOK of [false, true]) {
      const row = receipt("archive", archiveOK, bootOK);
      row.evidence.passed = archiveOK && bootOK;
      assert.equal(run(row).cases, 1);
      for (const invalid of [!row.evidence.passed, "true", null]) {
        row.evidence.passed = invalid;
        assert.throws(() => run(row), /verdict/);
      }
    }
  }
});
function receipt(first, archiveOK, bootOK) {
  return {id:"audit-1",mode:"audit",actualMoneyMovedCents:0,evidence:{
    order:first==="boot"?["boot","archive"]:["archive","boot"],
    archive:{ok:archiveOK,elapsedMs:13.25},boot:{ok:bootOK,elapsedMs:45.75}}};
}
const run = (...receipts) => replay({schema:1,receipts});
test("an unsupported receipt version cannot enter a v1 replay through a valid checkpoint", () => {
  const row = receipt("archive", false, true);
  const score = run(row);
  assert.deepEqual(run({...row, version: 1}), score);
  for (const version of [2, "1", null]) {
    const snapshot = {schema: 1, receipts: [{...row, version}]};
    assert.throws(() => replay(snapshot), /receipt version/);
    assert.throws(() => replayHistory([snapshot]), /receipt version/);
  }
});
test("timing replay rejects receipts that declare a different audit charter", () => {
  const row = receipt("archive", false, true);
  const purposeSha256 = "45d7822c8b37f08ee4bce080347bef2a58321980a28385f51d5616f8217d9cec";
  assert.deepEqual(run({...row, purposeSha256}), run(row));
  for (const digest of ["0".repeat(64), null]) {
    const snapshot = {schema: 1, receipts: [{...row, purposeSha256: digest}]};
    assert.throws(() => replay(snapshot), /charter/);
    assert.throws(() => replayHistory([snapshot]), /charter/);
  }
});
test("only canonical string receipt IDs contribute to replay", () => {
  const row = receipt("archive", true, true);
  for (const id of [["audit-1"], [["audit-1"]], null, 1, "audit-01", "audit-9007199254740992"]) {
    assert.throws(() => run({...row, id}), /sequence/);
  }
  assert.equal(run({...row, id: "audit-0"}, row).cases, 2);
});
test("complete replay distinguishes fixed orders, per audit choices and zero delay", () => {
  const a = receipt("archive", true, false);
  const b = {...receipt("archive", false, true), id: "audit-2"};
  for (const {evidence} of [a, b]) evidence.archive.elapsedMs = evidence.boot.elapsedMs = 3;
  // Both fixed orders cost 9 ms. Choosing per audit costs 6 ms.
  assert.deepEqual(run(a, b).fixedDuration25PctExclusions, ["archiveFirst", "bootFirst"]);
  // Recorded delay rises to 12 ms, so each fixed order saves exactly 25%.
  b.evidence.order.reverse();
  assert.deepEqual(run(a, b).fixedDuration25PctExclusions, []);
  for (const {evidence} of [a, b]) evidence.archive.elapsedMs = evidence.boot.elapsedMs = 0;
  assert.equal(run(a, b).fixedDuration25PctExclusions, null);
});

test("all eight recorded outcomes reproduce the v1 score alongside measured delay",()=>{
  for (const first of ["archive","boot"]) for (const a of [false,true]) for(const b of [false,true]) {
    const row=receipt(first,a,b);
    const observed = first==="archive" && !a ? 13.25 : first==="boot" && !b ? 45.75 : 59;
    const difference = (a ? 0 : 45.75) - (b ? 0 : 13.25);
    const model = first==="archive" && !a ? 24 : first==="boot" && !b ? 5 : 29;
    const extraMs = Math.max(0, first === "archive" ? difference : -difference);
    assert.deepEqual(run(row), {
      model: "observed-cost-replay-v1", cases: 1, observedDelayMs: observed, v1ModeledDelayMs: model,
      ...(a !== b && {immediateFollowupCoverage: [{previousFailure: a ? "boot" : "archive",
        exclusiveFailures: 1, comparable: 0, gapIds: [], planChangeIds: [], windowEndIds: ["audit-1"]}]}),
      fixedDuration25PctExclusions: first === "boot" && !a
        ? ["bootFirst"] : ["archiveFirst", "bootFirst", "anyOrder"],
      fixedDurationSwapPenalty: {
        lowerMs: extraMs, extraMs,
        v1ExtraMs: Math.max(0, (first === "archive" ? (!b ? 5 : 29) : (!a ? 24 : 29)) - model)
      },
      totalDiagnosticElapsed: {lowerMs: 59, upperMs: 59, observedMs: 59, v1ModeledMs: 29},
      elapsedAfterFirstFailure: row.evidence[first].ok ? null : {
        cases: 1, measuredCases: 1, lowerMs: 59 - observed, upperMs: 59 - observed,
        observedMs: 59 - observed, v1ModeledMs: 29 - model
      },
      measuredDiagnosticCosts: {
        archive: {cases: 1, observedMs: 13.25, v1ModeledMs: 24},
        boot: {cases: 1, observedMs: 45.75, v1ModeledMs: 5}
      },
      pairedArchiveMinusBoot: {cases: 1, observedMs: -32.5, v1ModeledMs: 19},
      pairedGapMeanAbsoluteErrorMs: 51.5,
      pairedDurationByFirstCheck: {
        archive: {archiveFaster: Number(first === "archive"), bootFaster: 0, tied: 0},
        boot: {archiveFaster: Number(first === "boot"), bootFaster: 0, tied: 0}
      },
      fixedDurationBootFirstMinusArchiveFirstMs: {lower: difference, upper: difference},
      fixedDurationOrderLeaveOneOut: null,
      v1ReportingDelayAbsoluteErrorP95Ms: Math.abs(observed - model),
      failureReportingDelayP95: a && b ? null : {
        cases: 1, rank: 1, lowerMs: observed, upperMs: observed, observedMs: observed, v1ModeledMs: model
      },
      v1FailureDelayAbsoluteErrorP95: a && b ? null : {
        cases: 1, rank: 1, lowerMs: Math.abs(observed - model), observedMs: Math.abs(observed - model)
      },
      reportingDelayP95: {rank: 1, observedMs: observed, v1ModeledMs: model}
    });
  }
});
test("work after a first failure is separate from the time to report it", () => {
  const row = receipt("archive", false, true);
  row.evidence.boot = {ok: true, bootMs: 2316};
  row.verifiedAt = new Date(21600000 + 3013).toISOString();
  assert.throws(() => run(row), error => {
    assert.deepEqual(error.fixedDurationSwapPenalty, {lowerMs: 2315.5, extraMs: null, v1ExtraMs: 5});
    assert.deepEqual(error.elapsedAfterFirstFailure, {
      cases: 1, measuredCases: 0, lowerMs: 2315.5, upperMs: 3000.75, observedMs: null, v1ModeledMs: 5
    });
    assert.equal(error.failureReportingDelayP95.observedMs, 13.25);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  row.evidence.boot.elapsedMs = 2400;
  delete row.evidence.archive.elapsedMs;
  assert.throws(() => run(row), error => {
    assert.equal(error.elapsedAfterFirstFailure.observedMs, 2400);
    assert.equal(error.failureReportingDelayP95.observedMs, null);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  row.evidence.archive.elapsedMs = 13.25;
  const report = run(row);
  assert.equal(report.observedDelayMs, 13.25);
  assert.equal(report.v1ModeledDelayMs, 24);
  assert.equal(report.elapsedAfterFirstFailure.observedMs,
    orderHeadroomHistory([{schema: 1, receipts: [row]}]).elapsedAfterFirstFailureMs);
});

test("second checks after failures share a single ledger deadline", () => {
  const rows = [1, 2, 3, 4].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  const start = 4 * 21600000 + 100;
  rows[0].verifiedAt = new Date(start).toISOString();
  rows[3].verifiedAt = new Date(start + 84).toISOString();
  // 85 ms available, including 59 ms for the last audit and two 10 ms first failures.
  for (const row of rows.slice(1, 3)) {
    row.evidence.archive = {ok: false, elapsedMs: 10};
    row.evidence.boot = {ok: row === rows[1]};
  }
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts: rows};
  const check = (measuredCases, lowerMs) => error => {
    assert.deepEqual(error.elapsedAfterFirstFailure,
      {cases: 2, measuredCases, lowerMs, upperMs: 6, observedMs: null, v1ModeledMs: 10});
    return true;
  };
  assert.throws(() => replayWindow([checkpoint, checkpoint], 2, 3), check(0, 0));
  rows[1].evidence.boot.elapsedMs = 3;
  assert.throws(() => replay(checkpoint), check(1, 3));
  rows[2].evidence.boot.elapsedMs = 2;
  assert.equal(replayWindow([checkpoint], 2, 3).elapsedAfterFirstFailure.observedMs, 5);
});

test("reporting and subsequent work cannot each spend the same audit interval", () => {
  const row = receipt("archive", false, true);
  row.verifiedAt = new Date(21600000 + 99).toISOString();
  delete row.evidence.archive.elapsedMs;
  row.evidence.boot = {ok: true, bootMs: 21};
  assert.throws(() => run(row), error => {
    assert.equal(error.retainedReportingDelayUpperMs, 79.5);
    assert.equal(error.elapsedAfterFirstFailure.upperMs, 100);
    assert.deepEqual(error.totalDiagnosticElapsed,
      {lowerMs: 20.5, upperMs: 100, observedMs: null, v1ModeledMs: 29});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  row.evidence.archive.elapsedMs = 60;
  row.evidence.boot.elapsedMs = 39;
  const report = run(row);
  assert.equal(report.observedDelayMs, 60);
  assert.equal(report.v1ModeledDelayMs, 24);
  assert.equal(report.totalDiagnosticElapsed.observedMs, 99);
  assert.equal(report.totalDiagnosticElapsed.observedMs,
    orderHeadroomHistory([{schema: 1, receipts: [row]}]).totalDiagnosticElapsedMs);
});

test("a window shares remaining diagnostic time across passes and first failures", () => {
  const receipts = [1, 2, 3, 4].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  const start = 4 * 21600000 + 100;
  receipts[0].verifiedAt = new Date(start).toISOString();
  receipts[3].verifiedAt = new Date(start + 84).toISOString();
  // The final pair reserves 59 of 85 ms. One missing check contributes
  // to reporting, the other runs after a first failure.
  receipts[1].evidence.archive = {ok: false, elapsedMs: 10};
  receipts[1].evidence.boot = {ok: true};
  receipts[2].evidence.archive = {ok: true};
  receipts[2].evidence.boot = {ok: true, elapsedMs: 10};
  const snapshot = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const score = () => replayWindow([snapshot, snapshot], 2, 3);
  assert.throws(score, error => {
    assert.equal(error.retainedReportingDelayUpperMs, 26);
    assert.equal(error.elapsedAfterFirstFailure.upperMs, 6);
    assert.deepEqual(error.totalDiagnosticElapsed,
      {lowerMs: 20, upperMs: 26, observedMs: null, v1ModeledMs: 58});
    return true;
  });
  receipts[1].evidence.boot.elapsedMs = 3;
  assert.throws(score, error => {
    assert.deepEqual(error.totalDiagnosticElapsed,
      {lowerMs: 23, upperMs: 26, observedMs: null, v1ModeledMs: 58});
    return true;
  });
  receipts[2].evidence.archive.elapsedMs = 2;
  assert.deepEqual(score().totalDiagnosticElapsed,
    {lowerMs: 25, upperMs: 25, observedMs: 25, v1ModeledMs: 58});
});

test("partial and duplicate datasets cannot produce a score",()=>{
  const valid=receipt("archive",false,true);
  const partial=structuredClone(valid);
  partial.id="audit-2";delete partial.evidence.boot.elapsedMs;
  partial.evidence.boot.bootMs=1598;
  assert.throws(()=>run(valid,partial),/paired/);
  assert.throws(()=>run(valid,valid),/sequence/);
  for (const value of [null,-1,Infinity,"2"]) {
    partial.evidence.boot.elapsedMs=value;
    assert.throws(()=>run(partial),/paired/);
  }
});
test("incomplete history reports timing coverage across all rows without publishing a partial score", () => {
  const rows = Array.from({length: 4}, (_, i) => ({
    ...receipt("boot", true, true), id: "audit-" + i
  }));
  delete rows[1].evidence.archive.elapsedMs;
  delete rows[2].evidence.boot.elapsedMs;
  delete rows[3].evidence.archive.elapsedMs;
  delete rows[3].evidence.boot.elapsedMs;
  assert.throws(() => run(...rows), error => {
    assert.deepEqual(error.coverage, {total: 4, complete: 1, missingArchive: 2, missingBoot: 2});
    return true;
  });
  rows[3].evidence.boot.elapsedMs = -1;
  assert.throws(() => run(...rows), error => error.coverage === undefined && /paired/.test(error.message));
});

test("incomplete timing coverage identifies which outcomes could benefit from reordering", () => {
  const rows = [];
  for (const first of ["archive", "boot"]) {
    for (const archiveOK of [false, true]) {
      for (const bootOK of [false, true]) {
        const row = receipt(first, archiveOK, bootOK);
        row.id = "audit-" + rows.length;
        delete row.evidence.archive.elapsedMs;
        rows.push(row);
      }
    }
  }
  const bootFirst = receipt("boot", false, true);
  bootFirst.id = "audit-8";
  rows.push(bootFirst);
  const snapshots = [rows.slice(0, 5), rows.slice(3)].map(receipts => ({schema: 1, receipts}));
  assert.throws(() => replayHistory(snapshots), error => {
    assert.deepEqual(error.outcomes, {
      bothPassed: 2, onlyFirstFailed: 2, onlySecondFailed: 3, bothFailed: 2
    });
    assert.equal(error.coverage.total, 9);
    assert.equal(error.coverage.complete, 1);
    // Archive first: 2 * 24 + 2 * 29. Boot first: 2 * 5 + 3 * 29.
    assert.equal(error.v1ModeledDelayMs, 203);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("gaps in retained slots are separate from missing check durations", () => {
  const row = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const snapshot = (...receipts) => ({schema: 1, receipts});
  const first = snapshot(row(10), row(13));
  const last = snapshot(row(12), row(13), row(Number.MAX_SAFE_INTEGER));
  const gaps = [{first: 11, last: 11}, {first: 14, last: Number.MAX_SAFE_INTEGER - 1}];
  const score = replayHistory([last, first]);
  assert.equal(score.cases, 4);
  assert.deepEqual(score.missingSlotRanges, gaps);
  delete first.receipts[0].evidence.boot.elapsedMs;
  assert.throws(() => replayHistory([first, last]), error => {
    assert.deepEqual(error.missingSlotRanges, gaps);
    assert.equal(error.coverage.total, 4);
    assert.equal(error.coverage.missingBoot, 1);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("identical timing totals can conceal opposite coverage of failed checks", () => {
  for (const timedFailure of [false, true]) {
    const healthy = receipt("archive", true, true);
    const failed = {...receipt("boot", false, false), id: "audit-2"};
    delete (timedFailure ? healthy : failed).evidence.archive.elapsedMs;
    healthy.id = "audit-1";
    const snapshot = {schema: 1, receipts: [healthy, failed]};
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.coverage.complete, 1);
      assert.equal(error.outcomes.bothFailed, 1);
      assert.deepEqual(error.timedOutcomes, {bothPassed: Number(!timedFailure),
        onlyFirstFailed: 0, onlySecondFailed: 0, bothFailed: Number(timedFailure)});
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("prioritize missing timing pairs where swapping could report a failure earlier", () => {
  for (const first of ["archive", "boot"]) {
    const rows = [[true,true], [false,true], [true,false], [false,false], [true,false], [false,false]]
      .map(([firstOK, secondOK], i) => {
        const r = receipt(first, true, true);
        r.id = "audit-" + i;
        const [a, b] = r.evidence.order;
        r.evidence[a].ok = firstOK;
        r.evidence[b].ok = secondOK;
        delete r.evidence[b].elapsedMs;
        return r;
      });
    rows[4].evidence[first].elapsedMs = 0;
    delete rows[5].evidence[first].elapsedMs;
    rows[5].evidence[rows[5].evidence.order[1]].elapsedMs = 86400000;
    assert.throws(() => run(...rows), error => {
      assert.deepEqual(error.timingPriorityIds, ["audit-2", "audit-3"]);
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("a relabeled audit cannot reuse timing evidence from another review run", () => {
  const original = receipt("archive", true, false);
  original.evidence.review = {steps: original.evidence.order.map(step => ({step, agent: "rGi", runId: original.id, verdict: "pass"}))};
  const copy = structuredClone(original);
  copy.id = "audit-2";
  const snapshot = receipts => ({schema: 1, receipts});
  assert.equal(run(original).cases, 1);
  assert.throws(() => run(original, copy), /review run/);
  copy.evidence.review.steps[0].runId = copy.id;
  assert.throws(() => replayHistory([snapshot([original]), snapshot([copy])]), /review run/);
});

test("only admitted diagnostic steps contribute reviewed timing evidence", () => {
  const row = receipt("boot", true, false);
  const steps = row.evidence.order.map(step => ({step, agent: "rGi", runId: row.id, verdict: "pass"}));
  steps.push({step: "admit-reorder", agent: "autogenous-wasm", runId: row.id, verdict: "pass"});
  row.evidence.review = {steps};
  assert.equal(run(row).observedDelayMs, row.evidence.boot.elapsedMs);
  for (const step of steps) {
    step.verdict = "deny";
    assert.throws(() => run(row), /review verdict/);
    delete step.verdict;
    assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /review verdict/);
    step.verdict = "pass";
  }
});

test("a reviewed boot-first plan requires the pinned reorder admission", () => {
  const row = receipt("boot", true, false);
  const diagnostics = row.evidence.order.map(step => ({step, agent: "rGi", runId: row.id, verdict: "pass"}));
  const admission = {step: "admit-reorder", agent: "autogenous-wasm", runId: row.id, verdict: "pass"};
  row.evidence.review = {steps: [...diagnostics, admission]};
  assert.equal(run(row).observedDelayMs, row.evidence.boot.elapsedMs);
  for (const tail of [[], [admission, admission], [{...admission, agent: "rGi"}],
      [{...admission, step: "boot"}], [{...admission, runId: "audit-2"}], [{...admission, verdict: "gated"}]]) {
    row.evidence.review.steps = [...diagnostics, ...tail];
    assert.throws(() => run(row), /review/);
  }
});

test("reviewed durations require an rGi decision for each diagnostic", () => {
  for (const first of ["archive", "boot"]) {
    const row = receipt(first, true, false);
    const steps = row.evidence.order.map(step => ({step, agent: "rGi", runId: row.id, verdict: "pass"}));
    if (first === "boot") steps.push({step: "admit-reorder", agent: "autogenous-wasm", runId: row.id, verdict: "pass"});
    row.evidence.review = {steps};
    assert.equal(run(row).cases, 1);
    for (const diagnostic of steps.slice(0, 2)) {
      diagnostic.agent = "autogenous-wasm";
      assert.throws(() => run(row), /diagnostic review agent/i);
      delete diagnostic.agent;
      assert.throws(() => run(row), /diagnostic review agent/i);
      diagnostic.agent = "rGi";
    }
  }
});

test("a recorded plan digest must bind the order used for timing replay", () => {
  const hashes = {
    archive: "f4cf451de17290f09f9fe0a8617ea0c958110ab775a196c2530cb8cc1c26023f",
    boot: "2649cf698659f8584c3d7e08d8bd6bafcc576958aef2adb8464d0ca44d96856d"
  };
  for (const first of ["boot", "archive"]) {
    const row = receipt(first, true, false);
    const steps = row.evidence.order.map(step => ({step, agent: "rGi", runId: row.id, verdict: "pass"}));
    if (first === "boot") steps.push({step: "admit-reorder", agent: "autogenous-wasm", runId: row.id, verdict: "pass"});
    row.evidence.review = {steps, planHash: hashes[first]};
    assert.equal(run(row).cases, 1);
    row.evidence.review.planHash = hashes[row.evidence.order[1]];
    assert.throws(() => run(row), /plan digest/);
  }
});

test("reviewed timing pairs reject a substituted recorded policy digest", () => {
  const row = receipt("archive", true, false);
  const steps = row.evidence.order.map(step => ({step, agent: "rGi", runId: row.id, verdict: "pass"}));
  row.evidence.review = {steps, policyDigest: "b00a48aafd1b1d70ed968085b57eaa171cb2294cd69925143a665d269b33a5a5"};
  assert.equal(run(row).cases, 1);
  row.evidence.review.policyDigest = "0".repeat(64);
  assert.throws(() => run(row), /policy digest/i);
});

test("window timing coverage identifies which full duration completes each partial pair", () => {
  const rows = [1, 2, 3, 4, 5].map(slot =>
    ({...receipt("archive", true, true), id: "audit-" + slot}));
  delete rows[0].evidence.boot.elapsedMs;
  delete rows[1].evidence.archive.elapsedMs;
  rows[1].evidence.boot.elapsedMs = 0;
  delete rows[2].evidence.archive.elapsedMs;
  delete rows[2].evidence.boot.elapsedMs;
  rows[2].evidence.boot.bootMs = 10;
  const snapshots = [rows.slice(0, 3), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const coverage = receiptWindowCoverage(snapshots, 1, 4);
  assert.deepEqual(coverage.timingPairs, {both: 1, archiveOnly: 1, bootOnly: 1, neither: 1});
});

test("CLI stops opening checkpoints at the first excess unique receipt", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-limit-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const paths = [];
  for (let start = 0; start < 361; start += 64) {
    const receipts = Array.from({length: Math.min(64, 361 - start)}, (_, i) =>
      ({...receipt("archive", true, true), id: "audit-" + (start + i)}));
    const path = join(dir, String(start));
    writeFileSync(path, JSON.stringify({schema: 1, receipts}));
    paths.push(path);
  }
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, ...paths, join(dir, "absent")], {encoding: "utf8"});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /at most 360 unique receipts/);
});

test("an explicit diagnostic failure category must match the check and its outcome", () => {
  const errors = {archive: "Archive verification failed", boot: "Guest boot verification failed"};
  for (const check of ["archive", "boot"]) {
    const row = receipt("archive", true, true);
    row.evidence[check].error = errors[check];
    assert.throws(() => run(row), /failure category/);
    row.evidence[check].ok = false;
    assert.equal(run(row).cases, 1);
    row.evidence[check].error = errors[check === "archive" ? "boot" : "archive"];
    assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /failure category/);
  }
});

test("full boot time must contain the rounded guest startup interval", () => {
  const row = receipt("boot", true, true);
  row.evidence.boot.bootMs = 2341;
  row.evidence.boot.elapsedMs = 250;
  assert.throws(() => run(row), /guest startup/);
  row.evidence.boot.elapsedMs = 2340.49;
  assert.throws(() => run(row), /guest startup/);
  row.evidence.boot.elapsedMs = 2340.5;
  assert.equal(run(row).cases, 1);
  delete row.evidence.boot.elapsedMs;
  assert.throws(() => run(row), e => e.coverage?.missingBoot === 1);
});

test("historical replay accepts either pause state and rejects malformed declarations", () => {
  const row = receipt("archive", true, true);
  const snapshot = {schema: 1, receipts: [row]};
  for (const paused of [true, false])
    assert.deepEqual(replay({...snapshot, paused}), replay(snapshot));
  for (const paused of ["false", 0, null]) {
    const malformed = {...snapshot, paused};
    assert.throws(() => replay(malformed), /pause flag/);
    assert.throws(() => replayHistory([snapshot, malformed]), /pause flag/);
  }
});

test("declared checkpoint metadata detects lost receipts before scoring or pooling", () => {
  const row = receipt("archive", true, true);
  const checkpoint = {schema: 1, generation: 1, lastSlot: 1, receipts: [row]};
  assert.deepEqual(replay(checkpoint), {...run(row), ledgerCoverage: {
    throughGeneration: 1, throughId: "audit-1", includedReceipts: 1, missingReceipts: 0, pairedReceipts: 1
  }});
  for (const patch of [{generation: 2}, {lastSlot: 2}, {generation: "1"}, {lastSlot: "1"}]) {
    const incomplete = {...checkpoint, ...patch};
    assert.throws(() => replay(incomplete), /checkpoint history/);
    assert.throws(() => replayHistory([checkpoint, incomplete]), /checkpoint history/);
  }
  const retained = Array.from({length: 64}, (_, i) => ({...row, id: "audit-" + (i + 7)}));
  assert.equal(replay({...checkpoint, generation: 68, lastSlot: 70, receipts: retained}).cases, 64);
});

test("successful archive timings belong to the pinned fixture when identity is supplied", () => {
  const row = receipt("archive", true, true);
  const original = run(row);
  Object.assign(row.evidence.archive, {
    sha256: "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382",
    bytes: 4459466,
    runtime: "rust-wasmi-wasip1"
  });
  assert.deepEqual(run(row), original);
  for (const patch of [{sha256: "0".repeat(64)}, {bytes: 4459465}, {runtime: "other"}]) {
    const changed = structuredClone(row);
    Object.assign(changed.evidence.archive, patch);
    assert.throws(() => run(changed), /archive fixture/);
    delete changed.evidence.boot.elapsedMs;
    assert.throws(() => replayHistory([{schema: 1, receipts: [changed]}]), /archive fixture/);
  }
});

test("successful boot timings with a declared guest version require Debian 13", () => {
  const row = receipt("boot", true, true);
  const expected = run(row);
  for (const version of ["13", "13.7", "13.7.1"]) {
    row.evidence.boot.debianVersion = version;
    assert.deepEqual(run(row), expected);
  }
  for (const version of ["12.9", "130", "13.x", 13, null]) {
    row.evidence.boot.debianVersion = version;
    assert.throws(() => run(row), /Debian version/);
    assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /Debian version/);
  }
});

test("missing full boot timing distinguishes recoverable coverage from impossible startup data", () => {
  const row = receipt("archive", true, true);
  delete row.evidence.boot.elapsedMs;
  for (const invalid of [-1, null, "2341", 1.5, 86400001]) {
    row.evidence.boot.bootMs = invalid;
    assert.throws(() => run(row), /guest startup/);
    assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /guest startup/);
  }
  row.evidence.boot.bootMs = 2341;
  assert.throws(() => run(row), error => error.coverage?.missingBoot === 1);
});

test("paired timing coverage identifies which v1 costs the timed receipts represent", () => {
  for (const timedFirst of ["archive", "boot"]) {
    const rows = ["archive", "boot"].map((first, i) => {
      const row = {...receipt(first, false, false), id: "audit-" + i};
      if (first !== timedFirst) delete row.evidence.archive.elapsedMs;
      return row;
    });
    const snapshot = {schema: 1, receipts: rows};
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.coverage.complete, 1);
      assert.equal(error.timedOutcomes.bothFailed, 1);
      assert.equal(error.v1ModeledDelayMs, 29);
      assert.equal(error.timedV1ModeledDelayMs, timedFirst === "archive" ? 24 : 5);
      assert.equal(error.timedObservedDelayMs, timedFirst === "archive" ? 13.25 : 45.75);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("a first failure with a measured duration can be compared to v1 in the recorded order", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const rows = Array.from({length: 5}, (_, i) => ({
      ...receipt(first, false, false), id: "audit-" + i
    }));
    // Fully paired, zero first failure, positive first failure, untimed first failure,
    // then a passing first check followed by an untimed second check.
    for (const i of [1, 2, 4]) delete rows[i].evidence[second].elapsedMs;
    delete rows[3].evidence[first].elapsedMs;
    rows[1].evidence[first].elapsedMs = 0;
    rows[4].evidence[first].ok = true;
    const firstMs = rows[0].evidence[first].elapsedMs;
    const modelMs = first === "archive" ? 24 : 5;
    const check = (subset, cases, observedMs, v1ModeledMs) => {
      assert.throws(() => run(...subset), error => {
        assert.deepEqual(error.unpairedFirstFailureDelay, {cases, observedMs, v1ModeledMs});
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    };
    check(rows, 2, firstMs, 2 * modelMs);
    check([rows[1]], 1, 0, modelMs);
    check(rows.slice(3), 0, null, null);
  }
});

test("missing failed boot durations can be zero even for short archive checks", () => {
  const rows = [0, 9.5, 9.75, 1].map((archiveMs, i) => {
    const row = receipt("archive", i === 3, false);
    row.id = "audit-" + i;
    row.evidence.archive.elapsedMs = archiveMs;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  assert.throws(() => run(...rows), error => {
    assert.deepEqual(error.timingPriorityIds, ["audit-1", "audit-2", "audit-3"]);
    assert.equal(error.coverage.missingBoot, 4);
    assert.equal(error.incompleteFixedDurationSavingsUpperMs, 20.25);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

function fixtureReview(row, bootCapability, bootAllowed = true, costUsd = 0, model = "deterministic", latencies = {}) {
  const log = new ReceiptLog();
  for (const step of row.evidence.order) {
    const input = {capability: step === "boot" ? bootCapability : "release.archive",
      allowedCapabilities: ["release.archive", "release.boot"], spentMicros: 0, reservedMicros: 0,
      requestedMicros: 0, budgetMicros: 0, confidence: 1, minConfidence: 1, stopped: false};
    const allowed = step !== "boot" || bootAllowed;
    log.append({runId: row.id, step, agent: "rGi", model, costUsd,
      latencyMs: latencies[step] ?? 1, input, output: {allowed, reason: allowed ? "allowed" : "capability_denied"}, verdict: "pass"});
  }
  return {version: 1, policyDigest: "b00a48aafd1b1d70ed968085b57eaa171cb2294cd69925143a665d269b33a5a5",
    planHash: createHash("sha256").update(JSON.stringify(row.evidence.order)).digest("hex"),
    steps: log.entries()};
}

test("replay checks the recorded review chain before using paired timings", () => {
  const row = receipt("archive", true, true);
  const review = (...args) => fixtureReview(row, ...args);
  row.evidence.review = review("release.archive");
  assert.throws(() => run(row), /diagnostic review input/);
  row.evidence.review = review("release.boot", false);
  assert.throws(() => run(row), /diagnostic review output/);
  row.evidence.review = review("release.boot", true, 0, "other-model");
  assert.throws(() => run(row), /review model/);
  assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /review model/);
  row.evidence.review = review("release.boot", true, 0.01);
  assert.throws(() => run(row), /review cost/);
  assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /review cost/);
  row.evidence.review = review("release.boot");
  assert.equal(run(row).cases, 1);
  for (const [field, error] of [["policyDigest", /policy digest/], ["planHash", /plan digest/]]) {
    const complete = row.evidence.review;
    row.evidence.review = {...complete};
    delete row.evidence.review[field];
    assert.throws(() => run(row), error);
    row.evidence.review = complete;
  }
  // Two sequential 1 ms reviews finish before either diagnostic starts.
  row.verifiedAt = new Date(21600000 + 59).toISOString();
  assert.throws(() => run(row), error => error.timingInterval?.availableUpperMs === 58);
  row.verifiedAt = new Date(21600000 + 61).toISOString();
  assert.equal(run(row).observedDelayMs, 59);
  const steps = row.evidence.review.steps;
  steps[1].inputHash = "0".repeat(64);
  assert.throws(() => run(row), /chain broken/);
  for (const step of steps) {
    delete step.prevHash;
    delete step.thisHash;
  }
  assert.throws(() => run(row), /chain broken/);
});

test("only unversioned reviews can use the legacy step format", () => {
  const row = receipt("archive", true, true);
  const steps = row.evidence.order.map(step => ({step, agent: "rGi", runId: row.id, verdict: "pass"}));
  row.evidence.review = {steps};
  assert.equal(run(row).cases, 1);
  for (const version of [2, "1", null]) {
    row.evidence.review.version = version;
    assert.throws(() => run(row), /Unsupported diagnostic review version/);
  }
});

test("mixed timing coverage bounds savings across every retained receipt", () => {
  const timed = receipt("boot", false, false); // Swapping saves 45.75 - 13.25.
  const missing = receipt("archive", false, false);
  missing.id = "audit-2";
  missing.evidence.archive.elapsedMs = 1.5;
  delete missing.evidence.boot.elapsedMs;
  const snapshot = {schema: 1, receipts: [timed, missing]};
  assert.throws(() => replayHistory([snapshot, snapshot]), error => {
    assert.equal(error.incompleteFixedDurationSavingsUpperMs, 1.5);
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 34);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("a timed audit from a different provider cannot enter the scheduling replay", () => {
  const row = receipt("boot", true, false);
  assert.deepEqual(run({...row, provider: "internal"}), run(row));
  for (const provider of ["external", null]) {
    const snapshot = {schema: 1, receipts: [{...row, provider}]};
    assert.throws(() => replay(snapshot), /audit provider/);
    assert.throws(() => replayHistory([snapshot]), /audit provider/);
  }
});

test("incomplete replay bounds reporting delay using only checks reached before reporting", () => {
  for (const first of ["archive", "boot"]) for (const firstOK of [true, false]) {
    const row = receipt(first, true, true);
    row.evidence[first].ok = firstOK;
    if (row.evidence.boot.ok) row.evidence.boot.bootMs = 10;
    delete row.evidence.boot.elapsedMs;
    const timed = {...receipt("boot", false, false), id: "audit-2"};
    const checkpoint = {schema: 1, receipts: [row, timed]};
    const firstLower = first === "archive" ? 13.25 : (firstOK ? 9.5 : 0);
    const secondLower = first === "archive" ? 9.5 : 13.25;
    assert.throws(() => replayHistory([checkpoint, checkpoint]), error => {
      assert.equal(error.retainedReportingDelayLowerMs, 45.75 + firstLower + (firstOK ? secondLower : 0));
      // A missing second duration adds no uncertainty after a recorded first failure.
      const archiveUpper = 13.25, bootUpper = 86400000;
      const expectedUpper = firstOK ? archiveUpper + bootUpper : (first === "archive" ? archiveUpper : bootUpper);
      assert.equal(error.retainedReportingDelayUpperMs, 45.75 + expectedUpper);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("partial timing bounds enclose both endpoint completions for every outcome and order", () => {
  for (const first of ["archive", "boot"]) for (const missing of ["archive", "boot"]) {
    for (const archiveOK of [true, false]) for (const bootOK of [true, false]) {
      const row = receipt(first, archiveOK, bootOK);
      if (bootOK) row.evidence.boot.bootMs = 10;
      delete row.evidence[missing].elapsedMs;
      const second = row.evidence.order[1];
      const savings = [missing === "boot" && bootOK ? 9.5 : 0, 86400000].map(duration => {
        const e = structuredClone(row.evidence);
        e[missing].elapsedMs = duration;
        const delay = (a, b) => e[a].elapsedMs + (e[a].ok ? e[b].elapsedMs : 0);
        return Math.max(0, delay(first, second) - delay(second, first));
      });
      assert.throws(() => run(row), error => {
        assert.equal(error.retainedFixedDurationSavingsLowerMs, Math.min(...savings));
        assert.equal(error.retainedFixedDurationSavingsUpperMs, Math.max(...savings));
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    }
  }
});

test("recovering the widest timing interval removes the most savings uncertainty", () => {
  const fixed = receipt("archive", true, false);
  fixed.evidence.archive.elapsedMs = 100;
  delete fixed.evidence.boot.elapsedMs; // The saving is exactly 100 ms.
  const uncertain = receipt("archive", false, false);
  uncertain.id = "audit-2";
  uncertain.evidence.archive.elapsedMs = 7.5;
  delete uncertain.evidence.boot.elapsedMs; // The saving is between 0 and 7.5 ms.
  const tied = {...structuredClone(uncertain), id: "audit-3"};
  const snapshot = {schema: 1, receipts: [fixed, uncertain, tied]};
  assert.throws(() => replayHistory([snapshot, snapshot]), error => {
    assert.deepEqual(error.widestSavingsInterval, {id: "audit-2", widthMs: 7.5});
    return true;
  });
  assert.throws(() => run(fixed), error => error.widestSavingsInterval === null);
});

test("delivered audits cannot enter timing replay after their review is removed or downgraded", () => {
  for (const status of ["baseline", "canary", "active"]) {
    const row = receipt("archive", true, true);
    row.evidence.delivery = {status, digest: "a".repeat(64)};
    const snapshot = {schema: 1, receipts: [row]};
    for (const review of [undefined, {steps: row.evidence.order.map(step =>
      ({step, agent: "rGi", runId: row.id, verdict: "pass"}))}]) {
      if (review) row.evidence.review = review;
      assert.throws(() => replay(snapshot), /delivery requires version 1 review/);
      assert.throws(() => replayHistory([snapshot]), /delivery requires version 1 review/);
    }
  }
});

test("partial archive identity cannot qualify timing evidence for the pinned fixture", () => {
  const identity = {
    sha256: "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382",
    bytes: 4459466, runtime: "rust-wasmi-wasip1"
  };
  for (const missing of Object.keys(identity)) {
    const row = receipt("archive", true, true);
    Object.assign(row.evidence.archive, identity);
    delete row.evidence.archive[missing];
    assert.throws(() => run(row), /archive fixture/);
    assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /archive fixture/);
  }
});

test("a recorded completion cannot supply timing evidence before its audit slot opens", () => {
  const row = receipt("archive", true, true);
  const checkpoint = {schema: 1, receipts: [row]};
  const start = Number(row.id.slice(6)) * 21600000;
  const expected = replay(checkpoint);
  for (const time of [start + 59, start + 21600000]) {
    row.verifiedAt = new Date(time).toISOString();
    assert.deepEqual(replay(checkpoint), expected);
  }
  for (const verifiedAt of [new Date(start - 1).toISOString(), "invalid", null]) {
    row.verifiedAt = verifiedAt;
    assert.throws(() => replay(checkpoint), /completion time/);
    assert.throws(() => replayHistory([checkpoint]), /completion time/);
  }
});

test("a successful v1 internal archive probe must identify the measured archive", () => {
  const row = {...receipt("archive", true, true), version: 1, provider: "internal"};
  row.evidence.passed = true;
  row.evidence.boot.debianVersion = "13.7";
  row.evidence.boot.bootMs = 10;
  const snapshot = {schema: 1, receipts: [row]};
  assert.throws(() => replay(snapshot), /archive fixture/);
  assert.throws(() => replayHistory([snapshot, snapshot]), /archive fixture/);
  Object.assign(row.evidence.archive, {
    bytes: 4459466, runtime: "rust-wasmi-wasip1",
    sha256: "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382"
  });
  assert.equal(replayHistory([snapshot, snapshot]).cases, 1);
});

test("a successful internal v1 boot must identify the measured Debian release", () => {
  const row = {...receipt("boot", false, true), version: 1, provider: "internal"};
  row.evidence.passed = false;
  row.evidence.archive.error = "Archive verification failed";
  const snapshot = {schema: 1, receipts: [row]};
  assert.throws(() => replay(snapshot), /Debian version/);
  assert.throws(() => replayHistory([snapshot, snapshot]), /Debian version/);
  row.evidence.boot.debianVersion = "13.7";
  // A supplied full duration cannot replace the successful probe's startup evidence.
  assert.throws(() => replay(snapshot), /guest startup/);
  assert.throws(() => replayHistory([snapshot, snapshot]), /guest startup/);
  row.evidence.boot.bootMs = 10;
  assert.equal(replayHistory([snapshot, snapshot]).cases, 1);
  delete row.evidence.boot.bootMs;
  delete row.evidence.boot.debianVersion;
  row.evidence.boot.ok = false;
  row.evidence.boot.error = "Guest boot verification failed";
  assert.equal(replay(snapshot).cases, 1);
});

test("failed internal v1 probes require their recorded failure category", () => {
  const row = {...receipt("archive", false, false), version: 1, provider: "internal"};
  row.evidence.passed = false;
  const snapshot = {schema: 1, receipts: [row]};
  const errors = {archive: "Archive verification failed", boot: "Guest boot verification failed"};
  for (const check of Object.keys(errors)) row.evidence[check].error = errors[check];
  for (const check of Object.keys(errors)) {
    delete row.evidence[check].error;
    assert.throws(() => replay(snapshot), /failure category/);
    assert.throws(() => replayHistory([snapshot, snapshot]), /failure category/);
    row.evidence[check].error = errors[check];
  }
  assert.equal(replayHistory([snapshot, snapshot]).cases, 1);
});

test("incomplete pairs bound relative savings without publishing a timing score", () => {
  const row = receipt("archive", true, true);
  delete row.evidence.boot.elapsedMs;
  function checkBound(expected) {
    assert.throws(() => run(row), error => {
      assert.equal(error.retainedFixedDurationGainUpperFraction, expected);
      assert.equal(error.timedObservedDelayMs, null);
      return true;
    });
  }
  checkBound(0);
  row.evidence.boot.ok = false;
  checkBound(1); // No positive lower bound on a failed boot without a duration.
  delete row.evidence.archive.elapsedMs;
  row.evidence.boot.elapsedMs = 39.5;
  checkBound(86400000 / (86400000 + 39.5));
  row.evidence.boot.elapsedMs = 86400000;
  checkBound(0.5);
  delete row.evidence.boot.elapsedMs;
  checkBound(null);
});

test("sequential check durations must fit between slot opening and receipt completion", () => {
  const row = receipt("archive", false, true);
  const start = Number(row.id.slice(6)) * 21600000;
  row.verifiedAt = new Date(start + 40).toISOString();
  const snapshot = {schema: 1, receipts: [row]};
  assert.throws(() => replay(snapshot), /elapsed time exceeds/);
  assert.throws(() => replayHistory([snapshot, snapshot]), /elapsed time exceeds/);
  // An ISO millisecond of 58 spans [58, 59). The probes total exactly 59 ms.
  row.verifiedAt = new Date(start + 58).toISOString();
  assert.throws(() => replay(snapshot), /elapsed time exceeds/);
  assert.throws(() => replayHistory([snapshot, snapshot]), /elapsed time exceeds/);
  row.evidence.archive.elapsedMs -= 2 ** -49;
  assert.equal(replay(snapshot).cases, 1);
  row.evidence.archive.elapsedMs = 13.25;
  row.verifiedAt = new Date(start + 59).toISOString();
  assert.equal(replay(snapshot).cases, 1);
});

test("missing durations share the available receipt interval", () => {
  const row = receipt("archive", true, true);
  delete row.evidence.archive.elapsedMs;
  delete row.evidence.boot.elapsedMs;
  row.evidence.boot.bootMs = 30;
  row.verifiedAt = new Date(21600000 + 100).toISOString();
  function checkUpper(expected) {
    assert.throws(() => run(row), error => {
      assert.equal(error.retainedReportingDelayUpperMs, expected);
      assert.equal(error.timedObservedDelayMs, null);
      return true;
    });
  }
  checkUpper(101);
  row.evidence.archive.ok = false;
  checkUpper(71.5);
  row.evidence.boot.bootMs = 103;
  assert.throws(() => run(row), /elapsed time exceeds/);
});

test("rank missing pairs by reporting delay uncertainty even when every check passed", () => {
  const rows = [40, 100, 100].map((ms, i) => {
    const row = receipt("archive", true, true);
    row.id = "audit-" + (i + 1);
    row.verifiedAt = new Date((i + 1) * 21600000 + ms).toISOString();
    delete row.evidence.archive.elapsedMs;
    row.evidence.boot.elapsedMs = 20;
    return row;
  });
  const snapshot = {schema: 1, receipts: rows};
  assert.throws(() => replayHistory([snapshot, snapshot]), error => {
    assert.equal(error.widestSavingsInterval, null);
    assert.deepEqual(error.widestReportingDelayInterval, {id: "audit-2", widthMs: 81});
    return true;
  });
  rows[1].evidence.archive.elapsedMs = 50;
  assert.throws(() => replay(snapshot), error => error.widestReportingDelayInterval.id === "audit-3");
});

test("incomplete timing bounds per-case oracle gain without producing a replay score", () => {
  const row = receipt("archive", true, false);
  row.verifiedAt = new Date(21600000 + 99).toISOString();
  row.evidence.archive.elapsedMs = 60;
  delete row.evidence.boot.elapsedMs;
  const check = expected => assert.throws(() => run(row), error => {
    assert.equal(error.retainedFixedDurationGainLowerFraction, expected);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  // At most 100 ms elapsed. Moving the failing boot first saves the 60 ms archive.
  check(0.6);
  row.evidence.boot.ok = true;
  check(0);
  delete row.evidence.archive.elapsedMs;
  check(null);
});

test("a single fixed order cannot claim savings from switching both directions", () => {
  const a = receipt("archive", true, false);
  a.evidence.archive.elapsedMs = 60;
  delete a.evidence.boot.elapsedMs;
  const b = {...receipt("boot", false, true), id: "audit-2"};
  b.evidence.boot.elapsedMs = 40;
  const c = {...receipt("archive", false, true), id: "audit-3"};
  c.evidence.boot.elapsedMs = 10;
  assert.throws(() => run(a, b, c), error => {
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 100);
    assert.deepEqual(error.fixedOrderSavingsUpperMs, {archiveFirst: 40, bootFirst: 50});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("a fixed order savings bound retains the residual across cancelling failure costs", () => {
  const tiny = 2 ** -30, large = 2 ** 24;
  const jointFailure = receipt("archive", false, false);
  jointFailure.evidence.archive.elapsedMs = tiny;
  jointFailure.evidence.boot.elapsedMs = large;
  const bootFailure = {...receipt("archive", true, false), id: "audit-2"};
  bootFailure.evidence.archive.elapsedMs = large;
  delete bootFailure.evidence.boot.elapsedMs;
  // Boot first saves exactly (tiny - large) + large, including the incomplete case.
  assert.throws(() => run(jointFailure, bootFailure), error => {
    assert.equal(error.fixedOrderSavingsUpperMs.bootFirst, tiny);
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: -tiny, upper: -tiny});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("positive possible savings can coexist with a fixed order regression", () => {
  const firstFailure = receipt("archive", false, true);
  firstFailure.verifiedAt = new Date(21600000 + 49).toISOString();
  firstFailure.evidence.archive.elapsedMs = 5;
  firstFailure.evidence.boot.bootMs = 10;
  delete firstFailure.evidence.boot.elapsedMs;
  const secondFailure = {...receipt("archive", true, false), id: "audit-2"};
  secondFailure.evidence.archive.elapsedMs = 20;
  // Reordering costs 9.5 to 45 ms in the first case and saves 20 ms in the second.
  assert.throws(() => run(firstFailure, secondFailure), error => {
    assert.deepEqual(error.fixedOrderSavingsUpperMs, {archiveFirst: 0, bootFirst: 10.5});
    assert.deepEqual(error.fixedOrderSavingsLowerMs, {archiveFirst: 0, bootFirst: -25});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("a failed boot cannot use startup metadata to erase a recoverable timing", () => {
  const row = receipt("archive", false, false);
  row.evidence.archive.elapsedMs = 9;
  delete row.evidence.boot.elapsedMs;
  const snapshot = {schema: 1, receipts: [row]};
  assert.throws(() => run(row), error => {
    assert.deepEqual(error.timingPriorityIds, ["audit-1"]);
    assert.equal(error.incompleteFixedDurationSavingsUpperMs, 9);
    return true;
  });
  for (const check of ["boot", "archive"]) {
    row.evidence[check].bootMs = 10;
    assert.throws(() => run(row), /guest startup/);
    assert.throws(() => replayHistory([snapshot]), /guest startup/);
    assert.throws(() => receiptWindowCoverage([snapshot], 1, 1), /guest startup/);
    delete row.evidence[check].bootMs;
  }
  row.evidence.boot.elapsedMs = 1;
  const archiveFirst = run(row);
  assert.equal(archiveFirst.observedDelayMs, 9);
  assert.equal(archiveFirst.v1ModeledDelayMs, 24);
  row.evidence.order.reverse();
  const bootFirst = run(row);
  assert.equal(bootFirst.observedDelayMs, 1);
  assert.equal(bootFirst.v1ModeledDelayMs, 5);
  row.evidence.boot.bootMs = 0;
  assert.throws(() => run(row), /guest startup/);
});

test("internal v1 probe failures cannot carry a successful probe payload into replay", () => {
  const row = {...receipt("archive", false, false), version: 1, provider: "internal"};
  row.evidence.passed = false;
  row.evidence.archive.error = "Archive verification failed";
  row.evidence.boot.error = "Guest boot verification failed";
  const snapshot = {schema: 1, receipts: [row]};
  for (const [check, field, value] of [
    ["archive", "bytes", 4459466], ["archive", "sha256", "0".repeat(64)],
    ["archive", "runtime", "rust-wasmi-wasip1"], ["boot", "debianVersion", "13.7"],
    ["boot", "bootMs", 10]
  ]) {
    row.evidence[check][field] = value;
    assert.throws(() => replay(snapshot), /failure contains success evidence/);
    assert.throws(() => replayHistory([snapshot]), /failure contains success evidence/);
    delete row.evidence[check][field];
  }
  assert.equal(replay(snapshot).observedDelayMs, row.evidence.archive.elapsedMs);
});

test("sequential training review time fences holdout and binds the freeze", () => {
  const train = receipt("archive", true, true);
  train.evidence.archive.elapsedMs = 21600000 - 1;
  train.evidence.boot.elapsedMs = 1;
  const training = [{schema: 1, receipts: [train]}];
  const olderFreeze = freezeFixedOrder(training);
  train.evidence.review = fixtureReview(train, "release.boot");
  const reviewedFreeze = freezeFixedOrder(training);
  const later = {...receipt("archive", true, true), id: "audit-2"};
  later.evidence.archive.elapsedMs = later.evidence.boot.elapsedMs = 0.25;
  const holdout = [{schema: 1, receipts: [later]}];
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    later.verifiedAt = new Date(2 * 21600000 + 1).toISOString();
    assert.throws(() => score(training, holdout, reviewedFreeze), /completion/);
    later.verifiedAt = new Date(2 * 21600000 + 4).toISOString();
    assert.equal(score(training, holdout, reviewedFreeze).holdoutCases, 1);
    assert.throws(() => score(training, holdout, olderFreeze), /freeze/);
  }
});

test("embedded timing replay checks the encoding of every checkpoint before scoring", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-encoding-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const valid = join(dir, "valid.json");
  const invalid = join(dir, "invalid.json");
  const bytes = Buffer.from(JSON.stringify({schema: 1, note: "é", receipts: [receipt("archive", false, true)]}));
  writeFileSync(valid, bytes);
  bytes[bytes.indexOf(Buffer.from("é"))] = 0xff;
  writeFileSync(invalid, bytes);
  const invoke = (...inputs) => spawnSync(process.execPath, [cli, ...inputs], {encoding: "utf8"});
  const control = invoke(valid);
  assert.equal(control.status, 0);
  assert.equal(JSON.parse(control.stdout).observedDelayMs, 13.25);
  const malformed = join(dir, "malformed.json");
  const fragment = Buffer.from("private fixture fragment\n");
  writeFileSync(malformed, fragment);
  const duplicate = join(dir, "duplicate.json");
  const ambiguous = Buffer.from('{"elapsedMs":3,"elapsedMs":9}');
  writeFileSync(duplicate, ambiguous);
  const failures = [[invalid, bytes, "invalid-utf8"], [malformed, fragment, "invalid-json"],
    [duplicate, ambiguous, "duplicate-json-member"]];
  for (const [path, raw, error] of failures) {
    for (const inputs of [[path], [valid, path, join(dir, "unread")]]) {
      const result = invoke(...inputs);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.deepEqual(JSON.parse(result.stderr), {
        error, inputIndex: inputs.indexOf(path), inputSha256: createHash("sha256").update(raw).digest("hex")
      });
    }
  }
});

test("window coverage distinguishes timed failures from equally complete passing audits", () => {
  const rows = [1, 2, 3, 4].map(slot => ({
    ...receipt("archive", true, slot % 2 === 1), id: "audit-" + slot
  }));
  delete rows[1].evidence.archive.elapsedMs;
  delete rows[2].evidence.boot.elapsedMs;
  const snapshots = [rows.slice(0, 3), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const early = receiptWindowCoverage(snapshots, 1, 2);
  const late = receiptWindowCoverage(snapshots, 3, 4);
  assert.deepEqual(early.missingTimingSlots, {archive: [2], boot: []});
  assert.deepEqual(late.missingTimingSlots, {archive: [], boot: [3]});
  assert.equal(early.timingPairs.both, late.timingPairs.both);
  assert.deepEqual(early.failingCases, {recorded: 1, timed: 0});
  assert.deepEqual(late.failingCases, {recorded: 1, timed: 1});
});

test("CLI reports an inclusive coverage window with provenance and no timing score", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-window-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, "input.json");
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const row = {...receipt("archive", false, true), id: "audit-2"};
  delete row.evidence.archive.elapsedMs;
  const snapshot = {schema: 1, receipts: [row]};
  const bytes = JSON.stringify(snapshot) + "\n";
  writeFileSync(path, bytes);
  const invoke = (...args) => spawnSync(process.execPath, [cli, "--window", ...args], {encoding: "utf8"});
  const result = invoke("1", "3", path, path);
  assert.equal(result.status, 0, result.stderr);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(JSON.parse(result.stdout), {
    ...receiptWindowCoverage([snapshot], 1, 3), inputSha256s: [digest, digest]
  });
  for (const [start, end] of [["", "2"], ["3", "1"], ["0", "360"]]) {
    const invalid = invoke(start, end, path);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
  }
});

test("score only a complete declared window with overlapping checkpoints", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-score-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, "checkpoint.json");
  const rows = [1, 2, 3].map(slot => ({...receipt("archive", false, true), id: "audit-" + slot}));
  delete rows[0].evidence.boot.elapsedMs;
  writeFileSync(path, JSON.stringify({schema: 1, receipts: rows}));
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const score = (first, last) => spawnSync(process.execPath,
    [cli, "--score-window", String(first), String(last), path, path], {encoding: "utf8"});
  const complete = score(2, 3);
  assert.equal(complete.status, 0, complete.stderr);
  const result = JSON.parse(complete.stdout);
  assert.deepEqual([result.firstSlot, result.lastSlot, result.cases, result.observedDelayMs, result.v1ModeledDelayMs],
    [2, 3, 2, 26.5, 48]);
  for (const [first, last] of [[1, 3], [2, 4]]) {
    const invalid = score(first, last);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
  }
});

test("a timing reply cannot relabel baseline measurements as a field trial", () => {
  const row = receipt("archive", true, false);
  row.evidence.review = fixtureReview(row, "release.boot");
  const digest = "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e";
  row.evidence.delivery = {status: "baseline", digest};
  delete row.evidence.archive.elapsedMs;
  delete row.evidence.boot.elapsedMs;
  const bytes = JSON.stringify({schema: 1, receipts: [row]});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const timing = fields => JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256,
    rows: [{id: row.id, ...fields}]});
  const archive = timing({archiveElapsedMs: 12});
  const pair = {archiveElapsedMs: 12, bootElapsedMs: 3000};
  const legacy = replayTimingFile(bytes, timing(pair));
  assert.equal(legacy.observedDelayMs, 3012);
  assert.equal(legacy.v1ModeledDelayMs, 29);
  for (const delivery of [{status: "canary", digest: "a".repeat(64), candidate: 2},
    {status: "baseline", digest: "b".repeat(64)}, {status: "rollback", digest},
    {status: "baseline", digest, candidate: 2}, {status: "baseline"}, null]) {
    for (const run of [() => replayTimingFile(bytes, timing({...pair, delivery})),
      () => replayTimingHistory([[bytes, archive], [bytes, timing({bootElapsedMs: 3000, delivery})]])]) {
      assert.throws(run, error => error.timingSourceMismatch?.field === "delivery" &&
        error.timingSourceMismatch.checkpointSha256 === checkpointSha256);
    }
  }
  assert.throws(() => replayTimingFile(bytes, archive), error => {
    const [request] = error.missingTimingRequests;
    assert.deepEqual(request.delivery, row.evidence.delivery);
    const score = replayTimingHistory([[bytes, archive], [bytes, timing({...request, bootElapsedMs: 3000})]]);
    assert.equal(score.observedDelayMs, legacy.observedDelayMs);
    assert.equal(score.v1ModeledDelayMs, legacy.v1ModeledDelayMs);
    return true;
  });
});

test("delivery bindings distinguish field candidates and never add an identity to a rejection", () => {
  const digest = "ab".repeat(32);
  for (const delivery of [{status: "canary", digest, candidate: 2}, {status: "rollback", digest},
    {status: "rejected"}, undefined]) {
    const row = receipt("archive", true, true);
    row.evidence.review = fixtureReview(row, "release.boot");
    if (delivery) row.evidence.delivery = {...delivery, note: "unrelated metadata"};
    delete row.evidence.archive.elapsedMs;
    const bytes = JSON.stringify({schema: 1, receipts: [row]});
    const timing = rows => JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows});
    let request;
    assert.throws(() => replayTimingFile(bytes, timing([])), error => {
      [request] = error.missingTimingRequests;
      return error.message === "Full paired check durations required";
    });
    assert.deepEqual(request.delivery, delivery);
    const reply = {...request, archiveElapsedMs: 10};
    assert.equal(replayTimingFile(bytes, timing([reply])).observedDelayMs, 55.75);
    const wrong = delivery?.candidate === 2 ? {...delivery, candidate: 3} : {status: "canary", digest, candidate: 2};
    assert.throws(() => replayTimingFile(bytes, timing([{...reply, delivery: wrong}])),
      error => error.timingSourceMismatch?.field === "delivery");
  }
});

test("baseline timing evidence must identify the commissioned manifest", () => {
  const digest = "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e";
  const row = receipt("archive", true, true);
  row.evidence.review = fixtureReview(row, "release.boot");
  row.evidence.delivery = {status: "baseline", digest};
  assert.equal(run(row).cases, 1);
  for (const delivery of [
    {status: "baseline"},
    {status: "baseline", digest: "ab".repeat(32)},
    {status: "active", digest, candidate: 2},
    {status: "canary", digest, candidate: 2},
    {status: "rollback", digest}
  ]) {
    row.evidence.delivery = delivery;
    assert.throws(() => run(row), /commissioned baseline/);
    assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /commissioned baseline/);
  }
});

test("incumbent replay respects two recent archive-only failures across partial snapshots", () => {
  const failures = [10, 12].map(slot => ({...receipt("archive", false, true), id: "audit-" + slot}));
  const row = {...receipt("boot", true, true), id: "audit-13"};
  const review = fixtureReview(row, "release.boot");
  const log = ReceiptLog.fromJSON({receipts: review.steps});
  log.append({runId: row.id, step: "admit-reorder", agent: "autogenous-wasm",
    model: "deterministic", costUsd: 0, latencyMs: 1, input: {}, output: {admissible: true}, verdict: "pass"});
  row.evidence.review = {...review, steps: log.entries()};
  const score = () => replayWindow([...failures, row].map(r => ({schema: 1, receipts: [r]})), 13, 13);
  for (const delivery of [
    {status: "baseline", digest: "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"},
    {status: "rejected"}, {status: "rollback", digest: "ab".repeat(32)}
  ]) {
    row.evidence.delivery = delivery;
    assert.throws(score, /recent archive-only failures/);
    failures[0].id = "audit-9"; // Its membership in the last three is now unknown.
    assert.equal(score().cases, 1);
    failures[0].id = "audit-10";
  }
  row.evidence.delivery = {status: "canary", digest: "ab".repeat(32), candidate: 19};
  assert.equal(score().cases, 1);
});

test("incumbent boot first needs room for five boot-only failures in its prior history", () => {
  const row = {...receipt("boot", true, true), id: "audit-100"};
  const review = fixtureReview(row, "release.boot");
  const log = ReceiptLog.fromJSON({receipts: review.steps});
  log.append({runId: row.id, step: "admit-reorder", agent: "autogenous-wasm",
    model: "deterministic", costUsd: 0, latencyMs: 1, input: {}, output: {admissible: true}, verdict: "pass"});
  row.evidence.review = {...review, steps: log.entries()};
  row.evidence.delivery = {status: "baseline", digest: "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"};
  const clean = Array.from({length: 60}, (_, i) => ({...receipt("archive", true, true), id: "audit-" + (40 + i)}));
  const score = rows => replayWindow([{schema: 1, receipts: rows}, {schema: 1, receipts: [row]}], 100, 100);
  assert.throws(() => score(clean), /five boot-only failures/);
  // Five unobserved predecessors could supply the required training and holdout cases.
  assert.equal(score(clean.slice(1)).cases, 1);
  assert.throws(() => replay({schema: 1, generation: 1, lastSlot: 100, receipts: [row]}), /five boot-only failures/);
  // Slots 38,40,41,42,43 are training cases; 36 and 37 are holdout.
  const outcomes = (bootFailures, archiveFailures = []) => Array.from({length: 64}, (_, i) => {
    const slot = 36 + i;
    return {...receipt("archive", !archiveFailures.includes(slot), !bootFailures.includes(slot)), id: "audit-" + slot};
  });
  assert.throws(() => score(outcomes([38, 40, 41, 42, 43])), /cohort/);
  assert.equal(score(outcomes([36, 37, 38, 40, 41])).cases, 1);
  // Five training boot failures only tie the cost of one archive failure.
  assert.throws(() => score(outcomes([36, 37, 38, 40, 41, 42, 43], [44])), /cohort/);
  assert.equal(score(outcomes([36, 37, 38, 40, 41, 42, 43, 45], [44])).cases, 1);

});

test("incumbent archive first must agree with a complete boot-favoring history", () => {
  const row = {...receipt("archive", true, true), id: "audit-100"};
  row.evidence.review = fixtureReview(row, "release.boot");
  row.evidence.delivery = {status: "baseline", digest: "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"};
  const bootOnly = new Set([36, 37, 38, 40, 41]); // Two holdout and three training failures.
  const rows = Array.from({length: 64}, (_, i) => ({
    ...receipt("archive", true, !bootOnly.has(36 + i)), id: "audit-" + (36 + i)
  }));
  const score = history => replayWindow([{schema: 1, receipts: history}, {schema: 1, receipts: [row]}], 100, 100);
  assert.throws(() => score(rows), /incumbent archive-first/i);
  assert.equal(score(rows.slice(1)).cases, 1);
  rows[0] = {...receipt("archive", true, true), id: "audit-36"};
  assert.equal(score(rows).cases, 1);

  // Both cohorts favor boot even after two recent archive-only failures.
  const reversal = rows.map(({id}, i) => ({...receipt("archive", i < 62, i >= 62), id}));
  assert.equal(score(reversal).cases, 1);
});

test("a missing predecessor cannot overturn both strong boot cohorts by itself", () => {
  const row = {...receipt("archive", true, true), id: "audit-100"};
  row.evidence.review = fixtureReview(row, "release.boot");
  row.evidence.delivery = {status: "baseline", digest: "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"};
  const rows = Array.from({length: 64}, (_, i) => ({...receipt("archive", true, false), id: "audit-" + (36 + i)}));
  const score = history => replayWindow([{schema: 1, receipts: history}, {schema: 1, receipts: [row]}], 100, 100);
  assert.throws(() => score(rows.slice(1)), /incumbent archive-first/i);
  // Two unseen recent archive failures could still trigger the reversal rule.
  assert.equal(score(rows.slice(0, -2)).cases, 1);
});

test("field policy replay requires the candidate ID and exact manifest digest", () => {
  const row = receipt("archive", true, true);
  row.evidence.review = fixtureReview(row, "release.boot");
  const digest = "ab".repeat(32);
  for (const status of ["canary", "active"]) {
    for (const candidate of [1, 19]) {
      row.evidence.delivery = {status, candidate, digest};
      assert.equal(run(row).cases, 1);
    }
    for (const fields of [{digest}, {candidate: 3}, {candidate: "3", digest},
      {candidate: 20, digest}, {candidate: 3, digest: digest.slice(1)}]) {
      row.evidence.delivery = {status, ...fields};
      assert.throws(() => run(row), /field policy identity/);
      assert.throws(() => replayHistory([{schema: 1, receipts: [row]}]), /field policy identity/);
    }
  }
});

test("one field manifest cannot identify different candidates in a replay", () => {
  const rows = ["canary", "active"].map((status, index) => {
    const row = receipt("archive", true, true);
    row.id = "audit-" + (index + 1);
    row.evidence.review = fixtureReview(row, "release.boot");
    row.evidence.delivery = {status, candidate: 2, digest: "ab".repeat(32)};
    return row;
  });
  const snapshots = rows.map(row => ({schema: 1, receipts: [row]}));
  assert.equal(replayHistory(snapshots).cases, 2);
  rows[1].evidence.delivery.candidate = 3;
  assert.throws(() => run(...rows), /Conflicting candidates/);
  assert.throws(() => replayHistory(snapshots), /Conflicting candidates/);
  rows[1].evidence.delivery.digest = "cd".repeat(32);
  assert.equal(replayHistory(snapshots).cases, 2);
});

test("replay rejects an admitted digest while its failure is provably retained", () => {
  const digest = "ef".repeat(32);
  const make = (slot, status, ok) => {
    const row = receipt("archive", ok, true);
    row.id = "audit-" + slot;
    row.evidence.passed = ok;
    row.evidence.review = fixtureReview(row, "release.boot");
    row.evidence.delivery = status === "rollback" ? {status, digest} : {status, digest, candidate: 2};
    return row;
  };
  const failed = make(1, "canary", false);
  assert.equal(run(failed).cases, 1);
  const active = make(65, "active", true);
  const rollback = make(65, "rollback", true);
  assert.equal(run(failed, rollback).cases, 2);
  for (const [prior, next] of [[failed, active], [rollback, make(66, "canary", true)]]) {
    assert.throws(() => run(prior, next), /retained failure or rollback/);
    assert.throws(() => replayHistory([prior, next].map(row => ({schema: 1, receipts: [row]}))),
      /retained failure or rollback/);
  }
  // A scoring window must keep the history from separately retained snapshots.
  const snapshots = [active, failed].map(row => ({schema: 1, receipts: [row]}));
  assert.throws(() => replayWindow(snapshots, 65, 65), /retained failure or rollback/);
  const train = [snapshots[1]], holdout = [snapshots[0]];
  const frozen = freezeFixedOrder(train);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    assert.throws(() => score(train, holdout, frozen), /retained failure or rollback/);
    const other = structuredClone(holdout);
    other[0].receipts[0].evidence.delivery.digest = "ab".repeat(32);
    assert.equal(score(train, other, frozen).holdoutCases, 1);
  }
  const distant = make(66, "active", true);
  assert.equal(run(failed, distant).cases, 2);
  // Both receipts still coexist in this checkpoint despite the missed slots.
  const retained = {schema: 1, generation: 2, lastSlot: 66, receipts: [failed, distant]};
  assert.throws(() => replay(retained), /retained failure or rollback/);
  assert.throws(() => replayWindow([retained], 66, 66), /retained failure or rollback/);
  // Separate full snapshots can prove retention by generation despite missed slots.
  const firstSnapshot = {schema: 1, generation: 1, lastSlot: 1, receipts: [failed]};
  const laterRows = Array.from({length: 64}, (_, index) => ({
    ...receipt("archive", true, true), id: "audit-" + (200 + index)
  }));
  laterRows[0] = make(200, "active", true);
  const laterSnapshot = {schema: 1, generation: 128, lastSlot: 263, receipts: laterRows};
  // Slot 200 is generation 65. Its prior 64 still include the failed generation 1.
  assert.throws(() => replayWindow([laterSnapshot, firstSnapshot], 200, 200), /retained failure or rollback/);
  // At generation 66 the failure has fallen outside the retention window.
  assert.equal(replayWindow([{...laterSnapshot, generation: 129}, firstSnapshot], 200, 200).cases, 1);
  // The occupied slot immediately before a known generation is its predecessor.
  // Slot 199 is 198 slots after the failure, but only 64 generations later.
  const beforeAnchor = {schema: 1, receipts: [make(199, "canary", true)]};
  const plainAnchor = structuredClone(laterSnapshot);
  plainAnchor.receipts[0] = {...receipt("archive", true, true), id: "audit-200"};
  plainAnchor.generation = 129;
  const predecessors = [plainAnchor, firstSnapshot, beforeAnchor];
  assert.throws(() => replayWindow(predecessors, 199, 199), /retained failure or rollback/);
  plainAnchor.generation++;
  assert.equal(replayWindow(predecessors, 199, 199).cases, 1);
  distant.evidence.delivery.digest = "cd".repeat(32);
  distant.evidence.delivery.status = "canary"; // First appearance of a different manifest.
  assert.equal(replay(retained).cases, 2);
  active.evidence.delivery.digest = "ab".repeat(32);
  assert.equal(replayWindow(snapshots, 65, 65).cases, 1);
  assert.equal(run(failed, active).cases, 2);
});

test("pooled snapshots must agree on the generation of each retained audit", () => {
  const rows = [1, 3, 8].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const snapshot = (...receipts) => ({
    schema: 1, receipts, generation: receipts.length, lastSlot: Number(receipts.at(-1).id.slice(6))
  });
  const first = snapshot(rows[0]), full = snapshot(...rows);
  assert.deepEqual(replayHistory([full, first]), replay(full));
  // Both snapshots claim generation one for different slots.
  assert.throws(() => replayHistory([first, snapshot(rows[1])]), /generation/);
  // The same receipt cannot be generation one in one snapshot and two in another.
  assert.throws(() => replayHistory([snapshot(rows[1]), full]), /generation/);
  // A partial snapshot makes no generation claim, but its case still needs a place.
  const partial = {schema: 1, receipts: [rows[1]]};
  assert.deepEqual(replayHistory([partial, full]), replay(full));
  assert.throws(() => replayHistory([partial, snapshot(rows[0], rows[2])]), /generation/);
});

test("pooled generations can advance at most once per elapsed audit slot", () => {
  const snapshot = (firstSlot, generation) => ({
    schema: 1, generation, lastSlot: firstSlot + 63,
    receipts: Array.from({length: 64}, (_, index) => ({
      ...receipt("archive", true, true), id: "audit-" + (firstSlot + index)
    }))
  });
  const earlier = snapshot(100, 64);
  // Slot 163 is generation 64. Slot 164 cannot already be generation 66.
  assert.throws(() => replayHistory([snapshot(164, 129), earlier]), /generation/);
  assert.equal(replayHistory([snapshot(164, 128), earlier]).cases, 128);
  assert.equal(replayHistory([snapshot(165, 129), earlier]).cases, 128);
});

test("a rollback without a usable policy identity cannot enter a scored window", () => {
  const row = receipt("archive", true, true);
  row.evidence.review = fixtureReview(row, "release.boot");
  const digest = "ab".repeat(32);
  const next = structuredClone(row);
  next.id = "audit-2";
  next.evidence.review = fixtureReview(next, "release.boot");
  next.evidence.delivery = {status: "active", candidate: 2, digest};
  const history = [row, next].map(receipt => ({schema: 1, receipts: [receipt]}));
  for (const delivery of [{status: "rollback"}, {status: "rollback", digest: "ab"},
                          {status: "rolledback", digest}, null]) {
    row.evidence.delivery = delivery;
    assert.throws(() => replayWindow(history, 2, 2), /delivery status|policy identity/);
  }
  row.evidence.delivery = {status: "rollback", digest};
  assert.throws(() => replayWindow(history, 2, 2), /retained failure or rollback/);
  next.evidence.delivery.digest = "cd".repeat(32);
  assert.equal(replayWindow(history, 2, 2).cases, 1);
});

test("a repeated canary cannot score while its previous receipt is retained", () => {
  const first = receipt("archive", true, true);
  first.evidence.delivery = {status: "canary", candidate: 2, digest: "ab".repeat(32)};
  first.evidence.review = fixtureReview(first, "release.boot");
  const next = structuredClone(first);
  next.id = "audit-65";
  next.evidence.review = fixtureReview(next, "release.boot");
  const snapshots = [first, next].map(row => ({schema: 1, receipts: [row]}));
  assert.throws(() => replayWindow(snapshots, 65, 65), /canary.*retained/);
  next.evidence.delivery.status = "active";
  assert.equal(replayWindow(snapshots, 65, 65).cases, 1);
  next.id = "audit-66";
  next.evidence.review = fixtureReview(next, "release.boot");
  next.evidence.delivery.status = "canary";
  assert.equal(replayWindow(snapshots, 66, 66).cases, 1);
});

test("an active field receipt needs a prior appearance when the checkpoint proves its history", () => {
  const row = receipt("archive", true, true);
  row.evidence.delivery = {status: "active", candidate: 3, digest: "ab".repeat(32)};
  row.evidence.review = fixtureReview(row, "release.boot");
  const full = {schema: 1, generation: 1, lastSlot: 1, receipts: [row]};
  assert.throws(() => replay(full), /active.*prior/);
  assert.throws(() => replayHistory([full]), /active.*prior/);
  assert.equal(run(row).cases, 1); // Partial history can omit the earlier canary.
  const next = structuredClone(row);
  next.id = "audit-5";
  next.evidence.review = fixtureReview(next, "release.boot");
  row.evidence.delivery.status = "canary";
  const later = {schema: 1, generation: 2, lastSlot: 5, receipts: [row, next]};
  assert.equal(replay(later).cases, 2);
  next.evidence.delivery.digest = "cd".repeat(32);
  assert.throws(() => replay(later), /active.*prior/);
});

test("pooled complete generations detect when a manifest fell out of the previous 64", () => {
  const rows = Array.from({length: 66}, (_, i) =>
    ({...receipt("archive", true, true), id: "audit-" + (i + 1)}));
  const digest = "ab".repeat(32);
  // Four recent archive failures make archive first a valid cost16p1 order.
  for (const row of rows.slice(61, 65)) row.evidence.archive.ok = false;
  for (const [index, status] of [[0, "canary"], [65, "active"]]) {
    rows[index].evidence.delivery = {status, candidate: 3, digest};
    rows[index].evidence.review = fixtureReview(rows[index], "release.boot");
  }
  const history = [64, 66].map(end =>
    ({schema: 1, generation: end, lastSlot: end, receipts: rows.slice(end - 64, end)}));
  assert.equal(replay(history[1]).cases, 64);
  assert.throws(() => replayHistory(history), /active.*prior/);
  // Even without generation metadata, 64 consecutive predecessors exclude the old canary.
  const partial = history.map(({receipts}) => ({schema: 1, receipts}));
  assert.throws(() => replayHistory(partial), /active.*prior/);
  const gap = partial.map(({receipts}) => ({schema: 1, receipts: receipts.filter(row => row.id !== "audit-20")}));
  assert.equal(replayHistory(gap).cases, 65);
  rows[1].evidence.delivery = {...rows[65].evidence.delivery};
  rows[1].evidence.review = fixtureReview(rows[1], "release.boot");
  assert.equal(replayHistory(history).cases, 66);
  assert.equal(replayHistory(partial).cases, 66);
});

test("a rejected delivery cannot supply provenance for an active field manifest", () => {
  const rejected = receipt("archive", true, true);
  const active = structuredClone(rejected);
  active.id = "audit-2";
  const digest = "ab".repeat(32);
  rejected.evidence.review = fixtureReview(rejected, "release.boot");
  active.evidence.review = fixtureReview(active, "release.boot");
  rejected.evidence.delivery = {status: "rejected", digest};
  active.evidence.delivery = {status: "active", candidate: 3, digest};
  const snapshot = {schema: 1, generation: 2, lastSlot: 2, receipts: [rejected, active]};
  assert.throws(() => replay(snapshot), /Rejected delivery.*identity/);
  assert.throws(() => replayWindow([snapshot], 2, 2), /Rejected delivery.*identity/);
  rejected.evidence.delivery = {status: "rejected", candidate: 3};
  assert.throws(() => run(rejected), /Rejected delivery.*identity/);
  rejected.evidence.delivery = {status: "rejected"};
  assert.equal(run(rejected).cases, 1);
  assert.throws(() => replay(snapshot), /active.*prior/);
  active.evidence.delivery.status = "canary";
  assert.equal(replay(snapshot).cases, 2);
});

test("missing durations affect the order difference only when the other check failed", () => {
  const rows = [[true,true], [false,true], [true,false], [false,false], [false,false]]
    .map(([a,b], i) => ({...receipt(i % 2 ? "boot" : "archive", a, b), id: "audit-" + (i + 1)}));
  for (const {evidence} of rows) {
    delete evidence.archive.elapsedMs;
    delete evidence.boot.elapsedMs;
  }
  rows[4].evidence.boot.elapsedMs = 0;
  const snapshots = [rows, rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const coverage = receiptWindowCoverage(snapshots, 1, 6);
  assert.deepEqual(coverage.missingOrderDifferenceTimingSlots, {archive: [3,4,5], boot: [2,4]});
  assert.deepEqual(coverage.missingSlots, [6]);
  assert.throws(() => replayHistory(snapshots), /paired/);
});

test("window bounds the count of beneficial swaps with partial durations and missing receipts", () => {
  const rows = [
    receipt("archive", true, false),
    receipt("archive", true, false),
    receipt("boot", false, false),
    receipt("boot", true, true),
    receipt("archive", false, true),
    receipt("boot", false, false)
  ].map((row, index) => ({...row, id: "audit-" + (index + 1)}));
  delete rows[0].evidence.boot.elapsedMs; // Moving the failing check saves the known first duration.
  rows[1].evidence.archive.elapsedMs = 0;
  delete rows[1].evidence.boot.elapsedMs; // A zero first duration rules out a saving.
  delete rows[2].evidence.boot.elapsedMs; // Either failure could be faster.
  const snapshots = [rows, rows.slice(2)].map(receipts => ({schema: 1, receipts}));
  const window = receiptWindowCoverage(snapshots, 1, 7);
  assert.deepEqual(window.beneficialSwapCountBounds, {lower: 2, upper: 4});
  assert.throws(() => replayWindow(snapshots, 1, 7), /Missing audit receipts/);
});

test("rolling holdout rejects a changed generation for an identical training receipt", () => {
  const rows = Array.from({length: 65}, (_, i) => ({
    ...receipt("archive", true, true), id: "audit-" + (100 + i)
  }));
  const training = [{schema: 1, generation: 64, lastSlot: 163, receipts: rows.slice(0, 64)}];
  const later = {schema: 1, generation: 65, lastSlot: 164, receipts: rows.slice(1)};
  const frozen = freezeFixedOrder(training);
  assert.doesNotThrow(() => rollingFixedOrderHoldout(training, [later], frozen));
  assert.throws(() => rollingFixedOrderHoldout(training, [{...later, generation: 66}], frozen), /generation/);
});

test("disjoint holdout histories must fit the elapsed slots across the training cutoff", () => {
  const snapshot = (start, generation) => ({
    schema: 1, generation, lastSlot: start + 63,
    receipts: Array.from({length: 64}, (_, i) => ({
      ...receipt("archive", true, true), id: "audit-" + (start + i)
    }))
  });
  const training = [snapshot(100, 64)];
  const frozen = freezeFixedOrder(training);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    assert.doesNotThrow(() => score(training, [snapshot(164, 128)], frozen));
    // Shifting both ledger anchors preserves relative order but changes the frozen history.
    assert.throws(() => score([snapshot(100, 65)], [snapshot(164, 129)], frozen), /expected freeze/);
    const unanchored = {schema: 1, receipts: training[0].receipts};
    assert.throws(() => score([unanchored], [snapshot(164, 129)], frozen), /expected freeze/);
    assert.throws(() => score(training, [snapshot(164, 129)], frozen), /generation/);
    assert.throws(() => score(training, [snapshot(164, 127)], frozen), /generation/);
  }
});

test("consecutive committed generations identify ledger gaps even outside the sampled rows", () => {
  const rows = [10, 14].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const snapshot = {schema: 1, receipts: rows, generation: 2, lastSlot: 14};
  assert.deepEqual(receiptWindowCoverage([snapshot, snapshot], 9, 15).slotsWithoutCommittedReceipt, [9, 11, 12, 13]);
  assert.deepEqual(receiptWindowCoverage([snapshot], 12, 13).slotsWithoutCommittedReceipt, [12, 13]);
  assert.deepEqual(receiptWindowCoverage([{schema: 1, receipts: rows}], 12, 13).slotsWithoutCommittedReceipt, []);
  assert.throws(() => replayWindow([snapshot], 10, 14), /Missing audit receipts/);
});

test("scoring errors distinguish proven ledger gaps from missing snapshot coverage", () => {
  const rows = [10, 14].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const snapshot = {schema: 1, generation: 2, lastSlot: 14, receipts: rows};
  for (const [first, last, missing, proven] of [
    [12, 13, [12, 13], [12, 13]],
    [13, 15, [13, 15], [13]]
  ]) {
    assert.throws(() => replayWindow([snapshot], first, last), error => {
      assert.deepEqual(error.incompleteWindow.missingSlots, missing);
      assert.deepEqual(error.incompleteWindow.slotsWithoutCommittedReceipt, proven);
      return true;
    });
  }
});

test("incumbent timings cannot claim a candidate on baseline or rollback", () => {
  const row = receipt("archive", true, true);
  row.evidence.review = fixtureReview(row, "release.boot");
  for (const [status, digest] of [
    ["baseline", "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"],
    ["rollback", "ab".repeat(32)]
  ]) {
    row.evidence.delivery = {status, digest};
    assert.equal(run(row).cases, 1);
    for (const candidate of [0, 19, null]) {
      row.evidence.delivery.candidate = candidate;
      assert.throws(() => run(row), /cannot carry a candidate/);
      assert.throws(() => replayWindow([{schema: 1, receipts: [row]}], 1, 1), /cannot carry a candidate/);
    }
  }
});

test("internal v1 timings require the probe's overall verdict", () => {
  const row = {...receipt("archive", false, false), version: 1, provider: "internal"};
  row.evidence.archive.error = "Archive verification failed";
  row.evidence.boot.error = "Guest boot verification failed";
  const snapshot = {schema: 1, receipts: [row]};
  assert.throws(() => replay(snapshot), /verdict/);
  assert.throws(() => replayWindow([snapshot], 1, 1), /verdict/);
  row.evidence.passed = false;
  assert.equal(replay(snapshot).cases, 1);
});

test("an archive-first field receipt must be reachable for the recorded policy", () => {
  const row = receipt("archive", true, true);
  row.evidence.review = fixtureReview(row, "release.boot");
  const snapshot = {schema: 1, receipts: [row]};
  const alwaysBootFirst = new Set([0, 5, 6, 10, 11, 12, 15, 16, 17, 18]);
  for (const status of ["active", "canary"]) {
    for (let candidate = 0; candidate < 20; candidate++) {
      row.evidence.delivery = {status, candidate, digest: "ab".repeat(32)};
      if (alwaysBootFirst.has(candidate)) {
        assert.throws(() => run(row), /cannot select archive first/);
        assert.throws(() => replayWindow([snapshot], 1, 1), /cannot select archive first/);
      } else {
        assert.equal(run(row).cases, 1);
      }
    }
  }
});

test("a proven ledger gap cannot contain a committed audit that benefits from reordering", () => {
  const receipts = [10, 14].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const snapshot = {schema: 1, receipts, generation: 2, lastSlot: 14};
  const coverage = receiptWindowCoverage([snapshot], 10, 15);
  assert.deepEqual(coverage.beneficialSwapCountBounds, {lower: 0, upper: 4});
  assert.deepEqual(coverage.committedBeneficialSwapCountBounds, {lower: 0, upper: 1});
  const partial = receiptWindowCoverage([{schema: 1, receipts}], 10, 15);
  assert.deepEqual(partial.committedBeneficialSwapCountBounds, {lower: 0, upper: 4});
  receipts[0].evidence.boot.ok = false;
  assert.deepEqual(receiptWindowCoverage([snapshot], 10, 14).committedBeneficialSwapCountBounds,
    {lower: 1, upper: 1});
});

test("window coverage separates joint failures from single failures with identical timing coverage", () => {
  const rows = [receipt("archive", false, false), receipt("boot", false, false),
    receipt("archive", false, true), receipt("boot", true, false)];
  rows.forEach((row, i) => { row.id = "audit-" + (i + 1); });
  delete rows[1].evidence.archive.elapsedMs;
  delete rows[3].evidence.boot.elapsedMs;
  const snapshots = [rows.slice(0, 3), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const early = receiptWindowCoverage(snapshots, 1, 2);
  const late = receiptWindowCoverage(snapshots, 3, 4);
  assert.deepEqual(early.failingCases, late.failingCases);
  assert.deepEqual(early.jointFailureCases, {recorded: 2, timed: 1});
  assert.deepEqual(late.jointFailureCases, {recorded: 0, timed: 0});
});

test("field timing replay checks the order selected by a complete candidate history", () => {
  const rows = Array.from({length: 5}, (_, i) => ({
    ...receipt("archive", true, true), id: "audit-" + (10 + 2 * i)
  }));
  const field = rows.at(-1);
  field.evidence.delivery = {status: "canary", candidate: 1, digest: "ab".repeat(32)};
  field.evidence.review = fixtureReview(field, "release.boot");
  const snapshot = {schema: 1, generation: 5, lastSlot: 18, receipts: rows};
  // cost4p1 can select archive first, but four prior passes select boot.
  assert.throws(() => replay(snapshot), /order contradicts.*history/);
  assert.throws(() => replayWindow([snapshot], 18, 18), /order contradicts.*history/);
  assert.equal(run(field).cases, 1);
  for (const prior of rows.slice(0, 4)) prior.evidence.archive.ok = false;
  assert.equal(replay(snapshot).cases, 5);
});

test("adjacent audit slots prove a field policy window across partial snapshots", () => {
  const rows = Array.from({length: 5}, (_, i) => ({
    ...receipt("archive", true, true), id: "audit-" + (20 + i)
  }));
  const field = rows.at(-1);
  field.evidence.delivery = {status: "canary", candidate: 1, digest: "ab".repeat(32)};
  field.evidence.review = fixtureReview(field, "release.boot");
  const snapshots = [rows.slice(2), rows.slice(0, 3)].map(receipts => ({schema: 1, receipts}));
  assert.throws(() => replayWindow(snapshots, 24, 24), /order contradicts.*history/);
  assert.throws(() => run(...rows), /order contradicts.*history/);
  // Even if every unknown predecessor failed archive, one observed pass rules out archive first.
  assert.throws(() => run(...rows.slice(1)), /order contradicts.*history/);
  assert.throws(() => run(rows[0], ...rows.slice(2)), /order contradicts.*history/);
  assert.throws(() => run(rows[3], field), /order contradicts.*history/);
  // At most four audits can follow slot 20 through slot 24, even with missing snapshots.
  const sparse = [rows[0], field].map(row => ({schema: 1, receipts: [row]}));
  assert.throws(() => replayWindow(sparse, 24, 24), /order contradicts.*history/);
  assert.throws(() => run(rows[0], field), /order contradicts.*history/);
  const outside = {...rows[0], id: "audit-19"};
  assert.equal(run(outside, field).cases, 2);
  // One known archive failure leaves both orders possible over the three missing outcomes.
  rows[3].evidence.archive.ok = false;
  assert.equal(run(rows[3], field).cases, 2);
  for (const row of rows.slice(0, 4)) row.evidence.archive.ok = false;
  assert.equal(replayWindow(snapshots, 24, 24).cases, 1);
});

test("boot first replay checks the recorded admission decision before scoring timings", () => {
  const row = receipt("boot", true, true);
  const review = fixtureReview(row, "release.boot");
  for (const admissible of [true, false]) {
    const log = ReceiptLog.fromJSON({receipts: review.steps});
    log.append({runId: row.id, step: "admit-reorder", agent: "autogenous-wasm",
      model: "deterministic", costUsd: 0, latencyMs: 1, input: {}, output: {admissible}, verdict: "pass"});
    row.evidence.review = {...review, steps: log.entries()};
    if (admissible) assert.equal(run(row).cases, 1);
    else assert.throws(() => run(row), /reorder admission output/);
  }
});

test("a generation gap limits beneficial swaps even when the missing audit slot is unknown", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const early = {schema: 1, generation: 1, lastSlot: 10, receipts: [at(10)]};
  const late = {schema: 1, generation: 66, lastSlot: 78,
    receipts: Array.from({length: 64}, (_, i) => at(15 + i))};
  // Slots 11 through 14 can contain only generation 2.
  const coverage = receiptWindowCoverage([late, early], 11, 14);
  assert.deepEqual(coverage.beneficialSwapCountBounds, {lower: 0, upper: 4});
  assert.deepEqual(coverage.committedBeneficialSwapCountBounds, {lower: 0, upper: 1});
  assert.deepEqual(coverage.committedHarmfulSwapCountBounds, {lower: 0, upper: 1});
  assert.deepEqual(coverage.slotsWithoutCommittedReceipt, []);
  // A partial snapshot locates generation 2 outside the narrower scoring window.
  const partial = {schema: 1, receipts: [at(14)]};
  const resolved = receiptWindowCoverage([late, partial, early, partial], 11, 13);
  assert.deepEqual(resolved.committedBeneficialSwapCountBounds, {lower: 0, upper: 0});
  assert.deepEqual(resolved.committedHarmfulSwapCountBounds, {lower: 0, upper: 0});
  assert.deepEqual(resolved.slotsWithoutCommittedReceipt, [11, 12, 13]);
});

test("the first retained generation bounds beneficial swaps before the retained window", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const retained = Array.from({length: 64}, (_, i) => at(10 + i));
  const snapshot = {schema: 1, generation: 65, lastSlot: 73, receipts: retained};
  // The first retained receipt is generation 2. Only one earlier audit can exist.
  const before = receiptWindowCoverage([snapshot], 0, 9);
  assert.deepEqual(before.committedBeneficialSwapCountBounds, {lower: 0, upper: 1});
  assert.deepEqual(before.slotsWithoutCommittedReceipt, []);
  const partial = {schema: 1, receipts: [at(9)]};
  const located = receiptWindowCoverage([partial, snapshot], 0, 8);
  assert.deepEqual(located.committedBeneficialSwapCountBounds, {lower: 0, upper: 0});
  assert.deepEqual(located.slotsWithoutCommittedReceipt, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  // A partial snapshot alone gives no generation count for the prefix.
  assert.equal(receiptWindowCoverage([partial], 0, 8).committedBeneficialSwapCountBounds.upper, 9);
});

test("a later gap cannot make room for a generation preceding slot zero", () => {
  const receipts = Array.from({length: 64}, (_, i) => ({
    ...receipt("archive", true, true), id: "audit-" + (i === 0 ? 0 : i + 1)
  }));
  const snapshot = {schema: 1, generation: 65, lastSlot: 64, receipts};
  // The tail fits in 65 slots, but the first retained row claims generation 2 at slot 0.
  assert.throws(() => replay(snapshot), /generation/);
  assert.throws(() => receiptWindowCoverage([snapshot], 0, 1), /generation/);
  receipts[0].id = "audit-1";
  assert.equal(replay(snapshot).cases, 64);
  assert.equal(receiptWindowCoverage([snapshot], 1, 1).recorded, 1);
});

test("a joint failure's completion time can settle the swap count without a second timing", () => {
  const row = receipt("archive", false, false);
  row.verifiedAt = new Date(21600000 + 19).toISOString();
  row.evidence.archive.elapsedMs = 10;
  delete row.evidence.boot.elapsedMs;
  const bounds = () => receiptWindowCoverage([{schema: 1, receipts: [row]}], 1, 1).committedBeneficialSwapCountBounds;
  // Both checks took strictly less than 20 ms together. Boot must have been quicker.
  assert.deepEqual(bounds(), {lower: 1, upper: 1});
  row.evidence.order.reverse();
  assert.deepEqual(bounds(), {lower: 0, upper: 0});
  row.verifiedAt = new Date(21600000 + 20).toISOString();
  assert.deepEqual(bounds(), {lower: 0, upper: 1});
  assert.throws(() => run(row), /paired check durations/);
});

test("window identifies only incomplete receipts whose swap benefit is still undecided", () => {
  const rows = [1, 2, 3].map(slot => {
    const row = receipt(slot === 1 ? "archive" : "boot", false, false);
    row.id = "audit-" + slot;
    row.verifiedAt = new Date(slot * 21600000 + (slot === 3 ? 20 : 19)).toISOString();
    row.evidence.archive.elapsedMs = 10;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  const coverage = receiptWindowCoverage([{schema: 1, receipts: rows}], 1, 4);
  assert.deepEqual(coverage.swapBenefitSlots.secondFailureMissingTiming, [1, 2, 3]);
  assert.deepEqual(coverage.swapBenefitSlots.unresolvedWithMissingTiming, [3]);
  assert.deepEqual(coverage.missingSlots, [4]);
});

test("recorded delay preserves the total of sub-ulp check durations", () => {
  const large = 2 ** 26;
  const small = 2 ** -28;
  const rows = Array.from({length: 4}, (_, i) => {
    const row = receipt("archive", true, true);
    row.id = "audit-" + i;
    row.evidence.archive.elapsedMs = i === 0 ? large : 0;
    row.evidence.boot.elapsedMs = small;
    return row;
  });
  const exact = large + 4 * small;
  assert.equal(run(...rows).observedDelayMs, exact);
  const missing = {...receipt("boot", true, true), id: "audit-4"};
  delete missing.evidence.archive.elapsedMs;
  assert.throws(() => run(...rows, missing), error => error.timedObservedDelayMs === exact);
});

test("audit replay rejects timing evidence carrying a simulated charge or settlement", () => {
  const row = receipt("archive", true, true);
  const zero = {...row, simulatedNetCents: 0, simulatedCostCents: 0};
  assert.deepEqual(run(zero), run(row));
  for (const field of ["simulatedNetCents", "simulatedCostCents"]) {
    for (const value of [1, -1, "0", null]) {
      const mixed = {...zero, [field]: value};
      const snapshot = {schema: 1, receipts: [mixed]};
      assert.throws(() => replay(snapshot), /simulated audit amounts/);
      assert.throws(() => replayHistory([snapshot]), /simulated audit amounts/);
    }
  }
});

test("a longer unmeasured first boot cannot dilute the fraction saved by moving a failed archive first", () => {
  const row = receipt("boot", false, true);
  row.evidence.archive.elapsedMs = 1;
  row.evidence.boot.bootMs = 101;
  delete row.evidence.boot.elapsedMs;
  assert.throws(() => run(row), error => {
    // Rounded guest startup gives a 100.5 ms lower bound on full boot time.
    assert.equal(error.retainedFixedDurationGainLowerFraction, 100.5 / 101.5);
    assert.equal(error.coverage.complete, 0);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("two failures sharing a time budget bound the delay of the quicker diagnostic", () => {
  const bootFirst = receipt("boot", false, true);
  bootFirst.evidence.archive.elapsedMs = 1;
  bootFirst.evidence.boot.bootMs = 101;
  delete bootFirst.evidence.boot.elapsedMs;

  const jointFailure = {...receipt("archive", false, false), id: "audit-2"};
  jointFailure.verifiedAt = new Date(2 * 21600000 + 99).toISOString();
  delete jointFailure.evidence.archive.elapsedMs;
  delete jointFailure.evidence.boot.elapsedMs;

  assert.throws(() => run(bootFirst, jointFailure), error => {
    // The first audit saves at least 100.5 ms and costs the oracle 1 ms.
    // In the second audit the faster failed check takes at most 50 of 100 ms.
    assert.equal(error.retainedFixedDurationGainLowerFraction, 100.5 / 151.5);
    assert.equal(error.coverage.complete, 0);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("the pooled oracle ceiling covers a realizable fixed order across timing snapshots", () => {
  const durations = [86400000, 4e-9, 4e-9, 4e-9];
  const rows = durations.map((ms, i) => {
    const row = receipt("archive", true, false);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = ms;
    return row;
  });
  // Moving the failed boot first saves precisely the archive duration even
  // when the boot duration is missing. Mix complete and incomplete rows.
  delete rows[3].evidence.boot.elapsedMs;
  const expected = 86400000 + 12e-9;
  const snapshot = {schema: 1, receipts: rows};
  for (const score of [() => replay(snapshot), () => replayHistory([snapshot, snapshot])]) {
    assert.throws(score, error => {
      assert.equal(error.fixedOrderSavingsLowerMs.bootFirst, expected);
      assert.equal(error.retainedFixedDurationSavingsUpperMs, expected);
      assert.equal(error.retainedFixedDurationSavingsLowerMs, expected);
      return true;
    });
  }
});

test("generation anchors identify committed slots whose receipts need retrieval", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const early = {schema: 1, generation: 1, lastSlot: 10, receipts: [at(10)]};
  const late = {schema: 1, generation: 68, lastSlot: 77,
    receipts: Array.from({length: 64}, (_, i) => at(14 + i))};
  const partial = {schema: 1, receipts: [at(12)]};
  const snapshots = [late, partial, early];
  assert.deepEqual(receiptWindowCoverage(snapshots, 10, 15).missingCommittedSlots, [11, 13]);
  assert.deepEqual(receiptWindowCoverage(snapshots, 13, 15).missingCommittedSlots, [13]);
  assert.throws(() => replayWindow(snapshots, 10, 15), error => {
    assert.deepEqual(error.incompleteWindow.missingCommittedSlots, [11, 13]);
    return true;
  });
  // One fewer committed generation leaves either missing slot possible.
  assert.deepEqual(receiptWindowCoverage([{...late, generation: 67}, partial, early],
    10, 15).missingCommittedSlots, []);
});

test("missing receipt counts match every possible placement between generation anchors", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const early = {schema: 1, generation: 1, lastSlot: 10, receipts: [at(10)]};
  const retained = Array.from({length: 64}, (_, i) => at(15 + i));
  const partial = {schema: 1, receipts: [at(12)]};
  const unknown = [11, 13, 14];
  for (let count = 0; count <= unknown.length; count++) {
    const late = {schema: 1, generation: 66 + count, lastSlot: 78, receipts: retained};
    const placements = Array.from({length: 8}, (_, mask) => unknown.filter((_, i) => mask & (1 << i)))
      .filter(slots => slots.length === count);
    for (let first = 11; first <= 14; first++) {
      for (let last = first; last <= 14; last++) {
        const possible = placements.map(slots => slots.filter(slot => first <= slot && slot <= last).length);
        assert.deepEqual(receiptWindowCoverage([late, partial, early], first, last).missingCommittedCountBounds,
          {lower: Math.min(...possible), upper: Math.max(...possible)});
      }
    }
  }
});

test("zero cost evidence retains its exact meaning across JSON parsing", () => {
  for (const field of ["actualMoneyMovedCents", "simulatedNetCents", "simulatedCostCents", "costUsd"]) {
    const parse = token => parseReplaySource(`{"${field}":${token}}`)[field];
    for (const token of ["1e-400", "-1e-400"])
      assert.throws(() => parse(token), /cost underflow/i);
    for (const token of ["0", "-0.00e+400", "0e-400"])
      assert.ok(parse(token) === 0);
  }
});

test("an untimed second check preserves the reporting delay of a failed first check", () => {
  const durations = [86400000, 4e-9, 4e-9, 4e-9];
  const rows = durations.map((duration, index) => {
    const row = receipt("archive", false, true);
    row.id = "audit-" + (index + 1);
    row.evidence.archive.elapsedMs = duration;
    return row;
  });
  const completeDelay = run(...rows).observedDelayMs;
  for (const row of rows) delete row.evidence.boot.elapsedMs;
  for (const sequence of [durations, durations.toReversed()]) {
    rows.forEach((row, i) => { row.evidence.archive.elapsedMs = sequence[i]; });
    assert.throws(() => run(...rows), error => {
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.retainedReportingDelayLowerMs, completeDelay);
      assert.equal(error.retainedReportingDelayUpperMs, completeDelay);
      return true;
    });
  }
});

test("paired timing coverage identifies the observed order for joint failures", () => {
  function coverage(timedJointFirst) {
    const rows = [];
    for (const first of ["archive", "boot"]) {
      for (const passed of [true, false]) {
        const row = receipt(first, passed, passed);
        row.id = "audit-" + (rows.length + 1);
        if (passed === (first === timedJointFirst)) delete row.evidence.archive.elapsedMs;
        rows.push(row);
      }
    }
    try { run(...rows); } catch (error) {
      assert.equal(error.coverage.complete, 2);
      return error;
    }
    assert.fail("expected incomplete timing coverage");
  }
  const archive = coverage("archive"), boot = coverage("boot");
  assert.deepEqual(archive.byFirstCheck, boot.byFirstCheck);
  assert.deepEqual(archive.timedOutcomes, boot.timedOutcomes);
  assert.deepEqual(archive.timingCoverageByOutcome.bothFailed,
    {archive: {recorded: 1, timed: 1}, boot: {recorded: 1, timed: 0}});
  assert.deepEqual(boot.timingCoverageByOutcome.bothFailed,
    {archive: {recorded: 1, timed: 0}, boot: {recorded: 1, timed: 1}});
});

test("a timing window counts distinct outcomes by order after pooling", () => {
  const rows = [
    receipt("archive", false, true), receipt("boot", false, true),
    receipt("archive", true, false), receipt("boot", true, false)
  ];
  rows.forEach((row, i) => { row.id = "audit-" + (i + 1); });
  const snapshots = [rows.slice(0, 3), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const counts = () => receiptWindowCoverage(snapshots, 2, 4).timingCoverageByOutcome;
  assert.deepEqual(counts().archiveFailedOnly,
    {archive: {recorded: 0, timed: 0}, boot: {recorded: 1, timed: 1}});
  assert.deepEqual(counts().bootFailedOnly,
    {archive: {recorded: 1, timed: 1}, boot: {recorded: 1, timed: 1}});
  delete rows[2].evidence.archive.elapsedMs;
  assert.deepEqual(counts().bootFailedOnly,
    {archive: {recorded: 1, timed: 0}, boot: {recorded: 1, timed: 1}});
});

test("missing timings for recorded reporting delay stop at the first failure", () => {
  const rows = [];
  const expected = {archive: [], boot: []};
  for (const first of ["archive", "boot"]) {
    for (const archiveOK of [false, true]) {
      for (const bootOK of [false, true]) {
        const row = receipt(first, archiveOK, bootOK);
        const slot = rows.length + 1;
        row.id = "audit-" + slot;
        delete row.evidence.archive.elapsedMs;
        delete row.evidence.boot.elapsedMs;
        expected[first].push(slot);
        if (row.evidence[first].ok) expected[first === "boot" ? "archive" : "boot"].push(slot);
        rows.push(row);
      }
    }
  }
  rows[0].evidence.archive.elapsedMs = 0;
  expected.archive.shift();
  const window = receiptWindowCoverage([{schema: 1, receipts: rows}], 1, 8);
  assert.deepEqual(window.missingReportingDelayTimingSlots, expected);
  assert.equal(window.timingPairs.both, 0);
  assert.throws(() => run(...rows), /paired/i);
});

test("guest startup and review timings preserve the distinction between zero and underflow", () => {
  for (const key of ["bootMs", "latencyMs"]) {
    const parse = token => parseReplaySource('{"' + key + '":' + token + '}');
    for (const token of ["1e-400", "-1e-400"]) {
      assert.throws(() => parse(token), /timing underflow/i);
    }
    assert.equal(parse("0e-400")[key], 0);
    assert.equal(parse("2068")[key], 2068);
  }
});

test("archive byte counts must agree with the fixture before numeric rounding", () => {
  const row = receipt("archive", true, true);
  Object.assign(row.evidence.archive, {bytes: 4459466, runtime: "rust-wasmi-wasip1",
    sha256: "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382"});
  const checkpoint = JSON.stringify({schema: 1, receipts: [row]});
  const score = token => replay(parseReplaySource(checkpoint.replace('"bytes":4459466', '"bytes":' + token)));
  for (const token of ["4459466.0000000001", "44594659999999999e-10"])
    assert.throws(() => score(token), /Fractional archive byte count/);
  for (const token of ["4459466", "4459466.00", "4.459466e6", "445946600e-2"])
    assert.deepEqual(score(token), replay({schema: 1, receipts: [row]}));
});

test("a rounded review total cannot substitute for the frozen timing inputs", () => {
  const train = receipt("archive", true, true);
  const training = [{schema: 1, receipts: [train]}];
  const later = [{schema: 1, receipts: [{...receipt("archive", true, true), id: "audit-2"}]}];
  const reviewed = (archive, boot) =>
    fixtureReview(train, "release.boot", true, 0, "deterministic", {archive, boot});
  train.evidence.review = reviewed(0.1, 0.2);
  const original = freezeFixedOrder(training);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout])
    assert.equal(score(training, later, original).holdoutCases, 1);

  train.evidence.review = reviewed(0.1 + 0.2, 0);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout])
    assert.throws(() => score(training, later, original), /expected freeze/);
});

test("replay preserves exact checkpoint generation and slot claims", () => {
  const checkpoint = JSON.stringify({schema: 1, generation: 1, lastSlot: 1,
    receipts: [receipt("archive", true, true)]});
  for (const field of ["generation", "lastSlot"]) {
    const score = token => replay(parseReplaySource(checkpoint.replace(
      '"' + field + '":1', '"' + field + '":' + token)));
    for (const token of ["1.0000000000000001", "99999999999999999e-17"])
      assert.throws(() => score(token), /Fractional checkpoint/);
    for (const token of ["1", "1.00", "100e-2"])
      assert.deepEqual(score(token), score("1"));
    assert.throws(() => parseReplaySource('{"' + field + '":1e-400}'), /Fractional checkpoint/);
  }
});

test("holdout sensitivity includes sequential plan review before the first probe", () => {
  const train = receipt("archive", true, true);
  const cutoff = 2 * 21600000 + 1000;
  train.verifiedAt = new Date(cutoff).toISOString();
  const training = [{schema: 1, receipts: [train]}];
  const frozen = freezeFixedOrder(training);
  const row = {...receipt("archive", true, true), id: "audit-2"};
  row.verifiedAt = new Date(cutoff + 5).toISOString();
  row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 1;
  const holdout = [{schema: 1, receipts: [row]}];
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic", {archive: 2, boot: 2});
    const overlap = score(training, holdout, frozen);
    assert.deepEqual(overlap.startedBeforeTrainingCompletion, [row.id]);
    assert.equal(overlap.excludingProvenOverlap.cases, 0);
    row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic", {archive: 2, boot: 1.75});
    const uncertain = score(training, holdout, frozen);
    assert.equal(uncertain.startedBeforeTrainingCompletion, undefined);
    assert.notEqual(uncertain.holdoutInputsSha256, overlap.holdoutInputsSha256);
  }
});

test("sparse ledger generations place intervening outcomes inside a candidate window", () => {
  const row = (slot, archiveOK) => ({...receipt("archive", archiveOK, true), id: "audit-" + slot});
  const early = {schema: 1, generation: 1, lastSlot: 10, receipts: [row(10, false)]};
  const middle = {schema: 1, receipts: [row(50, true)]};
  const tail = {schema: 1, generation: 68, lastSlot: 163,
    receipts: Array.from({length: 64}, (_, i) => row(100 + i, true))};
  const field = tail.receipts[0];
  field.evidence.delivery = {status: "canary", candidate: 1, digest: "ab".repeat(32)};
  field.evidence.review = fixtureReview(field, "release.boot");
  const evaluate = () => replayWindow([tail, middle, early], 100, 100);
  // The field receipt is generation 5. The intervening archive pass rules out four failures.
  assert.throws(evaluate, /order contradicts.*history/);
  middle.receipts[0].evidence.archive.ok = false;
  assert.equal(evaluate().cases, 1);
  // At generation 7 both known observations could precede the four unseen failures.
  middle.receipts[0].evidence.archive.ok = true;
  tail.generation = 70;
  assert.equal(evaluate().cases, 1);
});

test("field replay preserves the integer identity of the submitted candidate", () => {
  const row = receipt("archive", true, true);
  row.evidence.delivery = {status: "canary", digest: "ab".repeat(32), candidate: 1};
  row.evidence.review = fixtureReview(row, "release.boot");
  const bytes = JSON.stringify({schema: 1, receipts: [row]});
  const score = literal => replay(parseReplaySource(bytes.replace('"candidate":1', '"candidate":' + literal)));
  assert.equal(score("10e-1").cases, 1);
  assert.throws(() => score("1.00000000000000001"), /Fractional field candidate/);
  assert.throws(() => score("1e-400"), /Fractional field candidate/);
});

test("guest startup observations remain descriptive when full boot timing is missing", () => {
  const rows = [4, 0, 8, 2].map((bootMs, index) => {
    const row = {...receipt("archive", true, true), id: "audit-" + (index + 1)};
    delete row.evidence.boot.elapsedMs;
    row.evidence.boot.bootMs = bootMs;
    return row;
  });
  const assess = expected => {
    const snapshot = {schema: 1, receipts: rows};
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.timedObservedDelayMs, null);
      assert.deepEqual(error.guestStartupWithoutFullBoot, expected);
      return true;
    });
  };
  assess({cases: 4, medianMs: 3, p95Ms: 8, slowest: {receiptId: "audit-3", bootMs: 8}});
  rows[0].evidence.boot.elapsedMs = 5;
  delete rows[0].evidence.archive.elapsedMs;
  assess({cases: 3, medianMs: 2, p95Ms: 8, slowest: {receiptId: "audit-3", bootMs: 8}});
  for (const row of rows) delete row.evidence.boot.bootMs;
  assess({cases: 0, medianMs: null, p95Ms: null, slowest: null});
  // With 20 distinct observations the nearest-rank p95 excludes the one outlier.
  rows.length = 0;
  for (let i = 1; i <= 20; i++) {
    const row = {...receipt("archive", true, true), id: "audit-" + i};
    delete row.evidence.boot.elapsedMs;
    row.evidence.boot.bootMs = i === 2 ? 8990 : 1500;
    rows.push(row);
  }
  assess({cases: 20, medianMs: 1500, p95Ms: 1500, slowest: {receiptId: "audit-2", bootMs: 8990}});
  rows[0].evidence.boot.bootMs = 8990;
  assess({cases: 20, medianMs: 1500, p95Ms: 8990, slowest: {receiptId: "audit-1", bootMs: 8990}});
});

test("an incomplete pair retains the diagnostic time left after both review steps", () => {
  const row = receipt("archive", true, true);
  row.verifiedAt = new Date(21600000).toISOString();
  row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic",
    {archive: 0.7, boot: 0.3});
  row.evidence.archive.elapsedMs = 0;
  delete row.evidence.boot.elapsedMs;
  // The two binary64 review terms sum exactly to 1 - 2^-54 ms.
  const available = 2 ** -54;
  assert.throws(() => run(row), error => {
    assert.equal(error.coverage.missingBoot, 1);
    assert.equal(error.retainedReportingDelayUpperMs, available);
    return true;
  });
  row.evidence.boot.elapsedMs = available / 2;
  assert.equal(run(row).observedDelayMs, available / 2);
  row.evidence.boot.elapsedMs = available;
  assert.throws(() => run(row), error => error.timingInterval.availableUpperMs === available);
});

test("a known probe and review jointly bound the missing probe before rounding", () => {
  const available = 2 ** -54;
  for (const missing of ["archive", "boot"]) {
    const row = receipt("archive", missing === "archive", missing === "boot");
    const known = missing === "archive" ? "boot" : "archive";
    row.verifiedAt = new Date(21600000).toISOString();
    row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic",
      {archive: 0.3, boot: 0});
    row.evidence[known].elapsedMs = 0.7;
    delete row.evidence[missing].elapsedMs;
    assert.throws(() => run(row), error => {
      assert.equal(error.coverage.complete, 0);
      if (missing === "archive") assert.equal(error.fixedOrderSavingsUpperMs.bootFirst, available);
      else assert.equal(error.fixedOrderSavingsLowerMs.bootFirst, -available);
      return true;
    });
    row.evidence[missing].elapsedMs = available / 2;
    assert.equal(run(row).cases, 1);
    row.evidence[missing].elapsedMs = available;
    assert.throws(() => run(row), /slot interval/);
  }
});

test("partial boot evidence bounds v1 cost error across all retained cases", () => {
  const rows = [1, 2, 3, 4].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  for (const row of rows) {
    delete row.evidence.archive.elapsedMs;
    delete row.evidence.boot.elapsedMs;
  }
  rows[0].evidence.boot.bootMs = 12; // Full duration is at least 11.5 ms.
  rows[1].evidence.boot.bootMs = 2;  // Full duration could still equal v1.
  rows[2].evidence.boot.elapsedMs = 1; // A measured duration below v1 also contributes.
  const snapshots = [rows.slice(0, 3), rows.slice(2)].map(receipts => ({schema: 1, receipts}));
  assert.throws(() => replayHistory(snapshots), error => {
    assert.equal(error.coverage.total, 4);
    assert.equal(error.timedObservedDelayMs, null);
    assert.equal(error.v1BootMeanAbsoluteErrorLowerMs, (6.5 + 4) / 4);
    assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 1, upper: 3});
    return true;
  });
});

test("the remaining slot time can exclude the modeled boot cost in either order", () => {
  for (const first of ["archive", "boot"]) {
    const row = receipt(first, true, true);
    row.verifiedAt = new Date(21600000 + 10).toISOString();
    row.evidence.archive.elapsedMs = 8;
    delete row.evidence.boot.elapsedMs;
    // Completion before 11 ms leaves less than 3 ms for a modeled 5 ms boot.
    assert.throws(() => run(row), error => {
      assert.equal(error.coverage.missingBoot, 1);
      assert.equal(error.timedObservedDelayMs, null);
      assert.equal(error.v1BootMeanAbsoluteErrorLowerMs, 2);
      return true;
    });
  }
});

test("a measured boot at v1 cost and a slot ceiling at v1 cost exclude underestimation", () => {
  const rows = [1, 2].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  rows[0].evidence.boot.elapsedMs = 5;
  delete rows[0].evidence.archive.elapsedMs;
  rows[1].verifiedAt = new Date(2 * 21600000 + 10).toISOString();
  rows[1].evidence.archive.elapsedMs = 6;
  delete rows[1].evidence.boot.elapsedMs;
  assert.throws(() => run(...rows), error => {
    assert.equal(error.coverage.complete, 0);
    assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 0, upper: 0});
    return true;
  });
});

test("boot error and underestimate count use the same unrounded slot budget", () => {
  for (const residual of [Number.EPSILON, 3 * Number.EPSILON]) {
    const row = receipt("archive", true, true);
    row.verifiedAt = new Date(21600000 + 5).toISOString();
    row.evidence.archive.elapsedMs = 1 + residual;
    delete row.evidence.boot.elapsedMs;
    // The exclusive 6 ms boundary leaves less than 5 - residual ms for boot.
    assert.throws(() => run(row), error => {
      assert.equal(error.coverage.complete, 0);
      assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 0, upper: 0});
      assert.equal(error.v1BootMeanAbsoluteErrorLowerMs, residual);
      return true;
    });
  }
});

test("opposite reporting errors cannot cancel when the second probe timing is missing", () => {
  const rows = [14, 34].map((elapsedMs, index) => {
    const row = {...receipt("archive", false, true), id: "audit-" + (index + 1)};
    row.evidence.archive.elapsedMs = elapsedMs;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  assert.throws(() => run(...rows), error => {
    assert.equal(error.coverage.complete, 0);
    assert.equal(error.retainedReportingDelayLowerMs, error.v1ModeledDelayMs);
    assert.equal(error.v1ReportingDelayMeanAbsoluteErrorLowerMs, 10);
    return true;
  });
});

test("receipt deadline bounds v1 reporting error with an unmeasured first probe", () => {
  for (const [first, second, firstFailedError] of [["archive", "boot", 21.5], ["boot", "archive", 2.5]]) {
    for (const firstPassed of [true, false]) {
      const row = receipt(first, true, true);
      row.verifiedAt = new Date(21600000 + 4).toISOString();
      delete row.evidence[first].elapsedMs;
      row.evidence[first].ok = firstPassed;
      row.evidence[second].elapsedMs = 2.5;
      // Both probes finish before 5 ms. A first failure reports before 2.5 ms.
      assert.throws(() => run(row), error => {
        assert.equal(error.coverage.complete, 0);
        assert.equal(error.timedObservedDelayMs, null);
        assert.equal(error.v1ReportingDelayMeanAbsoluteErrorLowerMs, firstPassed ? 24 : firstFailedError);
        return true;
      });
    }
  }
});

test("checkpoint replay identifies the input containing a full duration that rounded to zero", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-checkpoint-underflow-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const valid = JSON.stringify({schema: 1, receipts: [receipt("archive", true, true)]});
  const invalid = valid.replace('"elapsedMs":13.25', '"elapsedMs":1e-400');
  const inputSha256 = createHash("sha256").update(invalid).digest("hex");
  writeFileSync(join(dir, "valid.json"), valid);
  writeFileSync(join(dir, "invalid.json"), invalid);
  for (const inputs of [["invalid.json"], ["valid.json", "invalid.json"]]) {
    const result = spawnSync(process.execPath, [cli, ...inputs], {cwd: dir, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {error: "duration-underflow", key: "elapsedMs",
      inputIndex: inputs.length - 1, inputSha256});
  }
});

test("incomplete pairs bound archive prediction error from measured time or remaining budget", () => {
  for (const first of ["archive", "boot"]) {
    const rows = [1, 2, 3].map(slot => ({...receipt(first, true, true), id: "audit-" + slot}));
    // 30 ms observed against 24 ms modeled: 6 ms absolute error.
    rows[0].evidence.archive.elapsedMs = 30;
    delete rows[0].evidence.boot.elapsedMs;
    // Both probes finished before 20 ms. A 5 ms boot leaves under 15 ms for archive.
    rows[1].verifiedAt = new Date(2 * 21600000 + 19).toISOString();
    rows[1].evidence.boot.elapsedMs = 5;
    delete rows[1].evidence.archive.elapsedMs;
    // No ceiling or measured archive time: zero guaranteed discrepancy.
    delete rows[2].evidence.archive.elapsedMs;
    assert.throws(() => run(...rows), error => {
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.timedObservedDelayMs, null);
      assert.equal(error.v1ArchiveMeanAbsoluteErrorLowerMs, (6 + 9) / 3);
      return true;
    });
  }
});

test("incomplete replay identifies the earliest receipt proving the largest v1 delay error", () => {
  const rows = [24, 10, 38].map((elapsedMs, index) => {
    const row = {...receipt("archive", false, true), id: "audit-" + (index + 1)};
    row.evidence.archive.elapsedMs = elapsedMs;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  const witness = sample => {
    let result;
    assert.throws(() => run(...sample), error => {
      assert.equal(error.coverage.complete, 0);
      result = error.largestV1ReportingDelayErrorLower;
      return true;
    });
    return result;
  };
  assert.equal(witness(rows.slice(0, 1)), null);
  assert.deepEqual(witness(rows), {receiptId: "audit-2", absoluteErrorLowerMs: 14});
  delete rows[2].evidence.archive.elapsedMs;
  rows[2].verifiedAt = new Date(3 * 21600000 + 4).toISOString();
  rows[2].evidence.boot.elapsedMs = 2;
  assert.deepEqual(witness(rows), {receiptId: "audit-3", absoluteErrorLowerMs: 21});
});

test("incomplete timings bound how many reporting delays v1 underestimated", () => {
  const rows = Array.from({length: 5}, (_, index) => {
    const row = {...receipt("archive", false, true), id: "audit-" + (index + 1)};
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  // Exact first failure times: one underestimate, one match, one overestimate.
  [30, 24, 12].forEach((elapsedMs, index) => { rows[index].evidence.archive.elapsedMs = elapsedMs; });
  delete rows[3].evidence.archive.elapsedMs;
  delete rows[4].evidence.archive.elapsedMs;
  // Slot four must finish before 24 ms. Slot five has no recorded deadline.
  rows[3].verifiedAt = new Date(4 * 21600000 + 23).toISOString();
  assert.throws(() => run(...rows), error => {
    assert.equal(error.coverage.complete, 0);
    assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 1, upper: 2});
    return true;
  });
});

test("the incomplete replay gain ceiling retains small unavoidable delays across receipts", () => {
  const unavoidable = [80000000, ...Array(8).fill(5e-9)];
  const rows = unavoidable.map((elapsedMs, i) => {
    const row = receipt("archive", false, true);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = elapsedMs;
    return row;
  });
  const missing = receipt("archive", true, false);
  missing.id = "audit-10";
  delete missing.evidence.archive.elapsedMs;
  missing.evidence.boot.elapsedMs = 0;
  assert.throws(() => run(...rows, missing), error => {
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 86400000);
    assert.equal(error.retainedFixedDurationGainUpperFraction, 86400000 / (166400000 + 4e-8));
    return true;
  });
});

test("prioritize the missing timing that could reveal the largest swap penalty", () => {
  for (const first of ["archive", "boot"]) {
    const failure = receipt(first, false, false);
    const [a, b] = failure.evidence.order;
    failure.evidence[a].elapsedMs = 8;
    delete failure.evidence[b].elapsedMs;
    failure.verifiedAt = new Date(21600000 + 27).toISOString();
    const single = structuredClone(failure);
    single.id = "audit-2";
    single.verifiedAt = new Date(2 * 21600000 + 25).toISOString();
    single.evidence[b].ok = true;
    const snapshot = {schema: 1, receipts: [failure, single]};
    const check = expected => assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.deepEqual(error.widestRegressionInterval, expected);
      return true;
    });
    check({id: "audit-2", widthMs: 18});
    single.evidence[b].elapsedMs = 10;
    check({id: "audit-1", widthMs: 12});
    failure.evidence[a].ok = true;
    check(null);
  }
});

test("missing checkpoint reports the failed input index without emitting a partial score", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-missing-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const valid = join(dir, "timed.json");
  const absent = join(dir, "private-path.json");
  writeFileSync(valid, JSON.stringify({schema: 1, receipts: [receipt("archive", true, true)]}));
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  for (const args of [[absent], [valid, absent], ["--window", "1", "2", valid, absent]]) {
    const result = spawnSync(process.execPath, [cli, ...args], {encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      error: "replay-input-unavailable", input: "checkpoint",
      inputIndex: args.includes(valid) ? 1 : 0, code: "ENOENT"
    });
  }
});

test("consecutive slots extend a known generation into partial timing snapshots", () => {
  const row = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const first = row(70000);
  const middle = row(70001);
  const active = row(70002);
  active.evidence.delivery = {status: "active", candidate: 3, digest: "ab".repeat(32)};
  active.evidence.review = fixtureReview(active, "release.boot");
  const origin = {schema: 1, generation: 1, lastSlot: 70000, receipts: [first]};
  const partial = {schema: 1, receipts: [middle, active]};
  assert.throws(() => replayWindow([partial, origin], 70002, 70002), /active.*prior/);
  // Removing the middle slot leaves room for a canary in the missing history.
  assert.equal(replayWindow([origin, {schema: 1, receipts: [active]}], 70002, 70002).cases, 1);
  middle.evidence.delivery = {...active.evidence.delivery, status: "canary"};
  middle.evidence.review = fixtureReview(middle, "release.boot");
  assert.equal(replayWindow([partial, origin], 70002, 70002).cases, 1);
});

test("a fully accounted generation gap excludes an unseen canary across missed slots", () => {
  const row = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const origin = {schema: 1, generation: 1, lastSlot: 70000, receipts: [row(70000)]};
  const active = row(70006);
  active.evidence.delivery = {status: "active", candidate: 3, digest: "ab".repeat(32)};
  active.evidence.review = fixtureReview(active, "release.boot");
  const partial = {schema: 1, receipts: [active]};
  const later = {schema: 1, generation: 66, lastSlot: 70163,
    receipts: Array.from({length: 64}, (_, i) => row(70100 + i))};
  const score = () => replayWindow([later, partial, origin, partial], 70006, 70006);
  // The later checkpoint starts at generation three. The only intervening
  // receipt must be generation two even though the wall clock skipped slots.
  assert.throws(score, /active.*prior/);
  later.generation++;
  assert.equal(score().cases, 1); // One unseen generation could contain a canary.
  later.generation--;
  active.evidence.delivery.status = "canary";
  assert.equal(score().cases, 1);
});

test("rank incomplete delay bounds before rounding the error shown to the operator", () => {
  const rows = [1, 2].map(slot => {
    const row = {...receipt("archive", false, true), id: "audit-" + slot};
    delete row.evidence.archive.elapsedMs;
    row.verifiedAt = new Date(slot * 21600000 + 4).toISOString();
    row.evidence.boot.elapsedMs = 0.1;
    return row;
  });
  function witness(...sample) {
    let result;
    assert.throws(() => run(...sample), error => {
      assert.equal(error.coverage.complete, 0);
      result = error.largestV1ReportingDelayErrorLower;
      return true;
    });
    return result;
  }
  // A longer second check leaves less time for the first failure.
  rows[1].evidence.boot.elapsedMs = 0.1000000000000001;
  assert.equal(witness(rows[0]).absoluteErrorLowerMs, witness(rows[1]).absoluteErrorLowerMs);
  assert.equal(witness(...rows).receiptId, "audit-2");
  // A rounded guest startup gives a lower bound on a successful boot.
  for (const row of rows) {
    delete row.verifiedAt;
    delete row.evidence.boot.elapsedMs;
    row.evidence.boot.bootMs = 5000;
    row.evidence.archive.ok = true;
    row.evidence.archive.elapsedMs = 0.1;
  }
  rows[1].evidence.archive.elapsedMs = 0.1000000000001;
  assert.equal(witness(rows[0]).absoluteErrorLowerMs, witness(rows[1]).absoluteErrorLowerMs);
  assert.equal(witness(...rows).receiptId, "audit-2");
  rows[1].evidence.archive.elapsedMs = 0.1;
  assert.equal(witness(...rows).receiptId, "audit-1");
});

test("startup changes distinguish adjacent slots from gaps without bridging incomparable receipts", () => {
  const rows = [[1, 1500], [12, 8990], [13, 4771], [14, 4871], [15, 4971]].map(([slot, ms]) => {
    const row = {...receipt("archive", true, true), id: "audit-" + slot};
    delete row.evidence.boot.elapsedMs;
    row.evidence.boot.bootMs = ms;
    return row;
  });
  const changes = () => {
    const early = {schema: 1, receipts: rows.slice(0, 3)};
    const late = {schema: 1, receipts: rows.slice(2)};
    let result;
    assert.throws(() => replayHistory([late, early, late]), error => {
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.observedDelayMs, undefined);
      result = error.guestStartupChanges;
      return true;
    });
    return result;
  };
  assert.deepEqual(changes(), {
    adjacent: {pairs: 3,
      largestIncrease: {from: "audit-13", to: "audit-14", deltaMs: 100},
      largestDecrease: {from: "audit-12", to: "audit-13", deltaMs: -4219}},
    acrossGaps: {pairs: 1,
      largestIncrease: {from: "audit-1", to: "audit-12", deltaMs: 7490,
        missingSlots: 10, missingCommittedCountBounds: {lower: 0, upper: 10}},
      largestDecrease: null}
  });
  const middle = rows[2].evidence;
  middle.order = ["boot", "archive"];
  assert.equal(changes().adjacent.pairs, 1);
  middle.order = ["archive", "boot"];
  middle.archive.ok = false;
  assert.equal(changes().adjacent.pairs, 1);
  middle.archive.ok = true;
  delete middle.boot.bootMs;
  assert.equal(changes().adjacent.pairs, 1);
  assert.equal(changes().acrossGaps.pairs, 1);
});

test("the same startup gap can span zero, one or an uncertain number of missing commits", () => {
  function row(slot, ms) {
    const r = {...receipt("archive", true, true), id: "audit-" + slot};
    delete r.evidence.boot.elapsedMs;
    r.evidence.boot.bootMs = ms;
    return r;
  }
  const early = {schema: 1, generation: 1, lastSlot: 1, receipts: [row(1, 1500)]};
  const late = {schema: 1, generation: 65, lastSlot: 75,
    receipts: Array.from({length: 64}, (_, i) => row(12 + i, 8990))};
  function check(snapshots, lower, upper, from = 1) {
    const expected = {lower, upper};
    assert.deepEqual(receiptWindowCoverage(snapshots, from, 12).missingCommittedCountBounds, expected);
    assert.throws(() => replayHistory(snapshots), error => {
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.observedDelayMs, undefined);
      assert.deepEqual(error.guestStartupChanges.acrossGaps.largestIncrease, {
        from: "audit-" + from, to: "audit-12", deltaMs: 7490,
        missingSlots: 11 - from, missingCommittedCountBounds: expected
      });
      return true;
    });
  }
  check([late, early, late], 0, 0);
  late.generation++;
  check([late, early], 1, 1);
  // One omitted commit could fall on either side of a partial snapshot.
  late.generation++;
  check([late, {schema: 1, receipts: [row(4, 1500)]}, early], 0, 1, 4);
  delete late.generation;
  check([early, late], 0, 10);
  const completeLedger = {schema: 1, generation: 2, lastSlot: 12,
    receipts: [row(1, 8990), row(12, 1500)]};
  assert.throws(() => replay(completeLedger), error => {
    assert.deepEqual(error.guestStartupChanges.acrossGaps.largestDecrease, {
      from: "audit-1", to: "audit-12", deltaMs: -7490, missingSlots: 10,
      missingCommittedCountBounds: {lower: 0, upper: 0}
    });
    return true;
  });
});

test("retained reporting p95 ranks all receipts and stops at the first failure", () => {
  const rows = Array.from({length: 20}, (_, i) => {
    const row = {...receipt("archive", true, true), id: "audit-" + (i + 1)};
    row.evidence.archive.elapsedMs = 4;
    row.evidence.boot.elapsedMs = 6;
    return row;
  });
  const failed = rows[18], slow = rows[19];
  failed.evidence.archive = {ok: false, elapsedMs: 100};
  failed.evidence.boot = {ok: true, bootMs: 9000};
  slow.evidence.boot = {ok: true, bootMs: 151};
  const check = (lowerMs, upperMs) => {
    const snapshot = {schema: 1, receipts: rows};
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.coverage.complete, 18);
      assert.equal(error.observedDelayMs, undefined);
      assert.deepEqual(error.retainedReportingDelayP95,
        {cases: 20, rank: 19, lowerMs, upperMs, v1ModeledMs: 29});
      return true;
    });
  };
  // The 9 s startup runs after the failure. Only the other slow row exceeds 100 ms.
  check(100, 100);
  delete failed.evidence.archive.elapsedMs;
  failed.verifiedAt = new Date(19 * 21600000 + 9079).toISOString();
  // Reserve at least 8999.5 ms for boot within the exclusive 9080 ms budget.
  check(10, 80.5);
  delete failed.verifiedAt;
  failed.evidence.archive = {ok: true, elapsedMs: 1};
  slow.verifiedAt = new Date(20 * 21600000 + 200).toISOString();
  check(154.5, 201);
});

test("one recovered reporting time can lower p95 only across a rank boundary", () => {
  const rows = Array.from({length: 20}, (_, i) => {
    const row = {...receipt("archive", true, true), id: "audit-" + (i + 1)};
    row.evidence.archive.elapsedMs = 4;
    row.evidence.boot.elapsedMs = 6;
    return row;
  });
  const failed = rows[18], slow = rows[19];
  failed.evidence.archive = {ok: false};
  failed.evidence.boot = {ok: true, bootMs: 10};
  failed.verifiedAt = new Date(19 * 21600000 + 109).toISOString();
  slow.evidence.boot = {ok: true, bootMs: 110};
  slow.verifiedAt = new Date(20 * 21600000 + 199).toISOString();
  const check = expected => {
    const snapshot = {schema: 1, receipts: rows};
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.observedDelayMs, undefined);
      assert.deepEqual(error.p95UpperRecovery, expected);
      return true;
    });
  };
  // Audit 20 cannot drop below 113.5 ms. Audit 19 reports at the first failure.
  const archive = {id: "audit-19", missing: ["archive"], bestUpperMs: 10};
  check([archive]);
  slow.evidence.boot.bootMs = 20;
  check([archive, {id: "audit-20", missing: ["boot"], bestUpperMs: 23.5}]);
  // A tie just below rank 19 keeps the upper bound fixed after any single recovery.
  rows[17].evidence.archive.elapsedMs = 94.5;
  check([]);
  rows[17].evidence.archive.elapsedMs = 4;
  failed.evidence.archive.elapsedMs = 7;
  check([]);
  // With one receipt the nearest rank is one and both missing checks contribute.
  rows.splice(0, 19);
  delete slow.evidence.archive.elapsedMs;
  check([{id: "audit-20", missing: ["archive", "boot"], bestUpperMs: 19.5}]);
});

test("p95 recovery budgets match exhaustive subsets even when single recoveries tie", () => {
  // Six uncertain reporting times and 14 exact 10 ms receipts. Three deadlines
  // tie at the top. One recovered time cannot change rank 19, but two can.
  const intervals = [[80, 100], [15, 100], [20, 100], [40, 75], [35, 60], [25, 50]];
  const rows = Array.from({length: 20}, (_, i) => {
    const slot = i + 1;
    const row = {...receipt("archive", true, true), id: "audit-" + slot};
    if (i < intervals.length) {
      const [lower, upper] = intervals[i];
      row.evidence.archive.elapsedMs = lower;
      delete row.evidence.boot.elapsedMs;
      row.verifiedAt = new Date(slot * 21600000 + upper - 1).toISOString();
    } else {
      row.evidence.archive.elapsedMs = 4;
      row.evidence.boot.elapsedMs = 6;
    }
    return row;
  });
  const best = Array(intervals.length + 1).fill(Infinity);
  for (let mask = 0; mask < 2 ** intervals.length; mask++) {
    let recovered = 0;
    const bounds = intervals.map(([lower, upper], i) => {
      if (!(mask & (1 << i))) return upper;
      recovered++;
      return lower;
    });
    const rank19 = [...bounds, ...Array(14).fill(10)].sort((a, b) => a - b)[18];
    best[recovered] = Math.min(best[recovered], rank19);
  }
  assert.deepEqual(best, [100, 100, 75, 60, 50, 40, 40]);
  const snapshot = {schema: 1, receipts: rows};
  assert.throws(() => replayHistory([snapshot, snapshot]), error => {
    assert.deepEqual(error.p95UpperRecovery, []);
    assert.equal(error.observedDelayMs, undefined);
    // Each of these six reporting times lacks exactly one measurement.
    assert.deepEqual(error.p95UpperRecoveryByTimingBudget, error.p95UpperRecoveryByBudget.map(
      ({receiptsNeeded, bestUpperMs}) => ({timingsNeeded: receiptsNeeded, bestUpperMs})));
    assert.deepEqual(error.p95UpperRecoveryByBudget, [
      {receiptsNeeded: 2, bestUpperMs: 75},
      {receiptsNeeded: 3, bestUpperMs: 60},
      {receiptsNeeded: 4, bestUpperMs: 50},
      {receiptsNeeded: 5, bestUpperMs: 40}
    ]);
    return true;
  });
});

test("complete reporting p95 ranks observed and v1 delays independently on unique audits", () => {
  // Eighteen boot failures report at 6 ms (v1 5). The last two trade places
  // between measured and modeled order. An expensive second probe after a
  // failure must never contribute to the recorded reporting delay.
  const rows = Array.from({length: 20}, (_, i) => {
    const row = i < 18 ? receipt("boot", true, false) : receipt("archive", i === 19, true);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = i < 18 ? 600 : i === 18 ? 32 : 7;
    row.evidence.boot.elapsedMs = i < 18 ? 6 : i === 18 ? 600 : 5;
    return row;
  });
  const history = [rows.slice(0, 19), rows.slice(17)].map(receipts => ({schema: 1, receipts}));
  delete rows[18].evidence.boot.elapsedMs;
  assert.throws(() => replayHistory(history), error => {
    assert.deepEqual(error.retainedReportingDelayP95,
      {cases: 20, rank: 19, lowerMs: 12, upperMs: 12, v1ModeledMs: 24});
    assert.equal(error.reportingDelayP95, undefined);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  rows[18].evidence.boot.elapsedMs = 600;
  const score = replayHistory(history);
  assert.equal(score.observedDelayMs, 152);
  assert.equal(score.v1ModeledDelayMs, 143);
  assert.deepEqual(score.reportingDelayP95, {rank: 19, observedMs: 12, v1ModeledMs: 24});
  assert.deepEqual(replayWindow(history, 19, 20).reportingDelayP95,
    {rank: 2, observedMs: 32, v1ModeledMs: 29});
});

test("matching totals and p95 can hide large paired reporting errors", () => {
  // Eighteen exact samples plus two swapped first failure durations.
  // Both distributions are identical, but two of twenty errors are 19 ms.
  const rows = Array.from({length: 20}, (_, i) => {
    const row = i === 19 ? receipt("boot", true, false) : receipt("archive", i < 18, true);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = i === 18 ? 5 : 24;
    row.evidence.boot.elapsedMs = i === 19 ? 24 : 5;
    return row;
  });
  const history = [rows.slice(0, 19), rows.slice(17)].map(receipts => ({schema: 1, receipts}));
  const score = replayHistory(history);
  assert.equal(score.observedDelayMs, score.v1ModeledDelayMs);
  assert.deepEqual(score.reportingDelayP95, {rank: 19, observedMs: 29, v1ModeledMs: 29});
  assert.equal(score.v1ReportingDelayAbsoluteErrorP95Ms, 19);
  assert.equal(replayWindow(history, 1, 18).v1ReportingDelayAbsoluteErrorP95Ms, 0);

  const checkBound = expected => assert.throws(() => replayHistory(history), error => {
    assert.equal(error.v1ReportingDelayAbsoluteErrorP95LowerMs, expected);
    assert.equal(error.v1ReportingDelayAbsoluteErrorP95Ms, undefined);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  // A missing check after the first failure leaves its reporting error known.
  delete rows[19].evidence.archive.elapsedMs;
  checkBound(19);
  // With the failing check also missing, only one large error is certain.
  delete rows[19].evidence.boot.elapsedMs;
  checkBound(0);
});

test("nineteen successful audits can hide the only failure from aggregate p95", () => {
  const rows = Array.from({length: 20}, (_, i) => {
    const row = receipt("archive", true, i !== 19);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = 24;
    row.evidence.boot.elapsedMs = i === 19 ? 1005 : 5;
    return row;
  });
  const history = [rows, rows.slice(18)].map(receipts => ({schema: 1, receipts}));
  const score = replayHistory(history);
  assert.equal(score.v1ReportingDelayAbsoluteErrorP95Ms, 0);
  assert.deepEqual(score.v1FailureDelayAbsoluteErrorP95,
    {cases: 1, rank: 1, lowerMs: 1000, observedMs: 1000});
  assert.equal(replayWindow(history, 1, 19).v1FailureDelayAbsoluteErrorP95, null);

  // Missing archive time cannot erase the 1005 ms already spent on boot.
  delete rows[19].evidence.archive.elapsedMs;
  assert.throws(() => replayHistory(history), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.v1FailureDelayAbsoluteErrorP95,
      {cases: 1, rank: 1, lowerMs: 976, observedMs: null});
    return true;
  });
});

test("a window with no beneficial swaps can still contain forced regressions", () => {
  const rows = [
    receipt("archive", true, true),
    receipt("archive", false, true),
    receipt("boot", false, false),
    receipt("archive", false, false)
  ].map((row, i) => ({...row, id: "audit-" + (i + 1)}));
  // Moving a passing boot ahead of an archive failure adds at least 9.5 ms.
  rows[1].evidence.boot = {ok: true, bootMs: 10};
  // The failing boot must have taken less than 10 ms. Archive took exactly 10.
  rows[2].verifiedAt = new Date(3 * 21600000 + 19).toISOString();
  rows[2].evidence.archive.elapsedMs = 10;
  delete rows[2].evidence.boot.elapsedMs;
  rows[3].evidence.boot.elapsedMs = rows[3].evidence.archive.elapsedMs;
  const history = [rows, rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const read = () => receiptWindowCoverage(history, 1, 4);
  assert.deepEqual(read().committedBeneficialSwapCountBounds, {lower: 0, upper: 0});
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 2, upper: 2});
  rows[2].verifiedAt = new Date(3 * 21600000 + 20).toISOString();
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 1, upper: 2});
  rows[1].evidence.boot = {ok: true, elapsedMs: 0};
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 0, upper: 1});
  assert.throws(() => replayHistory(history), /paired check durations/);
});

test("one known duration can prove v1 reversals in either recorded order", () => {
  const rows = ["archive", "boot", "archive", "boot"].map((first, i) => {
    const row = receipt(first, false, false);
    row.id = "audit-" + (i + 1);
    // The first two deadlines exclude a 10 + 10 ms tie. The third permits it.
    row.verifiedAt = new Date((i + 1) * 21600000 + (i < 2 ? 19 : 20)).toISOString();
    row.evidence.boot.elapsedMs = 10;
    delete row.evidence.archive.elapsedMs;
    return row;
  });
  rows[3].evidence.archive.elapsedMs = 10;
  const history = [rows, rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const read = () => receiptWindowCoverage(history, 1, 5).recordedJointFailureV1Reversals;
  assert.deepEqual(read(), {lower: 2, upper: 3, unresolvedSlots: [3]});
  assert.throws(() => replayHistory(history), /paired check durations/);

  for (const row of rows.slice(0, 2)) row.evidence.archive.elapsedMs = 9;
  for (const elapsed of [9, 10, 10.5]) {
    rows[2].evidence.archive.elapsedMs = elapsed;
    const exact = orderHeadroomHistory(history).jointFailureV1Order.reversed;
    assert.equal(exact, elapsed < 10 ? 3 : 2);
    assert.deepEqual(read(), {lower: exact, upper: exact, unresolvedSlots: []});
  }
});

test("startup comparisons stop at a Debian version change and resume within the new version", () => {
  const rows = [[1, "13.6", 100], [2, "13.7", 9000], [3, "13.7", 8995],
                [5, "13.8", 200], [7, "13.8", 210]].map(([slot, debianVersion, bootMs]) => {
    const row = {...receipt("archive", true, true), id: "audit-" + slot};
    row.evidence.boot = {ok: true, debianVersion, bootMs};
    return row;
  });
  const history = [rows.slice(2), rows.slice(0, 3)].map(receipts => ({schema: 1, receipts}));
  const changes = () => {
    let result;
    assert.throws(() => replayHistory(history), error => {
      assert.equal(error.coverage.complete, 0);
      result = error.guestStartupChanges;
      return true;
    });
    return result;
  };
  assert.deepEqual(changes(), {
    adjacent: {pairs: 1, largestIncrease: null,
      largestDecrease: {from: "audit-2", to: "audit-3", deltaMs: -5}},
    acrossGaps: {pairs: 1, largestDecrease: null,
      largestIncrease: {from: "audit-5", to: "audit-7", deltaMs: 10,
        missingSlots: 1, missingCommittedCountBounds: {lower: 0, upper: 1}}}
  });
  // A partial record with no version cannot establish a match to a known one.
  delete rows[2].evidence.boot.debianVersion;
  assert.equal(changes().adjacent.pairs, 0);
  assert.equal(changes().acrossGaps.pairs, 1);
});

test("ledger completion times cannot go backwards across partial snapshots", () => {
  const rows = [1, 2, 3].map(slot => {
    const row = {...receipt("archive", true, true), id: "audit-" + slot};
    row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 0;
    return row;
  });
  // Each completion fits its own slot. The middle row has no timestamp.
  const end = 3 * 21600000 + 100;
  rows[0].verifiedAt = new Date(end).toISOString();
  rows[2].verifiedAt = new Date(end - 1).toISOString();
  const full = {schema: 1, generation: 3, lastSlot: 3, receipts: rows};
  // The same timestamps are possible in an unanchored research sample.
  assert.equal(replay({schema: 1, receipts: rows}).cases, 3);
  const early = {schema: 1, generation: 1, lastSlot: 1, receipts: [rows[0]]};
  const late = {schema: 1, generation: 65, lastSlot: 65, receipts: [
    ...rows.slice(1), ...Array.from({length: 62}, (_, i) =>
      ({...receipt("archive", true, true), id: "audit-" + (i + 4)}))
  ]};
  const history = [late, early, late];
  const conflict = error => {
    assert.deepEqual(error.timingInterval, {
      reason: "completion-order", previousReceiptId: "audit-1", receiptId: "audit-3"
    });
    return true;
  };
  for (const check of [() => replay(full), () => replayHistory(history),
                       () => receiptWindowCoverage(history, 2, 3), () => replayWindow(history, 3, 3)])
    assert.throws(check, conflict);
  // Millisecond resolution permits a tie. Pool by slot, not by file order.
  rows[2].verifiedAt = rows[0].verifiedAt;
  assert.equal(replay(full).cases, 3);
  assert.equal(replayHistory(history).cases, 65);
  rows[2].verifiedAt = new Date(end + 1).toISOString();
  assert.equal(replayHistory(history).cases, 65);
});

test("successive ledger audits must fit their sequential work between completions", () => {
  const rows = [1, 2, 3].map(slot => {
    const row = {...receipt("archive", true, true), id: "audit-" + slot};
    row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 0;
    return row;
  });
  const checkpoint = {schema: 1, generation: 3, lastSlot: 3, receipts: rows};
  const end = 3 * 21600000 + 100;
  rows[0].verifiedAt = new Date(end).toISOString();
  rows[2].verifiedAt = new Date(end + 3).toISOString();
  rows[1].evidence.review = fixtureReview(rows[1], "release.boot"); // 2 ms
  rows[1].evidence.archive.elapsedMs = 0.5;
  rows[2].evidence.boot.elapsedMs = 1.5;
  const overlap = error => {
    assert.deepEqual(error.timingInterval, {
      reason: "sequential-overlap", previousReceiptId: "audit-1", receiptId: "audit-3"
    });
    return true;
  };
  // Exactly 4 ms cannot fit before the exclusive end of the fourth millisecond.
  assert.throws(() => replay(checkpoint), overlap);
  assert.throws(() => replayWindow([checkpoint], 3, 3), overlap);
  assert.equal(replay({schema: 1, receipts: rows}).cases, 3);
  // The prior review and first probe still count if the middle time is known.
  rows[1].verifiedAt = new Date(end + 2).toISOString();
  assert.throws(() => replay(checkpoint), overlap);
  rows[2].evidence.boot.elapsedMs = 1.5 - Number.EPSILON;
  assert.equal(replay(checkpoint).cases, 3);
  // Rounded guest startup alone proves a lower bound, never a complete score.
  rows[2].evidence.boot = {ok: true, bootMs: 2};
  assert.throws(() => replay(checkpoint), overlap);
  rows[2].verifiedAt = new Date(end + 4).toISOString();
  assert.throws(() => replay(checkpoint), /paired check durations/);
});

test("pooled timing validation includes a partial receipt with a proven generation", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const first = at(10), middle = at(12), last = at(15);
  const start = 15 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  last.verifiedAt = new Date(start + 117).toISOString();
  // The retained suffix starts at generation 3. The partial row must be
  // generation 2 even though neither of its neighboring slots was recorded.
  const early = {schema: 1, generation: 1, lastSlot: 10, receipts: [first]};
  const partial = {schema: 1, receipts: [middle]};
  const late = {schema: 1, generation: 66, lastSlot: 78,
    receipts: [last, ...Array.from({length: 63}, (_, i) => at(16 + i))]};
  const history = [late, partial, early, partial];
  const conflict = error => {
    assert.deepEqual(error.timingInterval, {
      reason: "sequential-overlap", previousReceiptId: first.id, receiptId: last.id
    });
    return true;
  };
  // Two 59 ms pairs cannot fit strictly before the 118 ms boundary.
  assert.equal(replayHistory([late, early]).cases, 65);
  assert.throws(() => replayHistory(history), conflict);
  assert.throws(() => replayWindow(history, 15, 15), conflict);
  assert.throws(() => receiptWindowCoverage(history, 15, 15), conflict);
  // One more millisecond permits both pairs. Overlap never counts the row twice.
  last.verifiedAt = new Date(start + 118).toISOString();
  const score = replayHistory(history);
  assert.equal(score.cases, 66);
  assert.equal(score.observedDelayMs, 66 * 59);
  assert.equal(score.v1ModeledDelayMs, 66 * 29);
});

test("consecutive partial successors carry timing beyond the last checkpoint", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const first = at(10), middle = at(11), last = at(12);
  const start = 12 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  last.verifiedAt = new Date(start + 117).toISOString();
  const anchor = {schema: 1, generation: 1, lastSlot: 10, receipts: [first]};
  const partial = {schema: 1, receipts: [middle, last]};
  const history = [partial, anchor, partial];
  const overlap = error => {
    assert.deepEqual(error.timingInterval, {
      reason: "sequential-overlap", previousReceiptId: first.id, receiptId: last.id
    });
    return true;
  };
  assert.throws(() => replayHistory(history), overlap);
  assert.throws(() => receiptWindowCoverage(history, 12, 12), overlap);
  assert.throws(() => replayWindow(history, 12, 12), overlap);
  last.verifiedAt = new Date(start + 118).toISOString();
  const score = replayHistory(history);
  assert.equal(score.cases, 3);
  assert.equal(score.observedDelayMs, 177);
  assert.equal(score.v1ModeledDelayMs, 87);
  // A skipped slot after the anchor leaves the next generation uncertain.
  first.id = "audit-9";
  anchor.lastSlot = 9;
  last.verifiedAt = new Date(start + 117).toISOString();
  assert.equal(replayHistory(history).cases, 3);
});

test("failure p95 requires all failure reporting times, even when pairs are incomplete", () => {
  const pass = receipt("archive", true, true);
  const joint = {...receipt("boot", false, false), id: "audit-2"};
  const second = {...receipt("archive", true, false), id: "audit-3"};
  const snapshot = {schema: 1, receipts: [pass, joint, second]};
  delete pass.evidence.boot.elapsedMs;
  const check = observedMs => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.ok(error.coverage.complete < error.coverage.total);
    assert.deepEqual(error.v1FailureDelayAbsoluteErrorP95,
      {cases: 2, rank: 2, lowerMs: 40.75, observedMs});
    return true;
  };
  // The passing row is outside the failure sample.
  assert.throws(() => replay(snapshot), check(40.75));
  // A first failure ends reporting before the second check.
  delete joint.evidence.archive.elapsedMs;
  assert.throws(() => replayHistory([snapshot, snapshot]), check(40.75));
  assert.throws(() => replayWindow([snapshot], 2, 3), check(40.75));
  // Even if the lower bound stays the same, an unknown second failure
  // duration could move the percentile above the largest measured error.
  delete second.evidence.boot.elapsedMs;
  assert.throws(() => replay(snapshot), check(null));
});

test("a late ledger completion can rule out a tie on the next joint failure", () => {
  const prior = receipt("archive", true, true);
  const joint = {...receipt("boot", false, false), id: "audit-2"};
  const start = 2 * 21600000 + 100;
  prior.verifiedAt = new Date(start).toISOString();
  joint.verifiedAt = new Date(start + 19).toISOString();
  joint.evidence.boot.elapsedMs = 10;
  delete joint.evidence.archive.elapsedMs;
  const anchor = {schema: 1, generation: 1, lastSlot: 1, receipts: [prior]};
  const partial = {schema: 1, receipts: [joint]};
  const read = () => receiptWindowCoverage([partial, anchor, partial], 2, 2);
  // The earlier completion lies outside the requested window. Less than
  // 20 ms remains for the two probes, so archive must be faster than boot.
  assert.deepEqual(read().recordedJointFailureV1Reversals, {lower: 1, upper: 1, unresolvedSlots: []});
  assert.deepEqual(read().committedBeneficialSwapCountBounds, {lower: 1, upper: 1});
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 0, upper: 0});
  assert.throws(() => replayWindow([anchor, partial], 2, 2), /paired check durations/);
  joint.evidence.order.reverse();
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 1, upper: 1});
  const unresolved = {lower: 0, upper: 1, unresolvedSlots: [2]};
  joint.verifiedAt = new Date(start + 20).toISOString();
  assert.deepEqual(read().recordedJointFailureV1Reversals, unresolved);
  joint.verifiedAt = new Date(start + 19).toISOString();
  delete anchor.generation;
  assert.deepEqual(read().recordedJointFailureV1Reversals, unresolved);
});

test("time occupied by an earlier audit cannot inflate the replay gain ceiling", () => {
  const prior = receipt("archive", true, true);
  const current = {...receipt("archive", true, false), id: "audit-2"};
  const start = 2 * 21600000 + 100;
  prior.verifiedAt = new Date(start).toISOString();
  current.verifiedAt = new Date(start + 11).toISOString();
  delete current.evidence.archive.elapsedMs;
  current.evidence.boot.elapsedMs = 10;
  const checkpoint = {schema: 1, generation: 2, lastSlot: 2, receipts: [prior, current]};
  const anchor = {schema: 1, generation: 1, lastSlot: 1, receipts: [prior]};
  const partial = {schema: 1, receipts: [current]};
  const pooled = [partial, anchor, partial];
  // Less than 12 ms remains for both checks. Moving boot first can
  // save at most 2 ms, even with the earlier audit outside the window.
  const bounded = priorMs => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 2);
    assert.equal(error.retainedReportingDelayUpperMs, priorMs + 12);
    assert.equal(error.retainedFixedDurationGainUpperFraction, 2 / (priorMs + 12));
    assert.equal(error.v1FailureDelayAbsoluteErrorP95.lowerMs, 17);
    assert.equal(error.v1FailureDelayAbsoluteErrorP95.observedMs, null);
    return true;
  };
  assert.throws(() => replay(checkpoint), bounded(59));
  assert.throws(() => replayHistory(pooled), bounded(59));
  assert.throws(() => replayWindow(pooled, 2, 2), bounded(0));
  // Without proven ledger order only the slot opening constrains the start.
  assert.throws(() => replayWindow([partial], 2, 2),
    error => error.retainedFixedDurationGainUpperFraction === 102 / 112);
  current.evidence.archive.elapsedMs = 1.5;
  const score = replayWindow(pooled, 2, 2);
  assert.equal(score.observedDelayMs, 11.5);
  assert.equal(score.v1ModeledDelayMs, 29);
});

test("a later ledger completion reserves its own work before bounding an untimed receipt", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const first = at(1), middle = at(2), last = at(3);
  const start = 3 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  middle.evidence.boot = {ok: false, elapsedMs: 10};
  delete middle.evidence.archive.elapsedMs;
  last.verifiedAt = new Date(start + 70).toISOString();
  const full = {schema: 1, generation: 3, lastSlot: 3, receipts: [first, middle, last]};
  const anchor = {schema: 1, generation: 1, lastSlot: 1, receipts: [first]};
  const partial = {schema: 1, receipts: [middle, last]};
  const pool = [partial, anchor, partial];
  // The outer timestamps allow less than 71 ms. The last pair takes
  // 59 ms, leaving less than 2 ms for archive before the 10 ms boot.
  const check = otherMs => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 2);
    assert.equal(error.retainedReportingDelayUpperMs, otherMs + 12);
    assert.equal(error.retainedFixedDurationGainUpperFraction, 2 / (otherMs + 12));
    return true;
  };
  assert.throws(() => replay(full), check(118));
  assert.throws(() => replayHistory(pool), check(118));
  assert.throws(() => replayWindow(pool, 2, 2), check(0));
  // A later receipt cannot tighten the bound without proof of ledger order.
  assert.throws(() => replayWindow([partial], 2, 2),
    error => error.retainedFixedDurationSavingsUpperMs === 86400000);
  middle.evidence.archive.ok = false;
  assert.deepEqual(receiptWindowCoverage(pool, 2, 2).recordedJointFailureV1Reversals,
    {lower: 1, upper: 1, unresolvedSlots: []});
  last.verifiedAt = new Date(start + 79).toISOString();
  assert.deepEqual(receiptWindowCoverage(pool, 2, 2).recordedJointFailureV1Reversals,
    {lower: 0, upper: 1, unresolvedSlots: [2]});
  // A tighter timestamp on the middle row still takes precedence.
  middle.verifiedAt = new Date(start + 19).toISOString();
  assert.deepEqual(receiptWindowCoverage(pool, 2, 2).recordedJointFailureV1Reversals,
    {lower: 1, upper: 1, unresolvedSlots: []});
});

test("two missing durations cannot each consume the same ledger interval", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  last.verifiedAt = new Date(start + 84).toISOString();
  // The last audit uses 59 of the available 85 ms. Both failures cost
  // another 20 ms, leaving under 6 ms total for the two unknown archives.
  for (const row of [a, b]) {
    delete row.evidence.archive.elapsedMs;
    row.evidence.boot = {ok: false, elapsedMs: 10};
  }
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const check = otherMs => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 6);
    assert.equal(error.incompleteFixedDurationSavingsUpperMs, 6);
    assert.equal(error.retainedReportingDelayUpperMs, otherMs + 26);
    assert.equal(error.retainedFixedDurationGainUpperFraction, 6 / (otherMs + 26));
    assert.equal(error.fixedOrderSavingsUpperMs.bootFirst, 6);
    return true;
  };
  assert.throws(() => replayWindow([checkpoint, checkpoint], 2, 3), check(0));
  assert.throws(() => replay(checkpoint), check(118));
  assert.throws(() => replayHistory([checkpoint]), check(118));

  for (const row of [a, b]) row.evidence.archive.elapsedMs = 2.5;
  const scored = replayWindow([checkpoint], 2, 3);
  assert.equal(scored.observedDelayMs, 25);
  assert.equal(scored.v1ModeledDelayMs, 58);
});

test("adjacent completion intervals share the middle timestamp uncertainty", () => {
  const receipts = [1, 2, 3, 4, 5, 6, 7].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const start = 7 * 21600000 + 100;
  // The two intervals share a middle timestamp. Together they have
  // less than 171 - 2 * 59 - 4 * 10 = 13 ms of extra time.
  for (const [index, offset] of [[0, 0], [3, 84], [6, 170]])
    receipts[index].verifiedAt = new Date(start + offset).toISOString();
  for (const index of [1, 2, 4, 5]) {
    const e = receipts[index].evidence;
    e.archive = {ok: false, elapsedMs: 10};
    delete e.boot.elapsedMs;
  }
  const checkpoint = {schema: 1, generation: 7, lastSlot: 7, receipts};
  assert.throws(() => replayWindow([checkpoint], 2, 6), error => {
    assert.equal(error.fixedOrderSavingsLowerMs.bootFirst, -13);
    assert.equal(error.fixedOrderSavingsUpperMs.bootFirst, 0);
    assert.equal(error.retainedReportingDelayUpperMs, 99);
    assert.equal(error.retainedFixedDurationSavingsUpperMs, 0);
    return true;
  });
  // Spend 5 ms before the middle timestamp and 7.99 ms after it.
  for (const [index, ms] of [[1, 2], [2, 3], [4, 4], [5, 3.99]])
    receipts[index].evidence.boot.elapsedMs = ms;
  assert.equal(replayWindow([checkpoint], 2, 6).fixedDurationBootFirstMinusArchiveFirstMs.lower, 12.99);
  receipts[5].evidence.boot.elapsedMs = 4;
  assert.throws(() => replayWindow([checkpoint], 2, 6), /Sequential audit work/);
});

test("shared completion time bounds simultaneous swaps without guessing which row wins", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  // Under 99 ms total, with 59 ms for the last audit and 20 ms for
  // two measured failures. Two 10 ms ties cannot both fit.
  last.verifiedAt = new Date(start + 98).toISOString();
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const read = () => receiptWindowCoverage([checkpoint, checkpoint], 2, 3);
  for (const row of [a, b]) {
    row.evidence.archive = {ok: false};
    row.evidence.boot = {ok: false, elapsedMs: 10};
  }
  const capped = {lower: 0, upper: 1};
  const forced = {lower: 1, upper: 2};
  const result = read();
  assert.deepEqual(result.beneficialSwapCountBounds, capped);
  assert.deepEqual(result.committedBeneficialSwapCountBounds, capped);
  assert.deepEqual(result.committedHarmfulSwapCountBounds, forced);
  assert.deepEqual(result.recordedJointFailureV1Reversals, {...forced, unresolvedSlots: [2, 3]});
  assert.deepEqual(result.swapBenefitSlots.unresolvedWithMissingTiming, [2, 3]);
  for (const row of [a, b]) {
    row.evidence.archive = {ok: false, elapsedMs: 10};
    row.evidence.boot = {ok: false};
  }
  assert.deepEqual(read().committedBeneficialSwapCountBounds, forced);
  assert.deepEqual(read().committedHarmfulSwapCountBounds, capped);
  assert.deepEqual(read().recordedJointFailureV1Reversals, {...capped, unresolvedSlots: [2, 3]});
  last.verifiedAt = new Date(start + 99).toISOString();
  assert.deepEqual(read().beneficialSwapCountBounds, {lower: 0, upper: 2});
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 0, upper: 2});
});

test("the cheapest feasible swaps can occur after the most expensive one", () => {
  const receipts = [1, 2, 3, 4, 5].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const start = 5 * 21600000 + 100;
  receipts[0].verifiedAt = new Date(start).toISOString();
  receipts[4].verifiedAt = new Date(start + 84).toISOString();
  for (const [i, elapsedMs] of [9, 3, 4].entries()) {
    receipts[i + 1].evidence.archive = {ok: false};
    receipts[i + 1].evidence.boot = {ok: false, elapsedMs};
  }
  // The remaining 10 ms can cover both 3 and 4, or just 9.
  const snapshot = {schema: 1, generation: 5, lastSlot: 5, receipts};
  const read = () => receiptWindowCoverage([snapshot], 2, 4);
  assert.deepEqual(read().beneficialSwapCountBounds, {lower: 0, upper: 2});
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 1, upper: 3});
  // A strict 7 ms limit no longer accommodates both smaller gaps.
  receipts[4].verifiedAt = new Date(start + 81).toISOString();
  assert.deepEqual(read().beneficialSwapCountBounds, {lower: 0, upper: 1});
  assert.deepEqual(read().committedHarmfulSwapCountBounds, {lower: 2, upper: 3});
});

test("a single omitted audit can move the p95 error floor in either direction", () => {
  const rows = Array.from({length: 21}, (_, i) => {
    const row = receipt("archive", false, true);
    row.id = "audit-" + (i + 1);
    // First failure sets the reporting delay. Missing boot prevents full replay.
    row.evidence.archive.elapsedMs = 24 + i;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  function check(receipts, expected) {
    const snapshot = {schema: 1, receipts};
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.observedDelayMs, undefined);
      assert.equal(error.v1ReportingDelayAbsoluteErrorP95Ms, undefined);
      assert.deepEqual(error.v1ErrorP95LowerLeaveOneOut, expected);
      return true;
    });
  }
  check(rows, {remainingCases: 20, rank: 19, minimumMs: 18, maximumMs: 19,
    changedByOmitting: ["audit-20", "audit-21"]});
  // At 20 cases p95 is second highest. At 19 it is the maximum.
  check(rows.slice(0, 20), {remainingCases: 19, rank: 19, minimumMs: 18, maximumMs: 19,
    changedByOmitting: rows.slice(0, 19).map(row => row.id)});
  rows[19].evidence.archive.elapsedMs = rows[18].evidence.archive.elapsedMs;
  check(rows, {remainingCases: 20, rank: 19, minimumMs: 18, maximumMs: 18, changedByOmitting: []});
  check(rows.slice(0, 1), null);
});

test("a receipt between ledger anchors consumes time even when its generation is ambiguous", () => {
  const at = slot => ({...receipt("archive", true, true), id: "audit-" + slot});
  const first = at(10), middle = at(12), last = at(15);
  const start = 15 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  last.verifiedAt = new Date(start + 117).toISOString();
  const early = {schema: 1, generation: 1, lastSlot: 10, receipts: [first]};
  const partial = {schema: 1, receipts: [middle]};
  const late = {schema: 1, generation: 67, lastSlot: 78,
    receipts: [last, ...Array.from({length: 63}, (_, i) => at(16 + i))]};
  // Generation 4 follows two intervening commits. Slot 12 could be
  // generation 2 or 3. Either way it must finish before slot 15's work.
  const history = [late, partial, early, partial];
  const conflict = error => {
    assert.deepEqual(error.timingInterval,
      {reason: "sequential-overlap", previousReceiptId: first.id, receiptId: last.id});
    return true;
  };
  assert.throws(() => replayHistory(history), conflict);
  assert.throws(() => receiptWindowCoverage(history, 12, 12), conflict);
  assert.throws(() => replayWindow(history, 15, 15), conflict);
  // Without a later anchor a nonconsecutive research row can overlap.
  assert.equal(replayHistory([early, partial, {schema: 1, receipts: [last]}]).cases, 3);
  last.verifiedAt = new Date(start + 118).toISOString();
  const replayed = replayHistory(history);
  assert.equal(replayed.observedDelayMs, 66 * 59);
  assert.equal(replayed.v1ModeledDelayMs, 66 * 29);
  for (const slot of [11, 13]) {
    assert.deepEqual(receiptWindowCoverage(history, slot, slot).missingCommittedCountBounds,
      {lower: 0, upper: 1});
  }
  // The last audit still reserves 59 ms outside the selected window.
  delete middle.evidence.archive.elapsedMs;
  assert.throws(() => replayWindow(history, 12, 12), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.retainedReportingDelayLowerMs, 45.75);
    assert.equal(error.retainedReportingDelayUpperMs, 60);
    return true;
  });
});

test("joint failures share the time available to erase hindsight savings", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  last.verifiedAt = new Date(start + 92).toISOString();
  for (const row of [a, b]) {
    row.evidence.archive = {ok: false, elapsedMs: 10};
    row.evidence.boot = {ok: false};
  }
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const check = (saving, delay) => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.retainedFixedDurationSavingsLowerMs, saving);
    assert.equal(error.retainedFixedDurationGainLowerFraction, saving / delay);
    return true;
  };
  // Less than 93 ms minus the last 59 ms and two 10 ms archives leaves
  // less than 14 ms for both boots. Neither row alone guarantees savings.
  const window = () => replayWindow([checkpoint, checkpoint], 2, 3);
  assert.throws(window, check(6, 20));
  assert.throws(() => replayWindow([checkpoint], 2, 2), check(0, 10));
  assert.throws(() => replay(checkpoint), check(6, 138));
  assert.throws(() => replayHistory([checkpoint]), check(6, 138));
  last.verifiedAt = new Date(start + 98).toISOString();
  assert.throws(window, check(0, 20));
  // A measured boot locks in its own saving, even with ample spare time.
  a.evidence.boot.elapsedMs = 2;
  assert.throws(window, check(8, 20));
});

test("shared time constrains mean v1 error without assigning error to a receipt", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const pool = [checkpoint, checkpoint];
  const window = () => replayWindow(pool, 2, 3);
  for (const [missing, known, predicted] of [["archive", "boot", 24], ["boot", "archive", 5]]) {
    for (const row of [a, b]) {
      delete row.evidence[missing].elapsedMs;
      row.evidence[known].elapsedMs = 29 - predicted;
    }
    // The final pair uses 59 ms. Either missing timing can equal its v1
    // prediction alone, but together the two pairs have less than 54 ms.
    last.verifiedAt = new Date(start + 112).toISOString();
    assert.throws(window, error => {
      assert.equal(error.observedDelayMs, undefined);
      assert.equal(error.v1ReportingDelayMeanAbsoluteErrorLowerMs, 2);
      assert.equal(error.v1ArchiveMeanAbsoluteErrorLowerMs, missing === "archive" ? 2 : 0);
      assert.equal(error.v1BootMeanAbsoluteErrorLowerMs, missing === "boot" ? 2 : 0);
      assert.equal(error.largestV1ReportingDelayErrorLower, null);
      return true;
    });
    assert.throws(() => replayWindow(pool, 2, 2),
      error => error.v1ReportingDelayMeanAbsoluteErrorLowerMs === 0);
    // The two fully timed anchors each contribute 30 ms of absolute error.
    for (const run of [() => replay(checkpoint), () => replayHistory(pool)])
      assert.throws(run, error => error.v1ReportingDelayMeanAbsoluteErrorLowerMs === 16);
    last.verifiedAt = new Date(start + 117).toISOString();
    assert.throws(window, error => error.v1ReportingDelayMeanAbsoluteErrorLowerMs === 0);
  }
});

test("a missing boot cannot erase error on an already reported archive failure", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  a.evidence.archive = {ok: false, elapsedMs: 20};
  a.evidence.boot = {ok: true, bootMs: 3};
  b.evidence.archive.elapsedMs = 24;
  delete b.evidence.boot.elapsedMs;
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const check = (offset, reporting, boot) => {
    last.verifiedAt = new Date(start + offset).toISOString();
    assert.throws(() => replayWindow([checkpoint], 2, 3), error => {
      assert.equal(error.v1ReportingDelayMeanAbsoluteErrorLowerMs, reporting);
      assert.equal(error.v1BootMeanAbsoluteErrorLowerMs, boot);
      return true;
    });
  };
  // The boots share less than 4 ms. Guest startup reserves 2.5 ms of it.
  // The first reporting error is fixed at 4 ms, the other at least 3.5 ms.
  check(106, 3.75, 3);
  check(111, 2, 0.5);
});

test("startup p95 sensitivity omits comparable adjacent pairs, never a gap or a full boot", () => {
  const rows = Array.from({length: 22}, (_, i) => {
    const slot = i < 20 ? i + 1 : i + 4;
    const row = {...receipt("archive", true, true), id: "audit-" + slot};
    row.evidence.boot = {ok: true, debianVersion: "13.7", bootMs: i < 20 ? i + 1 : i === 20 ? 8990 : 4771};
    return row;
  });
  const sample = (receipts = rows) => {
    const snapshot = {schema: 1, receipts};
    let result;
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.observedDelayMs, undefined);
      result = error;
      return true;
    });
    return result;
  };
  const original = sample();
  assert.equal(original.guestStartupWithoutFullBoot.p95Ms, 4771);
  assert.deepEqual(original.guestStartupP95LeavePairOut, {
    pairs: 20, changedPairs: 1, remainingCases: 20, rank: 19,
    minimum: {from: "audit-24", to: "audit-25", p95Ms: 19},
    maximum: {from: "audit-1", to: "audit-2", p95Ms: 4771}
  });
  assert.equal(sample(rows.slice(-2)).guestStartupP95LeavePairOut, null);
  const tail = rows.slice(-3);
  tail[2].evidence.boot.debianVersion = "13.8";
  assert.equal(sample(tail).guestStartupP95LeavePairOut, null);
  tail[2].evidence.boot.debianVersion = "13.7";
  tail[2].evidence.boot.elapsedMs = 4800;
  const partial = sample().guestStartupP95LeavePairOut;
  assert.equal(partial.pairs, 19);
  assert.equal(partial.changedPairs, 19);
  assert.equal(partial.remainingCases, 19);
  assert.equal(partial.minimum.p95Ms, 8990);
});

test("a shared deadline limits how many boot and reporting delays can exceed v1", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  for (const row of [a, b]) {
    row.evidence.archive.elapsedMs = 24;
    delete row.evidence.boot.elapsedMs;
  }
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  const pool = [checkpoint, checkpoint];
  const window = () => replayWindow(pool, 2, 3);
  const check = (lower, upper) => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower, upper});
    assert.deepEqual(error.v1BootUnderestimatedCases, {lower, upper});
    return true;
  };
  // The last pair uses 59 ms and the two archives use 48 ms. Either
  // boot could exceed 5 ms, but both boots must finish in under 10 ms.
  last.verifiedAt = new Date(start + 116).toISOString();
  assert.throws(window, check(0, 1));
  for (const slot of [2, 3])
    assert.throws(() => replayWindow(pool, slot, slot), check(0, 1));
  assert.throws(() => replay(checkpoint), check(2, 3));
  assert.throws(() => replayHistory(pool), check(2, 3));
  last.verifiedAt = new Date(start + 117).toISOString();
  assert.throws(window, check(0, 2));
  a.evidence.boot.bootMs = 6;
  assert.throws(window, check(1, 2));
  a.evidence.boot.elapsedMs = 6;
  assert.throws(window, check(1, 1));
});

test("the cheapest reporting gaps fit first even when the receipts arrive in reverse cost order", () => {
  const receipts = [1, 2, 3, 4, 5].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const start = 5 * 21600000 + 100;
  receipts[0].verifiedAt = new Date(start).toISOString();
  // The three reporting gaps are 9, 5.75 and 4.25 ms. All boots remain unknown.
  for (const [i, elapsedMs] of [20, 23.25, 24.75].entries()) {
    receipts[i + 1].evidence.archive.elapsedMs = elapsedMs;
    delete receipts[i + 1].evidence.boot.elapsedMs;
  }
  const checkpoint = {schema: 1, generation: 5, lastSlot: 5, receipts};
  for (const [budget, reporting, boot] of [[10, 1, 1], [11, 2, 2], [16, 2, 3]]) {
    receipts[4].verifiedAt = new Date(start + 59 + 68 + budget - 1).toISOString();
    assert.throws(() => replayWindow([checkpoint], 2, 4), error => {
      assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 0, upper: reporting});
      assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 0, upper: boot});
      return true;
    });
  }
});

test("two untimed archives cannot both exceed 24 ms in a shared 48 ms budget", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const start = 4 * 21600000 + 100;
  receipts[0].verifiedAt = new Date(start).toISOString();
  for (const {evidence} of receipts.slice(1, 3)) {
    evidence.boot.elapsedMs = 5;
    delete evidence.archive.elapsedMs;
  }
  const data = {schema: 1, generation: 4, lastSlot: 4, receipts};
  for (const [budget, upper] of [[24, 0], [25, 1], [48, 1], [49, 2]]) {
    receipts[3].verifiedAt = new Date(start + 59 + 10 + budget - 1).toISOString();
    assert.throws(() => replayWindow([data, data], 2, 3), error => {
      assert.equal(error.observedDelayMs, undefined);
      assert.deepEqual(error.v1ArchiveUnderestimatedCases, {lower: 0, upper});
      assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 0, upper: 0});
      return true;
    });
  }
});

test("a failed first boot hides archive cost from reporting delay but not archive calibration", () => {
  const receipts = [24, 25, 26].map((ms, i) => {
    const row = {...receipt("boot", true, false), id: "audit-" + (i + 1)};
    row.evidence.boot.elapsedMs = 5;
    row.evidence.archive.elapsedMs = ms;
    return row;
  });
  const summarize = () => orderHeadroomHistory([receipts.slice(0, 2), receipts.slice(1)]
    .map(rows => ({schema: 1, receipts: rows})));
  delete receipts[2].evidence.archive.elapsedMs;
  assert.throws(summarize, error => {
    assert.deepEqual(error.v1ArchiveUnderestimatedCases, {lower: 1, upper: 2});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  receipts[2].evidence.archive.elapsedMs = 26;
  const result = summarize();
  assert.deepEqual(result.v1ArchiveUnderestimatedCases, {lower: 2, upper: 2});
  assert.deepEqual(result.v1ReportingDelayUnderestimatedCases, {lower: 0, upper: 0});
  assert.equal(result.observedDelayMs, 15);
  assert.equal(result.v1ModeledDelayMs, 15);
});

test("reporting p95 cannot spend a shared completion interval twice", () => {
  const receipts = Array.from({length: 22}, (_, i) => {
    const row = {...receipt("archive", true, true), id: "audit-" + (i + 1)};
    row.evidence.archive.elapsedMs = 4;
    row.evidence.boot.elapsedMs = 6;
    return row;
  });
  const data = {schema: 1, generation: 22, lastSlot: 22, receipts};
  const start = 22 * 21600000 + 100;
  receipts[18].verifiedAt = new Date(start).toISOString();
  // The two untimed boots share under 100 ms after reserving the two
  // archives and the final 10 ms audit outside the selected window.
  receipts[21].verifiedAt = new Date(start + 129).toISOString();
  for (const row of receipts.slice(19, 21)) {
    row.evidence.archive.elapsedMs = 10;
    delete row.evidence.boot.elapsedMs;
  }
  const score = () => replayWindow([data, data], 2, 21);
  const check = upperMs => error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.retainedReportingDelayP95.rank, 19);
    assert.equal(error.retainedReportingDelayP95.upperMs, upperMs);
    return true;
  };
  assert.throws(score, check(60));
  // Removing the earlier completion makes the two slot budgets independent.
  delete receipts[18].verifiedAt;
  assert.throws(score, check(21600000 + 100 + 130 - 10));
  receipts[18].verifiedAt = new Date(start).toISOString();
  receipts[19].evidence.boot.elapsedMs = 80;
  assert.throws(score, check(30));
  receipts[20].evidence.boot.elapsedMs = 19;
  assert.deepEqual(score().reportingDelayP95, {rank: 19, observedMs: 29, v1ModeledMs: 29});
});

test("a slow archive cannot lend its measured duration to other audits at p95", () => {
  const receipts = Array.from({length: 42}, (_, i) => {
    const row = {...receipt("archive", true, true), id: "audit-" + (i + 1)};
    row.evidence.archive.elapsedMs = 4;
    row.evidence.boot.elapsedMs = 6;
    return row;
  });
  const data = {schema: 1, generation: 42, lastSlot: 42, receipts};
  const start = 42 * 21600000 + 100;
  receipts[37].verifiedAt = new Date(start).toISOString();
  const tail = receipts.slice(38, 41);
  const score = () => replayWindow([data, data], 2, 41);
  // Rank 38 is the third largest delay. A 100 ms archive already
  // exceeds 60 ms, so only the two 10 ms rows need the spare 100 ms.
  for (const archives of [[100, 10, 10], [10, 100, 10], [10, 10, 100]]) {
    tail.forEach(({evidence}, i) => {
      evidence.archive.elapsedMs = archives[i];
      delete evidence.boot.elapsedMs;
    });
    for (const [slack, upperMs] of [[100, 60], [180, 100], [183, 101]]) {
      receipts[41].verifiedAt = new Date(start + 120 + 10 + slack - 1).toISOString();
      assert.throws(score, error => {
        assert.equal(error.observedDelayMs, undefined);
        assert.deepEqual(error.retainedReportingDelayP95,
          {cases: 40, rank: 38, lowerMs: 10, upperMs, v1ModeledMs: 29});
        return true;
      });
    }
  }
  receipts[41].verifiedAt = new Date(start + 229).toISOString();
  [49.75, 49.75, 0.25].forEach((ms, i) => { tail[i].evidence.boot.elapsedMs = ms; });
  assert.deepEqual(score().reportingDelayP95, {rank: 38, observedMs: 59.75, v1ModeledMs: 29});
});

test("raw replay locates missing full durations without an empty timing file", t => {
  const dir = mkdtempSync(join(tmpdir(), "raw-timing-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const pass = receipt("archive", true, true);
  delete pass.evidence.boot.elapsedMs;
  const failure = {...receipt("archive", false, true), id: "audit-2"};
  delete failure.evidence.archive.elapsedMs;
  delete failure.evidence.boot.elapsedMs;
  failure.evidence.boot.bootMs = 2316;
  const write = (name, receipts) => {
    const path = join(dir, name);
    const bytes = JSON.stringify({schema: 1, receipts}) + "\n";
    writeFileSync(path, bytes);
    return {path, digest: createHash("sha256").update(bytes).digest("hex")};
  };
  const a = write("a.json", [pass, failure]);
  const b = write("b.json", [failure]);
  const requests = (...args) => {
    const run = spawnSync(process.execPath, [cli, ...args], {encoding: "utf8"});
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    const error = JSON.parse(run.stderr);
    assert.equal(error.error, "incomplete-timings");
    assert.equal(error.observedDelayMs, undefined);
    return error.missingTimingRequests;
  };
  const first = {id: pass.id, order: pass.evidence.order,
    archiveOk: true, bootOk: true, fields: ["bootElapsedMs"], checkpointSha256: a.digest, receiptIndex: 0};
  const second = {id: failure.id, order: failure.evidence.order, bootMs: 2316,
    archiveOk: false, bootOk: true, fields: ["archiveElapsedMs", "bootElapsedMs"],
    checkpointSha256: a.digest, receiptIndex: 1};
  assert.deepEqual(requests(a.path), [first, second]);
  const chosen = a.digest < b.digest ? second : {...second, checkpointSha256: b.digest, receiptIndex: 0};
  assert.deepEqual(requests(a.path, b.path), [first, chosen]);
  assert.deepEqual(requests(b.path, a.path, b.path), [first, chosen]);
  assert.deepEqual(requests("--score-window", "2", "2", b.path, a.path), [chosen]);
});

test("comparing fixed orders spends a shared interval once across mixed recorded orders", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  first.evidence.archive.elapsedMs = 8;
  first.evidence.boot.ok = false;
  last.verifiedAt = new Date(start + 84).toISOString();
  b.evidence.order = ["boot", "archive"];
  for (const row of [a, b]) {
    row.evidence.archive = {ok: false, elapsedMs: 10};
    delete row.evidence.boot.elapsedMs;
  }
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  // Boot first saves 8 ms on the first audit. The two missing boots
  // together cost under 85 - 59 - 20 = 6 ms, regardless of recorded order.
  const check = error => {
    assert.equal(error.fixedOrderSavingsUpperMs.archiveFirst - error.fixedOrderSavingsLowerMs.bootFirst, 4);
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: -8, upper: -2});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  };
  assert.throws(() => replay(checkpoint), check);
  assert.throws(() => replayHistory([checkpoint, checkpoint]), check);
  assert.throws(() => replayWindow([checkpoint], 2, 3), error => {
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 6});
    return true;
  });
  for (const row of [a, b]) row.evidence.boot.elapsedMs = 2.5;
  const {fixedOrderDelayMs} = orderHeadroomHistory([checkpoint]);
  assert.equal(fixedOrderDelayMs.bootFirst - fixedOrderDelayMs.archiveFirst, -3);
});

test("fixed order comparison bounds match the extremes of a common 10 ms interval", () => {
  for (const first of ["archive", "boot"]) {
    for (const archiveOK of [true, false]) {
      for (const bootOK of [true, false]) {
        const row = receipt(first, archiveOK, bootOK);
        row.verifiedAt = new Date(21600000 + 9).toISOString();
        delete row.evidence.archive.elapsedMs;
        delete row.evidence.boot.elapsedMs;
        if (bootOK) row.evidence.boot.bootMs = 4;
        const floor = bootOK ? 3.5 : 0;
        // Evaluate both orders at the vertices of the closed budget triangle.
        // The exclusive deadline makes endpoints bounds, not measurements.
        const differences = [[0, floor], [0, 10], [10 - floor, floor]].map(([archive, boot]) => {
          const archiveFirst = archive + (archiveOK ? boot : 0);
          const bootFirst = boot + (bootOK ? archive : 0);
          return bootFirst - archiveFirst;
        });
        assert.throws(() => run(row), error => {
          assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs,
            {lower: Math.min(...differences), upper: Math.max(...differences)});
          return true;
        });
      }
    }
  }
});

test("all recovery followups count even when the next failure switches or disappears", () => {
  // Following boot recovery, one repeat saves 3 ms boot first, but a
  // switch costs 30 ms. Selecting only repeats would hide a reversal.
  const rows = ["boot", null, "boot", null, "archive", null, null].map((failure, i) => ({
    ...receipt("archive", failure !== "archive", failure !== "boot"), id: "audit-" + (i + 1)
  }));
  rows[2].evidence.archive.elapsedMs = 3;
  rows[4].evidence.boot.elapsedMs = 30;
  const expected = [
    {previousFailure: "archive", followupIds: ["audit-7"], pairedCases: 1,
     outcomes: {bothPassed: 1, archiveFailedOnly: 0, bootFailedOnly: 0, bothFailed: 0},
     v1BootFirstMinusArchiveFirstMs: 0, fixedDurationBootFirstMinusArchiveFirstMs: 0},
    {previousFailure: "boot", followupIds: ["audit-3", "audit-5"], pairedCases: 2,
     outcomes: {bothPassed: 0, archiveFailedOnly: 1, bootFailedOnly: 1, bothFailed: 0},
     v1BootFirstMinusArchiveFirstMs: -19, fixedDurationBootFirstMinusArchiveFirstMs: 27,
     // Audit 3 ends the first window and starts the second. Neither
     // score has a consistent winner across the two disjoint choices.
     disjoint: {maxWindows: 1, v1BootFirstMinusArchiveFirstMs: {lower: -24, upper: 5},
       fixedDurationBootFirstMinusArchiveFirstMs: {lower: -3, upper: 30}}}
  ];
  assert.deepEqual(run(...rows).recoveryFollowups, expected);
  assert.deepEqual(orderHeadroomHistory([{schema: 1, receipts: rows}]).recoveryFollowups, expected);
  // An incomplete pair cannot disappear from the denominator or turn
  // nested guest startup into an observed check duration.
  delete rows[4].evidence.boot.elapsedMs;
  rows[4].evidence.boot.bootMs = 29;
  assert.throws(() => run(...rows), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.recoveryFollowups, [expected[0],
      {...expected[1], pairedCases: 1, fixedDurationBootFirstMinusArchiveFirstMs: null,
        bootFirstMinusArchiveFirstBounds: {lowerMs: 25.5, upperMs: 86399997,
          missingTimingIds: {archive: [], boot: ["audit-5"]}},
        disjoint: {...expected[1].disjoint, fixedDurationBootFirstMinusArchiveFirstMs: null,
          bootFirstMinusArchiveFirstBounds: {lowerMs: -3, upperMs: 86400000,
            missingTimingIds: {archive: [], boot: ["audit-5"]}}}}]);
    return true;
  });
});

test("disjoint recovery bounds maximize coverage before comparing delays", () => {
  const rows = ["boot", null, "boot", null, "boot", null, "archive"].map((failure, i) => ({
    ...receipt("archive", failure !== "archive", failure !== "boot"), id: "audit-" + (i + 1)
  }));
  rows[2].evidence.archive.elapsedMs = 0.3;
  rows[4].evidence.archive.elapsedMs = 100;
  rows[6].evidence.boot.elapsedMs = 0.1;
  // Only the outer two windows can coexist, even though the middle
  // window alone saves more time. Round once after summing the deltas.
  const source = parseReplaySource(JSON.stringify({schema: 1, receipts: rows}));
  assert.deepEqual(replay(source).recoveryFollowups[0].disjoint, {
    maxWindows: 2, v1BootFirstMinusArchiveFirstMs: {lower: -19, upper: -19},
    fixedDurationBootFirstMinusArchiveFirstMs: {lower: -0.2, upper: -0.2}
  });
});

test("disjoint recovery bounds combine choices across separate runs", () => {
  const rows = Array.from({length: 10}, (_, i) => ({
    ...receipt("boot", true, [1, 3].includes(i % 5)), id: "audit-" + (i + 1)
  }));
  for (const [i, ms] of [[2, 9], [4, 3], [7, 2], [9, 11]]) rows[i].evidence.archive.elapsedMs = ms;
  const expected = {maxWindows: 2, v1BootFirstMinusArchiveFirstMs: {lower: -48, upper: -48},
    fixedDurationBootFirstMinusArchiveFirstMs: {lower: -20, upper: -5}};
  assert.deepEqual(run(...rows).recoveryFollowups[0].disjoint, expected);
  const snapshots = [rows.slice(0, 6), rows.slice(4)].map(receipts => ({schema: 1, receipts}));
  assert.deepEqual(replayHistory(snapshots).recoveryFollowups[0].disjoint, expected);
});

test("a recovery followup needs three consecutive slots under one plan", () => {
  const rows = [receipt("boot", false, true),
    {...receipt("boot", true, true), id: "audit-2"},
    {...receipt("boot", false, false), id: "audit-3"}];
  const [summary] = run(...rows).recoveryFollowups;
  assert.equal(summary.previousFailure, "archive");
  assert.equal(summary.outcomes.bothFailed, 1);
  assert.equal(summary.v1BootFirstMinusArchiveFirstMs, -19);
  assert.equal(summary.fixedDurationBootFirstMinusArchiveFirstMs, 32.5);
  for (const change of [r => { r[2].id = "audit-4"; }, r => r[1].evidence.order.reverse(),
    r => r[2].evidence.order.reverse(), r => { r[1].evidence.boot.ok = false; },
    r => { r[0].evidence.boot.ok = false; }]) {
    const copy = structuredClone(rows);
    change(copy);
    assert.equal(run(...copy).recoveryFollowups, undefined);
  }
  assert.equal(replayWindow([{schema: 1, receipts: rows}], 2, 3).recoveryFollowups, undefined);
});

test("a 25% gain can survive any one omission but depend on one failure cluster", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const rows = [1, 2, 3].map(i => ({...receipt(first, true, true), id: "audit-" + i}));
    for (const row of rows) {
      row.evidence[first].elapsedMs = 4;
      row.evidence[second].elapsedMs = 2;
    }
    for (const row of rows.slice(0, 2)) row.evidence[second].ok = false;
    for (const row of rows) {
      const score = run(...rows.filter(other => other !== row));
      assert.equal(score.fixedDuration25PctExclusions.includes("anyOrder"), false);
    }
    const full = run(...rows);
    assert.equal(full.fixedDuration25PctExclusions.includes("anyOrder"), false);
    assert.equal(full.fixedDurationFailureClusterOmissions[0].anyOrder25PctRuledOut, true);
  }
});

test("after cluster omission, choosing per audit can reach exactly 25% when both fixed orders miss", () => {
  const rows = [1, 2, 3, 4].map(i => ({
    ...receipt(i === 3 ? "boot" : "archive", i !== 3, i === 3), id: "audit-" + i
  }));
  for (const {evidence: e} of rows) {
    e[e.order[0]].elapsedMs = 1;
    e[e.order[1]].elapsedMs = 3;
  }
  const remaining = run(...rows.slice(2));
  assert.deepEqual(remaining.fixedDuration25PctExclusions, ["archiveFirst", "bootFirst"]);
  // Each fixed order saves 1 of 8 ms. Switching saves 2 of 8.
  assert.equal(run(...rows).fixedDurationFailureClusterOmissions[0].anyOrder25PctRuledOut, false);
  rows[3].evidence.archive.elapsedMs = 0.99;
  assert.equal(run(...rows).fixedDurationFailureClusterOmissions[0].anyOrder25PctRuledOut, true);
});

test("omitted failures still reserve time when bounding a remaining untimed opportunity", () => {
  const receipts = [1, 2, 3, 4, 5].map(i => ({
    ...receipt(i === 4 ? "boot" : "archive", i !== 4, i !== 2 && i !== 3), id: "audit-" + i
  }));
  const [anchor, a, b, target, tail] = receipts;
  const start = 5 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  for (const row of [a, b]) row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 2;
  target.evidence.archive.elapsedMs = 3;
  delete target.evidence.boot.elapsedMs;
  tail.evidence.archive.elapsedMs = tail.evidence.boot.elapsedMs = 0;
  // A 25% saving requires at least 1 ms of boot time. The excluded
  // failures still cost 8 ms, and the remaining archive costs 3 ms.
  for (const limit of [12, 13]) {
    tail.verifiedAt = new Date(start + limit - 1).toISOString();
    assert.throws(() => replayWindow([{schema: 1, generation: 5, lastSlot: 5, receipts}], 2, 4), error => {
      assert.equal(error.observedDelayMs, undefined);
      const [group] = error.fixedDurationFailureClusterOmissions;
      assert.equal(group.anyOrder25PctRuledOut, limit === 12);
      assert.deepEqual(group.anyOrder25PctRequirement, {
        id: target.id, diagnostic: "boot", minimumElapsedMs: {numerator: "3", denominator: 3},
        ruledOut: limit === 12
      });
      return true;
    });
  }
});

test("an adjacent repeat can hide a reversal after omitting alternating failures", () => {
  for (const failed of ["boot", "archive"]) {
    const other = failed === "boot" ? "archive" : "boot";
    const rows = Array.from({length: 7}, (_, i) => ({
      ...receipt("archive", true, true), id: "audit-" + (i + 1)
    }));
    rows[0].evidence[other].ok = false;
    rows[0].evidence[failed].elapsedMs = 5;
    for (const i of [1, 3, 5, 6]) {
      rows[i].evidence[failed].ok = false;
      rows[i].evidence[other].elapsedMs = 6;
    }
    const full = run(...rows);
    assert.equal(full.fixedDurationAlternatingFailureOmissions[0].lostStrictPreference, false);
    const expected = [{diagnostic: failed, omittedIds: ["audit-2", "audit-4", "audit-6", "audit-7"],
      remainingCases: 3,
      bootFirstMinusArchiveFirstMs: run(rows[0], rows[2], rows[4]).fixedDurationBootFirstMinusArchiveFirstMs,
      anyOrder25PctRuledOut: true,
      lostStrictPreference: true}];
    assert.deepEqual(full.fixedDurationFailureClusterOmissions, expected);
    const history = [rows.slice(0, 6), rows.slice(4)].map(receipts => ({schema: 1, receipts}));
    assert.deepEqual(orderHeadroomHistory(history).fixedDurationFailureClusterOmissions, expected);
    assert.equal(run(...rows.slice(0, 6)).fixedDurationFailureClusterOmissions, undefined);
  }
});

test("failure clusters include consecutive repeats and stop at gaps, changed plans and other outcomes", () => {
  const rows = [false, false, true, false, false, true, true, false, false].map((ok, i) => ({
    ...receipt("archive", true, ok), id: "audit-" + (i + 1)
  }));
  assert.equal(run(...rows.slice(0, 2)).fixedDurationFailureClusterOmissions, undefined);
  const clusters = run(...rows).fixedDurationFailureClusterOmissions;
  assert.deepEqual(clusters.map(x => x.omittedIds), [
    ["audit-1", "audit-2", "audit-4", "audit-5"], ["audit-8", "audit-9"]
  ]);
  for (const change of [r => { r.id = "audit-3"; }, r => r.evidence.order.reverse(),
    r => { r.evidence.archive.ok = false; },
    r => { r.evidence.archive.ok = false; r.evidence.boot.ok = true; }]) {
    const pair = structuredClone(rows.slice(0, 2));
    change(pair[1]);
    assert.equal(run(...pair).fixedDurationFailureClusterOmissions, undefined);
  }
});

test("cluster omission preserves a boot timing floor and withholds incomplete scores", () => {
  const rows = [[false, true], [true, false], [true, false]].map(([archive, boot], i) => ({
    ...receipt("archive", archive, boot), id: "audit-" + (i + 1)
  }));
  delete rows[0].evidence.boot.elapsedMs;
  rows[0].evidence.boot.bootMs = 2316;
  assert.throws(() => run(...rows), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.fixedDurationFailureClusterOmissions, [{
      diagnostic: "boot", omittedIds: ["audit-2", "audit-3"], remainingCases: 1,
      anyOrder25PctRuledOut: true,
      bootFirstMinusArchiveFirstMs: {lower: 2315.5, upper: 86400000}, lostStrictPreference: false
    }]);
    return true;
  });
});

test("one alternating failure sequence can explain a preference that survives every single omission", () => {
  for (const failed of ["boot", "archive"]) {
    const other = failed === "boot" ? "archive" : "boot";
    const rows = Array.from({length: 6}, (_, i) => ({
      ...receipt("archive", true, true), id: "audit-" + (i + 1)
    }));
    rows[0].evidence[other].ok = false;
    rows[0].evidence[failed].elapsedMs = 5;
    for (const i of [1, 3, 5]) {
      rows[i].evidence[failed].ok = false;
      rows[i].evidence[other].elapsedMs = 3;
    }
    const full = run(...rows);
    assert.deepEqual(full.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, []);
    const remaining = run(rows[0], rows[2], rows[4]);
    const expected = [{
      diagnostic: failed, omittedIds: ["audit-2", "audit-4", "audit-6"],
      remainingCases: 3,
      bootFirstMinusArchiveFirstMs: remaining.fixedDurationBootFirstMinusArchiveFirstMs,
      anyOrder25PctRuledOut: true,
      lostStrictPreference: true
    }];
    assert.deepEqual(full.fixedDurationAlternatingFailureOmissions, expected);
    assert.deepEqual(orderHeadroomHistory([{schema: 1, receipts: rows}]).fixedDurationAlternatingFailureOmissions, expected);
    // A missing slot, change of order or joint failure cannot stand in for a pass.
    for (const change of [r => { r[3].id = "audit-5"; },
      r => r[2].evidence.order.reverse(), r => { r[2].evidence.archive.ok = r[2].evidence.boot.ok = false; }]) {
      const short = structuredClone(rows.slice(0, 4));
      change(short);
      assert.equal(run(...short).fixedDurationAlternatingFailureOmissions, undefined);
    }
  }
});

test("omitting a cluster leaves no percentage when the recorded delay is exactly zero", () => {
  for (const first of ["archive", "boot"]) {
    const rows = [1, 2, 3].map(i => {
      const row = {...receipt(first, true, true), id: "audit-" + i};
      const failed = i < 3 ? row.evidence.order[1] : first;
      row.evidence[failed].ok = false;
      return row;
    });
    const e = rows[2].evidence;
    const second = e.order[1];
    // The retained first check failed immediately. The second duration
    // never contributes to reporting delay, even when missing.
    e[first].elapsedMs = 0;
    const [group] = run(...rows).fixedDurationFailureClusterOmissions;
    assert.equal(group.anyOrder25PctRuledOut, null);
    assert.equal(run(rows[2]).fixedDuration25PctExclusions, null);
    delete e[second].elapsedMs;
    assert.throws(() => run(...rows), error => {
      assert.equal(error.observedDelayMs, undefined);
      assert.equal(error.fixedDurationFailureClusterOmissions[0].anyOrder25PctRuledOut, null);
      return true;
    });
  }
});

test("a zero floor after omission still distinguishes a possible saving from a forced tie", () => {
  const rows = [1, 2, 3].map(i => ({...receipt("archive", true, false), id: "audit-" + i}));
  rows[2].id = "audit-5";
  const e = rows[2].evidence;
  delete e.boot.elapsedMs;
  function check(expected) {
    assert.throws(() => run(...rows), error => {
      assert.equal(error.observedDelayMs, undefined);
      assert.equal(error.fixedDurationFailureClusterOmissions[0].anyOrder25PctRuledOut, expected);
      return true;
    });
  }
  e.archive.elapsedMs = 0;
  check(true); // A free passing first check cannot delay the second failure.
  delete e.archive.elapsedMs;
  check(false); // That check could have taken time.
  e.boot.ok = true;
  check(true); // Both orders take the sum on a double pass.
});

test("alternating omissions keep guest startup floors without manufacturing a field score", () => {
  const rows = [[false, true], [true, false], [true, true], [true, false]].map(([a, b], i) => {
    const row = {...receipt("archive", a, b), id: "audit-" + (i + 1)};
    delete row.evidence.archive.elapsedMs;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  rows[0].evidence.boot.bootMs = 2316;
  assert.throws(() => run(...rows), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.fixedDurationAlternatingFailureOmissions, [{
      diagnostic: "boot", omittedIds: ["audit-2", "audit-4"], remainingCases: 2,
      bootFirstMinusArchiveFirstMs: {lower: 2315.5, upper: 86400000},
      // Neither a double pass nor an already first failure can save
      // time by swapping, regardless of the missing durations.
      anyOrder25PctRuledOut: true,
      lostStrictPreference: null
    }]);
    return true;
  });
});

test("alternating omissions reserve the elapsed work of both failures inside a shared clock", () => {
  const receipts = Array.from({length: 6}, (_, i) => ({
    ...receipt("archive", true, true), id: "audit-" + (i + 1)
  }));
  const [anchor, opposing, a, pass, b, tail] = receipts;
  const start = 6 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  tail.verifiedAt = new Date(start + 19).toISOString();
  tail.evidence.archive.elapsedMs = tail.evidence.boot.elapsedMs = 0;
  opposing.evidence.archive = {ok: false, elapsedMs: 1};
  opposing.evidence.boot = {ok: true, bootMs: 3};
  for (const row of [a, pass, b]) {
    row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 2;
    row.evidence.boot.ok = row === pass;
  }
  // The clock permits less than 20 ms. Both failures still consume 8 ms,
  // the pass consumes 4 and the opposing archive consumes 1.
  const state = {schema: 1, generation: 6, lastSlot: 6, receipts};
  assert.throws(() => replayWindow([state], 2, 5), error => {
    const [omission] = error.fixedDurationAlternatingFailureOmissions;
    assert.deepEqual(omission.bootFirstMinusArchiveFirstMs, {lower: 2.5, upper: 7});
    return true;
  });
  // A score window must not bridge a boundary using out-of-window history.
  assert.throws(() => replayWindow([state], 2, 4), error =>
    error.message === "Full paired check durations required" && !error.fixedDurationAlternatingFailureOmissions);
});

test("an incomplete fixed order comparison can hinge on one archive failure", () => {
  const pass = receipt("archive", true, true);
  const failure = {...receipt("archive", false, true), id: "audit-2"};
  for (const row of [pass, failure]) {
    delete row.evidence.archive.elapsedMs;
    delete row.evidence.boot.elapsedMs;
    row.evidence.boot.bootMs = 2316;
  }
  const snapshot = {schema: 1, receipts: [pass, failure]};
  const check = error => {
    assert.deepEqual(error.fixedDurationOrderLeaveOneOut, {
      remainingCases: 1, minimumLowerMs: 0, maximumUpperMs: 86400000,
      lostStrictPreferenceByOmitting: ["audit-2"]
    });
    assert.equal(error.observedDelayMs, undefined);
    return true;
  };
  assert.throws(() => replay(snapshot), check);
  assert.throws(() => replayHistory([snapshot, snapshot]), check);
  assert.throws(() => replayWindow([snapshot], 2, 2), error => {
    assert.equal(error.fixedDurationOrderLeaveOneOut, null);
    return true;
  });
  // When the full interval includes a tie there is no strict preference to lose.
  delete failure.evidence.boot.bootMs;
  assert.throws(() => replay(snapshot), error => {
    assert.equal(error.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, null);
    return true;
  });
});

test("omitting a score keeps elapsed time reserved for the omitted audit", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [first, a, b, last] = receipts;
  const start = 4 * 21600000 + 100;
  first.verifiedAt = new Date(start).toISOString();
  first.evidence.archive.elapsedMs = 8;
  first.evidence.boot.ok = false;
  last.verifiedAt = new Date(start + 84).toISOString();
  b.evidence.order = ["boot", "archive"];
  for (const row of [a, b]) {
    row.evidence.archive = {ok: false, elapsedMs: 10};
    delete row.evidence.boot.elapsedMs;
  }
  const snapshot = {schema: 1, generation: 4, lastSlot: 4, receipts};
  // The two missing boots share under 6 ms even when one audit is omitted.
  // Only removing the 8 ms benefit of boot first can erase its advantage.
  assert.throws(() => replayWindow([snapshot, snapshot], 1, 4), error => {
    assert.deepEqual(error.fixedDurationOrderLeaveOneOut, {
      remainingCases: 3, minimumLowerMs: -8, maximumUpperMs: 6,
      lostStrictPreferenceByOmitting: ["audit-1"]
    });
    return true;
  });
});

test("two independent contributions preserve a strict preference when either is omitted", () => {
  const receipts = [3, 8].map((bootMs, index) => {
    const row = {...receipt("boot", false, true), id: "audit-" + (index + 1)};
    delete row.evidence.archive.elapsedMs;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  assert.throws(() => replay({schema: 1, receipts}), error => {
    assert.deepEqual(error.fixedDurationOrderLeaveOneOut, {
      remainingCases: 1, minimumLowerMs: 3, maximumUpperMs: 8, lostStrictPreferenceByOmitting: []
    });
    return true;
  });
});

test("completing the final pair preserves a fixed order preference driven by one audit", () => {
  const pass = receipt("archive", true, true);
  const failure = {...receipt("archive", false, true), id: "audit-2"};
  failure.evidence.boot.elapsedMs = 2300;
  delete failure.evidence.archive.elapsedMs;
  const checkpoint = {schema: 1, receipts: [pass, failure]};
  // The failing archive's own duration cancels in the comparison. It
  // remains mandatory for scoring the recorded reporting delay.
  const check = report => {
    assert.deepEqual(report.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 2300, upper: 2300});
    assert.deepEqual(report.fixedDurationOrderLeaveOneOut, {
      remainingCases: 1, minimumLowerMs: 0, maximumUpperMs: 2300,
      lostStrictPreferenceByOmitting: ["audit-2"]
    });
  };
  assert.throws(() => replay(checkpoint), error => {
    check(error);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  failure.evidence.archive.elapsedMs = 8;
  const history = [checkpoint, checkpoint];
  for (const report of [replay(checkpoint), replayHistory(history), replayWindow(history, 1, 2),
                        orderHeadroomHistory(history)]) {
    check(report);
    assert.equal(report.observedDelayMs, 67);
    assert.equal(report.v1ModeledDelayMs, 53);
  }
});

test("decimal cancellation cannot create a strict fixed order preference or hide a pivotal audit", () => {
  const rows = [0.1, 0.2, -0.3, 1].map((value, index) => {
    const row = receipt(index % 2 ? "boot" : "archive", value < 0, value > 0);
    row.id = "audit-" + (index + 1);
    row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = Math.abs(value);
    return row;
  });
  const read = () => parseReplaySource(JSON.stringify({schema: 1, receipts: rows}));
  const full = read();
  for (const score of [replay(full), replayHistory([full, full]), orderHeadroomHistory([full])]) {
    assert.deepEqual(score.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 1, upper: 1});
    assert.deepEqual(score.fixedDurationOrderLeaveOneOut, {
      remainingCases: 3, minimumLowerMs: 0, maximumUpperMs: 1.3,
      lostStrictPreferenceByOmitting: ["audit-4"]
    });
  }
  // The last boot is unknown. Its zero floor allows an exact tie.
  delete rows[3].evidence.boot.elapsedMs;
  assert.throws(() => replay(read()), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 86400000});
    assert.deepEqual(error.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, null);
    return true;
  });
  rows.pop();
  const tie = replay(read());
  assert.deepEqual(tie.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 0});
  assert.equal(tie.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, null);
  // This duration cancels. Withhold the complete score but preserve the tie.
  delete rows[0].evidence.archive.elapsedMs;
  assert.throws(() => replay(read()), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 0});
    return true;
  });
});

test("a source decimal advantage survives omitting a pass even when both times round to 10", () => {
  for (const check of ["archive", "boot"]) {
    const both = receipt("archive", false, false);
    both.evidence.boot.elapsedMs = both.evidence.archive.elapsedMs = 10;
    const pass = {...receipt("boot", true, true), id: "audit-2"};
    const raw = JSON.stringify({schema: 1, receipts: [both, pass]});
    const key = '"' + check + '":{"ok":false,"elapsedMs":';
    const snapshot = parseReplaySource(raw.replace(key + "10", key + "9.9999999999999999"));
    const margin = check === "archive" ? 1e-16 : -1e-16;
    const score = replayWindow([snapshot], 1, 2);
    assert.deepEqual(score.fixedDurationBootFirstMinusArchiveFirstMs, {lower: margin, upper: margin});
    assert.deepEqual(score.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, [both.id]);
    assert.equal(score.v1ModeledDelayMs, 53);
  }
});

test("a rounded tie in total delays does not erase a small fixed order advantage", () => {
  const pass = receipt("archive", true, true);
  pass.evidence.archive.elapsedMs = 2 ** 24;
  const failure = {...receipt("boot", true, false), id: "audit-2"};
  const tiny = 2 ** -30;
  failure.evidence.archive.elapsedMs = tiny;
  const report = orderHeadroomHistory([{schema: 1, receipts: [pass, failure]}]);
  assert.equal(report.fixedOrderDelayMs.bootFirst, report.fixedOrderDelayMs.archiveFirst);
  assert.deepEqual(report.fixedDurationBootFirstMinusArchiveFirstMs, {lower: -tiny, upper: -tiny});
  assert.deepEqual(report.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, ["audit-2"]);
});

test("equal total delay can hide a reversal of paired diagnostic costs after the final measurement", () => {
  const row = receipt("archive", true, true);
  row.evidence.archive.elapsedMs = 5;
  delete row.evidence.boot.elapsedMs;
  const snapshot = {schema: 1, receipts: [row]};
  assert.throws(() => replay(snapshot), error => {
    assert.deepEqual(error.pairedArchiveMinusBoot, {cases: 0, observedMs: null, v1ModeledMs: null});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  row.evidence.boot.elapsedMs = 24;
  for (const score of [replay(snapshot), replayHistory([snapshot, snapshot]), orderHeadroomHistory([snapshot])]) {
    assert.equal(score.observedDelayMs, 29);
    assert.equal(score.v1ModeledDelayMs, 29);
    assert.deepEqual(score.pairedArchiveMinusBoot, {cases: 1, observedMs: -19, v1ModeledMs: 19});
    assert.deepEqual(score.measuredDiagnosticCosts, {
      archive: {cases: 1, observedMs: 5, v1ModeledMs: 24},
      boot: {cases: 1, observedMs: 24, v1ModeledMs: 5}
    });
    // Both checks pass, so the cost reversal alone predicts no order advantage.
    assert.deepEqual(score.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 0});
  }
});

test("identical means by order can hide opposite paired duration rankings", () => {
  // Each check averages 4 ms in each recorded order. Two short first
  // checks are offset by a single long one, unlike six actual ties.
  const rows = [1, 1, 10, 1, 1, 10].map((ms, i) => {
    const first = i < 3 ? "archive" : "boot";
    const row = {...receipt(first, true, true), id: "audit-" + (i + 1)};
    row.evidence[first].elapsedMs = ms;
    row.evidence[row.evidence.order[1]].elapsedMs = 4;
    return row;
  });
  const ties = structuredClone(rows);
  for (const {evidence} of ties) evidence[evidence.order[0]].elapsedMs = 4;
  const snapshot = receipts => ({schema: 1, receipts});
  const history = [snapshot(rows.slice(0, 4)), snapshot(rows.slice(2))];
  const summary = orderHeadroomHistory(history);
  const control = orderHeadroomHistory([snapshot(ties)]);
  assert.deepEqual(summary.measuredByFirstCheck, control.measuredByFirstCheck);
  assert.deepEqual(summary.pairedArchiveMinusBoot, control.pairedArchiveMinusBoot);
  assert.equal(summary.observedDelayMs, control.observedDelayMs);
  const counts = {
    archive: {archiveFaster: 2, bootFaster: 1, tied: 0},
    boot: {archiveFaster: 1, bootFaster: 2, tied: 0}
  };
  for (const score of [summary, replayHistory(history), run(...rows)]) {
    assert.deepEqual(score.pairedDurationByFirstCheck, counts);
    assert.deepEqual(score.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 0});
  }
  assert.deepEqual(control.pairedDurationByFirstCheck, {
    archive: {archiveFaster: 0, bootFaster: 0, tied: 3},
    boot: {archiveFaster: 0, bootFaster: 0, tied: 3}
  });
  delete rows[3].evidence.boot.elapsedMs;
  assert.throws(() => replayHistory(history), error => {
    assert.deepEqual(error.pairedDurationByFirstCheck, {
      archive: counts.archive, boot: {archiveFaster: 1, bootFaster: 1, tied: 0}
    });
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("matching marginal costs and pooled gaps can hide errors in every paired gap", () => {
  const make = (id, a, b) => {
    const row = {...receipt("archive", true, true), id: "audit-" + id};
    row.evidence.archive.elapsedMs = a;
    row.evidence.boot.elapsedMs = b;
    return row;
  };
  const first = make(1, 20, 9), second = make(2, 28, 1);
  const paired = {schema: 1, receipts: [first, second]};
  const control = {schema: 1, receipts: [make(1, 20, 1), make(2, 28, 9)]};
  const a = orderHeadroomHistory([paired, paired]), b = orderHeadroomHistory([control]);
  assert.deepEqual(a.measuredDiagnosticCosts, b.measuredDiagnosticCosts);
  assert.deepEqual(a.v1DiagnosticMeanAbsoluteErrorMs, b.v1DiagnosticMeanAbsoluteErrorMs);
  assert.deepEqual(a.pairedArchiveMinusBoot, b.pairedArchiveMinusBoot);
  assert.deepEqual(a.pairedDurationByFirstCheck, b.pairedDurationByFirstCheck);
  // Gaps of 11 and 27 average to the v1 gap of 19, as do two exact matches.
  assert.equal(a.pairedGapMeanAbsoluteErrorMs, 8);
  assert.equal(b.pairedGapMeanAbsoluteErrorMs, 0);
  assert.equal(run(first, second).pairedGapMeanAbsoluteErrorMs, 8);
  const partial = make(3, 999, 1);
  delete partial.evidence.boot.elapsedMs;
  assert.throws(() => replayHistory([paired, {schema: 1, receipts: [second, partial]}]), error => {
    assert.equal(error.pairedArchiveMinusBoot.cases, 2);
    assert.equal(error.pairedGapMeanAbsoluteErrorMs, 8);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  assert.throws(() => run({...partial, id: "audit-1"}), error => error.pairedGapMeanAbsoluteErrorMs === null);
});

test("equal timing coverage can omit every slow guest startup", () => {
  const rows = Array.from({length: 20}, (_, i) => {
    const row = {...receipt("archive", true, true), id: "audit-" + (i + 1)};
    row.evidence.boot.bootMs = i + 1;
    return row;
  });
  function sample(missing) {
    const copy = structuredClone(rows);
    delete copy[missing].evidence.archive.elapsedMs;
    delete copy[missing + 1].evidence.boot.elapsedMs;
    const snapshot = {schema: 1, receipts: copy};
    let coverage;
    assert.throws(() => replayHistory([snapshot, snapshot]), error => {
      assert.equal(error.coverage.complete, 18);
      assert.equal(error.observedDelayMs, undefined);
      coverage = error.guestStartupTailCoverage;
      return true;
    });
    return coverage;
  }
  assert.deepEqual(sample(18), {
    startups: 20, p95Ms: 19, atOrAbove: 2, completePairs: 0,
    missingPairIds: ["audit-19", "audit-20"]
  });
  assert.deepEqual(sample(0), {
    startups: 20, p95Ms: 19, atOrAbove: 2, completePairs: 2, missingPairIds: []
  });
  rows[0].evidence.boot.bootMs = 19;
  assert.deepEqual(sample(0), {
    startups: 20, p95Ms: 19, atOrAbove: 3, completePairs: 2, missingPairIds: ["audit-1"]
  });
  for (const row of rows) delete row.evidence.boot.bootMs;
  assert.equal(sample(0), null);
});

test("joint failure swap counts agree with paired rankings across rounded ties", () => {
  for (const first of ["archive", "boot"]) {
    for (const [archive, boot, faster] of [
      ["9.9999999999999999", "10", "archive"],
      ["10.0000000000000002", "10.0000000000000001", "boot"],
      ["100000000000000001e-16", "10.0000000000000001", null],
      ["0", "0.0", null]
    ]) {
      assert.equal(Number(archive), Number(boot));
      const row = receipt(first, false, false);
      row.evidence.archive.elapsedMs = "ARCHIVE";
      row.evidence.boot.elapsedMs = "BOOT";
      const bytes = JSON.stringify({schema: 1, receipts: [row]})
        .replace('"ARCHIVE"', archive).replace('"BOOT"', boot);
      const history = [parseReplaySource(bytes), parseReplaySource(bytes)];
      const summary = orderHeadroomHistory(history);
      const window = receiptWindowCoverage(history, 1, 1);
      const ranking = faster ? faster + "Faster" : "tied";
      assert.equal(summary.pairedDurationByFirstCheck[first][ranking], 1);
      const benefit = Number(faster !== null && first !== faster);
      const harm = Number(first === faster);
      assert.deepEqual(window.committedBeneficialSwapCountBounds, {lower: benefit, upper: benefit});
      assert.deepEqual(window.committedHarmfulSwapCountBounds, {lower: harm, upper: harm});
      assert.deepEqual(window.swapBenefitSlots.positiveAtRecordedDurations, benefit ? [1] : []);
      const reversed = Number(faster === "archive");
      assert.deepEqual(window.recordedJointFailureV1Reversals, {lower: reversed, upper: reversed, unresolvedSlots: []});
      assert.equal(summary.jointFailureV1Order.reversed, reversed);
      assert.equal(summary.jointFailureV1Order.agreed, Number(faster === "boot"));
      assert.equal(summary.jointFailureV1Order.tied, Number(faster === null));
      assert.equal(summary.v1ModeledDelayMs, first === "archive" ? 24 : 5);
    }
  }
});

test("one long archive can carry a pooled 25% result while the other cannot", () => {
  const pass = receipt("archive", true, true);
  pass.evidence.archive.elapsedMs = 12;
  pass.evidence.boot.elapsedMs = 6;
  const [a, b] = [1, 2].map(ms => ({...receipt("archive", true, false), id: "audit-" + (ms + 1)}));
  for (const [row, ms] of [[a, 1], [b, 2]]) {
    delete row.evidence.archive.elapsedMs;
    row.evidence.boot.elapsedMs = ms;
  }
  const read = () => {
    let report;
    assert.throws(() => run(pass, a, b), error => {
      report = error;
      return error.observedDelayMs === undefined && error.message === "Full paired check durations required";
    });
    return report;
  };
  // Pooled x+y need only reach 7. With either boot failure omitted
  // the archive on the remaining failure must reach 19/3 or 20/3 ms.
  assert.deepEqual(read().fixedOrder25PctOmissions, [
    {fixedOrder: "bootFirst", omittedId: a.id, remainingTimingCount: 1, soleRemainingId: b.id,
     minimumRemainingTotalMs: {numerator: "20", denominator: 3}, ruledOut: false},
    {fixedOrder: "bootFirst", omittedId: b.id, remainingTimingCount: 1, soleRemainingId: a.id,
     minimumRemainingTotalMs: {numerator: "19", denominator: 3}, ruledOut: false}
  ]);
  a.evidence.archive.elapsedMs = 7;
  const partial = read();
  assert.equal(partial.fixedOrder25PctRequirements, undefined);
  assert.equal(partial.fixedOrder25PctOmissions[0].minimumRemainingTotalMs.numerator, "20");
  assert.equal(partial.fixedOrder25PctOmissions[1].remainingTimingCount, 0);
  assert.equal(partial.fixedOrder25PctOmissions[1].ruledOut, false);
  b.evidence.archive.elapsedMs = 0;
  assert.ok(!run(pass, a, b).fixedDuration25PctExclusions.includes("bootFirst"));
  assert.ok(run(pass, b).fixedDuration25PctExclusions.includes("bootFirst"));
  assert.ok(!run(pass, a).fixedDuration25PctExclusions.includes("bootFirst"));
});

test("omission cutoffs match direct replays for mixed failures in either order", () => {
  const incomplete = rows => {
    let report;
    assert.throws(() => run(...rows), error => {
      report = error;
      return error.message === "Full paired check durations required";
    });
    return report;
  };
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const rows = [receipt(first, true, true)];
    for (let i = 0; i < 3; i++) {
      const row = {...receipt(first, false, false), id: "audit-" + (i + 2)};
      row.evidence[first] = {ok: i === 1};
      row.evidence[second].elapsedMs = i + 1;
      rows.push(row);
    }
    // With no shared deadlines, dropping a contribution must agree with
    // physically removing the row. Fill a joint and then a single failure.
    for (const timed of [1, 2]) {
      rows[timed].evidence[first].elapsedMs = 2;
      const omissions = incomplete(rows).fixedOrder25PctOmissions;
      assert.equal(omissions.length, 3);
      for (const entry of omissions) {
        const rest = rows.filter(row => row.id !== entry.omittedId);
        assert.equal(entry.fixedOrder, second + "First");
        if (!entry.remainingTimingCount) {
          assert.ok(run(...rest).fixedDuration25PctExclusions.includes(entry.fixedOrder));
          assert.equal(entry.ruledOut, true);
          assert.equal(entry.minimumRemainingTotalMs, null);
        } else {
          const direct = incomplete(rest);
          const cutoff = entry.remainingTimingCount === 1
            ? direct.fixedOrder25PctRequirements[0].minimumElapsedMs
            : direct.fixedOrder25PctSumRequirements[0].minimumTotalElapsedMs;
          assert.deepEqual(entry.minimumRemainingTotalMs, cutoff);
          assert.equal(entry.ruledOut, false);
        }
      }
    }
  }
});

test("the joint bound counts only missing timings and clips negative deficits before adding", () => {
  const [known, a, b] = [1, 2, 3].map(i => ({...receipt("archive", true, false), id: "audit-" + i}));
  known.evidence.archive.elapsedMs = 1;
  known.evidence.boot.elapsedMs = 1;
  a.evidence.archive = {ok: true};
  a.evidence.boot.elapsedMs = 0.1;
  b.evidence.archive = {ok: false};
  b.evidence.boot.elapsedMs = 1.1;
  // Without a, the joint failure needs 4*1.1 + 1 - 3 = 2.4 thirds.
  // Without b, 0.1 + 1 - 3 is negative and cannot offset that debt.
  // Without known, both missing checks remain, so its constraint is separate.
  const read = () => replay(parseReplaySource(JSON.stringify({schema: 1, receipts: [known, a, b]})));
  assert.throws(read, error => {
    assert.deepEqual(error.fixedOrder25PctOmissionBounds, [{
      fixedOrder: "bootFirst", timings: [a, b].map(({id}) => ({id, diagnostic: "archive"})),
      minimumTotalElapsedMs: {numerator: "2.4", denominator: 3}, ruledOut: false
    }]);
    assert.equal(error.fixedOrder25PctOmissions[0].minimumRemainingTotalMs.numerator, "4.5");
    return true;
  });
  b.evidence.archive.elapsedMs = 0.8;
  assert.throws(read, error =>
    error.message === "Full paired check durations required" && error.fixedOrder25PctOmissionBounds === undefined);
});

test("three individually possible omissions can be impossible under one deadline", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const receipts = Array.from({length: 6}, (_, i) => ({...receipt(first, true, true), id: "audit-" + (i + 1)}));
    const [anchor, pass, a, b, c, tail] = receipts;
    const start = 6 * 21600000;
    anchor.verifiedAt = new Date(start).toISOString();
    pass.evidence[first].elapsedMs = pass.evidence[second].elapsedMs = 3;
    for (const row of [a, b, c]) {
      row.evidence[first] = {ok: true};
      row.evidence[second] = {ok: false, elapsedMs: 3};
    }
    tail.verifiedAt = new Date(start + 21).toISOString();
    tail.evidence[first].elapsedMs = "token";
    tail.evidence[second].elapsedMs = 0;
    const raw = JSON.stringify({schema: 1, generation: 6, lastSlot: 6, receipts});
    // Each pair must reach 4 ms, so their three durations must sum to
    // at least 6 ms. The clock requires 15 + sum + tail < 22 ms.
    for (const token of ["0.99999999999999999", "1", "1.00000000000000001"]) {
      const snapshot = parseReplaySource(raw.replace('"token"', token));
      assert.throws(() => replayWindow([snapshot], 2, 5), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.fixedOrder25PctSumRequirements[0].ruledOut, false);
        assert.deepEqual(error.fixedOrder25PctOmissions.map(x => x.ruledOut), [false, false, false]);
        assert.deepEqual(error.fixedOrder25PctOmissionBounds, [{
          fixedOrder: second + "First", timings: [a, b, c].map(({id}) => ({id, diagnostic: first})),
          minimumTotalElapsedMs: {numerator: "36", denominator: 6},
          ruledOut: token !== "0.99999999999999999",
          ...(token === "0.99999999999999999" ? {minimumSecondLargestMs: {numerator: "12", denominator: 6}} : {})
        }]);
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    }
    // A concrete witness at equality without the tight clock.
    for (const row of [a, b, c]) row.evidence[first].elapsedMs = 2;
    for (const omit of [a, b, c]) {
      const score = run(pass, ...[a, b, c].filter(row => row !== omit));
      assert.ok(!score.fixedDuration25PctExclusions.includes(second + "First"));
    }
  }
});

test("omitting a joint failure keeps its work in the shared timing budget", () => {
  const rows = [1, 2, 3, 4].map(i => ({...receipt("boot", true, true), id: "audit-" + i}));
  const [anchor, joint, single, tail] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  joint.evidence.boot = {ok: false};
  joint.evidence.archive = {ok: false, elapsedMs: 3};
  single.evidence.boot = {ok: true, bootMs: 2};
  single.evidence.archive = {ok: false, elapsedMs: 6};
  tail.evidence.boot.elapsedMs = "token";
  tail.evidence.archive.elapsedMs = 0;
  tail.verifiedAt = new Date(start + 15).toISOString();
  // For the joint failure alone, 4 * 3 <= 3 * boot. The omitted
  // single still reserves 6 + 1.5 ms. 3 + 4 + 7.5 + tail must be < 16.
  const raw = JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: rows});
  for (const token of ["1.49999999999999999", "1.5", "1.50000000000000001"]) {
    const snapshot = parseReplaySource(raw.replace('"token"', token));
    assert.throws(() => replayWindow([snapshot], 2, 3), error => {
      const [withoutJoint, withoutSingle] = error.fixedOrder25PctOmissions;
      assert.equal(withoutJoint.minimumRemainingTotalMs.numerator, "6");
      assert.equal(withoutJoint.ruledOut, false);
      assert.equal(withoutSingle.minimumRemainingTotalMs.numerator, "12");
      assert.equal(withoutSingle.ruledOut, token !== "1.49999999999999999");
      return true;
    });
  }
});

test("fixed order must recover its opposing failure penalty across both missing timings", () => {
  const opposing = receipt("archive", false, true);
  opposing.evidence.archive.elapsedMs = 2;
  opposing.evidence.boot.elapsedMs = 4;
  const failures = [1, 2].map(ms => {
    const row = receipt("archive", true, false);
    row.id = "audit-" + (ms + 1);
    row.evidence.archive = {ok: true};
    row.evidence.boot.elapsedMs = ms;
    return row;
  });
  // Recorded delay is 5+x+y. Always running boot first costs 9,
  // while choosing the cheaper order on each row costs only 5.
  assert.throws(() => run(opposing, ...failures), e => {
    assert.equal(e.observedDelayMs, undefined);
    assert.equal(e.fixedOrder25PctRequirements, undefined);
    assert.deepEqual(e.fixedOrder25PctSumRequirements, [{
      fixedOrder: "bootFirst", timings: failures.map(({id}) => ({id, diagnostic: "archive"})),
      minimumTotalElapsedMs: {numerator: "21", denominator: 3}, ruledOut: false, oneTimingMustExceedMs: 3
    }]);
    assert.equal(e.anyOrder25PctSumRequirement.minimumTotalElapsedMs.numerator, "5");
    return true;
  });
  failures[0].evidence.archive.elapsedMs = 3;
  assert.throws(() => run(opposing, ...failures), e => {
    assert.equal(e.fixedOrder25PctSumRequirements, undefined);
    assert.equal(e.fixedOrder25PctRequirements[0].minimumElapsedMs.numerator, "12");
    return true;
  });
  for (const ms of [3.75, 4]) {
    failures[1].evidence.archive.elapsedMs = ms;
    const rows = [opposing, ...failures];
    const fixed = structuredClone(rows);
    for (const row of fixed) row.evidence.order.reverse();
    const recorded = run(...rows);
    assert.equal(4 * run(...fixed).observedDelayMs <= 3 * recorded.observedDelayMs, ms === 4);
    assert.equal(recorded.v1ModeledDelayMs, 82);
  }
});

test("fixed order removes both startup floors and respects one exclusive deadline", () => {
  const rows = [1, 2, 3, 4].map(slot => ({...receipt("boot", true, true), id: "audit-" + slot}));
  const [anchor, a, b, tail] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  for (const row of [a, b]) {
    row.evidence.boot = {ok: true, bootMs: 2};
    row.evidence.archive = {ok: false, elapsedMs: 6};
  }
  tail.evidence.archive.elapsedMs = 0;
  tail.evidence.boot.elapsedMs = "token";
  tail.verifiedAt = new Date(start + 17).toISOString();
  // A 12 ms fixed delay needs 16 ms recorded. The two unknown boot
  // durations must sum to 4 ms, including the 3 ms already reserved.
  const source = JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: rows});
  for (const token of ["1.99999999999999999", "2", "2.00000000000000001"]) {
    const state = parseReplaySource(source.replace('"token"', token));
    assert.throws(() => replayWindow([state], 2, 3), e => {
      assert.deepEqual(e.fixedOrder25PctSumRequirements, [{
        fixedOrder: "archiveFirst", timings: [a, b].map(({id}) => ({id, diagnostic: "boot"})),
        minimumTotalElapsedMs: {numerator: "12", denominator: 3}, ruledOut: token !== "1.99999999999999999",
        ...(token === "1.99999999999999999" ? {oneTimingMustExceedMs: 1} : {})
      }]);
      return true;
    });
  }
});

test("fixed order separates opposite timing pools and includes joint failures", () => {
  const rows = ["boot", "boot", "archive", "archive"].map((first, i) => {
    const row = receipt(first, false, false);
    row.id = "audit-" + (i + 1);
    delete row.evidence[first].elapsedMs;
    row.evidence[row.evidence.order[1]].elapsedMs = i + 1;
    return row;
  });
  // On joint failures the fixed policy pays the second check in
  // the swapped rows and the unknown first check at its floor elsewhere.
  assert.throws(() => run(...rows), e => {
    assert.equal(e.anyOrder25PctSumRequirement, undefined);
    assert.deepEqual(e.fixedOrder25PctSumRequirements, [
      {fixedOrder: "archiveFirst", timings: rows.slice(0, 2).map(({id}) => ({id, diagnostic: "boot"})),
        minimumTotalElapsedMs: {numerator: "12", denominator: 3}, ruledOut: false, oneTimingMustExceedMs: 1},
      {fixedOrder: "bootFirst", timings: rows.slice(2).map(({id}) => ({id, diagnostic: "archive"})),
        minimumTotalElapsedMs: {numerator: "28", denominator: 3}, ruledOut: false, oneTimingMustExceedMs: 4}
    ]);
    return true;
  });
});

test("pooled timing cutoff survives a second boot failure and reduces to one timing after a join", () => {
  const pass = receipt("archive", true, true);
  pass.evidence.archive.elapsedMs = 12;
  pass.evidence.boot.elapsedMs = 6;
  const failures = [1, 2].map(ms => ({mode: "audit", actualMoneyMovedCents: 0, id: "audit-" + (ms + 1),
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: false, elapsedMs: ms}}}));
  const [a, b] = failures;
  // The minimum reporting delay is 21. A recorded delay of 21+x+y
  // must reach 28. Neither x nor y individually has to reach 7.
  assert.throws(() => run(pass, a, b), e => {
    assert.equal(e.observedDelayMs, undefined);
    assert.equal(e.anyOrder25PctRequirement, undefined);
    assert.deepEqual(e.anyOrder25PctSumRequirement, {
      timings: failures.map(({id}) => ({id, diagnostic: "archive"})),
      minimumTotalElapsedMs: {numerator: "21", denominator: 3}, ruledOut: false, oneTimingMustExceedMs: 3
    });
    return true;
  });
  a.evidence.archive.elapsedMs = 3;
  assert.throws(() => run(pass, a, b), e => {
    assert.equal(e.anyOrder25PctSumRequirement, undefined);
    assert.equal(e.anyOrder25PctRequirement.minimumElapsedMs.numerator, "12");
    return true;
  });
  for (const ms of [3.75, 4]) {
    b.evidence.archive.elapsedMs = ms;
    const recorded = run(pass, a, b);
    const swapped = structuredClone(failures);
    for (const row of swapped) row.evidence.order.reverse();
    assert.equal(4 * run(pass, ...swapped).observedDelayMs <= 3 * recorded.observedDelayMs, ms === 4);
    assert.equal(recorded.v1ModeledDelayMs, 87);
  }
});

test("pooled timing cutoff permits equality at independent caps and skips ambiguous joint failures", () => {
  const cap = 86400000;
  const rows = Array.from({length: 4}, (_, i) => {
    const row = receipt("archive", true, i < 2);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = cap;
    row.evidence.boot.elapsedMs = cap;
    if (i >= 2) delete row.evidence.archive.elapsedMs;
    return row;
  });
  // Four passing checks and two failed boots cost six caps in total.
  // To reach 25%, both missing archive checks must last exactly one cap.
  assert.throws(() => run(...rows), e => {
    assert.deepEqual(e.anyOrder25PctSumRequirement.minimumTotalElapsedMs,
      {numerator: String(6 * cap), denominator: 3});
    return e.anyOrder25PctSumRequirement.ruledOut === false;
  });
  const extra = {...receipt("archive", true, true), id: "audit-5"};
  assert.throws(() => run(...rows, extra), e => e.anyOrder25PctSumRequirement.ruledOut === true);
  rows[2].evidence.archive.ok = false;
  assert.throws(() => run(...rows), e => e.message === "Full paired check durations required" &&
    e.anyOrder25PctSumRequirement === undefined && e.anyOrder25PctRequirement === undefined);
});

test("two joint failures share one deadline and only the cheaper swap fits", () => {
  const rows = [1, 2, 3, 4, 5].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [anchor, pass, a, b, tail] = rows;
  const start = 5 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  pass.evidence.archive.elapsedMs = 3;
  pass.evidence.boot.elapsedMs = 0;
  a.evidence.archive = {ok: false};
  b.evidence.order.reverse();
  b.evidence.boot = {ok: false};
  tail.evidence.archive.elapsedMs = 0;
  tail.evidence.boot.elapsedMs = "token";
  tail.verifiedAt = new Date(start + 19).toISOString();
  for (const cheaperFirst of [true, false]) {
    a.evidence.boot = {ok: false, elapsedMs: cheaperFirst ? 3 : 6};
    b.evidence.archive = {ok: false, elapsedMs: cheaperFirst ? 6 : 3};
    // Swapping just the cheaper row needs 5 ms of missing work to cover
    // (3 + 4 * 3) / 3. Known checks use 12 ms before the unscored tail.
    const bytes = JSON.stringify({schema: 1, generation: 5, lastSlot: 5, receipts: rows});
    for (const token of ["2.99999999999999999", "3", "3.00000000000000001"]) {
      const state = parseReplaySource(bytes.replace('"token"', token));
      const excluded = token !== "2.99999999999999999";
      assert.throws(() => replayWindow([state], 2, 4), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.anyOrder25PctSumRequirement, undefined);
        assert.equal(error.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, excluded);
        return true;
      });
      if (!excluded) {
        state.receipts[2].evidence.archive.elapsedMs = cheaperFirst ? 5 : 0;
        state.receipts[3].evidence.boot.elapsedMs = cheaperFirst ? 0 : 5;
        assert.equal(replayWindow([state], 2, 4).fixedDuration25PctExclusions.includes("anyOrder"), false);
      }
    }
  }
});

test("shared timing exclusions match exhaustive choices across partial and full probe caps", () => {
  const cap = 86400000;
  const start = 6 * 21600000;
  for (const single of [false, true]) {
    const rows = Array.from({length: 6}, (_, i) => ({...receipt("archive", true, true), id: "audit-" + (i + 1)}));
    rows[0].verifiedAt = new Date(start).toISOString();
    rows[1].evidence.archive.elapsedMs = rows[1].evidence.boot.elapsedMs = cap;
    const costs = [cap / 2, cap / 3, cap / 3];
    for (const [i, cost] of costs.entries()) {
      rows[i + 2].evidence.archive = {ok: single && i === 0};
      rows[i + 2].evidence.boot = {ok: false, elapsedMs: cost};
    }
    rows[5].evidence.archive.elapsedMs = rows[5].evidence.boot.elapsedMs = 0;
    const known = 2 * cap + costs.reduce((sum, cost) => sum + cost, 0);
    for (const room of [cap / 2, 5 * cap / 6, 5 * cap / 6 + 1, cap, 14 * cap / 9, 14 * cap / 9 + 1, 3 * cap]) {
      rows[5].verifiedAt = new Date(start + known + room - 1).toISOString();
      const state = {schema: 1, generation: 6, lastSlot: 6, receipts: rows};
      // For each assignment maximize the swapped durations, keeping the
      // other unknowns at zero. The shared endpoint excludes equality.
      let possible = false;
      for (let mask = 0; mask < 8; mask++) {
        let recorded = 2 * cap + (single ? costs[0] : 0);
        let chosen = recorded;
        let capacity = 0;
        for (const [i, cost] of costs.entries()) {
          if (!(mask & (1 << i))) continue;
          capacity += cap;
          if (!single || i !== 0) chosen += cost;
        }
        recorded += Math.min(capacity, room);
        if (4 * chosen < 3 * recorded || (capacity < room && 4 * chosen === 3 * recorded)) possible = true;
      }
      assert.throws(() => replayWindow([state], 2, 5), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, !possible);
        return true;
      });
    }
  }
});

test("a zero reporting floor cannot satisfy 25% by choosing a zero denominator", () => {
  for (const first of ["archive", "boot"]) {
    const joint = receipt(first, false, false);
    const second = joint.evidence.order[1];
    delete joint.evidence[first].elapsedMs;
    joint.evidence[second].elapsedMs = 3;
    // Swapping requires 4 ms from the first check. Finishing in slot
    // millisecond 6 allows a strict saving, but requires x + 3 < 7.
    for (const elapsed of [6, 7]) {
      joint.verifiedAt = new Date(21600000 + elapsed).toISOString();
      assert.throws(() => run(joint), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.observedDelayMs, undefined);
        assert.deepEqual(error.anyOrder25PctRequirement, {
          id: joint.id, diagnostic: first, minimumElapsedMs: {numerator: "12", denominator: 3},
          ruledOut: elapsed === 6
        });
        assert.equal(error.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, elapsed === 6);
        return true;
      });
    }
    joint.evidence[first].elapsedMs = 4;
    assert.ok(!run(joint).fixedDuration25PctExclusions.includes("anyOrder"));
  }
});

test("one joint failure must independently reach 25% when all recorded floors are zero", () => {
  const a = receipt("archive", false, false);
  const b = {...receipt("boot", false, false), id: "audit-2"};
  delete a.evidence.archive.elapsedMs;
  delete b.evidence.boot.elapsedMs;
  a.evidence.boot.elapsedMs = "token";
  b.evidence.archive.elapsedMs = 70000000;
  const raw = JSON.stringify({schema: 1, receipts: [a, b]});
  // Exactly 75% of the inclusive first check cap permits a positive
  // witness in a, even though b alone could never meet the target.
  for (const token of ["64800000.0000000001", "64800000", "64799999.9999999999", "0"]) {
    const state = parseReplaySource(raw.replace('"token"', token));
    assert.throws(() => replay(state), error => {
      assert.equal(error.message, "Full paired check durations required");
      assert.equal(error.anyOrder25PctSumRequirement, undefined);
      assert.equal(error.fixedDuration25PctExclusions?.includes("anyOrder") ?? false,
        token === "64800000.0000000001");
      return true;
    });
    state.receipts[0].evidence.archive.elapsedMs = 86400000;
    state.receipts[1].evidence.boot.elapsedMs = 0;
    assert.equal(replay(state).fixedDuration25PctExclusions.includes("anyOrder"),
      token === "64800000.0000000001");
  }
});

test("a zero floor keeps the other joint failure's work in the shared deadline", () => {
  const receipts = [1, 2, 3, 4].map(i => ({...receipt("archive", false, false), id: "audit-" + i}));
  const [anchor, a, b, tail] = receipts;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  tail.evidence.archive.elapsedMs = tail.evidence.boot.elapsedMs = 0;
  delete a.evidence.archive.elapsedMs;
  delete b.evidence.archive.elapsedMs;
  a.evidence.boot.elapsedMs = 3;
  b.evidence.boot.elapsedMs = 6;
  // The two boots reserve 9 ms. Only a can reach the target in 4 ms
  // of archive time, and the shared endpoint excludes equality.
  for (const end of [13, 14]) {
    tail.verifiedAt = new Date(start + end - 1).toISOString();
    const snapshot = {schema: 1, generation: 4, lastSlot: 4, receipts};
    assert.throws(() => replayWindow([snapshot], 2, 3), error => {
      assert.equal(error.message, "Full paired check durations required");
      assert.equal(error.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, end === 13);
      return true;
    });
  }
});

test("multiple untimed joint failures respect the 25 percent boundary at independent caps", () => {
  const cap = 86400000;
  const pass = receipt("boot", true, true);
  pass.evidence.archive.elapsedMs = 12;
  pass.evidence.boot.elapsedMs = 0;
  const a = {...receipt("archive", false, false), id: "audit-2"};
  const b = {...receipt("boot", false, false), id: "audit-3"};
  delete a.evidence.archive.elapsedMs;
  delete b.evidence.boot.elapsedMs;
  a.evidence.boot.elapsedMs = "value";
  b.evidence.archive.elapsedMs = cap;
  const bytes = JSON.stringify({schema: 1, receipts: [pass, a, b]});
  // The optimal endpoints swap a at the cap and keep b at zero.
  // A boot duration of 64799997 on a offsets exactly 12 ms of passing work.
  for (const [value, excluded] of [["64799996.9999999999", false], ["64799997", false], ["64799997.0000000001", true]]) {
    const state = parseReplaySource(bytes.replace('"value"', value));
    assert.throws(() => replay(state), error => {
      assert.equal(error.message, "Full paired check durations required");
      assert.equal(error.anyOrder25PctSumRequirement, undefined);
      assert.equal(error.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, excluded);
      return true;
    });
    state.receipts[1].evidence.archive.elapsedMs = cap;
    state.receipts[2].evidence.boot.elapsedMs = 0;
    assert.equal(replay(state).fixedDuration25PctExclusions.includes("anyOrder"), excluded);
  }
});

test("mixed missing timings exclude 25 percent only if keeping and swapping the joint failure both fail", () => {
  const cap = 86400000;
  const pass = receipt("archive", true, true);
  pass.evidence.archive.elapsedMs = pass.evidence.boot.elapsedMs = cap;
  const single = {...receipt("archive", true, false), id: "audit-2"};
  single.evidence.boot.elapsedMs = cap;
  delete single.evidence.archive.elapsedMs;
  const joint = {...receipt("boot", false, false), id: "audit-3"};
  delete joint.evidence.boot.elapsedMs;
  const extra = {...receipt("boot", true, true), id: "audit-4"};
  extra.evidence.archive.elapsedMs = 3;
  extra.evidence.boot.elapsedMs = 0;
  // Two passing checks plus the failed boot cost three caps. Keeping a
  // zero duration joint failure permits equality. With 3 ms extra, only
  // swapping both rows can suffice, at 4 * joint archive <= 3 * cap - 3.
  for (const [tail, archive, first, excluded] of [
    [[], cap, 0, false], [[extra], (3 * cap - 3) / 4, cap, false], [[extra], (3 * cap - 3) / 4 + 1, cap, true]
  ]) {
    joint.evidence.archive.elapsedMs = archive;
    const rows = [pass, single, joint, ...tail];
    assert.throws(() => run(...rows), e => {
      assert.equal(e.message, "Full paired check durations required");
      assert.equal(e.anyOrder25PctSumRequirement, undefined);
      assert.equal(e.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, excluded);
      return true;
    });
    const complete = structuredClone(rows);
    complete[1].evidence.archive.elapsedMs = cap;
    complete[2].evidence.boot.elapsedMs = first;
    assert.equal(run(...complete).fixedDuration25PctExclusions.includes("anyOrder"), excluded);
  }
});

test("keeping an untimed joint failure still reserves its work on the shared deadline", () => {
  const rows = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [anchor, joint, single, tail] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  joint.evidence.archive = {ok: false};
  joint.evidence.boot = {ok: false, elapsedMs: 6};
  single.evidence.order.reverse();
  single.evidence.boot = {ok: true, bootMs: 2};
  single.evidence.archive = {ok: false, elapsedMs: 6};
  tail.evidence.archive.elapsedMs = 0;
  tail.evidence.boot.elapsedMs = "token";
  tail.verifiedAt = new Date(start + 17).toISOString();
  // Keeping the joint order needs at least 2 ms of boot, swapping needs
  // 10 ms across both missing checks. The shared deadline excludes 18 ms.
  const bytes = JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: rows});
  for (const token of ["3.99999999999999999", "4", "4.00000000000000001"]) {
    const state = parseReplaySource(bytes.replace('"token"', token));
    assert.throws(() => replayWindow([state], 2, 3), e => {
      assert.equal(e.message, "Full paired check durations required");
      assert.equal(e.fixedDuration25PctExclusions?.includes("anyOrder") ?? false, token !== "3.99999999999999999");
      return true;
    });
  }
});

test("pooled timing cutoff counts each shared deadline once at source precision", () => {
  const rows = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [anchor, a, b, tail] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  a.evidence.archive = {ok: true};
  a.evidence.boot = {ok: false, elapsedMs: 6};
  b.evidence.order.reverse();
  b.evidence.boot = {ok: true, bootMs: 2};
  b.evidence.archive = {ok: false, elapsedMs: 6};
  tail.evidence.archive.elapsedMs = 0;
  tail.evidence.boot.elapsedMs = "token";
  tail.verifiedAt = new Date(start + 17).toISOString();
  // Both first checks together need 4 ms, including the startup floor.
  // The two failures consume 12 more, leaving strictly less than 2 for the tail.
  const source = JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: rows});
  for (const token of ["1.99999999999999999", "2", "2.00000000000000001"]) {
    const state = parseReplaySource(source.replace('"token"', token));
    assert.throws(() => replayWindow([state], 2, 3), e => {
      assert.deepEqual(e.anyOrder25PctSumRequirement, {
        timings: [{id: a.id, diagnostic: "archive"}, {id: b.id, diagnostic: "boot"}],
        minimumTotalElapsedMs: {numerator: "12", denominator: 3},
        ruledOut: token !== "1.99999999999999999",
        ...(token === "1.99999999999999999" ? {oneTimingMustExceedMs: 1} : {})
      });
      return true;
    });
  }
});

test("any order can keep an opposing first failure and still save 25 percent", () => {
  const pass = receipt("boot", true, true);
  pass.evidence.archive.elapsedMs = 12;
  pass.evidence.boot.elapsedMs = 6;
  const opposing = {...receipt("archive", false, true), id: "audit-2"};
  opposing.evidence.archive.elapsedMs = 2;
  opposing.evidence.boot = {ok: true, bootMs: 6};
  const target = {...receipt("archive", true, false), id: "audit-3"};
  target.evidence.archive = {ok: true};
  target.evidence.boot.elapsedMs = 1;
  assert.throws(() => run(pass, opposing, target), e => {
    assert.equal(e.observedDelayMs, undefined);
    assert.equal(e.fixedOrder25PctRequirements[0].minimumElapsedMs.numerator, "43");
    assert.deepEqual(e.anyOrder25PctRequirement, {id: target.id, diagnostic: "archive",
      minimumElapsedMs: {numerator: "21", denominator: 3}, ruledOut: false});
    return true;
  });
  const another = {...structuredClone(target), id: "audit-4"};
  another.evidence.order.reverse();
  another.evidence.boot = {ok: true};
  another.evidence.archive = {ok: false, elapsedMs: 2};
  assert.throws(() => run(pass, opposing, target, another), e =>
    e.message === "Full paired check durations required" && e.anyOrder25PctRequirement === undefined);
  opposing.evidence.boot.elapsedMs = 6;
  for (const ms of [6.75, 7]) {
    target.evidence.archive.elapsedMs = ms;
    const recorded = run(pass, opposing, target);
    const swapped = structuredClone(target);
    swapped.evidence.order.reverse();
    const best = run(pass, opposing, swapped);
    assert.equal(4 * best.observedDelayMs <= 3 * recorded.observedDelayMs, ms === 7);
  }
});

test("any order accounts for both branches of a joint failure", () => {
  for (const first of ["boot", "archive"]) {
    const second = first === "boot" ? "archive" : "boot";
    const pass = receipt(first, true, true);
    pass.evidence.archive.elapsedMs = 12;
    pass.evidence.boot.elapsedMs = 6;
    const known = {...receipt(first, false, false), id: "audit-2"};
    known.evidence[first].elapsedMs = 10;
    known.evidence[second].elapsedMs = 4;
    const target = {...receipt(first, false, false), id: "audit-3"};
    delete target.evidence[first].elapsedMs;
    target.evidence[second].elapsedMs = 3;
    // Other rows contribute 18 + min(10, 16 - 30) = 4. Swapping
    // the target is necessary and requires 3x >= 4 + 4 * 3.
    assert.throws(() => run(pass, known, target), e => {
      assert.deepEqual(e.anyOrder25PctRequirement, {id: target.id, diagnostic: first,
        minimumElapsedMs: {numerator: "16", denominator: 3}, ruledOut: false});
      return true;
    });
    // The known swap alone now suffices at x = 0.
    known.evidence[first].elapsedMs = 12;
    assert.throws(() => run(pass, known, target), e =>
      e.message === "Full paired check durations required" && e.anyOrder25PctRequirement === undefined);
  }
});

test("a 25 percent reduction against recorded order charges passing audits and opposing failures", () => {
  const pass = receipt("boot", true, true);
  pass.evidence.archive.elapsedMs = 12;
  pass.evidence.boot.elapsedMs = 6;
  const a = {...receipt("archive", false, true), id: "audit-2"};
  a.evidence.archive.elapsedMs = 2;
  a.evidence.boot = {ok: true, bootMs: 6};
  const b = {...receipt("archive", true, false), id: "audit-3"};
  b.evidence.archive = {ok: true};
  b.evidence.boot.elapsedMs = 1;
  const read = (...rows) => {
    let report;
    assert.throws(() => run(...rows), e => {
      report = e;
      return e.message === "Full paired check durations required" && e.observedDelayMs === undefined;
    });
    return report.fixedOrder25PctRequirements;
  };
  // Reporting costs at the other floors are 21 + x versus 26.5.
  // 4 * 26.5 <= 3 * (21 + x) requires 3x >= 43.
  const expected = {id: b.id, diagnostic: "archive", fixedOrder: "bootFirst",
    minimumElapsedMs: {numerator: "43", denominator: 3}, ruledOut: false};
  assert.deepEqual(read(pass, a, b), [expected]);
  // An additional unknown saving prevents attribution to a single timing.
  const other = {...structuredClone(b), id: "audit-4"};
  assert.equal(read(pass, a, b, other), undefined);
  other.evidence.archive.elapsedMs = 3;
  assert.deepEqual(read(pass, a, b, other), [
    {...expected, minimumElapsedMs: {numerator: "35", denominator: 3}}
  ]);
  for (const ms of [14, 15]) {
    b.evidence.archive.elapsedMs = ms;
    a.evidence.boot.elapsedMs = 5.5;
    const recorded = run(pass, a, b);
    const fixed = run(...[pass, a, b].map(row => ({...row, evidence: {...row.evidence, order: ["boot", "archive"]}})));
    assert.equal(4 * fixed.observedDelayMs <= 3 * recorded.observedDelayMs, ms === 15);
    assert.equal(recorded.v1ModeledDelayMs, 82);
  }
});

test("a 25 percent reduction includes the exact probe cap and replaces a startup floor once", () => {
  const joint = receipt("archive", false, false);
  delete joint.evidence.archive.elapsedMs;
  joint.evidence.boot.elapsedMs = "token";
  const bytes = JSON.stringify({schema: 1, receipts: [joint]});
  for (const [token, numerator, ruledOut] of [
    ["64800000", "259200000", false],
    ["64800000.0000000001", "259200000.0000000004", true]
  ]) {
    assert.throws(() => replay(parseReplaySource(bytes.replace('"token"', token))), e => {
      const [r] = e.fixedOrder25PctRequirements;
      assert.equal(r.minimumElapsedMs.numerator, numerator);
      assert.equal(r.ruledOut, ruledOut);
      return true;
    });
  }
  const row = receipt("boot", false, true);
  row.evidence.archive.elapsedMs = 30;
  row.evidence.boot = {ok: true, bootMs: 6};
  // 30 versus 30 + x needs x >= 10, including the existing 5.5 ms floor.
  assert.throws(() => run(row), e => {
    assert.deepEqual(e.fixedOrder25PctRequirements, [{id: row.id, diagnostic: "boot",
      fixedOrder: "archiveFirst", minimumElapsedMs: {numerator: "30", denominator: 3}, ruledOut: false}]);
    return true;
  });
  row.evidence.boot.bootMs = 11;
  assert.throws(() => run(row), e => e.coverage.missingBoot === 1 && e.fixedOrder25PctRequirements === undefined);
});

test("any order uses the exact shared deadline and the boot startup floor", () => {
  const pass = receipt("archive", true, true);
  const target = {...receipt("boot", false, true), id: "audit-2"};
  const tail = {...receipt("archive", true, true), id: "audit-3"};
  const start = 3 * 21600000;
  pass.verifiedAt = new Date(start).toISOString();
  target.evidence.boot = {ok: true, bootMs: 2};
  target.evidence.archive.elapsedMs = 6;
  tail.evidence.archive.elapsedMs = 0;
  tail.evidence.boot.elapsedMs = "token";
  tail.verifiedAt = new Date(start + 9).toISOString();
  // Saving 25% requires x >= 2. At x=2 the pooled work must be
  // strictly below 10, so the tail must take less than 2 ms.
  const source = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts: [pass, target, tail]});
  for (const token of ["1.99999999999999999", "2", "2.00000000000000001"]) {
    const state = parseReplaySource(source.replace('"token"', token));
    assert.throws(() => replayWindow([state], 2, 2), e => {
      assert.deepEqual(e.anyOrder25PctRequirement, {id: target.id, diagnostic: "boot",
        minimumElapsedMs: {numerator: "6", denominator: 3}, ruledOut: token !== "1.99999999999999999"});
      return true;
    });
  }
  target.evidence.boot.bootMs = 3;
  assert.throws(() => run(target), e =>
    e.message === "Full paired check durations required" && e.anyOrder25PctRequirement === undefined);
});

test("a 25 percent reduction respects the exclusive pooled deadline at source precision", () => {
  for (const first of ["archive", "boot"]) {
    const other = first === "archive" ? "boot" : "archive";
    const rows = [1, 2, 3].map(slot => ({...receipt(first, true, true), id: "audit-" + slot}));
    const [anchor, joint, tail] = rows;
    const start = 3 * 21600000;
    anchor.verifiedAt = new Date(start).toISOString();
    joint.evidence[first] = {ok: false};
    joint.evidence[other] = {ok: false, elapsedMs: 6};
    // The joint failure needs 8 + 6 ms. The tail runs outside the score
    // window, but still shares the exclusive 20 ms completion deadline.
    tail.evidence.archive.elapsedMs = 0;
    tail.evidence.boot.elapsedMs = "token";
    tail.verifiedAt = new Date(start + 19).toISOString();
    const bytes = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts: rows});
    for (const token of ["5.99999999999999999", "6", "6.00000000000000001"]) {
      const state = parseReplaySource(bytes.replace('"token"', token));
      assert.throws(() => replayWindow([state], 2, 2), e => {
        assert.deepEqual(e.fixedOrder25PctRequirements, [{id: joint.id, diagnostic: first,
          fixedOrder: other + "First", minimumElapsedMs: {numerator: "24", denominator: 3},
          ruledOut: token !== "5.99999999999999999"}]);
        return true;
      });
    }
  }
});

test("pooled timing cutoffs rule out a strict win without claiming a field score", () => {
  const a = receipt("archive", false, true);
  const b = {...receipt("boot", true, false), id: "audit-2"};
  const c = {...receipt("archive", true, false), id: "audit-3"};
  a.evidence.boot = {ok: true, bootMs: 2316};
  b.evidence.archive = {ok: true};
  c.evidence.archive = {ok: true};
  const read = () => {
    let result;
    assert.throws(() => run(a, b, c), error => {
      assert.equal(error.observedDelayMs, undefined);
      result = error;
      return error.message === "Full paired check durations required";
    });
    return result;
  };
  assert.deepEqual(read().fixedOrderSumScreens, [{
    ids: [b.id, c.id], diagnostic: "archive", atOrBelowTotalMsExact: "2315.5",
    rulesOutStrictWinFor: "bootFirst"
  }]);
  b.evidence.archive.elapsedMs = 1000;
  assert.equal(read().fixedOrderSumScreens, undefined);
  assert.equal(read().fixedOrderScreens[0].atOrBelowMsExact, "1315.5");
  for (const ms of [1315, 1315.5, 1316]) {
    c.evidence.archive.elapsedMs = ms;
    assert.equal(read().fixedDurationBootFirstMinusArchiveFirstMs.lower < 0, ms > 1315.5);
  }
});

test("partial timing files move the pooled cutoff by the exact measured amount", t => {
  const folder = mkdtempSync(join(tmpdir(), "pooled-cutoff-"));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const rows = [1, 2, 3].map(i => ({...receipt("boot", false, false), id: "audit-" + i}));
  for (const {evidence} of rows) {
    delete evidence.archive.elapsedMs;
    delete evidence.boot.elapsedMs;
  }
  const bytes = JSON.stringify({schema: 1, receipts: rows});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(folder, "qa.json"), bytes);
  const read = (name, ...args) => {
    const cli = fileURLToPath(new URL(name, import.meta.url));
    const result = spawnSync(process.execPath, [cli, "qa.json", ...args], {cwd: folder, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const report = JSON.parse(result.stderr);
    assert.equal(report.error, "incomplete-timings");
    assert.equal(report.observedDelayMs, undefined);
    return report.fixedOrderSumScreens;
  };
  const write = entries => writeFileSync(join(folder, "timings.json"), JSON.stringify({
    model: "full-check-elapsed-ms-v1", checkpointSha256, rows: entries
  }).replace('"exact"', "7.00000000000000001"));
  write([]);
  const raw = read("./observed-cost.mjs");
  assert.deepEqual(raw.map(s => s.atOrBelowTotalMsExact), ["0", "0"]);
  assert.deepEqual(read("./replay-timing-file.mjs", "timings.json"), raw);
  // The first joint failure favors archive by just over 2 ms. Only the
  // remaining archive sum can erase that advantage at the opposite floor.
  write([{id: rows[0].id, archiveElapsedMs: 5, bootElapsedMs: "exact"}]);
  assert.deepEqual(read("./replay-timing-file.mjs", "timings.json"), [{
    ids: [rows[1].id, rows[2].id], diagnostic: "archive",
    atOrBelowTotalMsExact: "2.00000000000000001", rulesOutStrictWinFor: "bootFirst"
  }]);
});

test("pooled timing cutoffs reserve the measured work outside the replay window exactly", () => {
  const rows = [1, 2, 3, 4, 5].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  const [anchor, a, b, c, tail] = rows;
  const start = 5 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  tail.verifiedAt = new Date(start + 19).toISOString();
  tail.evidence.archive.elapsedMs = 2;
  tail.evidence.boot.elapsedMs = 3;
  a.evidence.archive = {ok: true, elapsedMs: "token"};
  a.evidence.boot = {ok: false, elapsedMs: 1};
  for (const row of [b, c]) {
    row.evidence.archive = {ok: false, elapsedMs: 1};
    row.evidence.boot = {ok: true, bootMs: 3};
  }
  // At the tie the two missing boots sum to the archive measurement.
  // Including three failures and the tail requires 2 * token + 8 < 20.
  const bytes = JSON.stringify({schema: 1, generation: 5, lastSlot: 5, receipts: rows});
  for (const token of ["4.99999999999999999", "5", "5.99999999999999999", "6", "6.00000000000000001"]) {
    const snapshot = parseReplaySource(bytes.replace('"token"', token));
    assert.throws(() => replayWindow([snapshot], 2, 4), e => {
      assert.deepEqual(e.fixedOrderSumScreens, token.startsWith("5") ? [{
        ids: [b.id, c.id], diagnostic: "boot", atOrBelowTotalMsExact: token,
        rulesOutStrictWinFor: "archiveFirst"
      }] : undefined);
      return e.message === "Full paired check durations required";
    });
  }
});

test("two opposite missing timings can rule out a strict win with one measurement", () => {
  const a = receipt("archive", false, true);
  const b = {...receipt("archive", true, false), id: "audit-2"};
  a.evidence.boot = {ok: true, bootMs: 2316};
  b.evidence.archive = {ok: true};
  const read = () => {
    let report;
    assert.throws(() => run(a, b), error => {
      assert.equal(error.observedDelayMs, undefined);
      report = error;
      return error.message === "Full paired check durations required";
    });
    return report;
  };
  const expected = {id: b.id, diagnostic: "archive", atOrBelowMsExact: "2315.5",
    rulesOutStrictWinFor: "bootFirst", otherId: a.id, otherFloorMs: 2315.5};
  assert.equal(read().fixedOrderCrossover, null);
  assert.deepEqual(read().fixedOrderScreens, [expected]);
  for (const ms of [2315, 2315.5, 2316]) {
    b.evidence.archive.elapsedMs = ms;
    const report = read();
    assert.equal(report.fixedOrderScreens, undefined);
    assert.equal(report.fixedOrderCrossover.tiePossible, ms >= 2315.5);
    assert.equal(report.fixedDurationBootFirstMinusArchiveFirstMs.lower < 0, ms > 2315.5);
  }
  delete b.evidence.archive.elapsedMs;
  delete a.evidence.boot.bootMs;
  assert.deepEqual(read().fixedOrderScreens, [
    {...expected, atOrBelowMsExact: "0", otherFloorMs: 0},
    {id: a.id, diagnostic: "boot", atOrBelowMsExact: "0",
     rulesOutStrictWinFor: "archiveFirst", otherId: b.id, otherFloorMs: 0}
  ]);
});

test("two opposite missing timings retain exact offsets and exclude unreachable cutoffs", () => {
  const joint = receipt("boot", false, false);
  delete joint.evidence.archive.elapsedMs;
  delete joint.evidence.boot.elapsedMs;
  joint.verifiedAt = new Date(21600000 + 9).toISOString();
  for (const check of ["boot", "archive"]) {
    const offset = {...receipt("archive", check === "archive", check === "boot"), id: "audit-2"};
    offset.evidence[check].elapsedMs = "token";
    const source = JSON.stringify({schema: 1, receipts: [joint, offset]});
    for (const token of ["9.99999999999999999", "10", "10.00000000000000001"]) {
      const state = parseReplaySource(source.replace('"token"', token));
      assert.throws(() => replayHistory([state, state]), error => {
        assert.deepEqual(error.fixedOrderScreens, token.startsWith("9") ? [{
          id: joint.id, diagnostic: check === "boot" ? "archive" : "boot",
          atOrBelowMsExact: token, rulesOutStrictWinFor: check + "First",
          otherId: joint.id, otherFloorMs: 0
        }] : []);
        return true;
      });
    }
  }
});

test("two missing timing cutoffs reserve work outside the selected window", () => {
  const rows = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [anchor, a, b, last] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  a.evidence.archive = {ok: false, elapsedMs: 2};
  a.evidence.boot = {ok: true, bootMs: 6};
  b.evidence.archive = {ok: true};
  b.evidence.boot = {ok: false, elapsedMs: 1};
  last.evidence.archive.elapsedMs = 3;
  last.evidence.boot.elapsedMs = 4;
  const snapshot = {schema: 1, generation: 4, lastSlot: 4, receipts: rows};
  // The tie needs 2 + 5.5 + 5.5 + 1 + 3 + 4 = 21 ms in the shared interval.
  for (const end of [20, 21]) {
    last.verifiedAt = new Date(start + end).toISOString();
    assert.throws(() => replayWindow([snapshot], 2, 3), error => {
      assert.deepEqual(error.fixedOrderScreens.map(s => s.atOrBelowMsExact), end === 20 ? [] : ["5.5"]);
      return true;
    });
  }
});

test("one missing order duration has a crossover even with unrelated timings missing", () => {
  for (const check of ["archive", "boot"]) {
    const other = check === "archive" ? "boot" : "archive";
    const row = receipt("archive", false, false);
    const pass = {...receipt("boot", true, true), id: "audit-2"};
    delete pass.evidence.archive.elapsedMs;
    delete row.evidence[check].elapsedMs;
    const history = [{schema: 1, receipts: [row, pass]}];
    const read = () => {
      let crossover;
      assert.throws(() => replayHistory([...history, ...history]), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.observedDelayMs, undefined);
        crossover = error.fixedOrderCrossover;
        return true;
      });
      return crossover;
    };
    row.evidence[other].elapsedMs = 10;
    const expected = {
      id: "audit-1", diagnostic: check, tieMs: 10, lowerMs: 0, upperBoundMs: 86400000,
      fasterBelow: check + "First", fasterAbove: other + "First", tiePossible: true
    };
    assert.deepEqual(read(), expected);
    // An end timestamp of 19 ms excludes the 20 ms tie.
    row.verifiedAt = new Date(21600000 + 19).toISOString();
    assert.deepEqual(read(), {...expected, upperBoundMs: 10, tiePossible: false});
    row.verifiedAt = new Date(21600000 + 20).toISOString();
    assert.deepEqual(read(), {...expected, upperBoundMs: 11});
    delete row.evidence[other].elapsedMs;
    assert.equal(read(), null);
    row.evidence[other].elapsedMs = 10;
    row.evidence[check].elapsedMs = 10;
    assert.equal(read(), null);
  }
});

test("a fixed order tie must fit the exclusive deadline before source rounding", () => {
  for (const check of ["archive", "boot"]) {
    const row = receipt("archive", false, false);
    delete row.evidence[check].elapsedMs;
    row.evidence[check === "archive" ? "boot" : "archive"].elapsedMs = 10;
    row.verifiedAt = new Date(21600000 + 19).toISOString();
    const raw = JSON.stringify({schema: 1, receipts: [row]});
    for (const [token, fits] of [["9.9999999999999999", true], ["1e1", false], ["10.0000000000000001", false]]) {
      const snapshot = parseReplaySource(raw.replace('"elapsedMs":10', '"elapsedMs":' + token));
      assert.throws(() => replay(snapshot), error => {
        assert.equal(error.fixedOrderCrossover.tiePossible, fits, check + " " + token);
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    }
  }
});

test("crossover includes exact zero and the duration cap but rejects rounded overshoots", () => {
  const target = receipt("archive", false, true);
  delete target.evidence.boot.elapsedMs;
  const a = {...receipt("archive", true, false), id: "audit-2"};
  const b = {...receipt("archive", false, true), id: "audit-3"};
  const c = {...receipt("archive", false, true), id: "audit-4"};
  a.evidence.archive.elapsedMs = 0.3;
  b.evidence.boot.elapsedMs = 0.2;
  c.evidence.boot.elapsedMs = 0.1;
  const snapshot = {schema: 1, receipts: [target, a, b, c]};
  function check(raw, tieMs, fits) {
    assert.throws(() => replayHistory([parseReplaySource(raw)]), error => {
      assert.equal(error.fixedOrderCrossover.tieMs, tieMs);
      assert.equal(error.fixedOrderCrossover.tiePossible, fits);
      return true;
    });
  }
  check(JSON.stringify(snapshot), 0, true);
  check(JSON.stringify(snapshot).replace("0.3", "0.29999999999999999"), -1e-17, false);
  a.evidence.archive.elapsedMs = 86400000;
  b.evidence.boot.elapsedMs = 0.1;
  c.evidence.boot.ok = false;
  c.evidence.archive.elapsedMs = 0.2;
  check(JSON.stringify(snapshot), 86400000, true);
  check(JSON.stringify(snapshot).replace("0.2", "0.20000000000000001"), 86400000, false);
});

test("pooled crossover counts exact work outside the window and respects the guest floor", () => {
  const anchor = receipt("archive", true, true);
  const target = {...receipt("archive", false, true), id: "audit-2"};
  const offset = {...receipt("archive", true, false), id: "audit-3"};
  const last = {...receipt("boot", true, true), id: "audit-4"};
  anchor.verifiedAt = new Date(4 * 21600000).toISOString();
  target.evidence.archive.elapsedMs = 2;
  target.evidence.boot = {ok: true, bootMs: 8};
  offset.evidence.archive.elapsedMs = 8.5;
  offset.evidence.boot.elapsedMs = 1;
  last.evidence.archive.elapsedMs = 3;
  last.evidence.boot.elapsedMs = 4;
  last.verifiedAt = new Date(4 * 21600000 + 26).toISOString();
  const raw = JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: [anchor, target, offset, last]});
  // A tie at 8.5 ms exactly fills the exclusive 27 ms interval.
  const shorter = raw.replace('"elapsedMs":4}', '"elapsedMs":3.9999999999999999}');
  const atFloor = shorter.replace('"bootMs":8', '"bootMs":9');
  for (const [input, fits] of [[raw, false], [shorter, true], [atFloor, true],
      [atFloor.replace("8.5", "8.4999999999999999"), false]]) {
    assert.throws(() => replayWindow([parseReplaySource(input)], 2, 3), error => {
      assert.equal(error.message, "Full paired check durations required");
      assert.equal(error.fixedOrderCrossover.tiePossible, fits);
      return true;
    });
  }
});

test("a pooled crossover respects guest startup and work outside the scoring window", () => {
  const rows = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const [anchor, archiveFailure, bootFailure, last] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  archiveFailure.evidence.archive = {ok: false, elapsedMs: 2};
  archiveFailure.evidence.boot = {ok: true, bootMs: 6};
  bootFailure.evidence.archive.elapsedMs = 8;
  bootFailure.evidence.boot = {ok: false, elapsedMs: 1};
  last.evidence.archive.elapsedMs = 3;
  last.evidence.boot.elapsedMs = 4;
  const snapshot = {schema: 1, generation: 4, lastSlot: 4, receipts: rows};
  function check(end, tiePossible) {
    last.verifiedAt = new Date(start + end).toISOString();
    assert.throws(() => replayWindow([snapshot], 2, 3), error => {
      assert.deepEqual(error.fixedOrderCrossover, {
        id: "audit-2", diagnostic: "boot", tieMs: 8, lowerMs: 5.5, upperBoundMs: end + 1 - 18,
        fasterBelow: "bootFirst", fasterAbove: "archiveFirst", tiePossible
      });
      return true;
    });
  }
  check(25, false);
  check(26, true);
  archiveFailure.evidence.boot.bootMs = 9;
  assert.throws(() => replayWindow([snapshot], 2, 3), error => {
    assert.equal(error.fixedOrderCrossover.lowerMs, 8.5);
    assert.equal(error.fixedOrderCrossover.tiePossible, false);
    return true;
  });
});

test("v1 underestimate counts retain decimal precision through completion of the second check", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "boot" ? "archive" : "boot";
    const base = first === "boot" ? 5 : 24;
    for (const [token, count] of [[base + ".0000000000000001", 1], [base + "0e-1", 0],
                                  [(base - 1) + ".9999999999999999", 0]]) {
      const row = receipt(first, false, false);
      row.evidence[first].elapsedMs = "source";
      delete row.evidence[second].elapsedMs;
      const snapshot = parseReplaySource(JSON.stringify({schema: 1, receipts: [row]}).replace('"source"', token));
      const check = report => {
        const expected = {lower: count, upper: count};
        assert.deepEqual(report[first === "boot" ? "v1BootUnderestimatedCases" : "v1ArchiveUnderestimatedCases"], expected);
        assert.deepEqual(report.v1ReportingDelayUnderestimatedCases, expected);
      };
      assert.throws(() => replay(snapshot), error => {
        assert.equal(error.observedDelayMs, undefined);
        check(error);
        return true;
      });
      snapshot.receipts[0].evidence[second].elapsedMs = 50;
      const report = orderHeadroomHistory([snapshot, snapshot]);
      check(report);
      assert.equal(report.v1ModeledDelayMs, base);
      assert.equal(report.observedDelayMs, base);
    }
  }
});

test("v1 compares summed reporting durations before rounding either source decimal", () => {
  for (const first of ["archive", "boot"]) {
    for (const [a, b, count] of [
      ["24.0000000000000002", "4.9999999999999999", 1],
      ["24.0000000000000001", "4.9999999999999999", 0],
      ["24.0000000000000001", "4.9999999999999998", 0],
      ["2.41e1", "4.9", 0], ["29", "5e-324", 1], ["0", "29", 0]
    ]) {
      const row = receipt(first, true, true);
      const source = JSON.stringify({schema: 1, receipts: [row]}).replace("13.25", a).replace("45.75", b);
      const snapshot = parseReplaySource(source);
      const report = orderHeadroomHistory([snapshot]);
      assert.equal(report.v1ModeledDelayMs, 29);
      assert.deepEqual(report.v1ReportingDelayUnderestimatedCases, {lower: count, upper: count});
      // A separate first failure has no missing reporting duration.
      const extra = {...receipt("boot", true, false), id: "audit-2"};
      extra.evidence.boot.elapsedMs = 5;
      delete extra.evidence.archive.elapsedMs;
      assert.throws(() => replayHistory([snapshot, {schema: 1, receipts: [extra]}]), error => {
        assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: count, upper: count});
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    }
  }
});

test("equal absolute v1 errors can hide opposite failure reporting delays", () => {
  for (const elapsedMs of [12, 36]) {
    const failure = receipt("archive", false, true);
    failure.evidence.archive.elapsedMs = elapsedMs;
    const pass = {...receipt("boot", true, true), id: "audit-2"};
    pass.evidence.boot.elapsedMs = 5000;
    const history = [{schema: 1, receipts: [failure, pass]}];
    const expected = {cases: 1, rank: 1, lowerMs: elapsedMs, upperMs: elapsedMs,
      observedMs: elapsedMs, v1ModeledMs: 24};
    assert.equal(replayHistory(history).v1FailureDelayAbsoluteErrorP95.observedMs, 12);
    assert.deepEqual(replayHistory(history).failureReportingDelayP95, expected);
    assert.equal(replayWindow(history, 2, 2).failureReportingDelayP95, null);
    delete failure.evidence.boot.elapsedMs;
    assert.throws(() => replayHistory([...history, ...history]), error => {
      assert.deepEqual(error.failureReportingDelayP95, expected);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("failure delay p95 reserves successful work and shares slack across failed audits", () => {
  const receipts = Array.from({length: 22}, (_, i) => {
    const row = {...receipt("archive", true, i === 21), id: "audit-" + (i + 1)};
    row.evidence.archive.elapsedMs = 4;
    row.evidence.boot.elapsedMs = 6;
    return row;
  });
  const snapshot = {schema: 1, generation: 22, lastSlot: 22, receipts};
  const start = 22 * 21600000 + 100;
  receipts[18].verifiedAt = new Date(start).toISOString();
  receipts[21].verifiedAt = new Date(start + 129).toISOString();
  for (const row of receipts.slice(19, 21)) {
    row.evidence.archive.elapsedMs = 10;
    delete row.evidence.boot.elapsedMs;
  }
  // Two failures share under 120 ms after the final 10 ms success.
  const score = () => replayWindow([snapshot], 2, 22);
  const check = upperMs => error => {
    assert.deepEqual(error.failureReportingDelayP95,
      {cases: 20, rank: 19, lowerMs: 10, upperMs, observedMs: null, v1ModeledMs: 29});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  };
  assert.throws(score, check(60));
  receipts[19].evidence.boot.elapsedMs = 80;
  assert.throws(score, check(30));
  receipts[20].evidence.boot.elapsedMs = 19;
  assert.deepEqual(score().failureReportingDelayP95,
    {cases: 20, rank: 19, lowerMs: 29, upperMs: 29, observedMs: 29, v1ModeledMs: 29});
});

test("a recorded archive plus the guest startup floor can already exceed v1 before boot completes", () => {
  for (const first of ["archive", "boot"]) {
    for (const [token, lower] of [["28.5000000000000001", 1], ["28.5", 0], ["28.4999999999999999", 0]]) {
      const row = receipt(first, true, true);
      row.evidence.boot = {ok: true, bootMs: 1};
      const source = JSON.stringify({schema: 1, receipts: [row]}).replace("13.25", token);
      const snapshot = parseReplaySource(source);
      assert.throws(() => replay(snapshot), error => {
        assert.equal(error.coverage.missingBoot, 1);
        assert.equal(error.observedDelayMs, undefined);
        assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower, upper: 1});
        return true;
      });
      // Measuring exactly the minimum must preserve the guaranteed count.
      snapshot.receipts[0].evidence.boot.elapsedMs = 0.5;
      const report = orderHeadroomHistory([snapshot]);
      assert.deepEqual(report.v1ReportingDelayUnderestimatedCases, {lower, upper: lower});
      assert.equal(report.v1ModeledDelayMs, 29);
    }
  }
});

test("a single measurement above 29 ms proves an underestimate without assigning the missing duration", () => {
  for (const first of ["archive", "boot"]) {
    for (const known of ["archive", "boot"]) {
      const row = receipt(first, true, true);
      delete row.evidence[known === "boot" ? "archive" : "boot"].elapsedMs;
      const source = JSON.stringify({schema: 1, receipts: [row]}).replace(/13\.25|45\.75/, "29.0000000000000001");
      assert.throws(() => replay(parseReplaySource(source)), error => {
        assert.equal(error.coverage.complete, 0);
        assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 1, upper: 1});
        return true;
      });
    }
  }
});

test("the exclusive completion deadline uses source decimals for both probes", () => {
  const row = receipt("archive", true, true);
  row.verifiedAt = new Date(21600000).toISOString();
  const snapshot = {schema: 1, generation: 1, lastSlot: 1, receipts: [row]};
  const pair = (a, b) => parseReplaySource(JSON.stringify(snapshot)
    .replace("13.25", a).replace("45.75", b));
  // 0.3 and 0.7 sum to slightly less than one in compensated binary arithmetic.
  for (const boot of ["0.7", "7e-1", "0.70000000000000001"]) {
    assert.throws(() => replay(pair("0.3", boot)), /audit slot interval/);
  }
  // Both of these round to 0.5 as Numbers, but the first pair still fits.
  const valid = pair("0.49999999999999999", "0.5");
  assert.equal(replay(valid).v1ModeledDelayMs, 29);
  assert.throws(() => replay(pair("0.5", "0.5")), /audit slot interval/);
  delete valid.receipts[0].evidence.boot.elapsedMs;
  valid.receipts[0].evidence.boot.bootMs = 1;
  assert.throws(() => replay(valid), error => error.coverage?.missingBoot === 1);
});

test("the ledger charges decimal work across consecutive audits before applying the deadline", () => {
  const rows = [1, 2, 3].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  const instant = new Date(3 * 21600000 + 100).toISOString();
  rows[0].verifiedAt = rows[2].verifiedAt = instant;
  rows[1].evidence.archive.elapsedMs = 0.3;
  rows[1].evidence.boot.elapsedMs = rows[2].evidence.boot.elapsedMs = 0;
  rows[2].evidence.archive.elapsedMs = "lastDuration";
  const raw = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts: rows});
  const sample = token => parseReplaySource(raw.replace('"lastDuration"', token));
  assert.throws(() => replayWindow([sample("0.7")], 2, 3),
    error => error.timingInterval?.reason === "sequential-overlap");
  assert.equal(replayHistory([sample("0.69999999999999999")]).cases, 3);
});

test("decimal review latency uses the same deadline and survives pooling", () => {
  const row = receipt("archive", true, true);
  row.verifiedAt = new Date(21600000 + 1).toISOString();
  row.evidence.archive.elapsedMs = 0.7;
  row.evidence.boot.elapsedMs = 0;
  row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic",
    {archive: 0.3, boot: 1});
  const raw = JSON.stringify({schema: 1, receipts: [row]});
  // Numbers passed directly retain their binary fractions. The wire values
  // instead consume precisely 2 ms, at the excluded endpoint.
  assert.equal(run(row).cases, 1);
  assert.throws(() => replay(parseReplaySource(raw)), /audit slot interval/);
  const sample = token => parseReplaySource(raw.replace('"latencyMs":0.3', '"latencyMs":' + token));
  const below = sample("0.29999999999999999");
  assert.equal(replayHistory([below, sample("29999999999999999e-17")]).cases, 1);
  assert.throws(() => replayHistory([below, sample("0.29999999999999998")]), /Conflicting copies/);
});

test("a missing joint failure duration can tie below the rounded half deadline", () => {
  for (const first of ["archive", "boot"]) {
    const row = receipt(first, false, false);
    row.verifiedAt = new Date(21600000 + 19).toISOString();
    const second = row.evidence.order[1];
    row.evidence[first].elapsedMs = "measured";
    delete row.evidence[second].elapsedMs;
    const raw = JSON.stringify({schema: 1, receipts: [row]});
    const sample = token => parseReplaySource(raw.replace('"measured"', token));
    const below = sample("9.9999999999999999");
    const window = receiptWindowCoverage([below], 1, 1);
    assert.deepEqual(window.beneficialSwapCountBounds, {lower: 0, upper: 1});
    assert.deepEqual(window.committedHarmfulSwapCountBounds, {lower: 0, upper: 1});
    assert.deepEqual(window.recordedJointFailureV1Reversals, {lower: 0, upper: 1, unresolvedSlots: [1]});
    // An admissible completion strictly reverses the apparent guaranteed win.
    below.receipts[0].evidence[second].elapsedMs = 10;
    assert.equal(receiptWindowCoverage([below], 1, 1).committedHarmfulSwapCountBounds.lower, 1);
    for (const token of ["10", "10.0000000000000001"]) {
      const atLimit = receiptWindowCoverage([sample(token)], 1, 1);
      assert.deepEqual(atLimit.beneficialSwapCountBounds, {lower: 1, upper: 1});
      assert.equal(atLimit.committedHarmfulSwapCountBounds.upper, 0);
    }
  }
});

test("joint failure counts share exact decimal slack with work outside the window", () => {
  const rows = [1, 2, 3, 4].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  const start = 4 * 21600000 + 100;
  rows[0].verifiedAt = new Date(start).toISOString();
  rows[3].verifiedAt = new Date(start + 98).toISOString();
  for (const row of rows.slice(1, 3)) {
    row.evidence.archive = {ok: false};
    row.evidence.boot = {ok: false, elapsedMs: 10};
  }
  // Two tied pairs need 40 ms, leaving strictly less than 59 ms for the last audit.
  rows[3].evidence.archive.elapsedMs = "outside";
  const raw = JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: rows});
  const read = token => {
    const source = parseReplaySource(raw.replace('"outside"', token));
    return receiptWindowCoverage([source, source], 2, 3);
  };
  const below = read("13.2499999999999999");
  assert.deepEqual(below.committedBeneficialSwapCountBounds, {lower: 0, upper: 2});
  assert.deepEqual(below.committedHarmfulSwapCountBounds, {lower: 0, upper: 2});
  assert.equal(below.recordedJointFailureV1Reversals.lower, 0);
  const exact = read("13.25");
  assert.equal(exact.committedBeneficialSwapCountBounds.upper, 1);
  assert.equal(exact.committedHarmfulSwapCountBounds.lower, 1);
});

test("a missing first check can exceed a measured second just below the duration cap", () => {
  const row = receipt("archive", false, false);
  delete row.evidence.archive.elapsedMs;
  const raw = JSON.stringify({schema: 1, receipts: [row]});
  const read = token => receiptWindowCoverage([parseReplaySource(raw.replace("45.75", token))], 1, 1);
  assert.equal(read("86399999.999999999").committedBeneficialSwapCountBounds.upper, 1);
  assert.equal(read("86400000").committedBeneficialSwapCountBounds.upper, 0);
});

test("the training freeze binds decimal review time at the first holdout result", () => {
  const train = receipt("archive", true, true);
  train.evidence.archive.elapsedMs = 21600000;
  train.evidence.boot.elapsedMs = 0;
  train.evidence.review = fixtureReview(train, "release.boot", true, 0, "deterministic",
    {archive: 0.3, boot: 0});
  const raw = JSON.stringify({schema: 1, receipts: [train]});
  const sample = token => [parseReplaySource(raw.replace('"latencyMs":0.3', '"latencyMs":' + token))];
  const exact = sample("0.3"), earlier = sample("0.29999999999999999");
  const frozen = freezeFixedOrder(exact), before = freezeFixedOrder(earlier);
  assert.deepEqual(earlier, exact); // Same binary64 value, different recorded deadline.
  assert.deepEqual(freezeFixedOrder(sample("30e-2")), frozen);
  assert.deepEqual(freezeFixedOrder(sample("29999999999999999e-17")), before);
  assert.notEqual(frozen.trainingInputsSha256, before.trainingInputsSha256);
  const later = {...receipt("archive", true, true), id: "audit-2",
    verifiedAt: new Date(43200001).toISOString()};
  later.evidence.archive.elapsedMs = 0.1;
  later.evidence.boot.elapsedMs = 1.7;
  const holdout = [parseReplaySource(JSON.stringify({schema: 1, receipts: [later]}))];
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    assert.throws(() => score(earlier, holdout, frozen), /expected freeze/);
    // The first result must precede 2 minus 1.7 ms after slot opening.
    assert.throws(() => score(exact, holdout, frozen), /first diagnostic/);
    assert.equal(score(earlier, holdout, before).holdoutCases, 1);
  }
});

test("holdout review decimals distinguish proven overlap from a possible later start", () => {
  const train = receipt("archive", true, true);
  const cutoff = 43200000 + 1000;
  train.verifiedAt = new Date(cutoff).toISOString();
  const training = [{schema: 1, receipts: [train]}];
  const frozen = freezeFixedOrder(training);
  const later = {...receipt("archive", true, true), id: "audit-2",
    verifiedAt: new Date(cutoff + 1).toISOString()};
  later.evidence.archive.elapsedMs = 1.7;
  later.evidence.boot.elapsedMs = 0;
  later.evidence.review = fixtureReview(later, "release.boot", true, 0, "deterministic",
    {archive: 0.3, boot: 0});
  const raw = JSON.stringify({schema: 1, receipts: [later]});
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const read = token => score(training,
      [parseReplaySource(raw.replace('"latencyMs":0.3', '"latencyMs":' + token))], frozen);
    const exact = read("0.3"), shorter = read("0.29999999999999999");
    assert.deepEqual(exact.startedBeforeTrainingCompletion, [later.id]);
    assert.equal(exact.excludingProvenOverlap.cases, 0);
    assert.equal(shorter.startedBeforeTrainingCompletion, undefined);
    assert.notEqual(exact.holdoutInputsSha256, shorter.holdoutInputsSha256);
    assert.deepEqual(read("3e-1"), exact);
    assert.equal(shorter.v1ModeledDelayMs, exact.v1ModeledDelayMs);
  }
});

test("a freeze cannot mix decimal checkpoint times with different binary durations", () => {
  const train = receipt("archive", true, true);
  train.evidence.boot.elapsedMs = 0.3;
  const direct = {schema: 1, receipts: [train]};
  const raw = JSON.stringify(direct);
  const wire = parseReplaySource(raw);
  const equal = parseReplaySource(raw.replace('"elapsedMs":0.3',
    '"elapsedMs":0.299999999999999988897769753748434595763683319091796875'));
  const frozen = freezeFixedOrder([direct]);
  assert.notEqual(freezeFixedOrder([wire]).trainingInputsSha256, frozen.trainingInputsSha256);
  assert.deepEqual(freezeFixedOrder([equal]), frozen);
  assert.throws(() => replayHistory([direct, wire]), /Conflicting copies/);
  assert.equal(replayHistory([direct, equal]).cases, 1);
});

test("p95 recovery identifies a minimum set of source timings across tied delays", t => {
  const rows = Array.from({length: 20}, (_, i) => {
    const row = receipt("archive", true, true);
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = 4;
    row.evidence.boot.elapsedMs = 6;
    return row;
  });
  // Rank 19 requires resolving two of three tied delays. The failure
  // needs only the first check. The entirely untimed pass needs both.
  const [failed, untimed, partial] = rows;
  for (const [i, row] of rows.slice(0, 3).entries()) {
    row.verifiedAt = new Date((i + 1) * 21600000 + 99).toISOString();
    delete row.evidence.boot.elapsedMs;
  }
  failed.evidence.archive = {ok: false};
  delete untimed.evidence.archive.elapsedMs;
  partial.evidence.archive.elapsedMs = 40;
  const snapshot = {schema: 1, receipts: rows};
  assert.throws(() => replayHistory([snapshot, snapshot]), error => {
    assert.equal(error.observedDelayMs, undefined);
    assert.deepEqual(error.p95UpperRecovery, []);
    assert.deepEqual(error.p95RecoveryTimingIds, {archive: [failed.id], boot: [partial.id]});
    assert.deepEqual(error.p95UpperRecoveryByBudget, [{receiptsNeeded: 2, bestUpperMs: 10}]);
    assert.deepEqual(error.p95UpperRecoveryByTimingBudget, [
      {timingsNeeded: 2, bestUpperMs: 40},
      {timingsNeeded: 3, bestUpperMs: 10}
    ]);
    return true;
  });
  const dir = mkdtempSync(join(tmpdir(), "p95-recovery-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, "checkpoint.json");
  const bytes = JSON.stringify(snapshot) + "\n";
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path, bytes);
  const cli = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [cli, path, path], {encoding: "utf8"});
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.deepEqual(JSON.parse(run.stderr).p95RecoveryRequests, [
    {id: failed.id, checkpointSha256, receiptIndex: 0, verifiedAt: failed.verifiedAt, order: failed.evidence.order,
      archiveOk: false, bootOk: true, fields: ["archiveElapsedMs"]},
    {id: partial.id, checkpointSha256, receiptIndex: 2, verifiedAt: partial.verifiedAt, order: partial.evidence.order,
      archiveOk: true, bootOk: true, fields: ["bootElapsedMs"]}
  ]);
  // A measured first failure makes the missing second check irrelevant to p95.
  failed.evidence.archive.elapsedMs = 10;
  assert.throws(() => replay(snapshot), error => {
    assert.deepEqual(error.p95RecoveryTimingIds, {archive: [], boot: [partial.id]});
    assert.deepEqual(error.p95UpperRecoveryByTimingBudget, [
      {timingsNeeded: 1, bestUpperMs: 40},
      {timingsNeeded: 2, bestUpperMs: 10}
    ]);
    return true;
  });
  partial.evidence.boot.elapsedMs = 0;
  assert.throws(() => replay(snapshot), error => {
    assert.equal(error.retainedReportingDelayP95.upperMs, 40);
    assert.deepEqual(error.p95RecoveryTimingIds, {archive: [untimed.id], boot: [untimed.id]});
    return true;
  });
  untimed.evidence.archive.elapsedMs = 50;
  assert.throws(() => replay(snapshot), error => {
    assert.equal(error.retainedReportingDelayP95.upperMs, 40);
    assert.deepEqual(error.p95UpperRecoveryByTimingBudget, []);
    assert.deepEqual(error.p95RecoveryTimingIds, {archive: [], boot: []});
    return true;
  });
});

test("a measured second failure sets a swap penalty floor before the first duration arrives", () => {
  const row = receipt("archive", false, false);
  row.verifiedAt = new Date(21600000 + 19).toISOString();
  delete row.evidence.archive.elapsedMs;
  row.evidence.boot.elapsedMs = 15;
  const check = lowerMs => error => {
    assert.deepEqual(error.fixedDurationSwapPenalty, {lowerMs, extraMs: null, v1ExtraMs: 0});
    return true;
  };
  // Less than 5 ms remains for the archive. Reversing delays the report by over 10 ms.
  assert.throws(() => run(row), check(10));
  const precise = parseReplaySource(JSON.stringify({schema: 1, receipts: [row]})
    .replace('"elapsedMs":15', '"elapsedMs":10.0000000000000001'));
  assert.throws(() => replay(precise), check(2e-16));
  delete row.verifiedAt;
  assert.throws(() => run(row), check(0));
});

test("joint failures can spend the time left before a shared deadline only once", () => {
  const receipts = [1, 2, 3, 4].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const start = 4 * 21600000 + 100;
  receipts[0].verifiedAt = new Date(start).toISOString();
  receipts[3].verifiedAt = new Date(start + 92).toISOString();
  for (const row of receipts.slice(1, 3)) {
    row.evidence.archive = {ok: false};
    row.evidence.boot = {ok: false, elapsedMs: 10};
  }
  const checkpoint = {schema: 1, generation: 4, lastSlot: 4, receipts};
  // Under 93 ms minus 59 ms outside the window and two 10 ms boots
  // leaves under 14 ms for both archives. Either one could take 10 ms.
  const check = lowerMs => error => {
    assert.equal(error.fixedDurationSwapPenalty.lowerMs, lowerMs);
    assert.equal(error.fixedDurationSwapPenalty.extraMs, null);
    return true;
  };
  assert.throws(() => replayWindow([checkpoint], 2, 3), check(6));
  assert.throws(() => replayWindow([checkpoint], 2, 2), check(0));
  assert.throws(() => replayHistory([checkpoint, checkpoint]), check(6));
});

test("request the first failed check when a decimal margin permits a faster reversal", () => {
  for (const first of ["archive", "boot"]) {
    const row = receipt(first, false, false);
    const second = row.evidence.order[1];
    delete row.evidence[first].elapsedMs;
    row.evidence[second].elapsedMs = "known";
    row.verifiedAt = new Date(21600000 + 19).toISOString();
    const raw = JSON.stringify({schema: 1, receipts: [row]});
    for (const [token, upper] of [["9.9999999999999999", 2e-16], ["10", 0], ["10.0000000000000001", 0]]) {
      const sample = parseReplaySource(raw.replace('"known"', token));
      const possible = receiptWindowCoverage([sample], 1, 1).committedBeneficialSwapCountBounds.upper;
      assert.equal(possible, Number(upper > 0));
      for (const evaluate of [() => replay(sample), () => replayHistory([sample, sample])]) {
        assert.throws(evaluate, error => {
          assert.deepEqual(error.missingSavingsTimingIds[first], possible ? [row.id] : []);
          assert.deepEqual(error.missingSavingsTimingIds[second], []);
          assert.equal(error.retainedFixedDurationSavingsUpperMs, upper);
          assert.deepEqual(error.widestSavingsInterval, possible ? {id: row.id, widthMs: upper} : null);
          assert.equal(error.observedDelayMs, undefined);
          return true;
        });
      }
    }
  }
});

test("savings requests reserve decimal work outside the replay window", () => {
  const rows = [1, 2, 3].map(slot => ({...receipt("archive", true, true), id: "audit-" + slot}));
  const start = 3 * 21600000;
  rows[0].verifiedAt = new Date(start).toISOString();
  rows[1].evidence.archive = {ok: false};
  // A tie needs twice the known duration plus the last audit's work.
  // With a zero duration the aggregate slack itself rounds to zero if
  // the outside archive is rounded before subtraction.
  for (const [known, token, upper] of [
    [10, "13.2499999999999999", 1e-16], [10, "13.25", 0], [0, "13.2499999999999999", 1e-16]
  ]) {
    rows[1].evidence.boot = {ok: false, elapsedMs: known};
    rows[2].verifiedAt = new Date(start + 58 + 2 * known).toISOString();
    rows[2].evidence.archive.elapsedMs = "outside";
    const raw = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts: rows});
    const sample = parseReplaySource(raw.replace('"outside"', token));
    assert.throws(() => replayWindow([sample], 2, 2), error => {
      assert.equal(error.retainedFixedDurationSavingsUpperMs, upper);
      assert.deepEqual(error.missingSavingsTimingIds.archive, upper ? ["audit-2"] : []);
      return true;
    });
  }
});

test("a shared deadline can defeat simultaneous omissions despite enough aggregate time", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const receipts = Array.from({length: 5}, (_, i) => ({...receipt(first, true, true), id: "audit-" + (i + 1)}));
    const [anchor, pass, a, b, c] = receipts;
    const slot = 21600000;
    anchor.verifiedAt = new Date(4 * slot).toISOString();
    pass.evidence[first].elapsedMs = pass.evidence[second].elapsedMs = 3;
    for (const row of [a, b, c]) {
      row.evidence[first] = {ok: true};
      row.evidence[second] = {ok: false, elapsedMs: 3};
    }
    // Each pair must sum to at least 4. Omitting a and b in turn
    // requires a + b + 2c >= 8. With a + b < 6 and c < 1 this
    // fails even though the total capacity exceeds 6.
    for (const pool of [5, 6, 7, 8, 9, 10]) for (const room of [1, 2, 3, 4]) {
      if (pool + room <= 6) continue;
      b.verifiedAt = new Date(4 * slot + 11 + pool).toISOString();
      // Enumerate quarter milliseconds. For these integral limits a
      // feasible pair can split the pool equally with 0.5 ms to spare,
      // taking c at 0.25 ms below its own exclusive deadline.
      let feasible = false;
      for (let x = 0; x < pool; x += 0.25)
        for (let y = 0; y < pool - x; y += 0.25)
          for (let z = 0; z < room; z += 0.25)
            if (x + y >= 4 && x + z >= 4 && y + z >= 4) feasible = true;
      c.verifiedAt = new Date(5 * slot + 2 + room).toISOString();
      assert.throws(() => replayWindow([{schema: 1, generation: 5, lastSlot: 5, receipts}], 2, 5), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.fixedOrder25PctSumRequirements[0].ruledOut, false);
        assert.deepEqual(error.fixedOrder25PctOmissions.map(x => x.ruledOut), [false, false, false]);
        const [bound] = error.fixedOrder25PctOmissionBounds;
        assert.deepEqual(bound.minimumTotalElapsedMs, {numerator: "36", denominator: 6});
        assert.equal(bound.ruledOut, !feasible, JSON.stringify({first, pool, room}));
        return true;
      });
    }
    // With c < 2 there is a simultaneous witness.
    a.evidence[first].elapsedMs = b.evidence[first].elapsedMs = 2.5;
    c.evidence[first].elapsedMs = 1.5;
    for (const omit of [a, b, c]) {
      const score = run(pass, ...[a, b, c].filter(row => row !== omit));
      assert.ok(!score.fixedDuration25PctExclusions.includes(second + "First"));
    }
  }
});

test("the next slot after a failure can reverse the v1 preference without an intervening pass", () => {
  const rows = ["boot", "boot", "archive", null].map((failure, i) => ({
    ...receipt("archive", failure !== "archive", failure !== "boot"), id: "audit-" + (i + 1)
  }));
  rows[1].evidence.archive.elapsedMs = 2;
  rows[2].evidence.boot.elapsedMs = 11;
  const expected = [
    {previousFailure: "archive", followupIds: ["audit-4"], pairedCases: 1,
      outcomes: {bothPassed: 1, archiveFailedOnly: 0, bootFailedOnly: 0, bothFailed: 0},
      v1BootFirstMinusArchiveFirstMs: 0, fixedDurationBootFirstMinusArchiveFirstMs: 0},
    {previousFailure: "boot", followupIds: ["audit-2", "audit-3"], pairedCases: 2,
      outcomes: {bothPassed: 0, archiveFailedOnly: 1, bootFailedOnly: 1, bothFailed: 0},
      v1BootFirstMinusArchiveFirstMs: -19, fixedDurationBootFirstMinusArchiveFirstMs: 9,
      disjoint: {maxWindows: 1, v1BootFirstMinusArchiveFirstMs: {lower: -24, upper: 5},
        fixedDurationBootFirstMinusArchiveFirstMs: {lower: -2, upper: 11}}}
  ];
  const snapshots = [rows.slice(0, 2), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  assert.deepEqual(run(...rows).immediateFollowups, expected);
  assert.deepEqual(orderHeadroomHistory(snapshots).immediateFollowups, expected);
  assert.equal(run(...rows).recoveryFollowups, undefined);
  delete rows[2].evidence.boot.elapsedMs;
  rows[2].evidence.boot.bootMs = 10;
  assert.throws(() => run(...rows), error => {
    assert.equal(error.message, "Full paired check durations required");
    assert.deepEqual(error.immediateFollowups, [expected[0],
      {...expected[1], pairedCases: 1, fixedDurationBootFirstMinusArchiveFirstMs: null,
        bootFirstMinusArchiveFirstBounds: {lowerMs: 7.5, upperMs: 86399998,
          missingTimingIds: {archive: [], boot: ["audit-3"]}},
        disjoint: {...expected[1].disjoint, fixedDurationBootFirstMinusArchiveFirstMs: null,
          bootFirstMinusArchiveFirstBounds: {lowerMs: -2, upperMs: 86400000,
            missingTimingIds: {archive: [], boot: ["audit-3"]}}}}]);
    return true;
  });
});

test("immediate followups require an exclusive trigger and adjacent slots under the same plan", () => {
  const rows = [receipt("boot", false, true), {...receipt("boot", false, false), id: "audit-2"}];
  const [summary] = run(...rows).immediateFollowups;
  assert.equal(summary.outcomes.bothFailed, 1);
  assert.equal(summary.fixedDurationBootFirstMinusArchiveFirstMs, 32.5);
  for (const change of [r => { r[1].id = "audit-3"; }, r => r[1].evidence.order.reverse(),
    r => { r[0].evidence.boot.ok = false; }, r => { r[0].evidence.archive.ok = true; }]) {
    const copy = structuredClone(rows);
    change(copy);
    assert.equal(run(...copy).immediateFollowups, undefined);
  }
  assert.equal(replayWindow([{schema: 1, receipts: rows}], 2, 2).immediateFollowups, undefined);
});

test("immediate followups two slots apart share no receipt", () => {
  const rows = [false, true, false, true].map((ok, i) => ({
    ...receipt("archive", true, ok), id: "audit-" + (i + 1)
  }));
  const [summary] = run(...rows).immediateFollowups;
  assert.deepEqual(summary.followupIds, ["audit-2", "audit-4"]);
  assert.equal(summary.disjoint, undefined);
  assert.equal(summary.outcomes.bothPassed, 2);
});

test("immediate followup coverage accounts for missing slots, plan changes and the sample boundary", () => {
  const rows = [1, 3, 4, 5, 6, 7].map((slot, i) => ({
    ...receipt(i < 2 ? "archive" : "boot", true, i === 3), id: "audit-" + slot
  }));
  // Joint failures can be outcomes but cannot identify a single trigger.
  rows[4].evidence.archive.ok = false;
  const expected = [{previousFailure: "boot", exclusiveFailures: 4, comparable: 1,
    gapIds: ["audit-1"], planChangeIds: ["audit-3"], windowEndIds: ["audit-7"],
    gapEndpoints: [{failureId: "audit-1", nextObservedId: "audit-3", nextObservedOutcome: "bootFailedOnly",
      samePlanAtEndpoints: true, missingSlots: 1, missingCommittedCountBounds: {lower: 0, upper: 1}}]}];
  const history = [rows.slice(0, 3), rows.slice(2)].map(receipts => ({schema: 1, receipts}));
  const score = replayHistory(history);
  assert.deepEqual(score.immediateFollowupCoverage, expected);
  assert.deepEqual(score.immediateFollowups[0].followupIds, ["audit-5"]);
  assert.equal(score.immediateFollowups[0].outcomes.bothPassed, 1);
  assert.deepEqual(orderHeadroomHistory(history).immediateFollowupCoverage, expected);
  delete rows[3].evidence.boot.elapsedMs;
  assert.throws(() => run(...rows), error => {
    assert.equal(error.message, "Full paired check durations required");
    assert.deepEqual(error.immediateFollowupCoverage, expected);
    assert.equal(error.immediateFollowups[0].fixedDurationBootFirstMinusArchiveFirstMs, null);
    return true;
  });
});

test("a later receipt outside the scoring window cannot complete the last failure", () => {
  const rows = [receipt("archive", false, true), {...receipt("archive", true, true), id: "audit-2"}];
  const history = [{schema: 1, receipts: rows}];
  const partial = replayWindow(history, 1, 1);
  assert.equal(partial.immediateFollowups, undefined);
  assert.deepEqual(partial.immediateFollowupCoverage, [{previousFailure: "archive", exclusiveFailures: 1,
    comparable: 0, gapIds: [], planChangeIds: [], windowEndIds: ["audit-1"]}]);
  const full = replayWindow(history, 1, 2);
  assert.equal(full.immediateFollowupCoverage, undefined);
  assert.deepEqual(full.immediateFollowups[0].followupIds, ["audit-2"]);
});

test("followup bounds reserve shared time once and only request durations that affect order", () => {
  const rows = [1, 2, 3, 4].map(slot => ({
    ...receipt("archive", true, slot === 4), id: "audit-" + slot
  }));
  const [anchor, a, b, pass] = rows;
  const start = 4 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  for (const row of [a, b]) {
    delete row.evidence.archive.elapsedMs;
    row.evidence.boot.elapsedMs = 3;
  }
  pass.verifiedAt = new Date(start + 25).toISOString();
  pass.evidence.archive.elapsedMs = 4;
  pass.evidence.boot.elapsedMs = 6;
  const score = () => replay({schema: 1, generation: 4, lastSlot: 4, receipts: rows});
  function bounds() {
    let result;
    assert.throws(score, error => {
      assert.equal(error.message, "Full paired check durations required");
      const [group] = error.immediateFollowups;
      assert.equal(group.fixedDurationBootFirstMinusArchiveFirstMs, null);
      result = group.bootFirstMinusArchiveFirstBounds;
      return true;
    });
    return result;
  }
  // Both archives together have less than 26 - 6 - 10 = 10 ms.
  assert.deepEqual(bounds(), {lowerMs: -10, upperMs: 0,
    missingTimingIds: {archive: [a.id, b.id], boot: []}});
  a.evidence.archive.elapsedMs = 2;
  b.evidence.archive.elapsedMs = 5;
  delete pass.evidence.boot.elapsedMs;
  // The untimed double pass adds the same delay in either order.
  assert.deepEqual(bounds(), {lowerMs: -7, upperMs: -7,
    missingTimingIds: {archive: [], boot: []}});
  pass.evidence.boot.elapsedMs = 6;
  const [complete] = score().immediateFollowups;
  assert.equal(complete.fixedDurationBootFirstMinusArchiveFirstMs, -7);
  assert.equal(complete.bootFirstMinusArchiveFirstBounds, undefined);
});

test("both durations affect the difference on a joint failure", () => {
  const first = receipt("boot", false, true);
  const joint = {...receipt("boot", false, false), id: "audit-2"};
  delete joint.evidence.boot.elapsedMs;
  delete joint.evidence.archive.elapsedMs;
  assert.throws(() => run(first, joint), error => {
    const [group] = error.immediateFollowups;
    assert.deepEqual(group.bootFirstMinusArchiveFirstBounds, {
      lowerMs: -86400000, upperMs: 86400000,
      missingTimingIds: {archive: [joint.id], boot: [joint.id]}
    });
    return true;
  });
});

test("a missing middle duration cannot influence the only largest set of separate windows", () => {
  const rows = ["boot", "boot", "boot", "archive"].map((failure, i) => ({
    ...receipt("archive", failure !== "archive", failure !== "boot"), id: "audit-" + (i + 1)
  }));
  rows[1].evidence.archive.elapsedMs = 2;
  rows[3].evidence.boot.elapsedMs = 11;
  delete rows[2].evidence.archive.elapsedMs;
  assert.throws(() => run(...rows), error => {
    const [group] = error.immediateFollowups;
    assert.deepEqual(group.bootFirstMinusArchiveFirstBounds.missingTimingIds.archive, ["audit-3"]);
    assert.equal(group.disjoint.maxWindows, 2);
    assert.equal(group.disjoint.fixedDurationBootFirstMinusArchiveFirstMs, null);
    assert.deepEqual(group.disjoint.bootFirstMinusArchiveFirstBounds,
      {lowerMs: 9, upperMs: 9, missingTimingIds: {archive: [], boot: []}});
    return true;
  });
});

test("separate windows cannot spend the same ledger slack twice", () => {
  const rows = Array.from({length: 4}, (_, i) => ({
    ...receipt("archive", true, false), id: "audit-" + (i + 1)
  }));
  const start = 4 * 21600000;
  rows[0].verifiedAt = new Date(start).toISOString();
  rows[3].verifiedAt = new Date(start + 18).toISOString();
  for (const row of rows.slice(1)) {
    delete row.evidence.archive.elapsedMs;
    row.evidence.boot.elapsedMs = 3;
  }
  assert.throws(() => replay({schema: 1, generation: 4, lastSlot: 4, receipts: rows}), error => {
    const [group] = error.immediateFollowups;
    // The middle window is excluded, but its 3 ms of work still counts.
    assert.deepEqual(group.disjoint.bootFirstMinusArchiveFirstBounds, {
      lowerMs: -10, upperMs: 0, missingTimingIds: {archive: ["audit-2", "audit-4"], boot: []}
    });
    return true;
  });
});

test("a missing duration cap cancels a source decimal before rounding", () => {
  const rows = ["boot", "boot", "boot", "archive"].map((failure, i) => ({
    ...receipt("archive", failure !== "archive", failure !== "boot"), id: "audit-" + (i + 1)
  }));
  rows[1].evidence.archive.elapsedMs = 12345;
  delete rows[3].evidence.boot.elapsedMs;
  const source = parseReplaySource(JSON.stringify({schema: 1, receipts: rows})
    .replace("12345", "86399999.999999999"));
  assert.throws(() => replay(source), error => {
    const [group] = error.immediateFollowups;
    assert.equal(group.disjoint.bootFirstMinusArchiveFirstBounds.upperMs, 1e-9);
    return true;
  });
});

test("an attainable cap tie cannot become a strict winner on incomplete pairs", () => {
  for (const missing of ["archive", "boot"]) {
    const other = missing === "archive" ? "boot" : "archive";
    const rows = [86399999.9, 0.1, null].map((ms, i) => {
      const failed = ms === null ? other : missing;
      const row = {...receipt("archive", failed !== "archive", failed !== "boot"), id: "audit-" + (i + 1)};
      if (ms === null) delete row.evidence[missing].elapsedMs;
      else row.evidence[other].elapsedMs = ms;
      return row;
    });
    const source = () => parseReplaySource(JSON.stringify({schema: 1, receipts: rows}));
    const check = error => {
      assert.equal(error.fixedOrderCrossover.tiePossible, true);
      assert.equal(error.fixedOrderCrossover.tieMs, 86400000);
      assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, missing === "archive" ?
        {lower: 0, upper: 86400000} : {lower: -86400000, upper: 0});
      assert.equal(error.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, null);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    };
    assert.throws(() => replay(source()), check);
    assert.throws(() => replayHistory([source(), source()]), check);
    assert.throws(() => replayWindow([source()], 1, 3), check);
    rows[2].evidence[missing].elapsedMs = 86400000;
    assert.deepEqual(replay(source()).fixedDurationBootFirstMinusArchiveFirstMs, {lower: 0, upper: 0});
  }
});

test("a shared deadline preserves the decimal room for a reversal even after omission", () => {
  const rows = [1, 2, 3].map(i => ({...receipt("archive", true, true), id: "audit-" + i}));
  const [anchor, pass, joint] = rows;
  const start = 3 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  joint.verifiedAt = new Date(start + 20).toISOString();
  pass.evidence.archive.elapsedMs = 0.4;
  pass.evidence.boot.elapsedMs = 0.6;
  joint.evidence.archive = {ok: false};
  joint.evidence.boot = {ok: false, elapsedMs: 10};
  const raw = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts: rows});
  const snapshot = parseReplaySource(raw.replace('"elapsedMs":10}', '"elapsedMs":9.9999999999999999}'));
  // 21 ms minus the passing pair leaves less than 20 ms for both failures.
  // The known boot can tie the archive with 0.0000000000000002 ms left.
  for (const score of [() => replay(snapshot), () => replayWindow([snapshot], 2, 3)]) {
    assert.throws(score, error => {
      assert.equal(error.fixedOrderCrossover.tiePossible, true);
      assert.equal(error.fixedDurationBootFirstMinusArchiveFirstMs.lower, -2e-16);
      assert.equal(error.fixedDurationOrderLeaveOneOut.minimumLowerMs, -2e-16);
      return true;
    });
  }
});

test("a zero timing floor at the next slot opening cannot duplicate a deadline", () => {
  const anchor = receipt("boot", true, true);
  const first = {...receipt("archive", true, false), id: "audit-2"};
  const last = {...receipt("boot", false, false), id: "audit-3"};
  const start = 3 * 21600000;
  anchor.verifiedAt = new Date(start).toISOString();
  last.verifiedAt = new Date(start + 13).toISOString();
  delete first.evidence.archive.elapsedMs;
  delete first.evidence.boot.elapsedMs;
  delete last.evidence.archive.elapsedMs;
  last.evidence.boot.elapsedMs = 9.7;
  const snapshot = parseReplaySource(JSON.stringify({
    schema: 1, generation: 3, lastSlot: 3, receipts: [anchor, first, last]
  }));
  // Both archives draw on the same 14 - 9.7 = 4.3 ms, including when
  // the zero floor leaves the earliest start of the last audit unchanged.
  assert.throws(() => replay(snapshot), error => {
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 5.4, upper: 9.7});
    assert.deepEqual(error.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, [last.id]);
    return true;
  });
});

test("tied timestamp limits share one fractional millisecond in both directions", () => {
  const start = 3 * 21600000;
  for (const extra of [0, 0.5]) {
    const rows = [0, 10 + extra, 10].map((ms, i) => {
      const row = {...receipt("archive", true, i === 0), id: "audit-" + (i + 1),
        verifiedAt: new Date(start + i * 10).toISOString()};
      if (i) delete row.evidence.archive.elapsedMs;
      row.evidence.boot.elapsedMs = ms;
      return row;
    });
    const snapshot = {schema: 1, generation: 3, lastSlot: 3, receipts: rows};
    // The final boot occupies all 10 ms between timestamp floors. The
    // unknown archives together fit in the remaining fraction of 21 ms.
    assert.throws(() => replay(snapshot), error => {
      assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: extra - 1, upper: 0});
      assert.equal(error.fixedDurationOrderLeaveOneOut.minimumLowerMs, extra - 1);
      return true;
    });
  }
});

test("staggered deadlines cannot reverse the preferred order by reusing elapsed time", () => {
  for (const missing of ["archive", "boot"]) {
    const other = missing === "archive" ? "boot" : "archive";
    const start = 3 * 21600000;
    const rows = [0, 1, 2].map(i => {
      const failure = i ? other : missing;
      const row = receipt("archive", failure !== "archive", failure !== "boot");
      row.id = "audit-" + (i + 1);
      row.verifiedAt = new Date(start + 10 * i).toISOString();
      row.evidence[other].elapsedMs = i ? 9.6 : 2;
      if (i) delete row.evidence[missing].elapsedMs;
      return row;
    });
    const source = () => parseReplaySource(JSON.stringify({
      schema: 1, generation: 3, lastSlot: 3, receipts: rows
    }));
    // Each missing check alone can use 1.4 ms. Together they have
    // less than 21 - 2 * 9.6 = 1.8 ms, so the 2 ms lead holds.
    const expected = missing === "archive" ? {lower: 0.2, upper: 2} : {lower: -2, upper: -0.2};
    const check = error => {
      assert.equal(error.message, "Full paired check durations required");
      assert.equal(error.observedDelayMs, undefined);
      assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, expected);
      assert.deepEqual(error.fixedDurationOrderLeaveOneOut.lostStrictPreferenceByOmitting, ["audit-1"]);
      return true;
    };
    assert.throws(() => replay(source()), check);
    assert.throws(() => replayHistory([source(), source()]), check);
    assert.throws(() => replayWindow([source()], 2, 3), error => {
      assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, missing === "archive" ?
        {lower: -1.8, upper: 0} : {lower: 0, upper: 1.8});
      return true;
    });
    rows[1].evidence[missing].elapsedMs = 1.3;
    rows[2].evidence[missing].elapsedMs = 0.5;
    assert.throws(() => replay(source()), /Sequential audit work/);
    rows[2].evidence[missing].elapsedMs = 0.49;
    const measured = replay(source());
    assert.equal(measured.fixedDurationBootFirstMinusArchiveFirstMs.lower, missing === "archive" ? 0.21 : -0.21);
  }
});

test("omitting a middle joint failure keeps the outer windows' overlap and the middle work", () => {
  const start = 4 * 21600000;
  const rows = [0, 1, 2, 3].map(i => {
    const row = receipt("archive", i !== 2, i === 0);
    row.id = "audit-" + (i + 1);
    row.verifiedAt = new Date(start + 10 * i).toISOString();
    if (i) {
      delete row.evidence.archive.elapsedMs;
      row.evidence.boot.elapsedMs = 9.6;
    }
    return row;
  });
  const source = parseReplaySource(JSON.stringify({schema: 1, generation: 4, lastSlot: 4, receipts: rows}));
  assert.throws(() => replay(source), error => {
    // All three archives have 31 - 28.8 = 2.2 ms. With the middle
    // omitted, each outer window has 1.4 ms and they share 0.6 ms.
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 7.4, upper: 9.6});
    assert.deepEqual(error.fixedDurationOrderLeaveOneOut, {
      remainingCases: 3, minimumLowerMs: -2.2, maximumUpperMs: 9.6,
      lostStrictPreferenceByOmitting: ["audit-3"]
    });
    return true;
  });
});

test("25% timing requirements share elapsed time across staggered deadlines", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const rows = [0, 1, 2].map(i => {
      const row = receipt(first, !i || first === "archive", !i || first === "boot");
      row.id = "audit-" + (i + 1);
      row.verifiedAt = new Date(3 * 21600000 + 4 * i).toISOString();
      row.evidence[second].elapsedMs = 0;
      row.evidence[first].elapsedMs = 0;
      // The guest startup floor belongs to the missing full check.
      if (i && first === "boot") row.evidence.boot.bootMs = 1;
      if (i) delete row.evidence[first].elapsedMs;
      return row;
    });
    const source = () => parseReplaySource(JSON.stringify({
      schema: 1, generation: 3, lastSlot: 3, receipts: rows
    }));
    // A saving of 25% needs x1 + x2 >= 2d / 3. Both checks must
    // finish before 9 ms, so x1 + x2 < 9 - 2d. Equality is too late.
    for (const [d, excluded] of [[3.6, true], [3.375, true], [3.37, false]]) {
      for (const row of rows.slice(1)) row.evidence[second].elapsedMs = d;
      const check = error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.observedDelayMs, undefined);
        assert.equal(error.fixedOrder25PctSumRequirements[0].ruledOut, excluded);
        assert.equal(error.anyOrder25PctSumRequirement.ruledOut, excluded);
        assert.equal(error.fixedOrder25PctOmissionBounds[0].ruledOut, excluded);
        assert.equal(error.fixedDuration25PctExclusions.includes(second + "First"), excluded);
        assert.equal(error.fixedDuration25PctExclusions.includes("anyOrder"), excluded);
        return true;
      };
      assert.throws(() => replay(source()), check);
      assert.throws(() => replayWindow([source()], 2, 3), check);
    }
    // A concrete completion just inside the last deadline.
    for (const row of rows.slice(1)) row.evidence[first].elapsedMs = 1.125;
    assert.equal(replay(source()).observedDelayMs, 8.99);
  }
});

test("fixed order savings share the elapsed budget only across cases that change order", () => {
  for (const first of ["archive", "boot"]) {
    const other = first === "archive" ? "boot" : "archive";
    for (const firstFails of [false, true]) {
      // Switching order can save or cost the missing time. The anchor
      // ran in the opposite order and contributes zero to this switch.
      const rows = [0, 1, 2].map(i => {
        const failed = firstFails ? first : other;
        const row = receipt(i ? first : other, i === 0 || failed !== "archive", i === 0 || failed !== "boot");
        row.id = "audit-" + (i + 1);
        row.verifiedAt = new Date(3 * 21600000 + i * 4).toISOString();
        const unknown = firstFails ? other : first;
        const known = firstFails ? first : other;
        row.evidence[known].elapsedMs = i ? 3.6 : 0;
        row.evidence[unknown].elapsedMs = 0;
        if (i) delete row.evidence[unknown].elapsedMs;
        return row;
      });
      const snapshot = parseReplaySource(JSON.stringify({schema:1, generation:3, lastSlot:3, receipts:rows}));
      assert.throws(() => replay(snapshot), error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.fixedOrderSavingsLowerMs[other + "First"], firstFails ? -1.8 : 0);
        assert.equal(error.fixedOrderSavingsUpperMs[other + "First"], firstFails ? 0 : 1.8);
        assert.equal(error.fixedOrderSavingsUpperMs[first + "First"], 0);
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    }
  }
});

test("overlapping completion windows share time across both diagnostic phases", () => {
  for (const failure of ["none", "both", "first"]) {
    const rows = [0, 1, 2].map(i => {
      const first = i === 1 ? "archive" : "boot";
      const second = first === "boot" ? "archive" : "boot";
      const fails = i > 0 && (failure === "both" || (failure === "first" && i === 1));
      const row = receipt(first, true, true);
      row.id = "audit-" + (i + 1);
      row.verifiedAt = new Date(3 * 21600000 + i * 4).toISOString();
      row.evidence[first] = {ok: !fails, elapsedMs: i ? 3.6 : 0};
      row.evidence[second] = i ? {ok: true} : {ok: true, elapsedMs: 0};
      if (i === 1) row.evidence.boot.bootMs = 1;
      return row;
    });
    const snapshot = () => parseReplaySource(JSON.stringify({
      schema: 1, generation: 3, lastSlot: 3, receipts: rows
    }));
    // The two unknown probes share less than 1.8 ms, including the
    // 0.5 ms guest startup floor. When the first row fails early,
    // that floor leaves less than 8.5 ms for reporting across the pair.
    const check = error => {
      assert.equal(error.message, "Full paired check durations required");
      assert.deepEqual(error.totalDiagnosticElapsed,
        {lowerMs: 7.7, upperMs: 9, observedMs: null, v1ModeledMs: 58});
      assert.equal(error.retainedReportingDelayUpperMs,
        failure === "none" ? 9 : failure === "both" ? 7.2 : 8.5);
      if (failure !== "none")
        assert.equal(error.elapsedAfterFirstFailure.upperMs, failure === "both" ? 1.8 : 1.4);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    };
    assert.throws(() => replayWindow([snapshot(), snapshot()], 2, 3), check);
    rows[1].evidence.boot.elapsedMs = 0.9;
    rows[2].evidence.archive.elapsedMs = 0.89;
    const score = replayWindow([snapshot()], 2, 3);
    assert.equal(score.totalDiagnosticElapsed.observedMs, 8.99);
    assert.equal(score.totalDiagnosticElapsed.v1ModeledMs, 58);
    rows[2].evidence.archive.elapsedMs = 0.9;
    assert.throws(() => replayWindow([snapshot()], 2, 3), /Sequential audit work/);
  }
});

test("hindsight savings share overlapping time even when the recorded order changes", () => {
  for (const first of ["archive", "boot"]) {
    const other = first === "archive" ? "boot" : "archive";
    for (const last of [first, other]) {
      const rows = [first, first, last].map((check, i) => {
        const row = receipt(check, true, true);
        const second = row.evidence.order[1];
        row.id = "audit-" + (i + 1);
        row.verifiedAt = new Date(3 * 21600000 + i * 4).toISOString();
        row.evidence[check] = i ? {ok: true} : {ok: true, elapsedMs: 2};
        row.evidence[second] = {ok: false, elapsedMs: i ? 3.6 : 1};
        if (i && check === "boot") row.evidence.boot.bootMs = 1;
        return row;
      });
      const snapshot = () => parseReplaySource(JSON.stringify({
        schema: 1, generation: 3, lastSlot: 3, receipts: rows
      }));
      // Each first check fits separately in 1.4 ms. Even choosing the
      // order per case cannot save more than 9 - 7.2 = 1.8 ms in total.
      const check = includeAnchor => error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.observedDelayMs, undefined);
        assert.equal(error.incompleteFixedDurationSavingsUpperMs, 1.8);
        assert.equal(error.retainedFixedDurationSavingsUpperMs, includeAnchor ? 3.8 : 1.8);
        assert.equal(error.retainedFixedDurationGainUpperFraction, includeAnchor ? 3.8 / 12 : 1.8 / 9);
        if (last === first)
          assert.equal(error.fixedOrderSavingsUpperMs[other + "First"], error.retainedFixedDurationSavingsUpperMs);
        return true;
      };
      assert.throws(() => replay(snapshot()), check(true));
      assert.throws(() => replayHistory([snapshot(), snapshot()]), check(true));
      assert.throws(() => replayWindow([snapshot()], 2, 3), check(false));
      rows[1].evidence[first].elapsedMs = 0.9;
      rows[2].evidence[last].elapsedMs = 0.89;
      assert.equal(replayWindow([snapshot()], 2, 3).observedDelayMs, 8.99);
    }
  }
});

test("staggered joint failures share the time available to avoid swap penalties", () => {
  for (const first of ["archive", "boot"]) {
    const other = first === "archive" ? "boot" : "archive";
    for (const last of [first, other]) {
      const receipts = [first, first, last].map((check, i) => {
        const row = receipt(check, i === 0, i === 0);
        row.id = "audit-" + (i + 1);
        row.verifiedAt = new Date(3 * 21600000 + i * 4).toISOString();
        if (i) {
          delete row.evidence[check].elapsedMs;
          row.evidence[row.evidence.order[1]].elapsedMs = 3.6;
        }
        return row;
      });
      const snapshot = (token = "3.6") => parseReplaySource(JSON.stringify({
        schema: 1, generation: 3, lastSlot: 3, receipts
      }).replaceAll('"elapsedMs":3.6', '"elapsedMs":' + token));
      const check = lowerMs => error => {
        assert.equal(error.message, "Full paired check durations required");
        assert.equal(error.observedDelayMs, undefined);
        assert.equal(error.fixedDurationSwapPenalty.extraMs, null);
        assert.equal(error.fixedDurationSwapPenalty.lowerMs, lowerMs);
        return true;
      };
      // Each missing first check has 1.4 ms alone, but together they
      // have less than 9 - 7.2 = 1.8 ms to offset the second checks.
      assert.throws(() => replay(snapshot()), check(5.4));
      assert.throws(() => replayHistory([snapshot(), snapshot()]), check(5.4));
      assert.throws(() => replayWindow([snapshot()], 2, 3), check(5.4));
      assert.throws(() => replayWindow([snapshot()], 2, 2), check(2.2));
      assert.throws(() => replay(snapshot("3.6000000000000002")), check(5.4000000000000008));
      receipts[1].evidence[first].elapsedMs = 0.9;
      receipts[2].evidence[last].elapsedMs = 0.89;
      assert.equal(replayWindow([snapshot()], 2, 3).fixedDurationSwapPenalty.extraMs, 5.41);
      receipts[2].evidence[last].elapsedMs = 0.9;
      assert.throws(() => replay(snapshot()), /Sequential audit work/);
    }
  }
});

test("review and probe totals can conceal decimal precision in the penalty", () => {
  const row = receipt("archive", false, false);
  row.verifiedAt = new Date(21600000 + 4).toISOString();
  delete row.evidence.archive.elapsedMs;
  row.evidence.boot.elapsedMs = 3.25;
  row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic",
    {archive: 0.25, boot: 0.5});
  // Exactly 4 ms reserved. The missing first check must take less than
  // 1 ms, even though the ledger's minimum work has no fractional part.
  for (const meta of [{}, {generation: 1, lastSlot: 1}]) {
    assert.throws(() => replay({schema: 1, receipts: [row], ...meta}), error => {
      assert.equal(error.fixedDurationSwapPenalty.lowerMs, 2.25);
      assert.equal(error.fixedDurationSwapPenalty.extraMs, null);
      return true;
    });
  }
});

test("staggered deadlines limit simultaneous joint failure swaps in both directions", () => {
  for (const first of ["archive", "boot"]) {
    for (const measured of ["archive", "boot"]) {
      const rows = [1, 2, 3].map(slot => {
        const row = receipt(first, slot === 1, slot === 1);
        row.id = "audit-" + slot;
        row.verifiedAt = new Date(3 * 21600000 + 4 * (slot - 1)).toISOString();
        if (slot > 1) {
          delete row.evidence[measured === "archive" ? "boot" : "archive"].elapsedMs;
          row.evidence[measured].elapsedMs = "duration";
        }
        return row;
      });
      const raw = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts: rows});
      const read = (token, end = 3) => {
        const snapshot = parseReplaySource(raw.replaceAll('"duration"', token));
        return receiptWindowCoverage([snapshot, snapshot], 2, end);
      };
      // Each tie takes 4.5 ms and fits alone. Together they hit the
      // exclusive 9 ms endpoint, even though the deadlines differ.
      const capped = {lower: 0, upper: 1};
      const forced = {lower: 1, upper: 2};
      const both = {lower: 0, upper: 2};
      const exact = read("2.25");
      assert.deepEqual(exact.committedBeneficialSwapCountBounds, first === measured ? forced : capped);
      assert.deepEqual(exact.committedHarmfulSwapCountBounds, first === measured ? capped : forced);
      assert.deepEqual(exact.recordedJointFailureV1Reversals,
        {...(measured === "boot" ? forced : capped), unresolvedSlots: [2, 3]});
      assert.deepEqual(exact.swapBenefitSlots.unresolvedWithMissingTiming, [2, 3]);
      assert.deepEqual(read("2.25", 2).beneficialSwapCountBounds, capped);
      const below = read("2.24999999999999999");
      assert.deepEqual(below.committedBeneficialSwapCountBounds, both);
      assert.deepEqual(below.committedHarmfulSwapCountBounds, both);
    }
  }
});

test("joint swap counts agree with direct subset enumeration across four deadlines", () => {
  // Reference calculation in quarter milliseconds. A tie charges both
  // probes equally. A skipped tie still consumes the measured boot time.
  const choices = [7, 9, 10];
  for (const a of choices) for (const b of choices) for (const c of choices) for (const d of choices) {
    const times = [a, b, c, d];
    let maximum = 0;
    for (let mask = 0; mask < 16; mask++) {
      let finish = 0, count = 0;
      for (const [i, duration] of times.entries()) {
        const tie = (mask >> i) & 1;
        count += tie;
        const stamp = (i + 1) * 16;
        finish = Math.max(stamp, finish + (1 + tie) * duration);
        if (finish >= stamp + 4) break;
        if (i === 3) maximum = Math.max(maximum, count);
      }
    }
    const receipts = [0, ...times].map((ticks, i) => {
      const row = receipt("archive", !i, !i);
      row.id = "audit-" + (i + 1);
      row.verifiedAt = new Date(5 * 21600000 + i * 4).toISOString();
      if (i) {
        delete row.evidence.archive.elapsedMs;
        row.evidence.boot.elapsedMs = ticks / 4;
      }
      return row;
    });
    const snapshot = {schema: 1, generation: 5, lastSlot: 5, receipts};
    const result = receiptWindowCoverage([snapshot], 2, 5);
    assert.equal(result.committedBeneficialSwapCountBounds.upper, maximum, times.join(","));
    assert.equal(result.committedHarmfulSwapCountBounds.lower, 4 - maximum, times.join(","));
  }
});

test("staggered deadlines cap simultaneous v1 underestimates after a first failure", () => {
  for (const first of ["archive", "boot"]) {
    const cost = first === "boot" ? 5 : 24;
    const key = first === "boot" ? "v1BootUnderestimatedCases" : "v1ArchiveUnderestimatedCases";
    const receipts = [0, 1, 2].map(i => {
      const row = receipt(first, true, true);
      row.id = "audit-" + (i + 1);
      row.verifiedAt = new Date(3 * 21600000 + cost * i).toISOString();
      const second = row.evidence.order[1];
      row.evidence[first] = i ? {ok: false} : {ok: true, elapsedMs: 0};
      row.evidence[second].elapsedMs = i ? "duration" : 0;
      return row;
    });
    const raw = JSON.stringify({schema: 1, generation: 3, lastSlot: 3, receipts});
    // Both checks run. Two half ms second checks leave strictly less
    // than twice the first check cost, even though either can exceed it.
    for (const [token, upper] of [["0.5", 1], ["0.49999999999999999", 2], ["0.50000000000000001", 1]]) {
      const data = parseReplaySource(raw.replaceAll('"duration"', token));
      const check = expected => error => {
        assert.deepEqual(error[key], {lower: 0, upper: expected});
        assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 0, upper: expected});
        assert.equal(error.observedDelayMs, undefined);
        return true;
      };
      assert.throws(() => replay(data), check(upper));
      assert.throws(() => replayHistory([data, data]), check(upper));
      assert.throws(() => replayWindow([data], 2, 3), check(upper));
      for (const slot of [2, 3]) assert.throws(() => replayWindow([data], slot, slot), check(1));
    }
  }
});

test("v1 counts agree with exhaustive choices across four reviewed completion times", () => {
  // Independent reference in quarter ms. Try every subset of boots
  // above v1. A strict deadline at the tie leaves room to cross it.
  const archives = [94, 96, 98, 95];
  function maximum(reviews, reporting) {
    let best = 0;
    for (let mask = 0; mask < 16; mask++) {
      let finish = 0, count = 0;
      for (const [i, archive] of archives.entries()) {
        const selected = (mask >> i) & 1;
        const boot = selected * (reporting ? 116 - archive : 20);
        const stamp = (i + 1) * 116;
        finish = Math.max(stamp, finish + reviews[i] + archive + boot);
        if (finish >= stamp + 4) break;
        count += selected;
        if (i === 3) best = Math.max(best, count);
      }
    }
    return best;
  }
  const options = [1, 2, 3];
  for (const a of options) for (const b of options) for (const c of options) for (const d of options) {
    const reviews = [a, b, c, d];
    const receipts = [0, ...archives].map((ticks, i) => {
      const row = receipt("archive", true, true);
      row.id = "audit-" + (i + 1);
      row.verifiedAt = new Date(5 * 21600000 + i * 29).toISOString();
      if (i) {
        row.evidence.archive.elapsedMs = ticks / 4;
        delete row.evidence.boot.elapsedMs;
        row.evidence.review = fixtureReview(row, "release.boot", true, 0, "deterministic",
          {archive: reviews[i - 1] / 4, boot: 0});
      }
      return row;
    });
    const snapshot = {schema: 1, generation: 5, lastSlot: 5, receipts};
    assert.throws(() => replayWindow([snapshot], 2, 5), error => {
      assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 0, upper: maximum(reviews, false)});
      assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 0, upper: maximum(reviews, true)});
      return true;
    });
  }
});

test("decimal reporting errors agree across paired replay and incomplete histories", () => {
  for (const first of ["archive", "boot"]) {
    const row = receipt(first, first === "archive", first === "boot");
    const raw = JSON.stringify({schema: 1, receipts: [row]});
    const missing = {...receipt("archive", false, true), id: "audit-2"};
    missing.evidence.archive.elapsedMs = 24;
    delete missing.evidence.boot.elapsedMs;
    for (const [token, delta] of [["28.9", 0], ["28.9000000000000001", 1e-16],
                                   ["28.8999999999999999", -1e-16]]) {
      const snapshot = parseReplaySource(raw.replace("13.25", "0.1").replace("45.75", token));
      const score = replay(snapshot);
      assert.equal(score.observedDelayMs, 29);
      assert.equal(score.v1ModeledDelayMs, 29);
      assert.equal(score.v1ReportingDelayAbsoluteErrorP95Ms, Math.abs(delta));
      assert.equal(score.v1FailureDelayAbsoluteErrorP95.observedMs, Math.abs(delta));
      const report = orderHeadroomHistory([snapshot, snapshot]);
      assert.equal(report.v1ReportingDelayMeanAbsoluteErrorMs, Math.abs(delta));
      assert.deepEqual(report.largestV1ReportingDelayError,
        delta ? {receiptId: "audit-1", observedMinusV1Ms: delta} : null);
      assert.throws(() => replayHistory([snapshot, {schema: 1, receipts: [missing]}]), error => {
        assert.equal(error.observedDelayMs, undefined);
        assert.equal(error.v1ReportingDelayAbsoluteErrorP95LowerMs, Math.abs(delta));
        assert.equal(error.v1ReportingDelayMeanAbsoluteErrorLowerMs, Math.abs(delta) / 2);
        assert.deepEqual(error.largestV1ReportingDelayErrorLower,
          delta ? {receiptId: "audit-1", absoluteErrorLowerMs: Math.abs(delta)} : null);
        return true;
      });
    }
  }
});

test("decimal reporting errors retain the worst witness before and after a timing join", () => {
  const sample = (slot, token) => {
    const row = {...receipt("boot", true, false), id: "audit-" + slot};
    delete row.evidence.archive.elapsedMs;
    return parseReplaySource(JSON.stringify({schema: 1, receipts: [row]}).replace("45.75", token));
  };
  const earlier = sample(1, "4.9999999999999999");
  for (const [token, receiptId, delta] of [
    ["5.0000000000000001", "audit-1", -1e-16], ["5.0000000000000002", "audit-2", 2e-16]
  ]) {
    const later = sample(2, token);
    const history = [later, earlier, later];
    const mean = (1e-16 + Math.abs(delta)) / 2;
    assert.throws(() => replayHistory(history), error => {
      assert.equal(error.v1BootMeanAbsoluteErrorLowerMs, mean);
      assert.deepEqual(error.largestV1ReportingDelayErrorLower, {receiptId, absoluteErrorLowerMs: Math.abs(delta)});
      return true;
    });
    for (const data of history) data.receipts[0].evidence.archive.elapsedMs = 100;
    const report = orderHeadroomHistory(history);
    assert.equal(report.v1DiagnosticMeanAbsoluteErrorMs.boot, mean);
    assert.deepEqual(report.largestV1ReportingDelayError, {receiptId, observedMinusV1Ms: delta});
    delete earlier.receipts[0].evidence.archive.elapsedMs;
  }
});

test("a reserved second diagnostic keeps the source precision of the first failure bound", () => {
  const row = receipt("archive", false, true);
  delete row.evidence.archive.elapsedMs;
  row.verifiedAt = new Date(21600000 + 24).toISOString();
  for (const [token, upper, floor] of [["0.99999999999999999", 1, 0], ["1", 0, 0],
                                       ["1.00000000000000001", 0, 1e-17]]) {
    for (const metadata of [{}, {generation: 1, lastSlot: 1}]) {
      const raw = JSON.stringify({schema: 1, ...metadata, receipts: [row]}).replace("45.75", token);
      assert.throws(() => replay(parseReplaySource(raw)), error => {
        assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 0, upper});
        assert.deepEqual(error.v1ArchiveUnderestimatedCases, {lower: 0, upper});
        assert.equal(error.v1ArchiveMeanAbsoluteErrorLowerMs, floor);
        assert.equal(error.v1ReportingDelayAbsoluteErrorP95LowerMs, floor);
        assert.equal(error.v1ReportingDelayMeanAbsoluteErrorLowerMs, floor);
        assert.equal(error.observedDelayMs, undefined);
        return true;
      });
    }
  }
});

function recoverySequence(failures, first = "archive", start = 1) {
  return failures.map((fail, index) => ({
    ...receipt(first, fail !== "archive" && fail !== "both", fail !== "boot" && fail !== "both"),
    id: "audit-" + (start + index)
  }));
}

test("prior day controls include failed audits and expose overlapping recovery comparisons", () => {
  // The same UTC phase already saw a boot failure after two passes.
  // Audit 5 triggers the first window and is the second control.
  const rows = recoverySequence([null, null, null, null, "boot", null, "boot", null, "boot"]);
  for (const i of [4, 6, 8]) rows[i].evidence.archive.elapsedMs = i === 4 ? 50 : 10;
  const expected = {
    matches: [
      {priorDayId: "audit-3", priorDayOutcome: "bothPassed", followupId: "audit-7", followupOutcome: "bootFailedOnly"},
      {priorDayId: "audit-5", priorDayOutcome: "bootFailedOnly", followupId: "audit-9", followupOutcome: "bootFailedOnly"}
    ],
    maxDisjointComparisons: 1, fullyTimedComparisons: 2,
    // Either window alone covers the maximum. The measured change
    // reverses sign depending on which of the two we keep.
    disjointBootFirstAdvantageChangeMs: {
      v1: {lower: 0, upper: 24}, fixedDuration: {lower: -40, upper: 10}
    },
    v1BootFirstMinusArchiveFirstMs: {priorDay: -24, afterRecovery: -48},
    fixedDurationBootFirstMinusArchiveFirstMs: {priorDay: -50, afterRecovery: -20}
  };
  const history = [rows.slice(3), rows.slice(0, 6), rows.slice(3)].map(receipts => ({schema: 1, receipts}));
  const read = result => result.recoveryFollowups[0].priorDayComparison;
  assert.deepEqual(read(run(...rows)), expected);
  assert.deepEqual(read(replayHistory(history)), expected);
  assert.deepEqual(read(orderHeadroomHistory(history)), expected);
  const partial = {...expected, fullyTimedComparisons: 1, fixedDurationBootFirstMinusArchiveFirstMs: null,
    disjointBootFirstAdvantageChangeMs: {v1: {lower: 0, upper: 24}, fixedDuration: null}};
  delete rows[4].evidence.archive.elapsedMs;
  const incomplete = error => {
    assert.deepEqual(read(error), partial);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  };
  assert.throws(() => replayHistory(history), incomplete);
  const bytes = JSON.stringify({schema: 1, receipts: rows});
  const timing = rows => JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows});
  assert.throws(() => replayTimingFile(bytes, timing([])), incomplete);
  assert.deepEqual(read(replayTimingFile(bytes, timing([{id: "audit-5", archiveElapsedMs: 50}]))), expected);
});

test("prior day matching requires consecutive slots under one plan and two preceding passes", () => {
  const rows = recoverySequence([null, null, "both", null, "archive", null, "boot"], "boot");
  const read = result => result.recoveryFollowups.find(group => group.previousFailure === "archive").priorDayComparison;
  const match = read(run(...rows));
  assert.equal(match.matches[0].priorDayOutcome, "bothFailed");
  assert.equal(match.matches[0].followupOutcome, "bootFailedOnly");
  assert.deepEqual(match.v1BootFirstMinusArchiveFirstMs, {priorDay: -19, afterRecovery: -24});
  assert.equal(read(replayWindow([{schema: 1, receipts: rows}], 2, 7)), undefined);
  for (const mutate of [
    copy => { copy[0].evidence.boot.ok = false; },
    copy => { copy[1].evidence.archive.ok = false; },
    copy => { copy[3].evidence.order.reverse(); },
    copy => { copy.splice(3, 1); },
    copy => { copy[0].id = "audit-0"; }
  ]) {
    const copy = structuredClone(rows);
    mutate(copy);
    assert.equal(read(run(...copy)), undefined);
  }
});

test("prior day comparisons preserve every outcome in both orders across separate windows", () => {
  const outcomes = [null, "boot", "archive", "both"];
  for (const first of ["boot", "archive"]) for (const control of outcomes) for (const next of outcomes) {
    const sample = [null, null, control, null, "boot", null, next];
    const rows = [...recoverySequence(sample, first), ...recoverySequence(sample, first, 9)];
    // Evaluate both fixed orders directly, without using the replay comparator.
    const difference = (i, modeled) => {
      const {archive, boot} = rows[i].evidence;
      const a = modeled ? 24 : archive.elapsedMs, b = modeled ? 5 : boot.elapsedMs;
      return (b + (boot.ok ? a : 0)) - (a + (archive.ok ? b : 0));
    };
    const group = run(...rows).recoveryFollowups.find(group => group.previousFailure === "boot");
    const comparison = group.priorDayComparison;
    assert.equal(comparison.maxDisjointComparisons, 2);
    assert.deepEqual(comparison.matches.map(m => m.followupId), ["audit-7", "audit-15"]);
    for (const modeled of [true, false]) {
      const key = modeled ? "v1BootFirstMinusArchiveFirstMs" : "fixedDurationBootFirstMinusArchiveFirstMs";
      assert.deepEqual(comparison[key], {priorDay: 2 * difference(2, modeled), afterRecovery: 2 * difference(6, modeled)});
      const change = 2 * (difference(2, modeled) - difference(6, modeled));
      assert.deepEqual(comparison.disjointBootFirstAdvantageChangeMs[modeled ? "v1" : "fixedDuration"],
        {lower: change, upper: change});
    }
  }
});

test("disjoint contrast prioritizes coverage over one extreme comparison", () => {
  // Windows ending at 7 and 14 share nothing. The one ending at 9
  // overlaps both. Its 100 ms control cannot enter a maximum set.
  const rows = recoverySequence([null, null, null, null, "boot", null, "boot",
    null, null, null, null, "boot", null, "archive"]);
  rows[4].evidence.archive.elapsedMs = 100;
  rows[6].evidence.archive.elapsedMs = 10;
  rows[13].evidence.boot.elapsedMs = 12;
  const result = run(...rows).recoveryFollowups[0].priorDayComparison;
  assert.deepEqual(result.matches.map(m => m.followupId), ["audit-7", "audit-9", "audit-14"]);
  assert.equal(result.maxDisjointComparisons, 2);
  assert.deepEqual(result.disjointBootFirstAdvantageChangeMs,
    {v1: {lower: 19, upper: 19}, fixedDuration: {lower: -2, upper: -2}});
});

test("disjoint contrast subtracts paired source decimals before rounding", () => {
  const rows = recoverySequence([null, null, "boot", null, "boot", null, "boot"]);
  rows[2].evidence.archive.elapsedMs = 10;
  rows[6].evidence.archive.elapsedMs = "measured";
  const raw = JSON.stringify({schema: 1, receipts: rows}).replace('"measured"', "10.0000000000000001");
  const data = replay(parseReplaySource(raw)).recoveryFollowups[0].priorDayComparison;
  assert.deepEqual(data.fixedDurationBootFirstMinusArchiveFirstMs, {priorDay: -10, afterRecovery: -10});
  assert.deepEqual(data.disjointBootFirstAdvantageChangeMs,
    {v1: {lower: 0, upper: 0}, fixedDuration: {lower: 1e-16, upper: 1e-16}});
});

test("disjoint contrast matches exhaustive subsets at six and seven slot boundaries", () => {
  const gaps = [5, 6, 7, 8];
  for (const a of gaps) for (const b of gaps) for (const c of gaps) {
    // Each exclusive boot failure is followed by two passes. Vary the
    // earlier control, always keeping the preceding two slots clean.
    const ends = [6, 6 + a, 6 + a + b, 6 + a + b + c];
    const failures = Array(ends.at(-1) + 1).fill(null);
    for (const [i, end] of ends.entries()) {
      failures[end - 2] = "boot";
      failures[end - 4] = ["archive", "both", null, "archive"][i];
    }
    const rows = recoverySequence(failures);
    for (const [i, row] of rows.entries()) {
      row.evidence.archive.elapsedMs = i + 1;
      row.evidence.boot.elapsedMs = 35 - i;
    }
    const result = run(...rows).recoveryFollowups.find(g => g.previousFailure === "boot").priorDayComparison;
    assert.deepEqual(result.matches.map(m => m.followupId), ends.map(i => "audit-" + (i + 1)));
    const feasible = [];
    for (let mask = 0; mask < 16; mask++) {
      const chosen = ends.filter((_, i) => mask & (1 << i));
      const slots = chosen.flatMap(end => rows.slice(end - 6, end + 1).map(row => row.id));
      if (new Set(slots).size === slots.length) feasible.push(chosen);
    }
    const largest = Math.max(...feasible.map(set => set.length));
    assert.equal(result.maxDisjointComparisons, largest);
    for (const key of ["v1", "fixedDuration"]) {
      const score = i => {
        const {archive, boot} = rows[i].evidence;
        const am = key === "v1" ? 24 : archive.elapsedMs, bm = key === "v1" ? 5 : boot.elapsedMs;
        return (archive.ok ? am + bm : am) - (boot.ok ? am + bm : bm);
      };
      const values = feasible.filter(set => set.length === largest)
        .map(set => set.reduce((sum, end) => sum + score(end) - score(end - 4), 0));
      assert.deepEqual(result.disjointBootFirstAdvantageChangeMs[key],
        {lower: Math.min(...values), upper: Math.max(...values)});
    }
  }
});

test("a short first deadline forces another missing check above the pooled average", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const rows = [1, 2].map(slot => {
      const row = receipt(first, first === "archive", first === "boot");
      row.id = "audit-" + slot;
      delete row.evidence[first].elapsedMs;
      row.evidence[second].elapsedMs = 9;
      return row;
    });
    // The two missing checks must sum to at least 6 ms. With the first
    // strictly below 2 ms, even a 4 ms cap on the other one falls short.
    rows[0].verifiedAt = new Date(21600000 + 10).toISOString();
    assert.throws(() => run(...rows), error => {
      assert.equal(error.fixedOrder25PctSumRequirements[0].oneTimingMustExceedMs, 4);
      assert.equal(error.anyOrder25PctSumRequirement.oneTimingMustExceedMs, 4);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
    rows[0].evidence[first].elapsedMs = 1.5;
    rows[1].evidence[first].elapsedMs = 4.5;
    const score = run(...rows);
    assert.equal(score.observedDelayMs, 24);
    assert.ok(!score.fixedDuration25PctExclusions.includes(second + "First"));
  }
});

test("a gain that survives every single omission needs two sufficiently slow checks", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const rows = [3, 6, 9].map((ms, i) => {
      const row = receipt(first, first === "archive", first === "boot");
      row.id = "audit-" + (i + 1);
      delete row.evidence[first].elapsedMs;
      row.evidence[second].elapsedMs = ms;
      return row;
    });
    // Omitting the longest missing check leaves two whose sum must
    // reach at least (3 + 6) / 3 ms, whichever receipt was omitted.
    assert.throws(() => run(...rows), error => {
      assert.equal(error.observedDelayMs, undefined);
      const [bound] = error.fixedOrder25PctOmissionBounds;
      assert.deepEqual(bound.minimumSecondLargestMs, {numerator: "9", denominator: 6});
      return true;
    });

    function verify(durations, survives) {
      rows.forEach((row, i) => { row.evidence[first].elapsedMs = durations[i]; });
      const meetsTarget = sample => !run(...sample).fixedDuration25PctExclusions.includes(second + "First");
      assert.ok(meetsTarget(rows));
      assert.equal(rows.every(omit => meetsTarget(rows.filter(row => row !== omit))), survives);
    }
    // Same total. Only the second allocation survives removing the outlier.
    verify([1, 1, 4.5], false);
    verify([1.5, 1.5, 3.5], true);
  }
});

test("ledger coverage separates evicted receipts from missing pairs and skipped slots", () => {
  const rows = Array.from({length: 66}, (_, i) => ({
    ...receipt("archive", true, true), id: "audit-" + (10 + 2 * i)
  }));
  const early = {schema: 1, generation: 64, receipts: rows.slice(0, 64)};
  const recent = {schema: 1, generation: 66, receipts: rows.slice(2)};
  const retained = {throughGeneration: 66, throughId: "audit-140", includedReceipts: 64,
    missingReceipts: 2, pairedReceipts: 64};
  assert.deepEqual(replay(recent).ledgerCoverage, retained);
  assert.deepEqual(orderHeadroomHistory([recent, recent]).ledgerCoverage, retained);
  const history = [recent, early, recent];
  const full = {...retained, includedReceipts: 66, missingReceipts: 0, pairedReceipts: 66};
  assert.deepEqual(replayHistory(history).ledgerCoverage, full);
  // Later rows without a declared generation cannot extend the known ledger.
  const tail = {schema: 1, receipts: [{...receipt("archive", true, true), id: "audit-150"}]};
  assert.deepEqual(replayHistory([...history, tail]).ledgerCoverage, full);
  assert.equal(replay(tail).ledgerCoverage, undefined);

  delete rows[0].evidence.boot.elapsedMs;
  const pairs = history.map(snapshot => {
    const bytes = JSON.stringify(snapshot);
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", rows: [],
      checkpointSha256: createHash("sha256").update(bytes).digest("hex")})];
  });
  for (const evaluate of [() => replayHistory(history), () => replayTimingHistory(pairs)]) {
    assert.throws(evaluate, error => {
      assert.deepEqual(error.ledgerCoverage, {...full, pairedReceipts: 65});
      assert.equal(error.v1ModeledDelayMs, 66 * 29);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("failure gap endpoints distinguish skipped slots from omitted audits without scoring a next-slot recovery", () => {
  const first = {schema: 1, generation: 1, receipts: [receipt("archive", true, false)]};
  const later = {schema: 1, generation: 65, receipts: Array.from({length: 64}, (_, i) =>
    ({...receipt("archive", true, true), id: "audit-" + (6 + i)}))};
  const expected = {failureId: "audit-1", nextObservedId: "audit-6", nextObservedOutcome: "bothPassed",
    samePlanAtEndpoints: true, missingSlots: 4, missingCommittedCountBounds: {lower: 0, upper: 0}};
  const history = [later, first, later];
  for (const result of [replayHistory(history), orderHeadroomHistory(history)]) {
    assert.deepEqual(result.immediateFollowupCoverage[0].gapEndpoints, [expected]);
    assert.equal(result.immediateFollowupCoverage[0].comparable, 0);
    assert.equal(result.immediateFollowups, undefined);
    assert.equal(result.recoveryFollowups, undefined);
  }
  later.generation++;
  later.receipts[0].evidence.order = ["boot", "archive"];
  delete later.receipts[0].evidence.archive.elapsedMs;
  const pairs = history.map(snapshot => {
    const bytes = JSON.stringify(snapshot);
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", rows: [],
      checkpointSha256: createHash("sha256").update(bytes).digest("hex")})];
  });
  for (const run of [() => replayHistory(history), () => replayTimingHistory(pairs)]) {
    assert.throws(run, error => {
      assert.deepEqual(error.immediateFollowupCoverage[0].gapEndpoints, [{...expected,
        samePlanAtEndpoints: false, missingCommittedCountBounds: {lower: 1, upper: 1}}]);
      assert.equal(error.observedDelayMs, undefined);
      assert.equal(error.immediateFollowups, undefined);
      return true;
    });
  }
});

test("partial receipts consume missing generations on either side of a failure gap", () => {
  const first = {schema: 1, generation: 1, receipts: [receipt("archive", true, true)]};
  const failure = {schema: 1, receipts: [{...receipt("boot", false, true), id: "audit-3"}]};
  const later = {schema: 1, generation: 67, receipts: Array.from({length: 64}, (_, i) =>
    ({...receipt("boot", i !== 0, i !== 0), id: "audit-" + (7 + i)}))};
  // One unseen audit could be in slot 2 or in any of slots 4 through 6.
  const history = [later, failure, first];
  const [coverage] = replayHistory(history).immediateFollowupCoverage;
  assert.equal(coverage.previousFailure, "archive");
  assert.deepEqual(coverage.gapEndpoints, [{failureId: "audit-3", nextObservedId: "audit-7",
    nextObservedOutcome: "bothFailed", samePlanAtEndpoints: true, missingSlots: 3,
    missingCommittedCountBounds: {lower: 0, upper: 1}}]);
});
