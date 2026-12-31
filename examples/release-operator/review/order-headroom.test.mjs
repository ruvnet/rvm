import assert from "node:assert/strict";
import test from "node:test";
import { parseReplaySource } from "./observed-cost.mjs";
import { rollingFixedOrderHoldout, fixedOrderHoldout, freezeFixedOrder, orderHeadroom, orderHeadroomHistory } from "./order-headroom.mjs";

function fixture(first, archiveOK, bootOK) {
  const order = first === "archive" ? ["archive", "boot"] : ["boot", "archive"];
  const evidence = { order, archive: {ok: archiveOK, elapsedMs: 12}, boot: {ok: bootOK, elapsedMs: 3} };
  return {schema: 1, receipts: [{id: "audit-1", mode: "audit", actualMoneyMovedCents: 0, evidence}]};
}

test("the bound equals exhaustive two-order replay for every outcome", () => {
  for (const a of [true, false]) for (const b of [true, false]) {
    const archiveFirst = 12 + (a ? 3 : 0);
    const bootFirst = 3 + (b ? 12 : 0);
    for (const first of ["archive", "boot"]) {
      const result = orderHeadroom(fixture(first, a, b));
      assert.equal(result.observedDelayMs, first === "archive" ? archiveFirst : bootFirst);
      assert.deepEqual(result.fixedOrderDelayMs, {archiveFirst, bootFirst});
      assert.equal(result.minimumDelayMs, Math.min(archiveFirst, bootFirst));
      assert.equal(result.failingCases, Number(!a || !b));
      assert.equal(result.maximumGainFraction,
        (result.observedDelayMs - Math.min(archiveFirst, bootFirst)) / result.observedDelayMs);
    }
  }
});

test("gain is pooled across receipts and undefined for zero total delay", () => {
  const data = fixture("archive", false, false);
  data.receipts.push({...fixture("boot", true, true).receipts[0], id: "audit-2"});
  assert.equal(orderHeadroom(data).maximumGainFraction, 9 / 27);
  for (const {evidence} of data.receipts) evidence.archive.elapsedMs = evidence.boot.elapsedMs = 0;
  assert.equal(orderHeadroom(data).maximumGainFraction, null);
  delete data.receipts[1].evidence.boot.elapsedMs;
  assert.throws(() => orderHeadroom(data), /paired/);
});

test("overlapping snapshots cannot inflate headroom past the 25 percent target", () => {
  const healthy = fixture("archive", true, true).receipts[0];
  const failure = {...fixture("archive", false, false).receipts[0], id: "audit-2"};
  const left = {schema: 1, receipts: [healthy, failure]};
  const right = {schema: 1, receipts: [structuredClone(failure), {...healthy, id: "audit-3"}]};
  const separate = [left, right].map(orderHeadroom);
  const naive = 1 - separate.reduce((sum, x) => sum + x.minimumDelayMs, 0) /
                    separate.reduce((sum, x) => sum + x.observedDelayMs, 0);
  assert.ok(naive > 0.25);
  const pooled = orderHeadroomHistory([right, left]);
  assert.equal(pooled.cases, 3);
  assert.equal(pooled.failingCases, 1);
  assert.equal(pooled.maximumGainFraction, 9 / 42);
  right.receipts[0].evidence.boot.elapsedMs = 4;
  assert.throws(() => orderHeadroomHistory([left, right]), /Conflicting/);
  right.receipts[0].evidence.boot.elapsedMs = 3;
  delete healthy.evidence.boot.elapsedMs;
  assert.throws(() => orderHeadroomHistory([left, right]), e => e.coverage.complete === 1);
});

test("hindsight can clear the target when neither fixed order improves the replay", () => {
  const data = fixture("archive", false, true);
  data.receipts.push({...fixture("archive", true, false).receipts[0], id: "audit-2"});
  for (const {evidence} of data.receipts) {
    evidence.archive.elapsedMs = evidence.boot.elapsedMs = 10;
  }
  const result = orderHeadroom(data);
  assert.equal(result.observedDelayMs, 30);
  assert.deepEqual(result.fixedOrderDelayMs, {archiveFirst: 30, bootFirst: 30});
  assert.equal(result.minimumDelayMs, 20);
  assert.ok(result.maximumGainFraction > 0.25);
});

test("order learned from earlier receipts stays fixed across a reversal", () => {
  const early = fixture("boot", false, true);
  const late = fixture("boot", true, false);
  late.receipts[0].id = "audit-10";
  const compare = () => fixedOrderHoldout([early, early], [late]);
  assert.deepEqual(compare(), {
    model: "fixed-order-holdout-v1", selected: "archiveFirst",
    fixedDurationSaves25PctVsRecorded: {selected: false, v1TrainingOrder: false},
    afterTrainingSavings: {recordedDelayMs: null, cases: 0, savedVsRecordedMs: null, savedVsV1OrderMs: null},
    afterTrainingJointFailureSavings: {recordedDelayMs: null, cases: 0, savedVsRecordedMs: null, savedVsV1OrderMs: null},
    slotsOpenedAfterTraining: [], reorderedCases: 1, breakEvenDeltaMsPerReorderedCase: -12,
    oppositeTimingPredictions: [], worstLeaveOneOut: null,
    regressions: {cases: 1, totalExtraMs: 12, worstExtraMs: 12, worstReceipt: "audit-10"},
    bothFailed: { cases: 0, savedVsV1OrderMs: null, netExtraMs: 0, selectedDelayMs: 0, recordedDelayMs: 0, regressedReceiptIds: [], regressionsVsV1Order: [] },
    trainingEnd: "audit-1", holdoutStart: "audit-10", trainingCases: 1, holdoutCases: 1,
    trainingOrderEvidence: {archiveFaster: 1, bootFaster: 0, tied: 0}, worstTrainingOmission: null,
    missingHoldoutSlotRanges: [{first: 2, last: 9}],
    trainingInputsSha256: "cfbe725e4cb38d3337eb8af38af69b2f4c0f4594ee11e9d692463b7a21e34905",
    holdoutInputsSha256: "6727317addaf46a8a9142e01915ab5982a9eeb7ec89539a89ab6cbe9c8d88d49",
    v1TrainingComparator: {selected: "archiveFirst", holdoutDelayMs: 15, savedByMeasuredOrderMs: 0, measuredOrderCases: {faster: 0, slower: 0, tied: 1}, worstLeaveOneOut: null},
    selectedDelayMs: 15, selectedV1ModeledDelayMs: 29, recordedDelayMs: 3, v1ModeledDelayMs: 5
  });
  assert.throws(() => fixedOrderHoldout([early], [early, late]), /follow/);
  assert.throws(() => fixedOrderHoldout([late], [early]), /follow/);
  early.receipts[0].evidence.archive.ok = true;
  assert.equal(compare().selected, "archiveFirst");
  early.receipts[0].evidence.boot.ok = false;
  assert.equal(compare().selected, "bootFirst");
  delete late.receipts[0].evidence.archive.elapsedMs;
  assert.throws(compare, /paired/);
});

test("a single training receipt can determine the frozen order", () => {
  const training = fixture("archive", true, false);
  const neutral = {...fixture("archive", true, true).receipts[0], id: "audit-2"};
  training.receipts.push(neutral);
  const holdout = fixture("boot", false, true);
  holdout.receipts[0].id = "audit-3";
  const evaluate = () => fixedOrderHoldout([training, training], [holdout]);
  assert.equal(evaluate().selected, "bootFirst");
  assert.deepEqual(evaluate().worstTrainingOmission, {
    omittedReceipt: "audit-1", remainingSavedMs: 0, selectedAfterOmission: "archiveFirst"
  });
  neutral.evidence.boot.ok = false;
  assert.deepEqual(evaluate().worstTrainingOmission, {
    omittedReceipt: "audit-1", remainingSavedMs: 12, selectedAfterOmission: "bootFirst"
  });
});

test("distinct holdout timings with equal totals have distinct input digests", () => {
  const training = fixture("boot", false, true);
  const holdout = fixture("archive", true, true);
  holdout.receipts[0].id = "audit-2";
  const before = fixedOrderHoldout([training], [holdout]);
  assert.deepEqual(fixedOrderHoldout([training, training], [holdout, holdout]), before);
  holdout.receipts[0].evidence.archive.elapsedMs++;
  holdout.receipts[0].evidence.boot.elapsedMs--;
  const after = fixedOrderHoldout([training], [holdout]);
  assert.equal(after.trainingInputsSha256, before.trainingInputsSha256);
  assert.notEqual(after.holdoutInputsSha256, before.holdoutInputsSha256);
  assert.equal(after.recordedDelayMs, before.recordedDelayMs);
  assert.equal(after.selectedDelayMs, before.selectedDelayMs);
});

test("a saved training freeze detects input substitution before reading the holdout", () => {
  const training = fixture("archive", true, true);
  const saved = JSON.parse(JSON.stringify(freezeFixedOrder([training])));
  assert.equal(saved.selected, "archiveFirst"); // Both fixed orders take 15 ms.
  const later = fixture("boot", true, false);
  later.receipts[0].id = "audit-2";
  assert.deepEqual(fixedOrderHoldout([training], [later], saved), fixedOrderHoldout([training], [later]));
  const unread = new Proxy([], {get() { throw Error("holdout accessed"); }});
  assert.throws(() => fixedOrderHoldout([training], unread, {...saved, selected: "bootFirst"}), /expected freeze/);
  training.receipts[0].evidence.archive.elapsedMs++;
  training.receipts[0].evidence.boot.elapsedMs--;
  assert.equal(freezeFixedOrder([training]).selected, saved.selected);
  assert.throws(() => fixedOrderHoldout([training], unread, saved), /expected freeze/);
});

test("an overall improvement can conceal slower reporting when both checks fail", () => {
  const training = fixture("boot", false, true);
  const failed = fixture("boot", false, false).receipts[0];
  const archiveOnly = fixture("boot", false, true).receipts[0];
  archiveOnly.evidence.boot.elapsedMs = 30;
  const holdout = {schema: 1, receipts: [
    {...failed, id: "audit-2"}, {...archiveOnly, id: "audit-3"}
  ]};
  const score = fixedOrderHoldout([training], [holdout, holdout]);
  assert.equal(score.recordedDelayMs, 45);
  assert.deepEqual(score.worstLeaveOneOut, {omittedReceipt: "audit-3", remainingSavedMs: -9});
  for (const row of holdout.receipts) {
    const single = fixedOrderHoldout([training], [{schema: 1, receipts: [row]}]);
    assert.ok(single.recordedDelayMs - single.selectedDelayMs >= score.worstLeaveOneOut.remainingSavedMs);
  }
  assert.equal(score.selectedDelayMs, 24);
  assert.deepEqual(score.bothFailed, {cases: 1, savedVsV1OrderMs: 0, netExtraMs: 9, selectedDelayMs: 12, recordedDelayMs: 3, regressedReceiptIds: ["audit-2"], regressionsVsV1Order: []});
  assert.deepEqual(score.regressions, {cases: 1, totalExtraMs: 9, worstExtraMs: 9, worstReceipt: "audit-2"});
});

test("break-even sensitivity counts only cases whose order changes", () => {
  const training = fixture("archive", false, true);
  const holdout = fixture("boot", false, true);
  holdout.receipts[0].id = "audit-2";
  holdout.receipts.push({...training.receipts[0], id: "audit-3"});
  const score = fixedOrderHoldout([training], [holdout, holdout]);
  assert.equal(score.reorderedCases, 1);
  assert.equal(score.breakEvenDeltaMsPerReorderedCase, 3);
  assert.equal(score.selectedDelayMs + 3 * score.reorderedCases, score.recordedDelayMs);
  holdout.receipts.shift();
  const unchanged = fixedOrderHoldout([training], [holdout]);
  assert.equal(unchanged.reorderedCases, 0);
  assert.deepEqual(unchanged.regressions, {cases: 0, totalExtraMs: 0, worstExtraMs: 0, worstReceipt: null});
  assert.equal(unchanged.breakEvenDeltaMsPerReorderedCase, null);
});

test("rolling holdout excludes verified training copies and scores only new slots", () => {
  const train = fixture("archive", false, true);
  train.receipts[0].id = "audit-2";
  const later = fixture("boot", true, false);
  later.receipts[0].id = "audit-3";
  const frozen = freezeFixedOrder([train]);
  const rolling = {schema: 1, generation: 2, lastSlot: 3, receipts: [...structuredClone(train.receipts), ...later.receipts]};
  const compare = () => rollingFixedOrderHoldout([train], [rolling, rolling], frozen);
  const {holdoutLedgerSha256, ...rollingScore} = compare();
  assert.match(holdoutLedgerSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(rollingScore, fixedOrderHoldout([train], [later], frozen));
  function* snapshots(...rows) { yield* rows; }
  assert.deepEqual(rollingFixedOrderHoldout(snapshots(train), snapshots(rolling, rolling), frozen), compare());
  for (const [metadata, error] of [[{generation: 3}, /generation/], [{lastSlot: 4}, /last slot/]]) {
    assert.throws(() => rollingFixedOrderHoldout([train], [{...rolling, ...metadata}], frozen), error);
  }
  assert.throws(() => rollingFixedOrderHoldout([train], [train], frozen), /later/);
  rolling.receipts[0].evidence.archive.elapsedMs++;
  assert.throws(compare, /Conflicting copy/);
  rolling.receipts[0].id = "audit-1";
  assert.throws(compare, /follow all training/);
});

test("v1 and timed replay can disagree on the same frozen order and joint failure", () => {
  const train = fixture("archive", false, true);
  const later = fixture("boot", false, false);
  const receipt = later.receipts[0];
  receipt.id = "audit-2";
  receipt.evidence.archive.elapsedMs = 2;
  receipt.evidence.boot.elapsedMs = 40;
  const result = fixedOrderHoldout([train], [later], freezeFixedOrder([train]));
  assert.equal(result.selected, "archiveFirst");
  assert.deepEqual(result.oppositeTimingPredictions, ["audit-2"]);
  assert.equal(result.recordedDelayMs - result.selectedDelayMs, 38);
  assert.equal(result.v1ModeledDelayMs - result.selectedV1ModeledDelayMs, -19);
});

test("break even preserves a paired duration difference beside a large common cost", () => {
  const train = fixture("archive", false, true);
  const common = fixture("archive", true, true).receipts[0];
  common.id = "audit-2";
  common.evidence.archive.elapsedMs = 80000000;
  const changed = fixture("boot", false, false).receipts[0];
  changed.id = "audit-3";
  changed.evidence.archive.elapsedMs = 3;
  changed.evidence.boot.elapsedMs = 3.000000001;
  const result = fixedOrderHoldout([train], [{schema: 1, receipts: [common, changed]}]);
  assert.equal(result.breakEvenDeltaMsPerReorderedCase,
    changed.evidence.boot.elapsedMs - changed.evidence.archive.elapsedMs);
});

test("long successful checks cannot erase a measured fixed-order advantage", () => {
  const shared = Array.from({length: 128}, (_, i) => {
    const row = fixture("archive", true, true).receipts[0];
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 86400000;
    return row;
  });
  const failure = fixture("archive", false, false).receipts[0];
  failure.id = "audit-129";
  failure.evidence.archive.elapsedMs = 1.000001;
  failure.evidence.boot.elapsedMs = 1;
  const snapshots = [shared.slice(0, 64), shared.slice(64), [failure]].map(receipts => ({schema: 1, receipts}));
  assert.equal(freezeFixedOrder(snapshots).selected, "bootFirst");
  const headroom = orderHeadroomHistory(snapshots);
  const saving = failure.evidence.archive.elapsedMs - failure.evidence.boot.elapsedMs;
  assert.equal(headroom.maximumGainFraction, saving / headroom.observedDelayMs);
  failure.evidence.archive.elapsedMs = 1;
  assert.equal(freezeFixedOrder(snapshots).selected, "archiveFirst");
});

test("opposing training gains preserve a nanosecond advantage in either sequence", () => {
  const positive = Array(128).fill(86400000);
  const negative = positive.map(value => -value);
  for (const middle of [0.000001, 0.000002]) {
    for (const differences of [[...positive, middle, ...negative, -0.000001], [...negative, middle, ...positive, -0.000001]]) {
      const snapshots = [];
      for (const [i, difference] of differences.entries()) {
        const row = fixture("archive", difference >= 0, difference < 0).receipts[0];
        row.id = "audit-" + (i + 1);
        row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = Math.abs(difference);
        if (i % 64 === 0) snapshots.push({schema: 1, receipts: []});
        snapshots.at(-1).receipts.push(row);
      }
      const train = fixture("archive", true, false);
      train.receipts[0].id = "audit-0";
      const holdout = fixedOrderHoldout([train], snapshots);
      const expectedSaving = middle - 0.000001;
      assert.ok(Math.abs(holdout.breakEvenDeltaMsPerReorderedCase * differences.length - expectedSaving) < 1e-15);
      assert.equal(freezeFixedOrder(snapshots).selected, middle > 0.000001 ? "bootFirst" : "archiveFirst");
    }
  }
});

test("aggregate gains can hide opposite per-receipt timing predictions", () => {
  const train = fixture("archive", true, false);
  const rows = [[2, 40], [80, 2], [7, 7]].map(([archiveMs, bootMs], i) => {
    const row = fixture("archive", false, false).receipts[0];
    row.id = "audit-" + (i + 2);
    row.evidence.archive.elapsedMs = archiveMs;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const data = {schema: 1, receipts: rows};
  const result = fixedOrderHoldout([train], [data, data]);
  assert.ok(result.selectedDelayMs < result.recordedDelayMs);
  assert.ok(result.selectedV1ModeledDelayMs < result.v1ModeledDelayMs);
  assert.deepEqual(result.oppositeTimingPredictions, ["audit-2"]);
});

test("incomplete rolling holdout reports distinct later cases and excludes training timings", () => {
  const train = fixture("archive", true, true);
  const frozen = freezeFixedOrder([train]);
  const later = [2, 3].map(slot => {
    const row = fixture("boot", true, false).receipts[0];
    row.id = "audit-" + slot;
    delete row.evidence.boot.elapsedMs;
    return row;
  });
  const first = {schema: 1, receipts: [...train.receipts, later[0]]};
  const second = {schema: 1, receipts: later};
  const run = () => rollingFixedOrderHoldout([train], [first, second], frozen);
  assert.throws(run, error => {
    assert.deepEqual(error.coverage, {total: 2, complete: 0, missingArchive: 0, missingBoot: 2});
    assert.deepEqual(error.missingTimingIds.boot, ["audit-2", "audit-3"]);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  second.lastSlot = 4;
  assert.throws(run, /last slot/);
});

test("incomplete observations before the freeze cannot enter holdout coverage", () => {
  const training = fixture("archive", true, true);
  training.receipts[0].id = "audit-3";
  const freeze = freezeFixedOrder([training]);
  const stale = fixture("boot", true, false);
  stale.receipts[0].id = "audit-2";
  delete stale.receipts[0].evidence.boot.elapsedMs;
  for (const evaluate of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    assert.throws(() => evaluate([training], [stale], freeze), /follow all training/);
  }
});

test("holdout replay stops reading when training and holdout exceed the trial limit", () => {
  const training = [fixture("archive", true, true)];
  const freeze = freezeFixedOrder(training);
  function* later(count) {
    for (let slot = 2; slot < count + 2; slot++) {
      const snapshot = fixture("boot", true, false);
      snapshot.receipts[0].id = "audit-" + slot;
      yield snapshot;
      yield snapshot;
    }
  }
  function* overflowing() {
    yield* later(360);
    throw Error("Read another snapshot after exhausting the trial limit");
  }
  for (const evaluate of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    assert.equal(evaluate(training, later(359), freeze).holdoutCases, 359);
    assert.throws(() => evaluate(training, overflowing(), freeze), /at most 360 unique receipts/);
  }
});

test("pooled dual failure timings retain the losing receipt even when other failures offset it", () => {
  const training = fixture("boot", false, true);
  const rows = [[false, false, 12, 3], [false, false, 3, 12], [true, false, 6, 4]]
    .map(([archiveOk, bootOk, archiveMs, bootMs], index) => {
      const row = fixture("boot", archiveOk, bootOk).receipts[0];
      row.id = "audit-" + (index + 2);
      row.evidence.archive.elapsedMs = archiveMs;
      row.evidence.boot.elapsedMs = bootMs;
      return row;
    });
  const holdout = {schema: 1, receipts: rows};
  const score = fixedOrderHoldout([training], [holdout, holdout]);
  assert.equal(score.regressions.cases, 2);
  assert.equal(score.bothFailed.selectedDelayMs, score.bothFailed.recordedDelayMs);
  assert.equal(score.bothFailed.netExtraMs, 0);
  assert.deepEqual(score.bothFailed.regressedReceiptIds, ["audit-2"]);
});

test("a later slot cannot be a holdout if its result was available before training ended", () => {
  const training = fixture("archive", false, true);
  const holdout = fixture("boot", false, true);
  const row = holdout.receipts[0];
  row.id = "audit-2";
  const cutoff = 2 * 21600000 + 1000;
  training.receipts[0].verifiedAt = new Date(cutoff).toISOString();
  const frozen = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    for (const offset of [-1, 0]) {
      row.verifiedAt = new Date(cutoff + offset).toISOString();
      assert.throws(() => score([training], [holdout], frozen), /completion/);
    }
    row.verifiedAt = new Date(cutoff + row.evidence.archive.elapsedMs + 1).toISOString();
    assert.equal(score([training], [holdout], frozen).holdoutCases, 1);
  }
});

test("a saved freeze detects backdated or removed training completion times", () => {
  const training = fixture("archive", false, true);
  const later = fixture("boot", false, true);
  later.receipts[0].id = "audit-2";
  const cutoff = 2 * 21600000 + 1000;
  training.receipts[0].verifiedAt = new Date(cutoff).toISOString();
  later.receipts[0].verifiedAt = new Date(cutoff - 1).toISOString();
  const saved = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    training.receipts[0].verifiedAt = new Date(cutoff - 2).toISOString();
    assert.throws(() => score([training], [later], saved), /expected freeze/);
    delete training.receipts[0].verifiedAt;
    assert.throws(() => score([training], [later], saved), /expected freeze/);
  }
});

test("an untimestamped holdout must open after the training completion", () => {
  const training = fixture("archive", false, true);
  const holdout = fixture("boot", false, true);
  holdout.receipts[0].id = "audit-2";
  const slotStart = 2 * 21600000;
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    for (const offset of [0, 1]) {
      training.receipts[0].verifiedAt = new Date(slotStart + offset).toISOString();
      assert.throws(() => score([training], [holdout], freezeFixedOrder([training])), /completion/);
    }
    training.receipts[0].verifiedAt = new Date(slotStart - 1).toISOString();
    assert.equal(score([training], [holdout], freezeFixedOrder([training])).holdoutCases, 1);
  }
});

test("holdout coverage includes gaps after training and inside validation", () => {
  const training = fixture("archive", true, false);
  training.receipts[0].id = "audit-83193";
  const holdout = fixture("boot", true, false);
  holdout.receipts[0].id = "audit-83195";
  holdout.receipts.push({...holdout.receipts[0], id: "audit-83198"});
  const frozen = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = score([training], [holdout, holdout], frozen);
    assert.equal(report.holdoutCases, 2);
    assert.deepEqual(report.missingHoldoutSlotRanges, [
      {first: 83194, last: 83194}, {first: 83196, last: 83197},
    ]);
  }
});

test("incomplete holdout timings preserve the boundary gap in coverage errors", () => {
  const training = fixture("archive", true, false);
  training.receipts[0].id = "audit-83193";
  const holdout = fixture("archive", true, true);
  holdout.receipts[0].id = "audit-83195";
  delete holdout.receipts[0].evidence.archive.elapsedMs;
  const frozen = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    assert.throws(() => score([training], [holdout, holdout], frozen), error => {
      assert.deepEqual(error.missingSlotRanges, [{first: 83194, last: 83194}]);
      assert.deepEqual(error.missingTimingIds.archive, ["audit-83195"]);
      assert.equal(error.coverage.total, 1);
      return true;
    });
  }
});

test("joint failure replay retains a paired loss that disappears in rounded totals", () => {
  const training = fixture("archive", false, true);
  const holdout = fixture("archive", false, false);
  const shared = holdout.receipts[0];
  shared.id = "audit-2";
  shared.evidence.archive.elapsedMs = 86400000;
  const changed = fixture("boot", false, false).receipts[0];
  changed.id = "audit-3";
  changed.evidence.archive.elapsedMs = 1 + 1e-9;
  changed.evidence.boot.elapsedMs = 1;
  holdout.receipts.push(changed);
  const {bothFailed} = fixedOrderHoldout([training], [holdout, holdout]);
  assert.equal(bothFailed.selectedDelayMs, bothFailed.recordedDelayMs);
  assert.equal(bothFailed.netExtraMs, changed.evidence.archive.elapsedMs - 1);
});

test("holdout rejects a first result known before training completed", () => {
  const training = fixture("archive", false, true);
  const cutoff = 2 * 21600000 + 1000;
  training.receipts[0].verifiedAt = new Date(cutoff).toISOString();
  const frozen = freezeFixedOrder([training]);
  for (const first of ["archive", "boot"]) {
    const holdout = fixture(first, false, false);
    const row = holdout.receipts[0];
    row.id = "audit-2";
    row.verifiedAt = new Date(cutoff + 5).toISOString();
    const second = row.evidence[row.evidence.order[1]];
    for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
      second.elapsedMs = 6;
      assert.throws(() => score([training], [holdout], frozen), /first diagnostic/);
      // The completion timestamp omits the submillisecond part.
      second.elapsedMs = 5.5;
      assert.equal(score([training], [holdout], frozen).holdoutCases, 1);
    }
  }
});

test("compare the measured freeze against an order chosen on v1 training costs alone", () => {
  const training = fixture("boot", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  training.receipts[0].evidence.boot.elapsedMs = 12;
  const holdout = fixture("boot", false, false);
  const row = holdout.receipts[0];
  row.id = "audit-2";
  row.evidence.archive.elapsedMs = 3;
  row.evidence.boot.elapsedMs = 9;
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const evaluate = () => score([training], [holdout], freezeFixedOrder([training]));
    assert.equal(evaluate().selected, "archiveFirst");
    assert.deepEqual(evaluate().v1TrainingComparator,
      {selected: "bootFirst", holdoutDelayMs: 9, savedByMeasuredOrderMs: 6, measuredOrderCases: {faster: 1, slower: 0, tied: 0}, worstLeaveOneOut: null});
    row.evidence.boot.elapsedMs = 1;
    assert.deepEqual(evaluate().v1TrainingComparator,
      {selected: "bootFirst", holdoutDelayMs: 1, savedByMeasuredOrderMs: -2, measuredOrderCases: {faster: 0, slower: 1, tied: 0}, worstLeaveOneOut: null});
    row.evidence.boot.elapsedMs = 9;
  }
});

test("one joint failure can reverse the holdout comparison with v1", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  const holdout = fixture("archive", false, false);
  const first = holdout.receipts[0];
  first.id = "audit-2";
  first.evidence.archive.elapsedMs = 3;
  first.evidence.boot.elapsedMs = 9;
  const second = structuredClone(first);
  second.id = "audit-3";
  second.evidence.boot.elapsedMs = 1;
  holdout.receipts.push(second);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const result = score([training], [holdout], freezeFixedOrder([training]));
    assert.equal(result.v1TrainingComparator.savedByMeasuredOrderMs, 4);
    assert.deepEqual(result.v1TrainingComparator.worstLeaveOneOut,
      {omittedReceipt: "audit-2", remainingSavedMs: -2});
    assert.equal(result.worstLeaveOneOut.remainingSavedMs, 0);
  }
});

test("distinguish training ties from opposing timing evidence with the same frozen choice", () => {
  const training = fixture("boot", true, true);
  const holdout = fixture("boot", false, true);
  holdout.receipts[0].id = "audit-4";
  const evaluate = () => fixedOrderHoldout([training, training], [holdout]);
  assert.equal(evaluate().selected, "archiveFirst");
  assert.deepEqual(evaluate().trainingOrderEvidence, {archiveFaster: 0, bootFaster: 0, tied: 1});
  for (const [slot, archiveOK] of [[2, true], [3, false]]) {
    const row = fixture("boot", archiveOK, !archiveOK).receipts[0];
    row.id = "audit-" + slot;
    row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 8;
    training.receipts.push(row);
  }
  assert.equal(evaluate().selected, "archiveFirst");
  assert.deepEqual(evaluate().trainingOrderEvidence, {archiveFaster: 1, bootFaster: 1, tied: 1});
});

test("training durations can prove holdout overlap without a training timestamp", () => {
  const training = fixture("archive", false, true);
  training.receipts[0].evidence.archive.elapsedMs = 21600000;
  training.receipts[0].evidence.boot.elapsedMs = 10;
  const holdout = fixture("boot", true, false);
  const row = holdout.receipts[0];
  row.id = "audit-2";
  row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 1;
  const nextSlot = 2 * 21600000;
  const frozen = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    row.verifiedAt = new Date(nextSlot + 5).toISOString();
    assert.throws(() => score([training], [holdout], frozen), /completion/);
    row.verifiedAt = new Date(nextSlot + 20).toISOString();
    assert.equal(score([training], [holdout], frozen).holdoutCases, 1);
  }
});

test("fractional training time can prove the first holdout result predates the freeze", () => {
  const training = fixture("archive", false, true);
  training.receipts[0].evidence.archive.elapsedMs = 21600000;
  training.receipts[0].evidence.boot.elapsedMs = 0.75;
  const holdout = fixture("boot", true, false);
  const row = holdout.receipts[0];
  row.id = "audit-2";
  row.evidence.boot.elapsedMs = 0;
  row.evidence.archive.elapsedMs = 1.5;
  const nextSlot = 2 * 21600000;
  for (const verifiedAt of [undefined, new Date(nextSlot).toISOString()]) {
    if (verifiedAt) training.receipts[0].verifiedAt = verifiedAt;
    const frozen = freezeFixedOrder([training]);
    for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
      row.verifiedAt = new Date(nextSlot + 1).toISOString();
      assert.throws(() => score([training], [holdout], frozen), /first diagnostic/);
      row.verifiedAt = new Date(nextSlot + 2).toISOString();
      assert.equal(score([training], [holdout], frozen).holdoutCases, 1);
    }
  }
});

test("guest startup alone can disqualify an incomplete holdout from timing recovery", () => {
  const training = fixture("archive", true, true);
  const cutoff = 2 * 21600000 + 1000;
  training.receipts[0].verifiedAt = new Date(cutoff).toISOString();
  const frozen = freezeFixedOrder([training]);
  const holdout = fixture("archive", true, true);
  const row = holdout.receipts[0];
  row.id = "audit-2";
  row.verifiedAt = new Date(cutoff + 5).toISOString();
  delete row.evidence.boot.elapsedMs;
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    row.evidence.boot.bootMs = 7;
    assert.throws(() => score([training], [holdout], frozen), /first diagnostic/);
    row.evidence.boot.bootMs = 6;
    assert.throws(() => score([training], [holdout], frozen), error => error.coverage?.missingBoot === 1);
  }
});

test("freezing preserves a within-receipt residual after two failure costs cancel", () => {
  const training = fixture("archive", false, false);
  const joint = training.receipts[0].evidence;
  const duration = 2 ** 24;
  joint.archive.elapsedMs = 2 ** -30;
  joint.boot.elapsedMs = duration;
  const later = fixture("boot", true, false).receipts[0];
  later.id = "audit-2";
  later.evidence.archive.elapsedMs = duration;
  training.receipts.push(later);
  // Archive minus boot is (tiny - duration) + duration, strictly positive.
  assert.equal(freezeFixedOrder([training]).selected, "bootFirst");
  joint.archive.elapsedMs = 0;
  assert.equal(freezeFixedOrder([training]).selected, "archiveFirst");
});

test("holdout savings retain the smaller timing term when joint failures cancel", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  const residual = 2 ** -30;
  const large = 2 ** 25;
  const rows = [[large, residual], [0, large]].map(([archiveMs, bootMs], i) => {
    const row = fixture("boot", false, false).receipts[0];
    row.id = "audit-" + (i + 2);
    row.evidence.archive.elapsedMs = archiveMs;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const holdout = {schema: 1, receipts: rows};
  const freeze = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = score([training], [holdout], freeze);
    assert.equal(report.v1TrainingComparator.savedByMeasuredOrderMs, residual);
    assert.equal(report.bothFailed.netExtraMs, -residual);
    assert.equal(report.breakEvenDeltaMsPerReorderedCase, residual / 2);
  }

  // Two individually rounded savings tie. Omitting the genuinely larger one
  // leaves the smaller paired saving to cancel its opposite exactly.
  rows[1].evidence.archive.elapsedMs = residual;
  rows.push({...structuredClone(rows[1]), id: "audit-4"});
  rows[2].evidence.archive.elapsedMs = 0;
  const report = fixedOrderHoldout([training], [holdout], freeze);
  const expected = {omittedReceipt: "audit-4", remainingSavedMs: 0};
  assert.deepEqual(report.worstLeaveOneOut, expected);
  assert.deepEqual(report.v1TrainingComparator.worstLeaveOneOut, expected);
});

test("pooled savings can hide a majority of slower cases against the v1 order", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  const holdout = {schema: 1, receipts: [12, 2, 2, 2, 3].map((bootMs, index) => {
    const row = fixture("boot", false, false).receipts[0];
    row.id = "audit-" + (index + 2);
    row.evidence.archive.elapsedMs = 3;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  })};
  for (const evaluate of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const result = evaluate([training], [holdout, holdout], freezeFixedOrder([training]));
    assert.equal(result.v1TrainingComparator.savedByMeasuredOrderMs, 6);
    assert.deepEqual(result.v1TrainingComparator.measuredOrderCases, {faster: 1, slower: 3, tied: 1});
  }
});

test("worst regression names the slower receipt even when displayed penalties tie", () => {
  const training = fixture("archive", false, true);
  const rows = [2 ** -30, 0, 0].map((bootMs, index) => {
    const row = fixture("boot", false, false).receipts[0];
    row.id = "audit-" + (index + 2);
    row.evidence.archive.elapsedMs = 2 ** 25;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = score([training], [{schema: 1, receipts: rows}], freezeFixedOrder([training]));
    assert.equal(report.regressions.worstExtraMs, 2 ** 25);
    assert.equal(report.regressions.worstReceipt, "audit-3");
  }
});

test("best fixed order can lose even when the per-case ceiling is zero", () => {
  const rows = [fixture("archive", false, true), fixture("boot", true, false)]
    .map((snapshot, i) => ({...snapshot.receipts[0], id: "audit-" + (i + 1)}));
  const snapshot = {schema: 1, receipts: rows};
  const result = orderHeadroomHistory([snapshot, snapshot]);
  assert.equal(result.maximumGainFraction, 0);
  // Recorded order catches both failures first in 15 ms. Fixed archive-first
  // adds 12 ms on the second case, fixed boot-first adds 3 ms on the first.
  assert.equal(result.bestFixedOrderGainFraction, -3 / 15);
  const opposite = structuredClone(snapshot);
  for (const row of opposite.receipts) row.evidence.order.reverse();
  assert.equal(orderHeadroom(opposite).bestFixedOrderGainFraction, 12 / 30);
  for (const {evidence} of rows) evidence.archive.elapsedMs = evidence.boot.elapsedMs = 0;
  assert.equal(orderHeadroom(snapshot).bestFixedOrderGainFraction, null);
});

test("pooled improvement over the v1 order can hide a loss on joint failures", () => {
  const train = fixture("archive", false, false);
  train.receipts[0].evidence.archive.elapsedMs = 2;
  const joint = fixture("archive", false, false).receipts[0];
  joint.id = "audit-2";
  const single = fixture("archive", false, true).receipts[0];
  single.id = "audit-3";
  single.evidence.boot.elapsedMs = 20;
  const holdout = {schema: 1, receipts: [joint, single]};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const result = score([train], [holdout, holdout], freezeFixedOrder([train]));
    assert.equal(result.v1TrainingComparator.savedByMeasuredOrderMs, 11);
    assert.equal(result.bothFailed.cases, 1);
    assert.equal(result.bothFailed.netExtraMs, 0);
    assert.equal(result.bothFailed.savedVsV1OrderMs, -9);
  }
});

test("regression costs agree with the joint-failure total when every switch loses", () => {
  const training = fixture("archive", false, true);
  const large = 2 ** 25;
  const small = 2 ** -28;
  const holdout = {schema: 1, receipts: [large, small, small].map((delay, index) => {
    const row = fixture("boot", false, false).receipts[0];
    row.id = "audit-" + (index + 2);
    row.evidence.archive.elapsedMs = delay;
    row.evidence.boot.elapsedMs = 0;
    return row;
  })};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const result = score([training], [holdout, holdout], freezeFixedOrder([training]));
    assert.equal(result.regressions.cases, 3);
    assert.equal(result.bothFailed.netExtraMs, large + 2 * small);
    assert.equal(result.regressions.totalExtraMs, result.bothFailed.netExtraMs);
  }
});

test("both passing orders and the hindsight minimum equal the measured delay", () => {
  const receipts = Array.from({length: 4}, (_, index) => {
    const row = fixture(index % 2 ? "boot" : "archive", true, true).receipts[0];
    row.id = "audit-" + index;
    row.evidence.archive.elapsedMs = index === 0 ? 2 ** 26 : 0;
    row.evidence.boot.elapsedMs = 2 ** -28;
    return row;
  });
  const report = orderHeadroom({schema: 1, receipts});
  const expected = 2 ** 26 + 4 * 2 ** -28;
  assert.equal(report.observedDelayMs, expected);
  assert.equal(report.minimumDelayMs, expected);
  assert.deepEqual(report.fixedOrderDelayMs, {archiveFirst: expected, bootFirst: expected});
  assert.equal(report.maximumGainFraction, 0);
});

test("holdout reports a check run that began before recorded training completion", () => {
  const training = fixture("archive", false, true);
  const cutoff = 2 * 21600000 + 1000;
  training.receipts[0].verifiedAt = new Date(cutoff).toISOString();
  const frozen = freezeFixedOrder([training]);
  const later = fixture("archive", true, true);
  const row = later.receipts[0];
  row.id = "audit-2";
  row.verifiedAt = new Date(cutoff + 5).toISOString();
  row.evidence.boot.elapsedMs = 2;
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    row.evidence.archive.elapsedMs = 4;
    const report = score([training], [later, later], frozen);
    assert.equal(report.holdoutCases, 1);
    assert.deepEqual(report.startedBeforeTrainingCompletion, ["audit-2"]);
    row.evidence.archive.elapsedMs = 3.75;
    assert.equal(score([training], [later], frozen).startedBeforeTrainingCompletion, undefined);
  }
});

test("full training durations can prove holdout overlap without a training timestamp", () => {
  const training = fixture("archive", true, true);
  const train = training.receipts[0].evidence;
  train.archive.elapsedMs = 21600000;
  train.boot.elapsedMs = 10;
  const frozen = freezeFixedOrder([training]);
  const later = fixture("archive", true, true);
  const row = later.receipts[0];
  row.id = "audit-2";
  row.verifiedAt = new Date(2 * 21600000 + 15).toISOString();
  row.evidence.boot.elapsedMs = 2;
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    row.evidence.archive.elapsedMs = 4;
    assert.deepEqual(score([training], [later], frozen).startedBeforeTrainingCompletion, ["audit-2"]);
    // A fractional millisecond permits a start after the earliest training finish.
    row.evidence.archive.elapsedMs = 3.75;
    assert.equal(score([training], [later], frozen).startedBeforeTrainingCompletion, undefined);
  }
});

test("excluding proven training overlap can reverse the frozen order's apparent savings", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 1;
  training.receipts[0].evidence.boot.elapsedMs = 100;
  const cutoff = 2 * 21600000 + 1000;
  training.receipts[0].verifiedAt = new Date(cutoff).toISOString();
  const frozen = freezeFixedOrder([training]);
  const overlap = fixture("boot", false, true).receipts[0];
  overlap.id = "audit-2";
  overlap.verifiedAt = new Date(cutoff + 5).toISOString();
  overlap.evidence.boot.elapsedMs = 100;
  overlap.evidence.archive.elapsedMs = 2;
  const later = fixture("boot", true, false).receipts[0];
  later.id = "audit-3";
  later.verifiedAt = new Date(3 * 21600000 + 100).toISOString();
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const snapshot = {schema: 1, receipts: [overlap, later]};
    const report = score([training], [snapshot, snapshot], frozen);
    assert.equal(report.recordedDelayMs - report.selectedDelayMs, 88);
    assert.deepEqual(report.excludingProvenOverlap, {cases: 1, savedVsRecordedMs: -12, savedVsV1OrderMs: -12});
    assert.equal(report.v1TrainingComparator.selected, "bootFirst");
    assert.equal(report.v1TrainingComparator.savedByMeasuredOrderMs, 88);
    // Recording the measured order hides its loss to the frozen v1 order.
    const recordedArchive = structuredClone(snapshot);
    recordedArchive.receipts[1].evidence.order = ["archive", "boot"];
    assert.deepEqual(score([training], [recordedArchive], frozen).excludingProvenOverlap,
      {cases: 1, savedVsRecordedMs: 0, savedVsV1OrderMs: -12});
    snapshot.receipts.pop();
    assert.deepEqual(score([training], [snapshot], frozen).excludingProvenOverlap,
      {cases: 0, savedVsRecordedMs: null, savedVsV1OrderMs: null});
  }
});

test("earlier failure detection leaves both measured diagnostic durations in the execution total", () => {
  for (const first of ["archive", "boot"]) {
    const snapshot = fixture(first, false, false);
    const result = orderHeadroomHistory([snapshot, structuredClone(snapshot)]);
    assert.equal(result.totalDiagnosticElapsedMs, 15);
    assert.equal(result.observedDelayMs, first === "archive" ? 12 : 3);
    assert.equal(result.minimumDelayMs, 3);
    delete snapshot.receipts[0].evidence.boot.elapsedMs;
    assert.throws(() => orderHeadroom(snapshot), /paired/);
  }
});

test("a holdout first result at the exact training boundary cannot be scored", () => {
  const training = fixture("archive", true, true);
  const residual = 2 ** -31;
  training.receipts[0].evidence.archive.elapsedMs = 21600000;
  training.receipts[0].evidence.boot.elapsedMs = residual;
  const later = fixture("boot", true, false);
  const row = later.receipts[0];
  row.id = "audit-2";
  row.verifiedAt = new Date(43200001).toISOString();
  row.evidence.boot.elapsedMs = 0;
  const frozen = freezeFixedOrder([training]);
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    row.evidence.archive.elapsedMs = 2 - residual;
    assert.throws(() => score([training], [later], frozen), /first diagnostic/);
    row.evidence.archive.elapsedMs = 2 - 2 * residual;
    assert.equal(score([training], [later], frozen).holdoutCases, 1);
  }
});

test("a net gain across joint failures preserves individual losses against the v1 order", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  const loss = fixture("archive", false, false).receipts[0];
  loss.id = "audit-2";
  const gain = fixture("archive", false, false).receipts[0];
  gain.id = "audit-3";
  gain.evidence.boot.elapsedMs = 30;
  const holdout = {schema: 1, receipts: [loss, gain]};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = score([training], [holdout, holdout], freezeFixedOrder([training]));
    assert.equal(report.bothFailed.savedVsV1OrderMs, 9);
    assert.deepEqual(report.bothFailed.regressedReceiptIds, []);
    assert.deepEqual(report.bothFailed.regressionsVsV1Order, [{id: "audit-2", extraMs: 9}]);
  }
});

test("joint failure timing totals agree with the full holdout when every case is a joint failure", () => {
  const training = fixture("archive", false, true);
  const holdout = {schema: 1, receipts: Array.from({length: 10}, (_, index) => {
    const row = fixture("boot", false, false).receipts[0];
    row.id = "audit-" + (index + 2);
    row.evidence.archive.elapsedMs = 1.1;
    row.evidence.boot.elapsedMs = 2.2;
    return row;
  })};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = score([training], [holdout, holdout], freezeFixedOrder([training]));
    assert.equal(report.bothFailed.cases, 10);
    assert.equal(report.bothFailed.selectedDelayMs, 11);
    assert.equal(report.bothFailed.selectedDelayMs, report.selectedDelayMs);
    assert.equal(report.bothFailed.recordedDelayMs, 22);
    assert.equal(report.bothFailed.recordedDelayMs, report.recordedDelayMs);
  }
});

test("holdout slots prove separation only after every recorded training completion", () => {
  const training = fixture("archive", true, false);
  const early = training.receipts[0];
  const second = {...structuredClone(early), id: "audit-2"};
  training.receipts.push(second);
  const boundary = 3 * 21600000;
  early.verifiedAt = new Date(boundary).toISOString();
  second.verifiedAt = new Date(boundary - 1).toISOString();
  const later = fixture("boot", false, true);
  later.receipts[0].id = "audit-3";
  later.receipts[0].verifiedAt = new Date(boundary + 100).toISOString();
  later.receipts.push({...structuredClone(later.receipts[0]), id: "audit-4",
    verifiedAt: new Date(4 * 21600000 + 100).toISOString()});
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const assess = () => score([training], [later], freezeFixedOrder([training])).slotsOpenedAfterTraining;
    assert.deepEqual(assess(), ["audit-4"]);
    early.verifiedAt = new Date(boundary - 1).toISOString();
    assert.deepEqual(assess(), ["audit-3", "audit-4"]);
    delete second.verifiedAt;
    assert.deepEqual(assess(), []);
    second.verifiedAt = early.verifiedAt;
    early.verifiedAt = new Date(boundary).toISOString();
  }
});

test("uncertain holdout timing cannot mask a loss on slots opened after training", () => {
  const training = fixture("boot", false, false);
  const train = training.receipts[0];
  train.evidence.archive.elapsedMs = 1;
  train.evidence.boot.elapsedMs = 20;
  train.verifiedAt = new Date(2 * 21600000).toISOString();
  const uncertain = {...structuredClone(train), id: "audit-2",
    verifiedAt: new Date(2 * 21600000 + 100).toISOString()};
  const later = {...fixture("boot", false, false).receipts[0], id: "audit-3"};
  const holdout = {schema: 1, receipts: [uncertain, later]};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const assess = () => score([training], [holdout, holdout], freezeFixedOrder([training]));
    const report = assess();
    assert.equal(report.v1TrainingComparator.savedByMeasuredOrderMs, 10);
    assert.deepEqual(report.afterTrainingSavings,
      {recordedDelayMs: 3, cases: 1, savedVsRecordedMs: -9, savedVsV1OrderMs: -9});
    delete train.verifiedAt;
    assert.deepEqual(assess().afterTrainingSavings,
      {recordedDelayMs: null, cases: 0, savedVsRecordedMs: null, savedVsV1OrderMs: null});
    train.verifiedAt = new Date(2 * 21600000).toISOString();
  }
});

test("post-training savings use only the recorded reporting delay of the same cases", () => {
  const training = fixture("archive", false, true);
  training.receipts[0].verifiedAt = new Date(2 * 21600000).toISOString();
  const uncertain = {...fixture("boot", true, true).receipts[0], id: "audit-2",
    verifiedAt: new Date(2 * 21600000 + 100).toISOString()};
  const firstFailure = {...fixture("boot", false, false).receipts[0], id: "audit-3"};
  const bothPass = {...fixture("archive", true, true).receipts[0], id: "audit-4"};
  const data = {schema: 1, receipts: [uncertain, firstFailure, bothPass]};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const assess = () => score([training], [data, data], freezeFixedOrder([training]));
    const result = assess();
    assert.equal(result.recordedDelayMs, 33);
    assert.equal(result.afterTrainingSavings.recordedDelayMs, 18);
    assert.equal(result.afterTrainingSavings.savedVsRecordedMs, -9);
    for (const row of [firstFailure, bothPass])
      for (const check of row.evidence.order) row.evidence[check].elapsedMs = 0;
    assert.equal(assess().afterTrainingSavings.recordedDelayMs, 0);
    for (const row of [firstFailure, bothPass]) {
      row.evidence.archive.elapsedMs = 12;
      row.evidence.boot.elapsedMs = 3;
    }
  }
});

test("post-training joint failure losses remain visible when both pooled comparisons improve", () => {
  const training = fixture("boot", false, false);
  const train = training.receipts[0];
  train.evidence.archive.elapsedMs = 1;
  train.evidence.boot.elapsedMs = 20;
  train.verifiedAt = new Date(2 * 21600000).toISOString();
  const uncertain = {...structuredClone(train), id: "audit-2",
    verifiedAt: new Date(2 * 21600000 + 100).toISOString()};
  const joint = {...fixture("boot", false, false).receipts[0], id: "audit-3"};
  const single = {...fixture("boot", false, true).receipts[0], id: "audit-4"};
  single.evidence.boot.elapsedMs = 20;
  const holdout = {schema: 1, receipts: [uncertain, joint, single]};
  for (const score of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = score([training], [holdout, holdout], freezeFixedOrder([training]));
    assert.equal(report.afterTrainingSavings.savedVsRecordedMs, 11);
    assert.equal(report.bothFailed.savedVsV1OrderMs, 10);
    assert.deepEqual(report.afterTrainingJointFailureSavings,
      {recordedDelayMs: 3, cases: 1, savedVsRecordedMs: -9, savedVsV1OrderMs: -9});
  }
});

test("holdout digest binds the ledger generations of scored receipts", () => {
  const training = fixture("archive", false, true);
  const freeze = freezeFixedOrder([training]);
  const receipts = Array.from({length: 64}, (_, i) => ({
    ...fixture("boot", true, false).receipts[0], id: "audit-" + (100 + i)
  }));
  const holdout = {schema: 1, lastSlot: 163, receipts};
  const digest = (score, snapshot) => score([training], [snapshot, snapshot], freeze).holdoutLedgerSha256;
  const digests = score => [65, 66].map(generation => digest(score, {...holdout, generation}));
  const fixed = digests(fixedOrderHoldout);
  assert.notEqual(fixed[0], fixed[1]);
  assert.deepEqual(digests(rollingFixedOrderHoldout), fixed);
  assert.equal(digest(fixedOrderHoldout, holdout), undefined);
});

test("equal total durations can hide opposite measured costs for archive and boot", () => {
  for (const [archive, boot] of [[12, 3], [3, 12]]) {
    const snapshot = fixture("archive", true, true);
    const {evidence} = snapshot.receipts[0];
    evidence.archive.elapsedMs = archive;
    evidence.boot.elapsedMs = boot;
    const result = orderHeadroomHistory([snapshot, snapshot]);
    assert.equal(result.cases, 1);
    assert.equal(result.totalDiagnosticElapsedMs, 15);
    assert.equal(result.observedDelayMs, 15);
    assert.equal(result.v1ModeledDelayMs, 29);
    assert.deepEqual(result.elapsedMsByDiagnostic, {archive, boot});
  }
});

test("pooled timings can conceal differences between recorded orders", () => {
  const first = fixture("archive", true, true);
  const second = fixture("boot", true, true);
  second.receipts[0].id = "audit-2";
  second.receipts[0].evidence.archive.elapsedMs = 3;
  second.receipts[0].evidence.boot.elapsedMs = 12;
  const pooled = orderHeadroomHistory([first, second, first]);
  assert.deepEqual(pooled.elapsedMsByDiagnostic, {archive: 15, boot: 15});
  assert.deepEqual(pooled.measuredByFirstCheck, {
    archive: {cases: 1, archiveMeanMs: 12, bootMeanMs: 3},
    boot: {cases: 1, archiveMeanMs: 3, bootMeanMs: 12}
  });
  assert.deepEqual(orderHeadroom(first).measuredByFirstCheck.boot,
    {cases: 0, archiveMeanMs: null, bootMeanMs: null});
});

test("work after a first failure is measured from the second diagnostic", () => {
  for (const first of ["archive", "boot"]) {
    for (const archiveOK of [false, true]) for (const bootOK of [false, true]) {
      const snapshot = fixture(first, archiveOK, bootOK);
      const evidence = snapshot.receipts[0].evidence;
      const second = evidence.order[1];
      const result = orderHeadroomHistory([snapshot, snapshot]);
      assert.equal(result.elapsedAfterFirstFailureMs, evidence[first].ok ? 0 : evidence[second].elapsedMs);
    }
  }
  // Subtracting the two rounded totals would erase this short second interval.
  const snapshot = fixture("archive", false, true);
  snapshot.receipts[0].evidence.archive.elapsedMs = 80000000;
  snapshot.receipts[0].evidence.boot.elapsedMs = 1e-9;
  const result = orderHeadroom(snapshot);
  assert.equal(result.totalDiagnosticElapsedMs - result.observedDelayMs, 0);
  assert.equal(result.elapsedAfterFirstFailureMs, 1e-9);
});

test("opposing reporting delay errors remain visible when v1 matches the pooled total", () => {
  const data = fixture("archive", false, true); // v1 24 ms, observed 12 ms
  const later = fixture("boot", true, true).receipts[0]; // v1 29 ms, observed 41 ms
  later.id = "audit-2";
  later.evidence.archive.elapsedMs = 38;
  data.receipts.push(later);
  for (const report of [orderHeadroom(data), orderHeadroomHistory([data, data])]) {
    assert.equal(report.cases, 2);
    assert.equal(report.observedDelayMs, 53);
    assert.equal(report.v1ModeledDelayMs, 53);
    assert.equal(report.v1ReportingDelayMeanAbsoluteErrorMs, 12);
  }
  delete later.evidence.boot.elapsedMs;
  assert.throws(() => orderHeadroom(data), /paired/);
});

test("largest v1 delay discrepancy identifies a unique receipt and preserves direction", () => {
  const first = fixture("archive", false, true); // observed 12, modeled 24
  const second = fixture("boot", false, false);
  second.receipts[0].id = "audit-2";
  const boot = second.receipts[0].evidence.boot;
  const worst = () => orderHeadroomHistory([second, first, second]).largestV1ReportingDelayError;
  boot.elapsedMs = 18; // observed 18, modeled 5
  assert.deepEqual(worst(), {receiptId: "audit-2", observedMinusV1Ms: 13});
  boot.elapsedMs = 17; // equal absolute errors, earliest slot wins
  assert.deepEqual(worst(), {receiptId: "audit-1", observedMinusV1Ms: -12});
  boot.elapsedMs = 5;
  first.receipts[0].evidence.archive.elapsedMs = 24;
  assert.equal(worst(), null);
});

test("rank reporting discrepancies before rounding their displayed magnitudes", () => {
  const first = fixture("archive", true, true);
  const later = fixture("archive", true, true);
  later.receipts[0].id = "audit-2";
  for (const checkpoint of [first, later]) {
    checkpoint.receipts[0].evidence.archive.elapsedMs = 5000;
    checkpoint.receipts[0].evidence.boot.elapsedMs = 0.1;
  }
  later.receipts[0].evidence.boot.elapsedMs = 0.1000000000001;
  const ranking = () => orderHeadroomHistory([later, first]).largestV1ReportingDelayError;
  assert.equal(orderHeadroom(first).largestV1ReportingDelayError.observedMinusV1Ms,
    orderHeadroom(later).largestV1ReportingDelayError.observedMinusV1Ms);
  assert.equal(ranking().receiptId, "audit-2");
  // Below the modeled delay, the smaller measured duration has the larger error.
  for (const checkpoint of [first, later]) checkpoint.receipts[0].evidence.archive.elapsedMs = 1;
  later.receipts[0].evidence.boot.elapsedMs = 0.0999999999999999;
  assert.equal(ranking().receiptId, "audit-2");
});

test("joint failures expose the cost of v1 favoring the slower first check", () => {
  const snapshot = {schema: 1, receipts: []};
  for (const [index, [archiveMs, bootMs]] of [[2, 11], [12, 3], [5, 5], [1, 20]].entries()) {
    const row = fixture("archive", false, index === 3).receipts[0];
    row.id = "audit-" + (index + 1);
    row.evidence.archive.elapsedMs = archiveMs;
    row.evidence.boot.elapsedMs = bootMs;
    snapshot.receipts.push(row);
  }
  const report = () => orderHeadroomHistory([snapshot, snapshot]).jointFailureV1Order;
  assert.deepEqual(report(), {cases: 3, agreed: 1, reversed: 1, tied: 1, excessDelayMs: 9});
  delete snapshot.receipts[0].evidence.boot.elapsedMs;
  assert.throws(report, error => error.coverage?.missingBoot === 1);
  assert.equal(orderHeadroom(fixture("archive", true, true)).jointFailureV1Order, null);
});

test("matching pooled totals can hide longer reporting delays on failed audits", () => {
  const a = fixture("archive", false, true).receipts[0];
  a.evidence.archive.elapsedMs = 34;
  const b = fixture("boot", false, true).receipts[0];
  b.id = "audit-2";
  b.evidence.boot.elapsedMs = 8;
  b.evidence.archive.elapsedMs = 24;
  const c = fixture("boot", true, true).receipts[0];
  c.id = "audit-3";
  c.evidence.archive.elapsedMs = 13;
  const pooled = () => orderHeadroomHistory([{schema: 1, receipts: [a, b]}, {schema: 1, receipts: [b, c]}]);
  const report = pooled();
  assert.equal(report.observedDelayMs, 82);
  assert.equal(report.v1ModeledDelayMs, 82);
  assert.deepEqual(report.failureReportingDelay, {cases: 2, observedMs: 66, v1ModeledMs: 53});
  assert.equal(orderHeadroom({schema: 1, receipts: [c]}).failureReportingDelay, null);
  delete a.evidence.boot.elapsedMs;
  assert.throws(pooled, error => error.coverage?.missingBoot === 1);
});

test("diagnostic cost errors remain visible when every complete replay matches v1", () => {
  const rows = [[20, 9], [28, 1], [24, 5]].map(([archiveMs, bootMs], index) => {
    const row = fixture("archive", true, true).receipts[0];
    row.id = "audit-" + (index + 1);
    row.evidence.archive.elapsedMs = archiveMs;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const snapshots = [rows.slice(0, 2), rows.slice(1)].map(receipts => ({schema: 1, receipts}));
  const report = orderHeadroomHistory(snapshots);
  assert.equal(report.cases, 3);
  assert.equal(report.v1ReportingDelayMeanAbsoluteErrorMs, 0);
  assert.deepEqual(report.v1DiagnosticMeanAbsoluteErrorMs, {archive: 8 / 3, boot: 8 / 3});
  delete rows[0].evidence.boot.elapsedMs;
  assert.throws(() => orderHeadroomHistory(snapshots), /paired/);
});

test("completing a timing pair resolves the v1 boot underestimate count", () => {
  const rows = [4, 5, 8].map((elapsedMs, index) => {
    const row = fixture("archive", true, true).receipts[0];
    row.id = "audit-" + (index + 1);
    row.evidence.boot.elapsedMs = elapsedMs;
    return row;
  });
  const evaluate = () => orderHeadroomHistory([rows.slice(0, 2), rows.slice(1)]
    .map(receipts => ({schema: 1, receipts})));
  delete rows[2].evidence.boot.elapsedMs;
  assert.throws(evaluate, error => {
    assert.deepEqual(error.v1BootUnderestimatedCases, {lower: 0, upper: 1});
    return true;
  });
  rows[2].evidence.boot.elapsedMs = 8;
  assert.deepEqual(evaluate().v1BootUnderestimatedCases, {lower: 1, upper: 1});
  rows[2].evidence.boot.elapsedMs = 4;
  assert.deepEqual(evaluate().v1BootUnderestimatedCases, {lower: 0, upper: 0});
});

test("paired reporting delay resolves the v1 underestimate count without counting ties", () => {
  const first = fixture("boot", true, false);
  first.receipts[0].evidence.boot.elapsedMs = 6; // First failure exceeds the 5 ms model.
  const second = fixture("archive", true, true);
  second.receipts[0].id = "audit-2";
  const boot = second.receipts[0].evidence.boot;
  delete boot.elapsedMs;
  const evaluate = () => orderHeadroomHistory([first, second, first]);
  assert.throws(evaluate, error => {
    assert.deepEqual(error.v1ReportingDelayUnderestimatedCases, {lower: 1, upper: 2});
    return true;
  });
  boot.elapsedMs = 18; // Both passed in 30 ms against a 29 ms model.
  assert.deepEqual(evaluate().v1ReportingDelayUnderestimatedCases, {lower: 2, upper: 2});
  boot.elapsedMs = 17;
  assert.deepEqual(evaluate().v1ReportingDelayUnderestimatedCases, {lower: 1, upper: 1});
});

test("opposing failures make some hindsight savings unreachable by either fixed order", () => {
  const rows = [fixture("archive", false, true), fixture("archive", true, false)]
    .map(({receipts: [row]}, i) => {
      row.id = "audit-" + (i + 1);
      row.evidence.archive.elapsedMs = row.evidence.boot.elapsedMs = 10;
      return row;
    });
  const sample = {schema: 1, receipts: rows};
  const score = () => orderHeadroomHistory([sample, sample]);
  assert.equal(score().maximumGainFraction, 1 / 3);
  assert.equal(score().bestFixedOrderGainFraction, 0);
  assert.equal(score().bestFixedExcessOverHindsightMs, 10);
  // Large order-independent delays must not erase a small conditional penalty.
  const common = fixture("boot", true, true).receipts[0];
  common.id = "audit-3";
  common.evidence.archive.elapsedMs = common.evidence.boot.elapsedMs = 86000000;
  rows.push(common);
  rows[1].evidence.archive.elapsedMs = 1e-9;
  assert.equal(score().bestFixedExcessOverHindsightMs, 1e-9);
  rows[1].evidence.boot.ok = true;
  assert.equal(score().bestFixedExcessOverHindsightMs, 0);
  delete rows[0].evidence.boot.elapsedMs;
  assert.throws(score, error => error.coverage?.missingBoot === 1);
});

test("a consecutive joint failure run can account for the entire gain against frozen v1", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  const rows = [[2, 9], [3, 9], [5, 2]].map(([slot, bootMs]) => {
    const row = fixture("archive", false, false).receipts[0];
    row.id = "audit-" + slot;
    row.evidence.archive.elapsedMs = 5;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const sample = {schema: 1, receipts: rows};
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const result = () => run([training], [sample, sample], freezeFixedOrder([training])).v1TrainingComparator;
    rows[1].id = "audit-3";
    assert.equal(result().savedByMeasuredOrderMs, 5);
    assert.equal(result().worstLeaveOneOut.remainingSavedMs, 1);
    assert.deepEqual(result().worstJointRunOmission,
      {first: "audit-2", last: "audit-3", omittedCases: 2, remainingCases: 1, remainingSavedMs: -3});
    rows[1].id = "audit-4"; // The gap before 4 separates the first two gains.
    assert.deepEqual(result().worstJointRunOmission,
      {first: "audit-4", last: "audit-5", omittedCases: 2, remainingCases: 1, remainingSavedMs: 4});
    rows[2].evidence.boot.ok = true;
    assert.equal(result().worstJointRunOmission, undefined);
    rows[2].evidence.boot.ok = false;
  }
});

test("omission ranks maximal runs and requires remaining holdout evidence", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 1;
  const rows = [2, 3, 5, 6].map(slot => {
    const row = fixture("archive", false, false).receipts[0];
    row.id = "audit-" + slot;
    row.evidence.archive.elapsedMs = 1;
    return row;
  });
  const omit = () => fixedOrderHoldout([training], [{schema: 1, receipts: rows}])
    .v1TrainingComparator.worstJointRunOmission;
  assert.equal(omit().first, "audit-2");
  rows[3].evidence.boot.elapsedMs++;
  assert.equal(omit().first, "audit-5");
  rows.splice(0, 2);
  assert.equal(omit(), undefined);
});

test("outcome mix can reverse the pooled archive timing comparison", () => {
  const rows = [];
  function add(first, archiveOK, elapsedMs, count) {
    for (let i = 0; i < count; i++) {
      const row = fixture(first, archiveOK, true).receipts[0];
      row.id = "audit-" + (rows.length + 1);
      row.evidence.archive.elapsedMs = elapsedMs;
      rows.push(row);
    }
  }
  add("archive", true, 100, 3);
  add("archive", false, 10, 1);
  add("boot", true, 110, 1);
  add("boot", false, 20, 3);
  const snapshot = {schema: 1, receipts: rows};
  const result = orderHeadroomHistory([snapshot, snapshot]);
  assert.equal(result.measuredByFirstCheck.archive.archiveMeanMs, 77.5);
  assert.equal(result.measuredByFirstCheck.boot.archiveMeanMs, 42.5);
  const groups = result.measuredByOutcomeAndFirstCheck;
  assert.deepEqual(groups.bothPassed, {
    archive: {cases: 3, archiveMeanMs: 100, bootMeanMs: 3},
    boot: {cases: 1, archiveMeanMs: 110, bootMeanMs: 3}
  });
  assert.equal(groups.archiveFailedOnly.archive.archiveMeanMs, 10);
  assert.equal(groups.archiveFailedOnly.boot.archiveMeanMs, 20);
  for (const outcome of ["bothFailed", "bootFailedOnly"]) {
    for (const first of ["archive", "boot"])
      assert.deepEqual(groups[outcome][first], {cases: 0, archiveMeanMs: null, bootMeanMs: null});
  }
});

test("standardized timing means require both orders for every observed outcome", () => {
  const rows = [
    ["archive", true, 98, 4], ["archive", true, 102, 6], ["boot", true, 110, 10],
    ["archive", false, 10, 0], ["boot", false, 20, 5]
  ].map(([first, passed, archiveMs, bootMs], index) => {
    const row = fixture(first, passed, true).receipts[0];
    row.id = "audit-" + (index + 1);
    row.evidence.archive.elapsedMs = archiveMs;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const sample = {schema: 1, receipts: rows};
  const report = () => orderHeadroomHistory([sample, sample]).outcomeStandardizedMeanMs;
  // Three passing cases and two archive failures determine both groups' weights.
  assert.deepEqual(report(), {
    archiveFirst: {archive: 64, boot: 3, reportingDelay: 67}, bootFirst: {archive: 74, boot: 8, reportingDelay: 82}
  });
  rows.pop();
  assert.equal(report(), null);
});

test("standardized reporting delay stops at a first failure in the recorded order", () => {
  const rows = [];
  for (const archiveOK of [true, false]) for (const bootOK of [true, false]) {
    for (const first of ["archive", "boot"]) {
      const count = !archiveOK && !bootOK && first === "boot" ? 3 : 1;
      for (let i = 0; i < count; i++) {
        const row = fixture(first, archiveOK, bootOK).receipts[0];
        row.id = "audit-" + (rows.length + 1);
        rows.push(row);
      }
    }
  }
  const snapshot = {schema: 1, receipts: rows};
  const means = orderHeadroomHistory([snapshot, snapshot]).outcomeStandardizedMeanMs;
  // Each pair takes 15 ms to finish. Four of ten cases have two failures.
  assert.equal(means.archiveFirst.reportingDelay, 13.2);
  assert.equal(means.bootFirst.reportingDelay, 7.8);
});

test("standardized timing reports concentration of receipt weights in each order", () => {
  const rows = [];
  function add(first, passed, count) {
    for (let i = 0; i < count; i++) {
      const row = fixture(first, passed, true).receipts[0];
      row.id = "audit-" + (rows.length + 1);
      rows.push(row);
    }
  }
  add("archive", true, 9);
  add("archive", false, 1);
  add("boot", true, 1);
  add("boot", false, 9);
  const snapshot = {schema: 1, receipts: rows};
  const support = () => orderHeadroomHistory([snapshot, snapshot]).outcomeStandardizedWeightSupport;
  for (const group of [support().archiveFirst, support().bootFirst]) {
    assert.equal(group.maxReceiptWeight, 0.5);
    assert.ok(Math.abs(group.effectiveSampleSize - 3.6) < 1e-12);
  }
  rows.splice(11, 8); // The two boot-first cases now have unequal outcome weights.
  assert.equal(support().bootFirst.maxReceiptWeight, 10 / 12);
  rows.pop();
  assert.equal(support(), null);
});

test("overall reporting speed can conceal slower first failure reports", () => {
  const rows = [];
  function add(first, archiveOK, bootOK, archiveMs, bootMs, count) {
    for (let i = 0; i < count; i++) {
      const row = fixture(first, archiveOK, bootOK).receipts[0];
      row.id = "audit-" + (rows.length + 1);
      row.evidence.archive.elapsedMs = archiveMs;
      row.evidence.boot.elapsedMs = bootMs;
      rows.push(row);
    }
  }
  add("archive", true, true, 2, 2, 3);
  add("boot", true, true, 20, 20, 3);
  add("archive", false, true, 12, 1, 1);
  add("boot", false, true, 6, 1, 1);
  add("archive", true, false, 7, 7, 1);
  add("boot", true, false, 7, 3, 1);
  function report(receipts) {
    const snapshot = {schema: 1, receipts};
    return orderHeadroomHistory([snapshot, snapshot]);
  }
  const all = report(rows);
  assert.equal(all.outcomeStandardizedMeanMs.archiveFirst.reportingDelay, 7.6);
  assert.equal(all.outcomeStandardizedMeanMs.bootFirst.reportingDelay, 26);
  const failures = {cases: 4, archiveFirstMs: 13, bootFirstMs: 5};
  assert.deepEqual(all.outcomeStandardizedFailureDelay, failures);
  // Passing cases have no bearing on coverage within the failing population.
  assert.deepEqual(report(rows.slice(3)).outcomeStandardizedFailureDelay, failures);
  assert.equal(report(rows.slice(0, 6)).outcomeStandardizedFailureDelay, null);
  assert.equal(report(rows.slice(0, -1)).outcomeStandardizedFailureDelay, null);
});

test("equal mean delays can hide different slowest observed failure reports", () => {
  const rows = [
    ["archive", false, true, 1, 50], ["archive", false, true, 19, 50],
    ["boot", false, true, 7, 3], ["boot", false, true, 9, 1],
    ["boot", true, true, 200, 100]
  ].map(([first, archiveOK, bootOK, archiveMs, bootMs], i) => {
    const row = fixture(first, archiveOK, bootOK).receipts[0];
    row.id = "audit-" + (i + 1);
    row.evidence.archive.elapsedMs = archiveMs;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const sample = {schema: 1, receipts: rows};
  const result = orderHeadroomHistory([sample, sample]);
  assert.deepEqual(result.outcomeStandardizedFailureDelay, {cases: 4, archiveFirstMs: 10, bootFirstMs: 10});
  assert.deepEqual(result.slowestFailureByFirstCheck, {
    archive: {receiptId: "audit-2", delayMs: 19}, boot: {receiptId: "audit-3", delayMs: 10}
  });
  // A positive second term can distinguish delays even when the displayed sums tie.
  rows[2].evidence.boot.elapsedMs = 2 ** 25;
  rows[2].evidence.archive.elapsedMs = 0;
  rows[3].evidence.boot.elapsedMs = 2 ** 25;
  rows[3].evidence.archive.elapsedMs = 1e-10;
  assert.equal(orderHeadroom(sample).slowestFailureByFirstCheck.boot.receiptId, "audit-4");
  assert.deepEqual(orderHeadroom({schema: 1, receipts: [rows[4]]}).slowestFailureByFirstCheck,
    {archive: null, boot: null});
});

test("a net gain can hide consecutive joint failure losses against frozen v1", () => {
  const training = fixture("archive", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 2;
  const rows = [20, 2, 1, 5, 3, 2].map((bootMs, index) => {
    const row = fixture("archive", false, false).receipts[0];
    row.id = "audit-" + (index + 2);
    row.evidence.archive.elapsedMs = 5;
    row.evidence.boot.elapsedMs = bootMs;
    return row;
  });
  const sample = {schema: 1, receipts: rows};
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = () => run([training], [sample, sample], freezeFixedOrder([training])).v1TrainingComparator;
    assert.equal(report().savedByMeasuredOrderMs, 3);
    assert.deepEqual(report().worstJointLossStreak,
      {first: "audit-3", last: "audit-4", cases: 2, extraMs: 7});
    // A missing slot separates the larger losses. A tie breaks the streak too.
    for (let i = 2; i < rows.length; i++) rows[i].id = "audit-" + (i + 3);
    assert.deepEqual(report().worstJointLossStreak,
      {first: "audit-7", last: "audit-8", cases: 2, extraMs: 5});
    rows[4].evidence.archive.ok = true;
    assert.equal(report().worstJointLossStreak, undefined);
    rows[4].evidence.archive.ok = false;
    for (let i = 2; i < rows.length; i++) rows[i].id = "audit-" + (i + 2);
  }
});

test("equal loss streaks keep the earliest and a full holdout streak needs no omission", () => {
  const training = fixture("boot", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 1;
  const rows = [2, 3, 5, 6].map(slot => ({...fixture("archive", false, false).receipts[0], id: "audit-" + slot}));
  const compare = receipts => fixedOrderHoldout([training], [{schema: 1, receipts}]).v1TrainingComparator;
  const expected = {first: "audit-2", last: "audit-3", cases: 2, extraMs: 18};
  assert.deepEqual(compare(rows).worstJointLossStreak, expected);
  const allLosses = compare(rows.slice(0, 2));
  assert.deepEqual(allLosses.worstJointLossStreak, expected);
  assert.equal(allLosses.worstJointRunOmission, undefined);
});

test("one joint failure run can determine the frozen order even when no single receipt does", () => {
  const rows = [1, 2, 5].map(slot => ({...fixture("boot", false, slot === 5).receipts[0], id: "audit-" + slot}));
  for (const row of rows) row.evidence.archive.elapsedMs = 7;
  const training = {schema: 1, receipts: rows};
  const holdout = fixture("archive", false, true);
  holdout.receipts[0].id = "audit-6";
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = () => run([training, training], [holdout], freezeFixedOrder([training]));
    const result = report();
    assert.equal(result.selected, "bootFirst");
    assert.equal(result.worstTrainingOmission.selectedAfterOmission, "bootFirst");
    assert.deepEqual(result.worstTrainingJointRunOmission, {
      first: "audit-1", last: "audit-2", omittedCases: 2, remainingCases: 1,
      remainingSavedMs: -3, selectedAfterOmission: "archiveFirst", holdoutDelayMs: 12
    });
    assert.equal(result.selectedDelayMs, 15);
    rows[2].evidence.archive.ok = true;
    assert.equal(report().worstTrainingJointRunOmission.selectedAfterOmission, "archiveFirst");
    rows[2].evidence.archive.ok = false;
    rows[1].id = "audit-3";
    assert.equal(report().worstTrainingJointRunOmission, undefined);
    rows[1].id = "audit-2";
  }
});

test("joint failures spanning the freeze can reverse the apparent holdout gain", () => {
  const training = fixture("boot", false, false);
  training.receipts[0].evidence.archive.elapsedMs = 1;
  const first = structuredClone(training.receipts[0]);
  first.id = "audit-2";
  first.evidence.boot.elapsedMs = 20;
  const next = {...fixture("boot", true, false).receipts[0], id: "audit-3"};
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = (...receipts) => {
      const sample = {schema: 1, receipts};
      return run([training], [sample, sample], freezeFixedOrder([training]));
    };
    const result = report(first, next);
    assert.equal(result.selected, "archiveFirst");
    assert.equal(result.v1TrainingComparator.savedByMeasuredOrderMs, 7);
    assert.deepEqual(result.excludingJointRunAtFreeze, {
      omittedCases: 1, cases: 1, savedVsRecordedMs: -12, savedVsV1OrderMs: -12
    });
    const second = {...first, id: "audit-3"};
    assert.deepEqual(report(first, second).excludingJointRunAtFreeze, {
      omittedCases: 2, cases: 0, savedVsRecordedMs: null, savedVsV1OrderMs: null
    });
    assert.equal(report(first, {...second, id: "audit-4"}).excludingJointRunAtFreeze.omittedCases, 1);
    assert.equal(report(second).excludingJointRunAtFreeze, undefined);
    assert.equal(report({...next, id: "audit-2"}, second).excludingJointRunAtFreeze, undefined);
  }
});

test("fixed order freezes and rolling copies distinguish rounded source durations", () => {
  for (const check of ["archive", "boot"]) {
    function sample(slot, token) {
      const snapshot = fixture("archive", false, true);
      const row = snapshot.receipts[0];
      row.id = "audit-" + slot;
      row.evidence[check].elapsedMs = "TOKEN";
      return parseReplaySource(JSON.stringify(snapshot).replace('"TOKEN"', token));
    }
    const train = sample(1, "10.0000000000000001");
    const equivalent = sample(1, "100000000000000001e-16");
    const changed = sample(1, "10.0000000000000002");
    const later = sample(2, "10");
    assert.deepEqual(train, changed); // Both decode to the same binary64 value.
    const frozen = freezeFixedOrder([train]);
    assert.deepEqual(freezeFixedOrder([equivalent]), frozen);
    assert.notEqual(freezeFixedOrder([changed]).trainingInputsSha256, frozen.trainingInputsSha256);
    for (const evaluate of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
      assert.throws(() => evaluate([changed], [later], frozen), /expected freeze/);
    }
    const score = fixedOrderHoldout([train], [later], frozen);
    assert.deepEqual(rollingFixedOrderHoldout([train], [equivalent, later], frozen), score);
    assert.throws(() => rollingFixedOrderHoldout([train], [changed, later], frozen), /Conflicting copy/);
    const other = fixedOrderHoldout([train], [sample(2, "10.0000000000000001")], frozen);
    assert.notEqual(other.holdoutInputsSha256, score.holdoutInputsSha256);
    assert.equal(other.recordedDelayMs, score.recordedDelayMs);
    assert.equal(other.v1ModeledDelayMs, 24);
  }
});

function jointSample(slot, archive, boot) {
  const snapshot = fixture("archive", false, false);
  snapshot.receipts[0].id = "audit-" + slot;
  return parseReplaySource(JSON.stringify(snapshot)
    .replace(/"elapsedMs":(12|3)\b/g, (_, value) => '"elapsedMs":' + (value === "12" ? archive : boot)));
}

test("frozen orders use exact pooled holdout delays at the 25 percent boundary", () => {
  // Measured training selects archive, while v1 selects boot. All three
  // holdouts display 12 ms versus 16 ms, even when the saving falls short.
  const training = [jointSample(1, "1", "3")];
  const frozen = freezeFixedOrder(training);
  assert.equal(frozen.selected, "archiveFirst");
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    for (const [duration, expected] of [["3.99999999999999999", true], ["4", true], ["4.00000000000000001", false]]) {
      const later = [jointSample(2, duration, "8"), jointSample(3, "8", "8")];
      for (const sample of later) sample.receipts[0].evidence.order = ["boot", "archive"];
      const report = run(training, [...later, later[0]], frozen);
      assert.equal(report.holdoutCases, 2);
      assert.equal(report.selectedDelayMs, 12);
      assert.equal(report.recordedDelayMs, 16);
      assert.equal(report.v1ModeledDelayMs, 10);
      assert.equal(report.v1TrainingComparator.selected, "bootFirst");
      assert.deepEqual(report.fixedDurationSaves25PctVsRecorded, {selected: expected, v1TrainingOrder: false});
    }
    const reversed = run(training, [jointSample(2, "8", "6")], frozen);
    assert.deepEqual(reversed.fixedDurationSaves25PctVsRecorded, {selected: false, v1TrainingOrder: true});
    const zero = run(training, [jointSample(2, "0", "0")], frozen);
    assert.equal(zero.fixedDurationSaves25PctVsRecorded, null);
    const incomplete = jointSample(2, "8", "6");
    delete incomplete.receipts[0].evidence.boot.elapsedMs;
    assert.throws(() => run(training, [incomplete], frozen), /paired/);
  }
});

test("an exact measured tie freezes archive first even when binary addition favors boot", () => {
  const training = [jointSample(1, "0.1", "0.3"), jointSample(2, "0.2", "0")];
  const frozen = freezeFixedOrder(training);
  assert.equal(frozen.selected, "archiveFirst");
  const later = jointSample(3, "12", "3");
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = run(training, [later], frozen);
    assert.equal(report.selectedDelayMs, 12);
    assert.equal(report.v1TrainingComparator.selected, "bootFirst");
    assert.equal(report.v1ModeledDelayMs, 24);
  }
});

test("distinct recorded times that round alike still select the faster check", () => {
  const training = [jointSample(1, "10.0000000000000001", "10")];
  const frozen = freezeFixedOrder(training);
  assert.equal(frozen.selected, "bootFirst");
  const later = jointSample(2, "12", "3");
  const report = fixedOrderHoldout(training, [later], frozen);
  assert.equal(report.selectedDelayMs, 3);
  assert.deepEqual(report.trainingOrderEvidence, {archiveFaster: 0, bootFaster: 1, tied: 0});
});

test("single and joint omissions rank exact margins and refreeze on remaining evidence", () => {
  const training = [jointSample(1, "10.0000000000000001", "10"), jointSample(2, "1", "1"),
    jointSample(4, "10.0000000000000002", "10"), jointSample(5, "1", "1")];
  const later = jointSample(6, "12", "3");
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const result = run(training, [later], freezeFixedOrder(training));
    assert.equal(result.worstTrainingOmission.omittedReceipt, "audit-4");
    assert.equal(result.worstTrainingJointRunOmission.first, "audit-4");
    for (const omission of [result.worstTrainingOmission, result.worstTrainingJointRunOmission]) {
      assert.equal(omission.remainingSavedMs, 1e-16);
      assert.equal(omission.selectedAfterOmission, freezeFixedOrder(training.slice(0, 2)).selected);
    }
  }
});

test("holdout streaks and omissions preserve losses hidden by rounded check times", () => {
  const training = [jointSample(1, "1", "2")]; // Measured archive first, v1 boot first.
  const later = [
    jointSample(2, "10.0000000000000001", "10"),
    jointSample(3, "10.0000000000000002", "10"),
    jointSample(4, "10", "10"),
    jointSample(6, "10", "10.0000000000000004"),
    jointSample(7, "10", "10.0000000000000001")
  ];
  for (const snapshot of later) snapshot.receipts[0].evidence.order = ["boot", "archive"];
  for (const run of [fixedOrderHoldout, rollingFixedOrderHoldout]) {
    const report = run(training, later, freezeFixedOrder(training));
    const comparison = report.v1TrainingComparator;
    assert.deepEqual(comparison.measuredOrderCases, {faster: 2, slower: 2, tied: 1});
    assert.deepEqual(comparison.worstJointLossStreak,
      {first: "audit-2", last: "audit-3", cases: 2, extraMs: 3e-16});
    assert.equal(comparison.savedByMeasuredOrderMs, 2e-16);
    assert.equal(comparison.worstJointRunOmission.first, "audit-6");
    assert.equal(comparison.worstJointRunOmission.remainingSavedMs, -3e-16);
    assert.deepEqual(report.worstLeaveOneOut, {omittedReceipt: "audit-6", remainingSavedMs: -2e-16});
    assert.deepEqual(report.regressions,
      {cases: 2, totalExtraMs: 3e-16, worstExtraMs: 2e-16, worstReceipt: "audit-3"});
    assert.deepEqual(report.bothFailed.regressedReceiptIds, ["audit-2", "audit-3"]);
    assert.deepEqual(report.oppositeTimingPredictions, ["audit-6", "audit-7"]);
    assert.equal(report.bothFailed.netExtraMs, -2e-16);
    assert.equal(report.v1ModeledDelayMs, 25);
  }
});

test("pooled holdout savings cancel exactly across decimal measurements", () => {
  const training = [jointSample(1, "2", "1")];
  const later = [jointSample(2, "0.1", "0.3"), jointSample(3, "0.2", "0")];
  const report = fixedOrderHoldout(training, later);
  assert.equal(report.breakEvenDeltaMsPerReorderedCase, 0);
  assert.equal(report.bothFailed.netExtraMs, 0);
  assert.equal(report.v1TrainingComparator.savedByMeasuredOrderMs, 0);
  assert.equal(report.worstLeaveOneOut.remainingSavedMs, -0.2);
});

test("slowest failure uses decimal report times and keeps the earliest exact tie", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const initial = fixture(first, false, false).receipts[0];
    initial.evidence[first].elapsedMs = 0.3;
    initial.evidence[second].elapsedMs = 50; // After the first failure.
    const next = structuredClone(initial);
    next.id = "audit-2";
    next.evidence[first] = {ok: true, elapsedMs: 0.1};
    next.evidence[second].elapsedMs = 0.2;
    const source = JSON.stringify({schema: 1, receipts: [initial, next]});
    for (const [time, expected] of [
      ["0.19999999999999999", "audit-1"],
      ["0.2", "audit-1"],
      ["0.20000000000000001", "audit-2"]
    ]) {
      const sample = parseReplaySource(source.replace('"elapsedMs":0.2', '"elapsedMs":' + time));
      for (const report of [orderHeadroom(sample), orderHeadroomHistory([sample, sample])]) {
        assert.deepEqual(report.slowestFailureByFirstCheck[first], {receiptId: expected, delayMs: 0.3});
      }
    }
  }
});

test("joint failure reversals pool the measured penalty before rounding", () => {
  const rows = ["archive", "boot", "archive", "boot"].map((first, index) => {
    const row = fixture(first, false, false).receipts[0];
    row.id = "audit-" + (index + 1);
    row.evidence.archive.elapsedMs = 1;
    row.evidence.boot.elapsedMs = [1.1, 1.2, 0.5, 1][index];
    return row;
  });
  const snapshot = {schema: 1, receipts: rows};
  // A faster boot elsewhere must not offset the penalty on the two reversals.
  const json = JSON.stringify(snapshot);
  assert.deepEqual(orderHeadroom(parseReplaySource(json)).jointFailureV1Order,
    {cases: 4, reversed: 2, agreed: 1, tied: 1, excessDelayMs: 0.3});
  // Direct numeric inputs retain their original binary fractions.
  assert.equal(orderHeadroom(snapshot).jointFailureV1Order.excessDelayMs, (1.1 - 1) + (1.2 - 1));

  const source = json
    .replace('"elapsedMs":1.1', '"elapsedMs":1.00000000000000001')
    .replace('"elapsedMs":1.2', '"elapsedMs":1.00000000000000002');
  const parsed = parseReplaySource(source);
  for (const result of [orderHeadroom(parsed), orderHeadroomHistory([parsed, parsed])]) {
    assert.deepEqual(result.jointFailureV1Order,
      {cases: 4, reversed: 2, agreed: 1, tied: 1, excessDelayMs: 3e-17});
    assert.equal(result.v1ModeledDelayMs, 58);
  }
});
