import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {joinTimingFile, joinTimingHistory, replayTimingFile, replayTimingHistory} from "./replay-timing-file.mjs";
import {createTimingRequestIndex, parseReplaySource, replayHistory} from "./observed-cost.mjs";
import {freezeFixedOrder, fixedOrderHoldout, orderHeadroom} from "./order-headroom.mjs";

test("partial timing joins can exclude 25 percent savings even when the displayed bound rounds to 25 percent", () => {
  const receipts = [1, 2].map(slot => ({
    id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: slot === 2}}
  }));
  const bytes = JSON.stringify({schema: 1, receipts});
  const timingFile = rows => JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows});
  const file = timingFile([{id: "audit-1", archiveElapsedMs: "token", bootElapsedMs: 3}]);
  // Even a zero duration for the untimed pass cannot help boot first
  // unless the measured archive check took at least one millisecond.
  for (const token of ["0.99999999999999999", "1", "1.00000000000000001"]) {
    const timings = file.replace('"token"', token);
    for (const run of [() => replayTimingFile(bytes, timings), () => replayTimingHistory([[bytes, timings]])]) {
      assert.throws(run, e => {
        assert.equal(e.message, "Full paired check durations required");
        assert.equal(e.observedDelayMs, undefined);
        assert.equal(e.retainedFixedDurationGainUpperFraction, 0.25);
        assert.deepEqual(e.fixedDuration25PctExclusions, token.startsWith("0.")
          ? ["archiveFirst", "bootFirst", "anyOrder"] : ["archiveFirst"]);
        return true;
      });
    }
  }
  const complete = replayTimingFile(bytes, timingFile([
    {id: "audit-1", archiveElapsedMs: 1, bootElapsedMs: 3},
    {id: "audit-2", archiveElapsedMs: 0, bootElapsedMs: 0}
  ]));
  assert.equal(complete.observedDelayMs, 4);
  assert.equal(complete.v1ModeledDelayMs, 58);
});

test("complete timing joins preserve exact exclusions when displayed gains coincide", () => {
  const receipts = [1, 2].map(slot => ({
    id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: slot === 2}}
  }));
  const bytes = JSON.stringify({schema: 1, receipts});
  const file = JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows: [
      {id: "audit-1", archiveElapsedMs: "token", bootElapsedMs: 3},
      {id: "audit-2", archiveElapsedMs: 0, bootElapsedMs: 0}
    ]});
  for (const token of ["0.99999999999999999", "1", "1.00000000000000001"]) {
    const timings = file.replace('"token"', token);
    const {checkpoint, score} = joinTimingFile(bytes, timings);
    const history = replayTimingHistory([[bytes, timings]]);
    const headroom = orderHeadroom(checkpoint);
    assert.equal(headroom.maximumGainFraction, 0.25);
    assert.equal(headroom.bestFixedOrderGainFraction, 0.25);
    for (const report of [score, history, headroom]) {
      assert.equal(report.observedDelayMs, 4);
      assert.equal(report.v1ModeledDelayMs, 58);
      assert.deepEqual(report.fixedDuration25PctExclusions, token.startsWith("0.")
        ? ["archiveFirst", "bootFirst", "anyOrder"] : ["archiveFirst"]);
    }
  }
});

test("joining two missing checks rules out fixed orders before ruling out every order", () => {
  const receipts = [1, 2, 3].map(slot => ({
    id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: slot !== 1},
      boot: slot === 1 ? {ok: true, bootMs: 2} : {ok: false, elapsedMs: 3}}
  }));
  const bytes = JSON.stringify({schema: 1, receipts});
  const read = (...times) => {
    const rows = times.map((archiveElapsedMs, i) => ({id: "audit-" + (i + 2), archiveElapsedMs}));
    const file = JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows});
    let partial;
    assert.throws(() => replayTimingFile(bytes, file), e => {
      partial = e;
      return e.message === "Full paired check durations required" && e.observedDelayMs === undefined;
    });
    return partial;
  };
  // The two boot failures cost 6 ms. Always choosing boot first also
  // charges at least 1.5 ms on the archive failure. Cutoffs are 2 and 4.
  assert.deepEqual(read(1).fixedDuration25PctExclusions, ["archiveFirst"]);
  assert.deepEqual(read(1, 0.75).fixedDuration25PctExclusions, ["archiveFirst", "bootFirst", "anyOrder"]);
  assert.deepEqual(read(1, 1).fixedDuration25PctExclusions, ["archiveFirst", "bootFirst"]);
  assert.deepEqual(read(1, 3).fixedDuration25PctExclusions, ["archiveFirst"]);
});

test("join full durations to exact checkpoint bytes and distinct audit IDs", () => {
  const receipt = id => ({id, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true, bootMs: 1}}});
  const receipts = [receipt("audit-1"), receipt("audit-2")];
  receipts[0].evidence.archive.elapsedMs = 7;
  const bytes = JSON.stringify({schema: 1, receipts});
  const pair = (id, archiveElapsedMs) => ({id, archiveElapsedMs, bootElapsedMs: 13});
  const rows = [pair("audit-2", 3), pair("audit-1", 7)];
  const timings = {model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows};
  const run = (pairs, input = bytes) => replayTimingFile(input, JSON.stringify({...timings, rows: pairs}));
  // A malformed observation can sit at a different index from its checkpoint row.
  const invalid = JSON.stringify({...timings, rows: [rows[0], {...rows[1], bootElapsedMs: null}]});
  const expected = {checkpointSha256: timings.checkpointSha256,
    timingsSha256: createHash("sha256").update(invalid).digest("hex"), rowIndex: 1, diagnostic: "boot"};
  for (const evaluate of [() => replayTimingFile(bytes, invalid),
                          () => replayTimingHistory([[bytes, JSON.stringify(timings)], [bytes, invalid]])]) {
    assert.throws(evaluate, error => {
      assert.deepEqual(error.invalidDuration, expected);
      return true;
    });
  }
  for (const malformed of [null, [], 7, {}, {id: 1}, {id: "audit-1", bootMs: 1}]) {
    const input = JSON.stringify({...timings, rows: [rows[0], malformed]});
    const expectedRow = {checkpointSha256: timings.checkpointSha256,
      timingsSha256: createHash("sha256").update(input).digest("hex"), rowIndex: 1};
    for (const evaluate of [() => replayTimingFile(bytes, input),
                            () => replayTimingHistory([[bytes, JSON.stringify(timings)], [bytes, input]])]) {
      assert.throws(evaluate, error => {
        assert.deepEqual(error.invalidTimingRow, expectedRow);
        return true;
      });
    }
  }
  const duplicate = JSON.stringify({...timings, rows: [...rows, {...rows[0], bootElapsedMs: 14}]});
  for (const evaluate of [() => replayTimingFile(bytes, duplicate),
                          () => replayTimingHistory([[bytes, JSON.stringify(timings)], [bytes, duplicate]])]) {
    assert.throws(evaluate, error => {
      assert.deepEqual(error.duplicateTiming, {checkpointSha256: timings.checkpointSha256,
        timingsSha256: createHash("sha256").update(duplicate).digest("hex"), firstRowIndex: 0, rowIndex: 2});
      return true;
    });
  }
  // Both spellings decode to the same member name in one timing observation.
  const ambiguous = JSON.stringify(timings).replace('"archiveElapsedMs":3',
    '"archiveElapsedMs":999,"archive\\u0045lapsedMs":3');
  assert.throws(() => replayTimingFile(bytes, ambiguous), /Duplicate JSON member/);
  assert.throws(() => replayTimingHistory([[bytes, ambiguous]]), /Duplicate JSON member/);
  const score = run(rows);
  assert.equal(score.observedDelayMs, 10);
  assert.equal(score.v1ModeledDelayMs, 48);
  const later = JSON.stringify({schema: 1, receipts: [receipt("audit-2"), receipt("audit-3")]});
  const laterTimings = {...timings, checkpointSha256: createHash("sha256").update(later).digest("hex"),
    rows: [pair("audit-2", 3), pair("audit-3", 11)]};
  // audit-1 belongs to the earlier snapshot. Pooling must still diagnose every
  // unmatched row against the checkpoint to which this timing file is bound.
  const misplaced = JSON.stringify({...laterTimings,
    rows: [rows[1], ...laterTimings.rows, pair("audit-4", 6)]});
  for (const evaluate of [() => replayTimingFile(later, misplaced),
                          () => replayTimingHistory([[bytes, JSON.stringify(timings)], [later, misplaced]])]) {
    assert.throws(evaluate, error => {
      assert.deepEqual(error.unmatchedTimings, {checkpointSha256: laterTimings.checkpointSha256,
        timingsSha256: createHash("sha256").update(misplaced).digest("hex"), rowIndices: [0, 3]});
      return true;
    });
  }
  const pooled = () => replayTimingHistory([[bytes, JSON.stringify(timings)], [later, JSON.stringify(laterTimings)]]);
  const history = pooled();
  assert.equal(history.cases, 3);
  assert.equal(history.observedDelayMs, 21);
  assert.equal(history.v1ModeledDelayMs, 72);
  assert.deepEqual(history.sources.map(s => s.checkpointSha256), [timings.checkpointSha256, laterTimings.checkpointSha256]);
  laterTimings.rows[0].archiveElapsedMs++;
  assert.throws(pooled, /Conflicting/);
  assert.throws(() => run(rows, bytes + "\n"), /digest/);
  const file = JSON.stringify(timings);
  assert.deepEqual(replayTimingHistory([[bytes, file], [bytes, file]]), replayTimingHistory([[bytes, file]]));
  assert.throws(() => replayTimingHistory([[bytes, file], [bytes + "\n", file]]),
    error => error.bindingMismatch?.claimedCheckpointSha256 === timings.checkpointSha256);
  assert.throws(() => run([rows[0], rows[0]]), /pair/);
  assert.throws(() => run([rows[0]]), /pair/);
  const conflict = JSON.stringify({...timings, rows: [rows[0], pair("audit-1", 8)]});
  // The conflicting file row is second, while the embedded observation is first.
  for (const evaluate of [() => replayTimingFile(bytes, conflict),
                          () => replayTimingHistory([[bytes, conflict]])]) {
    assert.throws(evaluate, error => {
      assert.equal(error.timingConflict.rowIndex, 1);
      assert.deepEqual(error.timingConflict.recordedSource, {
        checkpointSha256: timings.checkpointSha256, receiptIndex: 0
      });
      assert.equal(error.timingConflict.recordedMs, 7);
      assert.equal(error.timingConflict.suppliedMs, 8);
      return true;
    });
  }
  assert.throws(() => run([rows[0], {id: "audit-1", archiveElapsedMs: 7, bootMs: 1}]), /duration/);
});

test("replay embedded and separately retained timing pairs in the same checkpoint", () => {
  const receipts = [1, 2].map(slot => ({id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true, bootMs: 1}}}));
  Object.assign(receipts[0].evidence.archive, {elapsedMs: 7});
  Object.assign(receipts[0].evidence.boot, {elapsedMs: 13});
  const row = {id: "audit-2", archiveElapsedMs: 3, bootElapsedMs: 11};
  function run(rows) {
    const bytes = JSON.stringify({schema: 1, receipts});
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows});
    return replayTimingFile(bytes, timings);
  }
  const score = run([row]);
  assert.equal(score.cases, 2);
  assert.equal(score.observedDelayMs, 10);
  assert.equal(score.v1ModeledDelayMs, 48);
  assert.throws(() => run([row, row]), /duplicate/i);
  assert.throws(() => run([row, {...row, id: "audit-3"}]), /unknown/i);
  delete receipts[0].evidence.boot.elapsedMs;
  assert.throws(() => run([row]), error => error.coverage?.missingBoot === 1);
});

test("combine complementary full durations across a receipt and its bound timing row", () => {
  const evidence = {order: ["archive", "boot"], archive: {ok: true, elapsedMs: 7}, boot: {ok: true, bootMs: 1}};
  const checkpoint = JSON.stringify({schema: 1, receipts: [
    {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0, evidence}
  ]});
  const checkpointSha256 = createHash("sha256").update(checkpoint).digest("hex");
  const run = fields => replayTimingFile(checkpoint, JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256, rows: [{id: "audit-1", ...fields}]}));
  const score = run({bootElapsedMs: 11});
  assert.equal(score.observedDelayMs, 18);
  assert.equal(score.v1ModeledDelayMs, 29);
  assert.throws(() => run({archiveElapsedMs: 7}), /duration/);
  assert.throws(() => run({bootElapsedMs: null}), /duration/);
  assert.throws(() => run({bootElapsedMs: 11, archiveElapsedMs: 8}), /conflicts/);
});

test("freeze and evaluate separately retained timings with traceable source bytes", () => {
  function source(id, archiveElapsedMs) {
    const checkpoint = JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0,
      evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: false}}}]});
    const sha = bytes => createHash("sha256").update(bytes).digest("hex");
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: sha(checkpoint),
      rows: [{id, archiveElapsedMs, bootElapsedMs: 3}]});
    const joined = joinTimingFile(checkpoint, timings);
    assert.deepEqual(joined.source, {checkpointSha256: sha(checkpoint), timingsSha256: sha(timings)});
    return joined.checkpoint;
  }
  const train = source("audit-1", 7);
  const freeze = freezeFixedOrder([train]);
  const holdout = source("audit-2", 11);
  const result = fixedOrderHoldout([train], [holdout], freeze);
  assert.equal(result.selected, "bootFirst");
  assert.equal(result.selectedDelayMs, 3);
  assert.equal(result.recordedDelayMs, 14);
  assert.equal(result.v1ModeledDelayMs, 29);
  assert.throws(() => fixedOrderHoldout([source("audit-1", 8)], [holdout], freeze), /freeze/);
  assert.throws(() => fixedOrderHoldout([train], [train], freeze), /follow/);
});

test("direct timing join rejects incomplete receipts before returning inputs", () => {
  const checkpoint = JSON.stringify({schema: 1, receipts: [{id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true, elapsedMs: 7}, boot: {ok: true, bootMs: 3}}}]});
  const timings = JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"), rows: []});
  assert.throws(() => joinTimingFile(checkpoint, timings), error =>
    error.coverage?.missingBoot === 1 && error.v1ModeledDelayMs === 29 &&
    error.measuredDiagnosticCosts.boot.cases === 0 && error.measuredDiagnosticCosts.boot.observedMs === null &&
    error.measuredDiagnosticCosts.boot.v1ModeledMs === null);
});

test("partial recorded timing rows preserve coverage and the v1 comparator", () => {
  const receipts = [1, 2].map(slot => ({id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true, bootMs: 1}}}));
  const bytes = JSON.stringify({schema: 1, receipts});
  const timings = {model: "full-check-elapsed-ms-v1", checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
    rows: [{id: "audit-1", archiveElapsedMs: 7}, {id: "audit-2", bootElapsedMs: 11}]};
  assert.throws(() => replayTimingFile(bytes, JSON.stringify(timings)), error => {
    assert.deepEqual(error.coverage, {total: 2, complete: 0, missingArchive: 1, missingBoot: 1});
    assert.deepEqual(error.missingTimingIds, {archive: ["audit-2"], boot: ["audit-1"]});
    assert.deepEqual(error.measuredDiagnosticCosts, {
      archive: {cases: 1, observedMs: 7, v1ModeledMs: 24},
      boot: {cases: 1, observedMs: 11, v1ModeledMs: 5}
    });
    assert.deepEqual(error.pairedArchiveMinusBoot, {cases: 0, observedMs: null, v1ModeledMs: null});
    assert.equal(error.v1ModeledDelayMs, 58);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("compare archive minus boot on the same receipts despite selective missing timings", () => {
  const receipts = [1, 2, 3].map(slot => ({id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}}));
  const bytes = JSON.stringify({schema: 1, receipts});
  const timings = {model: "full-check-elapsed-ms-v1", checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
    rows: [{id: "audit-1", archiveElapsedMs: 7, bootElapsedMs: 11},
      {id: "audit-2", archiveElapsedMs: 100}, {id: "audit-3", bootElapsedMs: 1}]};
  const pair = [bytes, JSON.stringify(timings)];
  for (const score of [() => replayTimingFile(...pair), () => replayTimingHistory([pair, pair])]) {
    assert.throws(score, error => {
      assert.equal(error.measuredDiagnosticCosts.archive.observedMs, 107);
      assert.equal(error.measuredDiagnosticCosts.boot.observedMs, 12);
      assert.deepEqual(error.pairedArchiveMinusBoot, {cases: 1, observedMs: -4, v1ModeledMs: 19});
      assert.equal(error.pairedGapMeanAbsoluteErrorMs, 23);
      assert.equal(error.coverage.complete, 1);
      return true;
    });
  }
});

test("combine independent timing files bound to identical checkpoint bytes once", () => {
  const id = "audit-1";
  const checkpoint = JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["boot", "archive"], archive: {ok: true}, boot: {ok: false}}}]});
  const pair = fields => [checkpoint, JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"), rows: [{id, ...fields}]})];
  const archive = pair({archiveElapsedMs: 17}), boot = pair({bootElapsedMs: 9});
  for (const pairs of [[archive, boot], [boot, archive]]) {
    const result = replayTimingHistory(pairs);
    assert.equal(result.cases, 1);
    assert.equal(result.observedDelayMs, 9);
    assert.equal(result.v1ModeledDelayMs, 5);
    assert.equal(new Set(result.sources.map(s => s.timingsSha256)).size, 2);
  }
  assert.deepEqual(replayTimingHistory([archive, archive, boot, archive, boot]),
    replayTimingHistory([archive, boot]));
  assert.throws(() => replayTimingHistory([archive, [checkpoint + "\n", archive[1]]]), /digest mismatch/);
  const conflicting = pair({bootElapsedMs: 10});
  assert.throws(() => replayTimingHistory([archive, boot, [checkpoint, boot[1] + "\n"], conflicting]), error => {
    assert.match(error.message, /conflicts/);
    assert.deepEqual(error.timingConflict, {
      diagnostic: "boot", recordedMs: 9, suppliedMs: 10,
      recordedSource: {
        checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"),
        timingsSha256: createHash("sha256").update(boot[1]).digest("hex"), rowIndex: 0
      },
      checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"),
      timingsSha256: createHash("sha256").update(conflicting[1]).digest("hex"),
      rowIndex: 0
    });
    return true;
  });
  assert.throws(() => replayTimingHistory([archive, archive]), e => e.coverage?.missingBoot === 1 && e.sources.length === 1);
});

test("freeze and replay a later holdout from separate archive and boot timing files", () => {
  function pairs(id) {
    const bytes = JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0,
      evidence: {order: ["boot", "archive"], archive: {ok: false}, boot: {ok: true}}}]});
    const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
    return [{archiveElapsedMs: 12}, {bootElapsedMs: 3}].map(fields => [bytes,
      JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows: [{id, ...fields}]})]);
  }
  const training = joinTimingHistory(pairs("audit-1"));
  const frozen = freezeFixedOrder(training.checkpoints);
  const later = pairs("audit-2");
  assert.throws(() => joinTimingHistory(later.slice(0, 1)), e => e.coverage?.missingBoot === 1);
  const holdout = joinTimingHistory(later);
  const result = fixedOrderHoldout(training.checkpoints, holdout.checkpoints, frozen);
  assert.equal(result.selected, "archiveFirst");
  assert.equal(result.holdoutCases, 1);
  assert.equal(result.selectedDelayMs, 12);
  assert.equal(result.recordedDelayMs, 15);
  assert.equal(result.v1ModeledDelayMs, 29);
  assert.deepEqual(replayTimingHistory(later), {...holdout.score, sources: holdout.sources});
  assert.throws(() => fixedOrderHoldout(training.checkpoints, training.checkpoints, frozen), /follow/);
});

test("join split timings for a repeated receipt across rolling snapshots", () => {
  const receipt = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["boot", "archive"], archive: {ok: false}, boot: {ok: true}}};
  const next = {...receipt, id: "audit-2"};
  const pair = (receipts, rows) => {
    const bytes = JSON.stringify({schema: 1, receipts});
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows})];
  };
  const archive = pair([receipt], [{id: receipt.id, archiveElapsedMs: 7}]);
  const rows = [{id: receipt.id, bootElapsedMs: 3}, {id: next.id, archiveElapsedMs: 11, bootElapsedMs: 5}];
  const later = pair([receipt, next], rows);
  for (const inputs of [[archive, later], [later, archive]]) {
    const score = replayTimingHistory(inputs);
    assert.equal(score.cases, 2);
    assert.equal(score.observedDelayMs, 26);
    assert.equal(score.v1ModeledDelayMs, 58);
  }
  const changed = {...receipt, evidence: {...receipt.evidence, boot: {ok: false}}};
  assert.throws(() => replayTimingHistory([archive, pair([changed, next], rows)]), /Conflicting/);
});

test("a timing join cannot erase a conflict between original snapshots", () => {
  function source(embedded) {
    const archive = embedded ? {ok: true, elapsedMs: 7} : {ok: true};
    const checkpoint = JSON.stringify({schema: 1, receipts: [{
      id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
      evidence: {order: ["archive", "boot"], archive, boot: {ok: true, elapsedMs: 3}}
    }]});
    return [checkpoint, JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"),
      rows: embedded ? [] : [{id: "audit-1", archiveElapsedMs: 7}]})];
  }
  const pairs = [source(false), source(true)];
  for (const pair of pairs) assert.equal(replayTimingFile(...pair).observedDelayMs, 10);
  // A sidecar copied from another checkpoint cannot establish a replay conflict.
  const mismatchedPair = [pairs[1][0], pairs[0][1]];
  assert.throws(() => replayTimingHistory([pairs[0], mismatchedPair]), error => {
    assert.match(error.message, /checkpoint digest mismatch/);
    assert.equal(error.receiptConflict, undefined);
    return true;
  });
  for (const inputs of [pairs, pairs.toReversed()]) {
    const expected = inputs.map(([bytes]) => ({
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), receiptIndex: 0
    }));
    assert.throws(() => replayTimingHistory(inputs), error => {
      assert.match(error.message, /Conflicting/);
      assert.deepEqual(error.receiptConflict, {first: expected[0], conflicting: expected[1]});
      return true;
    });
  }
});

test("rolling timing replay stops reading at the first excess unique receipt", () => {
  function* pairs() {
    for (let start = 0; start < 361; start += 60) {
      const receipts = Array.from({length: Math.min(60, 361 - start)}, (_, offset) => ({
        id: "audit-" + (start + offset), mode: "audit", actualMoneyMovedCents: 0,
        evidence: {order: ["archive", "boot"], archive: {ok: true, elapsedMs: 7},
          boot: {ok: true, elapsedMs: 3}}
      }));
      const bytes = JSON.stringify({schema: 1, receipts});
      yield [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1",
        checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows: []})];
    }
    throw Error("Read beyond the trial limit");
  }
  assert.throws(() => replayTimingHistory(pairs()), /at most 360 unique receipts/);
});

test("incomplete replay identifies the exact input bytes in direct and pooled calls", () => {
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const checkpoint = JSON.stringify({schema: 1, receipts: [{id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}}]});
  const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: sha(checkpoint), rows: []});
  const pair = [checkpoint, timings];
  const later = [checkpoint, timings + "\n"];
  for (const [run, pairs] of [[() => replayTimingFile(...pair), [pair]], [() => replayTimingHistory([pair, later]), [pair, later]]]) {
    assert.throws(run, error => {
      assert.equal(error.coverage.complete, 0);
      assert.equal(error.timedObservedDelayMs, null);
      assert.equal(error.observedDelayMs, undefined);
      assert.deepEqual(error.sources, pairs.map(([c, t]) => ({checkpointSha256: sha(c), timingsSha256: sha(t)})));
      return true;
    });
  }
});

test("a contradictory boot duration stops pooled replay before the next input", () => {
  const checkpoint = JSON.stringify({schema: 1, receipts: [{
    id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true, bootMs: 1200}}
  }]});
  const timings = JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"),
    rows: [{id: "audit-1", bootElapsedMs: 100}]});
  function* pairs() {
    yield [checkpoint, timings];
    throw Error("Read another input after an impossible full boot duration");
  }
  for (const run of [() => replayTimingFile(checkpoint, timings), () => replayTimingHistory(pairs())]) {
    assert.throws(run, error => {
      assert.deepEqual(error.bootTimingMismatch, {
        checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"),
        timingsSha256: createHash("sha256").update(timings).digest("hex"),
        receiptIndex: 0, rowIndex: 0, bootMs: 1200, suppliedMs: 100
      });
      return true;
    });
  }
});

test("the command reports a conflicting timing row as JSON without producing a score", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-conflict-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const checkpoint = JSON.stringify({schema: 1, receipts: [{id: "audit-1", mode: "audit",
    actualMoneyMovedCents: 0, evidence: {order: ["archive", "boot"], archive: {ok: true, elapsedMs: 7},
      boot: {ok: true}}}]});
  const checkpointSha256 = createHash("sha256").update(checkpoint).digest("hex");
  const timing = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256,
    rows: [{id: "audit-1", archiveElapsedMs: 8}]});
  const prior = join(dir, "checkpoint.json");
  const input = join(dir, "timing.json");
  writeFileSync(prior, checkpoint);
  writeFileSync(input, timing);
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, prior, input], {encoding: "utf8"});
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {error: "conflicting-timing", diagnostic: "archive",
    recordedMs: 7, suppliedMs: 8, rowIndex: 0, checkpointSha256,
    recordedSource: {checkpointSha256, receiptIndex: 0},
    timingsSha256: createHash("sha256").update(timing).digest("hex")});
});

test("both replay commands identify an impossible elapsed interval without scoring it", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-interval-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const receipt = {id: "audit-2", mode: "audit", verifiedAt: new Date(2 * 21600000 + 9).toISOString(),
    actualMoneyMovedCents: 0, evidence: {order: ["boot", "archive"],
      archive: {ok: true}, boot: {ok: true, bootMs: 7}}};
  const checkpoint = join(dir, "checkpoint.json");
  const timing = join(dir, "timing.json");
  for (const joined of [false, true]) {
    if (joined) delete receipt.evidence.archive.elapsedMs;
    else receipt.evidence.archive.elapsedMs = 4;
    const bytes = JSON.stringify({schema: 1, receipts: [receipt]});
    writeFileSync(checkpoint, bytes);
    const inputSha256 = createHash("sha256").update(bytes).digest("hex");
    const sidecar = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: inputSha256,
      rows: [{id: receipt.id, archiveElapsedMs: 4}]});
    writeFileSync(timing, sidecar);
    const cli = joined ? "./replay-timing-file.mjs" : "./observed-cost.mjs";
    const args = [fileURLToPath(new URL(cli, import.meta.url)), checkpoint];
    if (joined) args.push(timing);
    const result = spawnSync(process.execPath, args, {encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const diagnostic = JSON.parse(result.stderr);
    assert.deepEqual(diagnostic, {error: "invalid-timing-interval", receiptId: "audit-2",
      archiveLowerMs: 4, bootLowerMs: 6.5, availableUpperMs: 10,
      ...(joined ? {sources: [{checkpointSha256: inputSha256,
        timingsSha256: createHash("sha256").update(sidecar).digest("hex")}]} : {inputSha256})});
  }
});

test("pooled interval rejection retains both timing sources that establish the contradiction", () => {
  const bytes = JSON.stringify({schema: 1, receipts: [{id: "audit-2", mode: "audit",
    verifiedAt: new Date(2 * 21600000 + 9).toISOString(), actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}}]});
  const sha = value => createHash("sha256").update(value).digest("hex");
  const checkpointSha256 = sha(bytes);
  const files = [{archiveElapsedMs: 4}, {bootElapsedMs: 7}].map(duration =>
    JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256,
      rows: [{id: "audit-2", ...duration}]}));
  assert.throws(() => replayTimingHistory(files.map(file => [bytes, file])), error => {
    assert.deepEqual(error.timingInterval, {receiptId: "audit-2", archiveLowerMs: 4,
      bootLowerMs: 7, availableUpperMs: 10});
    assert.deepEqual(error.sources, files.map(file => ({checkpointSha256, timingsSha256: sha(file)})));
    return true;
  });
});

test("replay rejects malformed UTF-8 even when the timing file binds the exact checkpoint", () => {
  const checkpoint = {schema: 1, note: "é", receipts: [{id: "audit-1", mode: "audit",
    actualMoneyMovedCents: 0, evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true}}}]};
  function bytes(record, corrupt) {
    const encoded = Buffer.from(JSON.stringify(record));
    if (corrupt) encoded[encoded.indexOf(Buffer.from("é"))] = 0xff;
    return encoded;
  }
  for (const corrupt of ["neither", "checkpoint", "timings"]) {
    const input = bytes(checkpoint, corrupt === "checkpoint");
    const timing = bytes({note: "é", model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(input).digest("hex"),
      rows: [{id: "audit-1", archiveElapsedMs: 3, bootElapsedMs: 8}]}, corrupt === "timings");
    for (const evaluate of [() => replayTimingFile(input, timing), () => replayTimingHistory([[input, timing]])]) {
      if (corrupt === "neither") assert.equal(evaluate().observedDelayMs, 3);
      else assert.throws(evaluate, error => error.code === "ERR_ENCODING_INVALID_ENCODED_DATA");
    }
  }
});

test("window command counts complementary timing files without scoring untimed audits", t => {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-window-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const row = id => ({id, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true}}});
  const bytes = JSON.stringify({schema: 1, receipts: [row("audit-1"), row("audit-2")]});
  const checkpoint = join(dir, "checkpoint.json");
  writeFileSync(checkpoint, bytes);
  const hash = value => createHash("sha256").update(value).digest("hex");
  const sources = [];
  const paths = [];
  for (const duration of [{archiveElapsedMs: 5}, {bootElapsedMs: 7}]) {
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: hash(bytes),
      rows: [{id: "audit-2", ...duration}]});
    const path = join(dir, hash(timings));
    sources.push({checkpointSha256: hash(bytes), timingsSha256: hash(timings)});
    writeFileSync(path, timings);
    paths.push(checkpoint, path);
  }
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, ...paths], {encoding: "utf8"});
  const result = run("--window", "1", "3");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.sources, sources);
  assert.deepEqual(report.failingCases, {recorded: 2, timed: 1});
  assert.deepEqual(report.missingSlots, [3]);
  assert.equal(report.observedDelayMs, undefined);
  assert.equal(JSON.parse(run().stderr).error, "incomplete-timings");
  const request = {id: "audit-1", checkpointSha256: hash(bytes), receiptIndex: 0,
    order: ["archive", "boot"], archiveOk: false, bootOk: true, fields: ["archiveElapsedMs", "bootElapsedMs"]};
  for (const args of [[], ["--headroom"], ["--score-window", "1", "1"]]) {
    const failed = run(...args);
    assert.equal(failed.status, 1);
    assert.deepEqual(JSON.parse(failed.stderr).missingTimingRequests, [request]);
  }
  const scored = run("--score-window", "2", "2");
  assert.equal(scored.status, 0, scored.stderr);
  assert.deepEqual(JSON.parse(scored.stdout), {
    firstSlot: 2, lastSlot: 2, model: "observed-cost-replay-v1",
    immediateFollowupCoverage: [{previousFailure: "archive", exclusiveFailures: 1, comparable: 0,
      gapIds: [], planChangeIds: [], windowEndIds: ["audit-2"]}],
    fixedDuration25PctExclusions: ["archiveFirst", "bootFirst", "anyOrder"],
    fixedDurationSwapPenalty: {lowerMs: 7, extraMs: 7, v1ExtraMs: 5},
    reportingDelayP95: {rank: 1, observedMs: 5, v1ModeledMs: 24},
    v1ReportingDelayAbsoluteErrorP95Ms: 19,
    failureReportingDelayP95: {cases: 1, rank: 1, lowerMs: 5, upperMs: 5, observedMs: 5, v1ModeledMs: 24},
    elapsedAfterFirstFailure: {cases: 1, measuredCases: 1, lowerMs: 7, upperMs: 7, observedMs: 7, v1ModeledMs: 5},
    totalDiagnosticElapsed: {lowerMs: 12, upperMs: 12, observedMs: 12, v1ModeledMs: 29},
    v1FailureDelayAbsoluteErrorP95: {cases: 1, rank: 1, lowerMs: 19, observedMs: 19},
    fixedDurationBootFirstMinusArchiveFirstMs: {lower: 7, upper: 7},
    fixedDurationOrderLeaveOneOut: null,
    measuredDiagnosticCosts: {
      archive: {cases: 1, observedMs: 5, v1ModeledMs: 24},
      boot: {cases: 1, observedMs: 7, v1ModeledMs: 5}
    },
    pairedArchiveMinusBoot: {cases: 1, observedMs: -2, v1ModeledMs: 19},
    pairedGapMeanAbsoluteErrorMs: 21,
    pairedDurationByFirstCheck: {
      archive: {archiveFaster: 1, bootFaster: 0, tied: 0},
      boot: {archiveFaster: 0, bootFaster: 0, tied: 0}
    },
    cases: 1, observedDelayMs: 5, v1ModeledDelayMs: 24, sources
  });
  const incomplete = run("--score-window", "1", "2");
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.stdout, "");
  assert.deepEqual(JSON.parse(incomplete.stderr).sources, sources);
  assert.deepEqual(JSON.parse(incomplete.stderr).elapsedAfterFirstFailure,
    {cases: 2, measuredCases: 1, lowerMs: 7, upperMs: 86400007, observedMs: null, v1ModeledMs: 10});
  assert.deepEqual(JSON.parse(incomplete.stderr).totalDiagnosticElapsed,
    {lowerMs: 12, upperMs: 172800012, observedMs: null, v1ModeledMs: 58});
  assert.deepEqual(JSON.parse(incomplete.stderr).failureReportingDelayP95,
    {cases: 2, rank: 2, lowerMs: 5, upperMs: 86400000, observedMs: null, v1ModeledMs: 24});
  assert.deepEqual(JSON.parse(incomplete.stderr).v1FailureDelayAbsoluteErrorP95,
    {cases: 2, rank: 2, lowerMs: 19, observedMs: null});
  const absent = run("--score-window", "1", "3");
  assert.equal(absent.status, 1);
  assert.equal(absent.stdout, "");
  assert.deepEqual(JSON.parse(absent.stderr), {
    error: "missing-audit-slots", firstSlot: 1, lastSlot: 3, missingSlots: [3], slotsWithoutCommittedReceipt: [], missingCommittedSlots: [],
    missingCommittedCountBounds: {lower: 0, upper: 1},
    timingPairs: {both: 1, archiveOnly: 0, bootOnly: 0, neither: 1},
    failingCases: {recorded: 2, timed: 1},
    missingTimingSlots: {archive: [1], boot: [1]}, sources
  });
});

test("both replay commands reject invalid windows before reading evidence files", t => {
  const dir = mkdtempSync(join(tmpdir(), "invalid-window-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const [script, files] of [
    ["observed-cost.mjs", ["checkpoint.json"]],
    ["replay-timing-file.mjs", ["checkpoint.json", "timings.json"]]
  ]) {
    const cli = fileURLToPath(new URL(script, import.meta.url));
    for (const [first, last] of [["3", "1"], ["0", "360"], ["9007199254740992", "9007199254740992"]]) {
      const result = spawnSync(process.execPath, [cli, "--window", first, last, ...files], {cwd: dir, encoding: "utf8"});
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Error: Expected a window of 1 to 360 audit slots/);
      assert.doesNotMatch(result.stderr, /ENOENT/);
    }
  }
});

test("a mispaired timing file identifies both inputs without echoing untrusted text", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-binding-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const prior = join(dir, "checkpoint.json"), input = join(dir, "timings.json");
  const checkpoint = JSON.stringify({schema: 1, receipts: []});
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  writeFileSync(prior, checkpoint);
  for (const claim of [sha(checkpoint + "\n"), "untrusted digest value"]) {
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: claim, rows: []});
    writeFileSync(input, timings);
    const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [cli, prior, input], {encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      error: "checkpoint-digest-mismatch", checkpointSha256: sha(checkpoint),
      timingsSha256: sha(timings), claimedCheckpointSha256: claim.length === 64 ? claim : null
    });
  }
});

test("paired elapsed times cannot substitute for a missing diagnostic outcome", () => {
  for (const boot of [undefined, null, {}, {ok: "false"}]) {
    const bytes = JSON.stringify({schema: 1, receipts: [{id: "audit-1", mode: "audit",
      actualMoneyMovedCents: 0, evidence: {order: ["archive", "boot"], archive: {ok: true}, boot}}]});
    const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256,
      rows: [{id: "audit-1", archiveElapsedMs: 2, bootElapsedMs: 3}]});
    const timingsSha256 = createHash("sha256").update(timings).digest("hex");
    for (const run of [() => replayTimingFile(bytes, timings), () => replayTimingHistory([[bytes, timings]])]) {
      assert.throws(run, error => {
        assert.deepEqual(error.missingOutcome, {checkpointSha256, timingsSha256, rowIndex: 0, diagnostic: "boot"});
        return true;
      });
    }
  }
});

test("string inputs must represent exact UTF-8 bytes before binding timings", () => {
  const checkpoint = JSON.stringify({schema: 1, label: "�", receipts: [{id: "audit-1",
    mode: "audit", actualMoneyMovedCents: 0, evidence: {order: ["boot", "archive"],
      archive: {ok: true}, boot: {ok: false}}}]});
  const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", label: "�",
    checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"),
    rows: [{id: "audit-1", archiveElapsedMs: 9, bootElapsedMs: 2}]});
  assert.equal(replayTimingFile(checkpoint, timings).observedDelayMs, 2);
  for (const [source, timing] of [[checkpoint.replace("�", "\ud800"), timings],
                                 [checkpoint, timings.replace("�", "\udfff")]]) {
    assert.deepEqual(Buffer.from(source), Buffer.from(checkpoint));
    assert.deepEqual(Buffer.from(timing), Buffer.from(timings));
    assert.throws(() => replayTimingFile(source, timing), /unpaired surrogate/i);
    assert.throws(() => replayTimingHistory([[source, timing]]), /unpaired surrogate/i);
  }
});

test("a nonzero full duration cannot underflow to a measured zero", () => {
  const bytes = JSON.stringify({schema: 1, receipts: [{id: "audit-1", mode: "audit",
    actualMoneyMovedCents: 0, evidence: {order: ["archive", "boot"],
      archive: {ok: false}, boot: {ok: true}}}]});
  const timings = JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
    rows: [{id: "audit-1", archiveElapsedMs: 123, bootElapsedMs: 10}]});
  for (const token of ["1e-400", "-1e-400"]) {
    const input = timings.replace('"archiveElapsedMs":123', '"archiveElapsedMs":' + token);
    assert.throws(() => replayTimingFile(bytes, input), /duration underflow/i);
    assert.throws(() => replayTimingHistory([[bytes, input]]), /duration underflow/i);
  }
  const zero = timings.replace('"archiveElapsedMs":123', '"archiveElapsedMs":0.000e-400');
  assert.equal(replayTimingFile(bytes, zero).observedDelayMs, 0);
});

test("headroom command joins complementary timing evidence and counts each case once", t => {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-headroom-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const id = "audit-1";
  const checkpoint = join(dir, "checkpoint.json");
  const bytes = JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: false}}}]});
  writeFileSync(checkpoint, bytes);
  const sources = [];
  const paths = [12, 3].map((ms, index) => {
    const key = index === 0 ? "archiveElapsedMs" : "bootElapsedMs";
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: hash(bytes),
      rows: [{id, [key]: ms}]});
    const path = join(dir, hash(timings));
    writeFileSync(path, timings);
    sources.push({checkpointSha256: hash(bytes), timingsSha256: hash(timings)});
    return path;
  });
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const run = (...files) => spawnSync(process.execPath, [cli, "--headroom",
    ...files.flatMap(file => [checkpoint, file])], {encoding: "utf8"});
  const result = run(paths[0], paths[1], paths[0]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.sources, sources);
  assert.equal(report.cases, 1);
  assert.equal(report.totalDiagnosticElapsedMs, 15);
  assert.equal(report.observedDelayMs, 12);
  assert.equal(report.v1ModeledDelayMs, 24);
  assert.equal(report.maximumGainFraction, 0.75);
  const incomplete = run(paths[0]);
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.stdout, "");
  assert.deepEqual(JSON.parse(incomplete.stderr).sources, sources.slice(0, 1));
});

test("timing joins validate the original guest startup token before pooling", () => {
  const receipt = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["boot", "archive"], boot: {ok: true, bootMs: 1529}, archive: {ok: false}}};
  for (const [token, valid] of [["1529.00000000000001", false], ["152899999999999999e-14", false],
                                ["1529", true], ["152900e-2", true]]) {
    const bytes = JSON.stringify({schema: 1, receipts: [receipt]}).replace('"bootMs":1529', '"bootMs":' + token);
    const timing = JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
      rows: [{id: receipt.id, archiveElapsedMs: 10, bootElapsedMs: 1600}]});
    for (const run of [() => replayTimingFile(bytes, timing), () => replayTimingHistory([[bytes, timing]])]) {
      if (valid) assert.equal(run().observedDelayMs, 1610);
      else assert.throws(run, /fractional guest startup/i);
    }
  }
});

test("malformed JSON, duplicate members and invalid UTF-8 identify the source without printing its bytes", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-json-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const prior = join(dir, "checkpoint.json"), sidecar = join(dir, "timings.json");
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const failures = [
    {category: "invalid-json", bytes: Buffer.from("untrusted source fragment\n")},
    {category: "duplicate-json-member", bytes: Buffer.from('{"elapsedMs":3,"elapsedMs":9}')},
    {category: "invalid-utf8", bytes: Buffer.from([0x22, 0xff, 0x22])}
  ];
  for (const {category, bytes} of failures) {
    for (const input of ["checkpoint", "timings"]) {
      const checkpoint = input === "checkpoint" ? bytes : "{}";
      const timings = input === "timings" ? bytes : JSON.stringify({
        model: "full-check-elapsed-ms-v1", checkpointSha256: sha(checkpoint), rows: []});
      writeFileSync(prior, checkpoint);
      writeFileSync(sidecar, timings);
      for (const args of [[prior, sidecar], [prior, sidecar, prior, sidecar]]) {
        const result = spawnSync(process.execPath, [cli, ...args], {encoding: "utf8"});
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.deepEqual(JSON.parse(result.stderr), {error: category, input,
          checkpointSha256: sha(checkpoint), timingsSha256: sha(timings)});
      }
    }
  }
});

test("full diagnostic duration limit applies to the original decimal measurement", () => {
  const receipt = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}};
  const checkpoint = JSON.stringify({schema: 1, receipts: [receipt]});
  const checkpointSha256 = createHash("sha256").update(checkpoint).digest("hex");
  function replayDecimal(literal) {
    const source = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256,
      rows: [{id: receipt.id, archiveElapsedMs: "decimal", bootElapsedMs: 1}]});
    return replayTimingFile(checkpoint, source.replace('"decimal"', literal));
  }
  for (const literal of ["86400000.000000001", "0.86400000000000001e8"])
    assert.throws(() => replayDecimal(literal), /Invalid full check duration/);
  for (const literal of ["86399999.999999999", "0.8640000000e8"])
    assert.equal(replayDecimal(literal).cases, 1);
});

test("only exact checkpoint schema one permits timing replay", () => {
  const receipt = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true}}};
  function inputs(schema) {
    const bytes = '{"schema":' + schema + ',"metadata":{"schema":1.00000000000000001},"receipts":' +
      JSON.stringify([receipt]) + '}';
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
      rows: [{id: receipt.id, archiveElapsedMs: 7, bootElapsedMs: 13}]});
    return [bytes, timings];
  }
  for (const run of [pair => replayTimingFile(...pair), pair => replayTimingHistory([pair])]) {
    for (const schema of ["1", "1.00", "10e-1", "0.01e2"]) {
      const score = run(inputs(schema));
      assert.equal(score.observedDelayMs, 7);
      assert.equal(score.v1ModeledDelayMs, 24);
    }
    for (const schema of ["1.00000000000000001", "0.99999999999999999"])
      assert.throws(() => run(inputs(schema)), /checkpoint schema/i);
  }
});

test("receipt and review format versions use the exact source number", () => {
  for (const section of ["receipt", "review"]) {
    function input(token) {
      const version = '{"version":' + token + '}';
      const row = section === "receipt" ? version : '{"evidence":{"review":' + version + '}}';
      return '{"schema":1,"receipts":[' + row + '],"metadata":{"version":1.00000000000000001}}';
    }
    assert.deepEqual(parseReplaySource(input("10e-1")), JSON.parse(input("1")));
    for (const token of ["0.99999999999999999", "1.00000000000000001"])
      assert.throws(() => parseReplaySource(input(token)), /Unsupported .* version/);
  }
});

test("malformed checkpoint rows identify the original source before joining timings", () => {
  const first = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["boot", "archive"], boot: {ok: true, elapsedMs: 5}, archive: {ok: true, elapsedMs: 24}}};
  const pair = rows => {
    const bytes = JSON.stringify({schema: 1, receipts: rows});
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows: []})];
  };
  const valid = pair([first]);
  for (const bad of [null, [], 3, {}, {id: null}]) {
    const input = pair([first, bad]);
    const expected = {checkpointSha256: createHash("sha256").update(input[0]).digest("hex"),
      timingsSha256: createHash("sha256").update(input[1]).digest("hex"), receiptIndex: 1};
    for (const run of [() => replayTimingFile(...input), () => replayTimingHistory([valid, input])])
      assert.throws(run, error => {
        assert.deepEqual(error.invalidReceiptRow, expected);
        return true;
      });
  }
});

test("a correctly bound guest startup measurement identifies the unsupported timing model", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-model-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const bytes = JSON.stringify({schema: 1, receipts: [{id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}}]});
  const timings = JSON.stringify({model: "guest-startup-ms", checkpointSha256: sha(bytes),
    rows: [{id: "audit-1", archiveElapsedMs: 12, bootElapsedMs: 5}]});
  writeFileSync(join(dir, "checkpoint.json"), bytes);
  writeFileSync(join(dir, "timings.json"), timings);
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  for (const flags of [[], ["--headroom"]]) {
    const result = spawnSync(process.execPath, [cli, ...flags, "checkpoint.json", "timings.json"],
      {cwd: dir, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {error: "unsupported-timing-model",
      expectedModel: "full-check-elapsed-ms-v1", checkpointSha256: sha(bytes), timingsSha256: sha(timings)});
  }
});

test("unusable row collections identify the input and its bound source pair", () => {
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  for (const input of ["checkpoint", "timings"]) {
    for (const rows of [null, Array(65).fill(null), ...(input === "checkpoint" ? [[]] : [])]) {
      const checkpoint = JSON.stringify({schema: 1, receipts: input === "checkpoint" ? rows : [{id: "audit-1"}]});
      const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: sha(checkpoint),
        rows: input === "timings" ? rows : []});
      const expected = {input, count: rows?.length ?? null, minimum: input === "checkpoint" ? 1 : 0,
        maximum: 64, checkpointSha256: sha(checkpoint), timingsSha256: sha(timings)};
      for (const run of [() => replayTimingFile(checkpoint, timings), () => replayTimingHistory([[checkpoint, timings]])]) {
        assert.throws(run, error => {
          assert.deepEqual(error.invalidRowCollection, expected);
          return true;
        });
      }
    }
  }
});

test("a timing pair cannot bind to two rows with the same audit ID in one checkpoint", () => {
  const sha = value => createHash("sha256").update(value).digest("hex");
  const row = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}};
  for (const archiveOk of [true, false]) {
    const copy = structuredClone(row);
    copy.evidence.archive.ok = archiveOk;
    const bytes = JSON.stringify({schema: 1, receipts: [row, {...row, id: "audit-2"}, copy]});
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: sha(bytes),
      rows: [{id: "audit-1", archiveElapsedMs: 8, bootElapsedMs: 5}]});
    for (const read of [() => replayTimingFile(bytes, timings), () => replayTimingHistory([[bytes, timings]])]) {
      assert.throws(read, error => {
        assert.deepEqual(error.duplicateReceipt, {checkpointSha256: sha(bytes), timingsSha256: sha(timings),
          firstReceiptIndex: 0, receiptIndex: 2});
        return true;
      });
    }
  }
});

test("rounded duration limits identify the rejected source in the replay CLI", t => {
  const dir = mkdtempSync(join(tmpdir(), "replay-underflow-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  for (const [token, category] of [["1e-400", "duration-underflow"], ["86400000.000000001", "duration-above-limit"]]) {
    for (const input of ["checkpoint", "timings"]) {
      const key = input === "checkpoint" ? "elapsedMs" : "archiveElapsedMs";
      const archive = input === "checkpoint" ? '{"ok":true,"elapsedMs":' + token + '}' : '{"ok":true}';
      const checkpoint = '{"schema":1,"receipts":[{"id":"audit-1","mode":"audit","actualMoneyMovedCents":0,' +
        '"evidence":{"order":["archive","boot"],"archive":' + archive + ',"boot":{"ok":true}}}]}';
      const timings = '{"model":"full-check-elapsed-ms-v1","checkpointSha256":"' + digest(checkpoint) +
        '","rows":[{"id":"audit-1","bootElapsedMs":5,"archiveElapsedMs":' + (input === "timings" ? token : "5") + '}]}';
      writeFileSync(join(dir, "prior.json"), checkpoint);
      writeFileSync(join(dir, "timings.json"), timings);
      const run = spawnSync(process.execPath, [cli, "prior.json", "timings.json"], {cwd: dir, encoding: "utf8"});
      assert.equal(run.status, 1);
      assert.equal(run.stdout, "");
      assert.deepEqual(JSON.parse(run.stderr), {error: category, input, key,
        ...(category === "duration-above-limit" ? {maximumMs: 86400000} : {}),
        checkpointSha256: digest(checkpoint), timingsSha256: digest(timings)});
    }
  }
});

test("contradictory receipt generations stop a timing stream at the second claim", () => {
  const receipts = Array.from({length: 64}, (_, i) => ({id: "audit-" + (100 + i),
    mode: "audit", actualMoneyMovedCents: 0, evidence: {order: ["archive", "boot"],
      archive: {ok: true, elapsedMs: 10}, boot: {ok: true, elapsedMs: 5}}}));
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  function pair(generation) {
    const bytes = JSON.stringify({schema: 1, generation, receipts});
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: sha(bytes), rows: []})];
  }
  const partial = pair(undefined), first = pair(64), conflicting = pair(65);
  assert.equal(replayTimingHistory([partial, first, first]).cases, 64);
  for (const [left, right, previous, incoming] of [[first, conflicting, 1, 2], [conflicting, first, 2, 1]]) {
    function* stream() {
      yield partial;
      yield left;
      yield right;
      throw Error("Consumed input after a generation conflict");
    }
    assert.throws(() => replayTimingHistory(stream()), error => {
      assert.deepEqual(error.generationConflict, {receiptId: "audit-100", previous, incoming,
        previousCheckpointSha256: sha(left[0]), incomingCheckpointSha256: sha(right[0])});
      return true;
    });
  }
});

test("two audit IDs cannot occupy the same declared generation in a timing stream", () => {
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  function pair(id, generation) {
    const receipt = {id, mode: "audit", actualMoneyMovedCents: 0, evidence: {
      order: ["archive", "boot"], archive: {ok: false, elapsedMs: 7}, boot: {ok: true, elapsedMs: 12}}};
    const bytes = JSON.stringify({schema: 1, generation, receipts: [receipt]});
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256: digest(bytes), rows: []})];
  }
  for (const [firstId, secondId] of [["audit-10", "audit-11"], ["audit-11", "audit-10"]]) {
    const first = pair(firstId, 1), second = pair(secondId, 1);
    function* stream() {
      yield pair(secondId, undefined);
      yield first;
      yield first;
      yield second;
      assert.fail("read past conflicting generation owners");
    }
    assert.throws(() => replayTimingHistory(stream()), error => {
      assert.deepEqual(error.generationCollision, {generation: 1,
        first: {receiptId: firstId, checkpointSha256: digest(first[0])},
        conflicting: {receiptId: secondId, checkpointSha256: digest(second[0])}});
      return true;
    });
  }
});

test("missing replay inputs identify the pair and any available checkpoint bytes", t => {
  const dir = mkdtempSync(join(tmpdir(), "missing-timing-input-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const checkpoint = id => JSON.stringify({schema: 1, receipts: [{id, mode: "audit",
    actualMoneyMovedCents: 0, evidence: {order: ["archive", "boot"],
      archive: {ok: true, elapsedMs: 8}, boot: {ok: true, elapsedMs: 4}}}]});
  const first = checkpoint("audit-1"), second = checkpoint("audit-2") + "\n";
  writeFileSync(join(dir, "first.json"), first);
  writeFileSync(join(dir, "second.json"), second);
  writeFileSync(join(dir, "times.json"), JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: sha(first), rows: []}));
  for (const [paths, detail] of [
    [["absent.json", "times.json"], {pairIndex: 0, input: "checkpoint"}],
    [["first.json", "times.json", "second.json", "absent.json"],
      {pairIndex: 1, input: "timings", checkpointSha256: sha(second)}]
  ]) {
    const run = spawnSync(process.execPath, [cli, ...paths], {cwd: dir, encoding: "utf8"});
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.deepEqual(JSON.parse(run.stderr), {error: "replay-input-unavailable", code: "ENOENT", ...detail});
  }
});

test("a full boot duration cannot round up into the guest startup interval", () => {
  for (const embedded of [true, false]) {
    for (const [literal, valid] of [
      ["1199.49999999999999", false], ["119949999999999999e-14", false],
      ["1199.5", true], ["119950e-2", true], ["1199.50000000000001", true]
    ]) {
      const boot = {ok: true, bootMs: 1200};
      const row = {id: "audit-1", archiveElapsedMs: 10};
      if (embedded) boot.elapsedMs = 1199.5;
      else row.bootElapsedMs = 1199.5;
      const checkpoint = JSON.stringify({schema: 1, receipts: [{
        id: row.id, mode: "audit", actualMoneyMovedCents: 0,
        evidence: {order: ["boot", "archive"], archive: {ok: true}, boot}
      }]}).replace("1199.5", literal);
      const timing = JSON.stringify({model: "full-check-elapsed-ms-v1",
        checkpointSha256: createHash("sha256").update(checkpoint).digest("hex"), rows: [row]
      }).replace('"bootElapsedMs":1199.5', '"bootElapsedMs":' + literal);
      for (const run of [() => replayTimingFile(checkpoint, timing),
                         () => replayTimingHistory([[checkpoint, timing]])]) {
        if (valid) assert.equal(run().observedDelayMs, 1209.5);
        else assert.throws(run, /inconsistent with recorded guest startup/);
      }
    }
  }
});

test("missing durations identify a single source row across overlapping snapshots", () => {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const snapshot = slots => JSON.stringify({schema: 1, receipts: slots.map(slot => ({
    id: "audit-" + slot, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true, bootMs: 2}}
  }))});
  const pair = (bytes, rows) => [bytes, JSON.stringify({
    model: "full-check-elapsed-ms-v1", checkpointSha256: hash(bytes), rows
  })];
  const left = snapshot([1, 2, 3]), right = snapshot([2, 3, 4]);
  const a = pair(left, [{id: "audit-2", archiveElapsedMs: 10}, {id: "audit-3", bootElapsedMs: 8}]);
  const b = pair(right, [{id: "audit-3", archiveElapsedMs: 11}, {id: "audit-4", bootElapsedMs: 9}]);
  const binding = hash(left) < hash(right) ? left : right;
  const requests = [
    {id: "audit-1", checkpointSha256: hash(left), receiptIndex: 0, order: ["archive", "boot"], bootMs: 2,
      archiveOk: true, bootOk: true, fields: ["archiveElapsedMs", "bootElapsedMs"]},
    {id: "audit-2", checkpointSha256: hash(binding), receiptIndex: binding === left ? 1 : 0, order: ["archive", "boot"], bootMs: 2,
      archiveOk: true, bootOk: true, fields: ["bootElapsedMs"]},
    {id: "audit-4", checkpointSha256: hash(right), receiptIndex: 2, order: ["archive", "boot"], bootMs: 2,
      archiveOk: true, bootOk: true, fields: ["archiveElapsedMs"]}
  ];
  for (const pairs of [[a, b, a], [b, a, b]]) {
    assert.throws(() => replayTimingHistory(pairs), error => {
      assert.deepEqual(error.missingTimingRequests, requests);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
  // Supply only the requested fields in separate files bound to the chosen bytes.
  const evidence = [{archiveElapsedMs: 7, bootElapsedMs: 6}, {bootElapsedMs: 5}, {archiveElapsedMs: 12}];
  const additions = requests.map(({id, checkpointSha256}, i) =>
    pair(checkpointSha256 === hash(left) ? left : right, [{id, ...evidence[i]}]));
  const result = replayTimingHistory([a, b, ...additions]);
  assert.equal(result.cases, 4);
  assert.equal(result.observedDelayMs, 68);
  assert.equal(result.v1ModeledDelayMs, 116);
});

test("copied timing requests retain order and successful startup across partial replies", () => {
  const bytes = JSON.stringify({schema: 1, receipts: [
    {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
     evidence: {order: ["boot", "archive"], boot: {ok: true, bootMs: 0}, archive: {ok: false}}},
    {id: "audit-2", mode: "audit", actualMoneyMovedCents: 0,
     evidence: {order: ["archive", "boot"], boot: {ok: false}, archive: {ok: true}}}
  ]});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const pair = rows => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})];
  let a, b, pending;
  assert.throws(() => replayTimingFile(...pair([])), error => {
    [a, b] = error.missingTimingRequests;
    assert.deepEqual(a.order, ["boot", "archive"]);
    assert.equal(a.bootMs, 0);
    assert.deepEqual(b.order, ["archive", "boot"]);
    assert.ok(!Object.hasOwn(b, "bootMs"));
    return true;
  });
  const partial = pair([{...a, archiveElapsedMs: 7}, {...b, archiveElapsedMs: 9, bootElapsedMs: 2}]);
  assert.throws(() => replayTimingHistory([partial]), error => {
    [pending] = error.missingTimingRequests;
    assert.deepEqual(pending, {...a, fields: ["bootElapsedMs"]});
    return true;
  });
  const complete = extra => replayTimingHistory([partial, pair([{...pending, bootElapsedMs: 3, ...extra}])]);
  // An otherwise correctly bound partial reply can describe a different outcome.
  for (const [field, value] of [["archiveOk", true], ["bootOk", false], ["archiveOk", "false"], ["bootOk", 1]]) {
    assert.throws(() => complete({[field]: value}), error =>
      error.timingSourceMismatch?.field === field && error.observedDelayMs === undefined);
  }
  assert.deepEqual([a.archiveOk, a.bootOk, b.archiveOk, b.bootOk], [false, true, true, false]);
  assert.throws(() => complete({bootMs: 1}), e => e.timingSourceMismatch?.field === "bootMs");
  assert.throws(() => complete({order: b.order}), e => e.timingSourceMismatch?.field === "order");
  const score = complete({});
  assert.equal(score.observedDelayMs, 21);
  assert.equal(score.v1ModeledDelayMs, 58);
});

test("a returned duration must agree with any source coordinates copied from its request", t => {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const verifiedAt = "1970-01-01T12:00:01.000Z";
  const bytes = JSON.stringify({schema: 1, receipts: [1, 2].map(slot => ({
    id: "audit-" + slot, ...(slot === 2 ? {verifiedAt} : {}), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: slot === 1}, boot: {ok: true}}
  }))});
  const checkpointSha256 = hash(bytes);
  const timing = rows => JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows});
  let requests;
  assert.throws(() => replayTimingFile(bytes, timing([])), error => {
    requests = error.missingTimingRequests;
    return requests.length === 2;
  });
  const rows = requests.map((request, i) => ({...request, archiveElapsedMs: 10 + i, bootElapsedMs: 4})).reverse();
  // A copied request should identify the committed attempt without
  // asking the timing provider to reconstruct its timestamp from the ID.
  assert.equal(rows[0].verifiedAt, verifiedAt);
  assert.equal(Object.hasOwn(rows[1], "verifiedAt"), false);
  const legacy = timing(rows.map(({verifiedAt, archiveOk, bootOk, ...row}) => row));
  const partial = timing([{...requests[1], archiveElapsedMs: 11}]);
  assert.throws(() => replayTimingHistory([[bytes, partial], [bytes, partial]]), error => {
    assert.deepEqual(error.missingTimingRequests[1], {...requests[1], fields: ["bootElapsedMs"]});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  const valid = timing(rows);
  const score = replayTimingFile(bytes, valid);
  const legacyScore = replayTimingFile(bytes, legacy);
  assert.equal(legacyScore.observedDelayMs, score.observedDelayMs);
  assert.equal(legacyScore.v1ModeledDelayMs, score.v1ModeledDelayMs);
  assert.equal(score.observedDelayMs, 25);
  assert.equal(score.v1ModeledDelayMs, 53);
  const dir = mkdtempSync(join(tmpdir(), "timing-source-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, "checkpoint.json"), bytes);
  const raw = fileURLToPath(new URL("./observed-cost.mjs", import.meta.url));
  const pending = spawnSync(process.execPath, [raw, "checkpoint.json"], {cwd: dir, encoding: "utf8"});
  assert.equal(pending.status, 1);
  assert.deepEqual(JSON.parse(pending.stderr).missingTimingRequests, requests);
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  const stale = hash(bytes + "\n");
  for (const [field, literal, rowIndex] of [
    ["receiptIndex", "0", 0], ["checkpointSha256", JSON.stringify(stale), 0],
    ["receiptIndex", "1.00000000000000001", 0], ["receiptIndex", "1e-999", 1],
    ["receiptIndex", "null", 0], ["checkpointSha256", '"private marker"', 0],
    ["order", '["boot","archive"]', 0], ["order", '["private marker","boot"]', 1],
    ["bootMs", '"private marker"', 0], ["bootMs", "3", 1],
    ["archiveOk", "true", 0], ["bootOk", "false", 1],
    ["archiveOk", "null", 1], ["bootOk", '"private marker"', 0],
    // A retry can share an audit slot and order while finishing one millisecond later.
    ["verifiedAt", '"1970-01-01T12:00:01.001Z"', 0], ["verifiedAt", '"private marker"', 1]
  ]) {
    const invalid = timing(rows.map((row, index) => index === rowIndex
      ? {...row, [field]: "replace"} : row)).replace('"replace"', literal);
    const detail = {field, checkpointSha256, timingsSha256: hash(invalid), rowIndex, receiptIndex: 1 - rowIndex};
    for (const run of [() => replayTimingFile(bytes, invalid),
                       () => replayTimingHistory([[bytes, valid], [bytes, invalid]])]) {
      assert.throws(run, error => {
        assert.deepEqual(error.timingSourceMismatch, detail);
        return true;
      });
    }
    writeFileSync(join(dir, "timing.json"), invalid);
    const result = spawnSync(process.execPath, [cli, "checkpoint.json", "timing.json"], {cwd: dir, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {error: "timing-source-mismatch", ...detail});
  }
});

test("request only missing durations with nonzero weight in the fixed order difference", () => {
  const receipts = [[true, true], [false, true], [true, false], [false, false]].map(([archive, boot], i) => ({
    id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: i % 2 ? ["boot", "archive"] : ["archive", "boot"], archive: {ok: archive}, boot: {ok: boot}}
  }));
  const bytes = JSON.stringify({schema: 1, receipts});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const pair = rows => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})];
  const known = pair([{id: "audit-3", archiveElapsedMs: 0}]);
  const requests = [
    {id: "audit-2", receiptIndex: 1, checkpointSha256, order: receipts[1].evidence.order,
      archiveOk: false, bootOk: true, fields: ["bootElapsedMs"]},
    {id: "audit-4", receiptIndex: 3, checkpointSha256, order: receipts[3].evidence.order,
      archiveOk: false, bootOk: false, fields: ["archiveElapsedMs", "bootElapsedMs"]}
  ];
  for (const run of [() => replayTimingFile(...known), () => replayTimingHistory([pair([]), known, known])]) {
    assert.throws(run, error => {
      assert.equal(error.missingTimingRequests.length, 4);
      assert.deepEqual(error.orderDifferenceTimingRequests, requests);
      return true;
    });
  }
  // Supplying just these synthetic measurements fixes the contrast at 9 - 0 + 3 - 6.
  // Absolute latency still requires every pair.
  const extra = pair([{...requests[0], bootElapsedMs: 9}, {...requests[1], archiveElapsedMs: 6, bootElapsedMs: 3}]);
  assert.throws(() => replayTimingHistory([known, extra]), error => {
    assert.deepEqual(error.orderDifferenceTimingRequests, []);
    assert.deepEqual(error.fixedDurationBootFirstMinusArchiveFirstMs, {lower: 6, upper: 6});
    assert.equal(error.missingTimingRequests.length, 3);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
});

test("copied timing requests cannot silently exchange archive and boot measurements", t => {
  const id = "audit-1";
  const hash = input => createHash("sha256").update(input).digest("hex");
  const bytes = JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true}}}]});
  const checkpointSha256 = hash(bytes);
  const pair = row => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows: [row]})];
  let boot, archive;
  assert.throws(() => replayTimingFile(...pair({id, archiveElapsedMs: 12})), error => {
    [boot] = error.orderDifferenceTimingRequests;
    return boot.fields.join() === "bootElapsedMs";
  });
  assert.throws(() => replayTimingFile(...pair({id, bootElapsedMs: 3})), error => {
    [archive] = error.missingTimingRequests;
    return archive.fields.join() === "archiveElapsedMs";
  });
  const exchanged = [pair({...boot, archiveElapsedMs: 3}), pair({...archive, bootElapsedMs: 12})];
  for (const pairs of [exchanged, exchanged.slice().reverse()]) {
    assert.throws(() => replayTimingHistory(pairs), error => {
      assert.deepEqual(error.timingSourceMismatch, {checkpointSha256, timingsSha256: hash(pairs[0][1]),
        receiptIndex: 0, rowIndex: 0, field: "fields"});
      return true;
    });
  }
  // A two-field request may still be filled across separate files.
  const both = {...archive, fields: ["bootElapsedMs", "archiveElapsedMs"]};
  for (const [a, b] of [[archive, boot], [both, both], [{id}, {id}]]) {
    const result = replayTimingHistory([pair({...a, archiveElapsedMs: 12}), pair({...b, bootElapsedMs: 3})]);
    assert.equal(result.observedDelayMs, 12);
    assert.equal(result.v1ModeledDelayMs, 24);
  }
  const dir = mkdtempSync(join(tmpdir(), "timing-fields-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("./replay-timing-file.mjs", import.meta.url));
  writeFileSync(join(dir, "checkpoint.json"), bytes);
  for (const fields of [null, [], "bootElapsedMs", ["bootElapsedMs", "bootElapsedMs"],
                         ["archiveElapsedMs"], ["bootElapsedMs", "private marker"]]) {
    const input = pair({id, fields, archiveElapsedMs: 12, bootElapsedMs: 3});
    assert.throws(() => replayTimingFile(...input), error => error.timingSourceMismatch?.field === "fields");
    writeFileSync(join(dir, "timing.json"), input[1]);
    const result = spawnSync(process.execPath, [cli, "checkpoint.json", "timing.json"], {cwd: dir, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {error: "timing-source-mismatch", checkpointSha256,
      timingsSha256: hash(input[1]), rowIndex: 0, receiptIndex: 0, field: "fields"});
  }
});

test("timing joins distinguish conflicting decimal measurements even when both round to 10 ms", () => {
  const id = "audit-1";
  const snapshot = (key, token) => {
    const evidence = {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true}};
    if (key) evidence[key].elapsedMs = "TOKEN";
    return JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0, evidence}]})
      .replace('"TOKEN"', token);
  };
  const pair = (bytes, key, token) => {
    const row = {id, archiveElapsedMs: 10, bootElapsedMs: 10};
    if (key) row[key + "ElapsedMs"] = "TOKEN";
    return [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1",
      checkpointSha256: createHash("sha256").update(bytes).digest("hex"), rows: [row]}).replace('"TOKEN"', token)];
  };
  const bare = snapshot();
  const low = "9.9999999999999999", high = "10.0000000000000001";
  assert.equal(Number(low), Number(high));
  for (const key of ["archive", "boot"]) {
    const embedded = snapshot(key, low);
    const conflict = error => error.timingConflict?.diagnostic === key &&
      error.timingConflict.precisionConflict === true && error.observedDelayMs === undefined;
    assert.throws(() => replayTimingFile(...pair(embedded, key, high)), conflict);
    const a = pair(bare, key, low), b = pair(bare, key, high);
    for (const pairs of [[a, b], [b, a]]) assert.throws(() => replayTimingHistory(pairs), conflict);
    // Equivalent exponent forms remain a single observation.
    const same = pair(embedded, key, "999999999999999990e-17");
    const score = replayTimingFile(...same);
    assert.equal(score.observedDelayMs, 10);
    assert.equal(score.v1ModeledDelayMs, 24);
    assert.equal(replayTimingHistory([a, pair(bare, key, "0.99999999999999999e1")]).cases, 1);
    const different = pair(snapshot(key, high), key, high);
    assert.throws(() => replayTimingHistory([same, different]), /Conflicting copies/);
    assert.throws(() => replayHistory([parseReplaySource(embedded), parseReplaySource(different[0])]), /Conflicting copies/);
  }
});

test("paired duration rankings preserve source precision when numbers round to a tie", () => {
  const id = "audit-1";
  const evidence = {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true}};
  const checkpoint = JSON.stringify({schema: 1, receipts: [{id, mode: "audit", actualMoneyMovedCents: 0, evidence}]});
  const checkpointSha256 = createHash("sha256").update(checkpoint).digest("hex");
  for (const [archive, boot, winner] of [
    ["9.9999999999999999", "10", "archiveFaster"],
    ["10.0000000000000001", "10", "bootFaster"],
    ["10.0000000000000001", "10.0000000000000002", "archiveFaster"],
    ["100000000000000001e-16", "10.0000000000000001", "tied"],
    ["0", "0.0", "tied"]
  ]) {
    assert.equal(Number(archive), Number(boot));
    const rows = [{id, archiveElapsedMs: "A", bootElapsedMs: "B"}];
    const timings = JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})
      .replace('"A"', archive).replace('"B"', boot);
    const pair = [checkpoint, timings];
    for (const score of [replayTimingFile(...pair), replayTimingHistory([pair, pair])]) {
      assert.equal(score.pairedDurationByFirstCheck.archive[winner], 1, archive + " vs " + boot);
      assert.equal(score.v1ModeledDelayMs, 24);
    }
  }
});

test("failure delay requests stop at the first failure and preserve checkpoint coordinates", t => {
  const receipts = [
    ["archive", true, true], ["archive", false, true], ["boot", false, false],
    ["boot", false, true], ["archive", true, false]
  ].map(([first, archive, boot], i) => ({
    id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: first === "archive" ? ["archive", "boot"] : ["boot", "archive"],
      archive: {ok: archive}, boot: {ok: boot}}
  }));
  receipts[4].evidence.archive.elapsedMs = 0;
  const bytes = JSON.stringify({schema: 1, receipts});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const pair = rows => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})];
  const requests = [
    {id: "audit-2", receiptIndex: 1, checkpointSha256, order: receipts[1].evidence.order,
      archiveOk: false, bootOk: true, fields: ["archiveElapsedMs"]},
    {id: "audit-3", receiptIndex: 2, checkpointSha256, order: receipts[2].evidence.order,
      archiveOk: false, bootOk: false, fields: ["bootElapsedMs"]},
    {id: "audit-4", receiptIndex: 3, checkpointSha256, order: receipts[3].evidence.order,
      archiveOk: false, bootOk: true, fields: ["archiveElapsedMs", "bootElapsedMs"]},
    {id: "audit-5", receiptIndex: 4, checkpointSha256, order: receipts[4].evidence.order,
      archiveOk: true, bootOk: false, fields: ["bootElapsedMs"]}
  ];
  const empty = pair([]);
  assert.throws(() => replayTimingHistory([empty, empty]), error => {
    assert.deepEqual(error.failureDelayTimingRequests, requests);
    assert.equal(error.v1FailureDelayAbsoluteErrorP95.observedMs, null);
    return true;
  });
  // Reporting delays of 22, 6, 33 and 29 against v1 values of 24, 5, 29 and 29.
  const recovered = pair([{...requests[0], archiveElapsedMs: 22}, {...requests[1], bootElapsedMs: 6},
    {...requests[2], archiveElapsedMs: 26, bootElapsedMs: 7}, {...requests[3], bootElapsedMs: 29}]);
  assert.throws(() => replayTimingHistory([empty, recovered]), error => {
    assert.deepEqual(error.failureDelayTimingRequests, []);
    assert.equal(error.v1FailureDelayAbsoluteErrorP95.observedMs, 4);
    assert.equal(error.observedDelayMs, undefined);
    assert.equal(error.missingTimingRequests.length, 3);
    return true;
  });

  const dir = mkdtempSync(join(tmpdir(), "failure-delay-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, "qa.json"), bytes);
  writeFileSync(join(dir, "times.json"), empty[1]);
  for (const [script, ...inputs] of [["observed-cost.mjs", "qa.json"], ["replay-timing-file.mjs", "qa.json", "times.json"]]) {
    const cli = fileURLToPath(new URL(script, import.meta.url));
    const result = spawnSync(process.execPath, [cli, "--score-window", "2", "3", ...inputs], {cwd: dir, encoding: "utf8"});
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stderr);
    assert.equal(report.error, "incomplete-timings");
    assert.deepEqual(report.failureDelayTimingRequests, requests.slice(0, 2));
    // Only the joint failure can benefit from a swap in this window.
    assert.deepEqual(report.savingsTimingRequests,
      [{...requests[1], fields: ["archiveElapsedMs", "bootElapsedMs"]}]);
    assert.deepEqual(report.regressionTimingRequests, [
      {...requests[0], fields: ["bootElapsedMs"]},
      {...requests[1], fields: ["archiveElapsedMs", "bootElapsedMs"]}
    ]);
    assert.deepEqual(report.fixedDurationSwapPenalty, {lowerMs: 0, extraMs: null, v1ExtraMs: 24});
  }
});

test("resolve gross swap penalties without offsetting them against savings", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const receipts = [[false, true], [false, false], [true, false], [false, false]].map(([a, b], i) => ({
      id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
      evidence: {order: [first, second], [first]: {ok: a}, [second]: {ok: b}}
    }));
    receipts[2].evidence[first].elapsedMs = 50;
    // The last two failures must finish in under 20 ms combined. A
    // 10 ms first check means putting the second one first cannot hurt.
    receipts[3].evidence[first].elapsedMs = 10;
    receipts[3].verifiedAt = new Date(4 * 21600000 + 19).toISOString();
    const bytes = JSON.stringify({schema: 1, receipts});
    const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
    const pair = rows => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})];
    const field = first + "ElapsedMs", other = second + "ElapsedMs";
    const requests = [
      {id: "audit-1", receiptIndex: 0, checkpointSha256, order: [first, second],
        archiveOk: second === "archive", bootOk: first === "archive", fields: [other]},
      {id: "audit-2", receiptIndex: 1, checkpointSha256, order: [first, second],
        archiveOk: false, bootOk: false, fields: ["archiveElapsedMs", "bootElapsedMs"]}
    ];
    const v1ExtraMs = first === "archive" ? 5 : 62;
    assert.throws(() => replayTimingFile(...pair([])), error => {
      assert.deepEqual(error.regressionTimingRequests, requests);
      assert.deepEqual(error.fixedDurationSwapPenalty, {lowerMs: 0, extraMs: null, v1ExtraMs});
      return true;
    });
    const recovered = pair([{...requests[0], [other]: 3}, {...requests[1], [field]: 2, [other]: 7}]);
    assert.throws(() => replayTimingHistory([pair([]), recovered, recovered]), error => {
      assert.deepEqual(error.regressionTimingRequests, []);
      assert.deepEqual(error.fixedDurationSwapPenalty, {lowerMs: 8, extraMs: 8, v1ExtraMs});
      assert.equal(error.missingTimingRequests.length, 3);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("resolve possible savings without requesting durations that cancel or cannot help", () => {
  for (const first of ["archive", "boot"]) {
    const second = first === "archive" ? "boot" : "archive";
    const receipts = [[true, true], [false, true], [true, false], [false, false],
                      [true, false], [false, false], [false, false]].map(([a, b], i) => ({
      id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
      evidence: {order: [first, second], [first]: {ok: a}, [second]: {ok: b}}
    }));
    // A measured passing first check fixes the saving even without a second time.
    receipts[4].evidence[first].elapsedMs = 7;
    receipts[5].evidence[first].elapsedMs = 0;
    receipts[6].evidence[second].elapsedMs = 4;
    const bytes = JSON.stringify({schema: 1, receipts});
    const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
    const pair = rows => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})];
    const field = first + "ElapsedMs", other = second + "ElapsedMs";
    const requests = [
      {id: "audit-3", receiptIndex: 2, checkpointSha256, order: [first, second],
        archiveOk: first === "archive", bootOk: second === "archive", fields: [field]},
      {id: "audit-4", receiptIndex: 3, checkpointSha256, order: [first, second],
        archiveOk: false, bootOk: false, fields: ["archiveElapsedMs", "bootElapsedMs"]},
      {id: "audit-7", receiptIndex: 6, checkpointSha256, order: [first, second],
        archiveOk: false, bootOk: false, fields: [field]}
    ];
    assert.throws(() => replayTimingFile(...pair([])), error => {
      assert.deepEqual(error.savingsTimingRequests, requests);
      assert.equal(error.missingTimingRequests.length, 7);
      return true;
    });
    const recovered = pair([{...requests[0], [field]: 5}, {...requests[1], [field]: 8, [other]: 3},
      {...requests[2], [field]: 2}]);
    assert.throws(() => replayTimingHistory([pair([]), recovered, recovered]), error => {
      assert.deepEqual(error.savingsTimingRequests, []);
      // 5 + (8 - 3) + 7 + max(2 - 4, 0). Five pairs remain incomplete.
      assert.equal(error.retainedFixedDurationSavingsLowerMs, 17);
      assert.equal(error.retainedFixedDurationSavingsUpperMs, 17);
      assert.equal(error.missingTimingRequests.length, 5);
      assert.equal(error.observedDelayMs, undefined);
      return true;
    });
  }
});

test("a timing row cannot override the recorded diagnostic order, even across partial files", () => {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const archiveFirst = ["archive", "boot"], bootFirst = ["boot", "archive"];
  const bytes = JSON.stringify({schema: 1, receipts: [archiveFirst, bootFirst].map((order, i) => ({
    id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order, archive: {ok: false}, boot: {ok: true}}
  }))});
  const checkpointSha256 = hash(bytes);
  const timing = rows => JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows});
  const rows = [{id: "audit-2", order: bootFirst}, {id: "audit-1", order: archiveFirst}];
  const archive = timing(rows.map(row => ({...row, archiveElapsedMs: 12})));
  const boot = timing(rows.map(row => ({...row, bootElapsedMs: 3000})));
  const score = replayTimingHistory([[bytes, archive], [bytes, boot]]);
  // Archive failure is visible after 12 ms in one order and 3012 ms in the other.
  assert.equal(score.observedDelayMs, 3024);
  assert.equal(score.v1ModeledDelayMs, 53);
  const legacy = timing(rows.map(({id}) => ({id, archiveElapsedMs: 12, bootElapsedMs: 3000})));
  assert.equal(replayTimingFile(bytes, legacy).observedDelayMs, score.observedDelayMs);

  for (const order of [bootFirst, ["archive"], ["archive", "archive"], "archive", null]) {
    const invalid = timing([{...rows[1], order, bootElapsedMs: 3000}]);
    for (const run of [() => replayTimingFile(bytes, invalid),
                       () => replayTimingHistory([[bytes, archive], [bytes, invalid]]),
                       () => replayTimingHistory([[bytes, legacy], [bytes, invalid]])]) {
      assert.throws(run, error => {
        assert.deepEqual(error.timingSourceMismatch, {
          field: "order", checkpointSha256, timingsSha256: hash(invalid), rowIndex: 0, receiptIndex: 0
        });
        return true;
      });
    }
  }
});

test("joined source decimals respect the exclusive slot endpoint", () => {
  const row = {id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    verifiedAt: new Date(21600000).toISOString(), evidence: {
      order: ["archive", "boot"], archive: {ok: true}, boot: {ok: true}}};
  const bytes = JSON.stringify({schema: 1, receipts: [row]});
  const timing = JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
    rows: [{id: row.id, archiveElapsedMs: 0.3, bootElapsedMs: 0.7}]});
  assert.throws(() => replayTimingFile(bytes, timing), /audit slot interval/);
  const below = timing.replace('"bootElapsedMs":0.7', '"bootElapsedMs":0.69999999999999999');
  assert.equal(replayTimingHistory([[bytes, below]]).v1ModeledDelayMs, 29);
});

test("guest startup on a returned timing row must match its audit, even across partial joins", () => {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const bytes = JSON.stringify({schema: 1, receipts: [{
    id: "audit-1", mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: false}, boot: {ok: true, bootMs: 2316}}
  }]});
  const checkpointSha256 = hash(bytes);
  const timing = fields => JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256,
    rows: [{id: "audit-1", ...fields}]});
  const pair = {archiveElapsedMs: 12, bootElapsedMs: 2400};
  const legacy = timing(pair);
  const archive = timing({archiveElapsedMs: 12});
  const boot = timing({bootElapsedMs: 2400, bootMs: 2316});
  const joined = replayTimingHistory([[bytes, archive], [bytes, boot]]);
  assert.equal(joined.observedDelayMs, 12);
  assert.equal(joined.v1ModeledDelayMs, 24);
  assert.equal(joined.fixedDurationSwapPenalty.extraMs, 2400);
  assert.equal(replayTimingFile(bytes, legacy).observedDelayMs, joined.observedDelayMs);
  // 1587 fits inside the full check but belongs to a different startup.
  // 3000 cannot even fit inside the reported 2400 ms check.
  for (const bootMs of [1587, 3000, "2316", null]) {
    const invalid = timing({...pair, bootMs});
    const partial = timing({bootElapsedMs: 2400, bootMs});
    const mismatch = input => error => {
      assert.deepEqual(error.timingSourceMismatch, {
        field: "bootMs", checkpointSha256, timingsSha256: hash(input), rowIndex: 0, receiptIndex: 0
      });
      return true;
    };
    assert.throws(() => replayTimingFile(bytes, invalid), mismatch(invalid));
    assert.throws(() => replayTimingHistory([[bytes, archive], [bytes, partial]]), mismatch(partial));
    assert.throws(() => replayTimingHistory([[bytes, legacy], [bytes, invalid]]), mismatch(invalid));
  }
});

test("timing recovery needs both recorded orders within the same outcome", t => {
  const rows = ["archive", "archive", "boot", "archive", "boot", "archive"].map((first, i) => ({
    id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: first === "archive" ? ["archive", "boot"] : ["boot", "archive"],
      archive: {ok: i !== 5}, boot: {ok: i !== 4, ...(i < 4 ? {bootMs: 10} : {})}}
  }));
  const bytes = JSON.stringify({schema: 1, receipts: rows});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const timing = entries => JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows: entries});
  const partial = timing([
    {id: "audit-4", archiveElapsedMs: 0}, {id: "audit-2", bootElapsedMs: 12},
    {id: "audit-3", archiveElapsedMs: 4}
  ]);
  const absent = first => ({missingFirstChecks: [first], minimumAdditionalTimings: null, timingRequestIds: []});
  const expected = {
    bothPassed: {missingFirstChecks: [], minimumAdditionalTimings: 2, timingRequestIds: ["audit-2", "audit-3"]},
    bootFailedOnly: absent("archive"), archiveFailedOnly: absent("boot")
  };
  // Do not pair different failure outcomes. Among equally cheap receipts
  // prefer the earlier audit, independent of timing file row order.
  assert.throws(() => replayTimingHistory([[bytes, partial], [bytes, partial]]), error => {
    assert.deepEqual(error.orderComparisonRecovery, expected);
    const chosen = error.orderComparisonRecovery.bothPassed.timingRequestIds;
    assert.deepEqual(error.missingTimingRequests.filter(row => chosen.includes(row.id)), [
      {id: "audit-2", checkpointSha256, receiptIndex: 1, order: rows[1].evidence.order, bootMs: 10,
        archiveOk: true, bootOk: true, fields: ["archiveElapsedMs"]},
      {id: "audit-3", checkpointSha256, receiptIndex: 2, order: rows[2].evidence.order, bootMs: 10,
        archiveOk: true, bootOk: true, fields: ["bootElapsedMs"]}
    ]);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });
  const recovered = timing([{id: "audit-2", archiveElapsedMs: 7}, {id: "audit-3", bootElapsedMs: 15}]);
  assert.throws(() => replayTimingHistory([[bytes, recovered], [bytes, partial]]), error => {
    assert.deepEqual(error.orderComparisonRecovery.bothPassed,
      {missingFirstChecks: [], minimumAdditionalTimings: 0, timingRequestIds: []});
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });

  const dir = mkdtempSync(join(tmpdir(), "order-coverage-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, "audit.json"), bytes);
  writeFileSync(join(dir, "timing.json"), partial);
  for (const [command, args] of [["observed-cost.mjs", []], ["replay-timing-file.mjs", ["timing.json"]]]) {
    const cli = fileURLToPath(new URL(command, import.meta.url));
    const run = spawnSync(process.execPath, [cli, "--score-window", "4", "6", "audit.json", ...args],
      {cwd: dir, encoding: "utf8"});
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.deepEqual(JSON.parse(run.stderr).orderComparisonRecovery, {...expected, bothPassed: absent("boot")});
  }
});

test("cross-order failure reporting needs only timings through the first failure", t => {
  const receipts = [
    ["archive", false, false], ["boot", false, false], ["archive", false, false],
    ["archive", false, true], ["boot", false, true], ["boot", true, false], ["archive", true, true]
  ].map(([first, archive, boot], i) => ({
    id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: first === "archive" ? ["archive", "boot"] : ["boot", "archive"],
      archive: {ok: archive}, boot: {ok: boot}}
  }));
  const bytes = JSON.stringify({schema: 1, receipts});
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const pair = rows => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows})];
  const expected = {
    bothFailed: {missingFirstChecks: [], minimumAdditionalTimings: 2, timingRequestIds: ["audit-1", "audit-2"]},
    archiveFailedOnly: {missingFirstChecks: [], minimumAdditionalTimings: 3, timingRequestIds: ["audit-4", "audit-5"]},
    bootFailedOnly: {missingFirstChecks: ["archive"], minimumAdditionalTimings: null, timingRequestIds: []}
  };
  assert.throws(() => replayTimingHistory([pair([])]), error => {
    assert.deepEqual(error.failureDelayComparisonRecovery, expected);
    assert.equal(error.orderComparisonRecovery.bothFailed.minimumAdditionalTimings, 4);
    assert.deepEqual(error.failureDelayTimingRequests.slice(0, 2), [
      {id: "audit-1", receiptIndex: 0, checkpointSha256, order: receipts[0].evidence.order,
        archiveOk: false, bootOk: false, fields: ["archiveElapsedMs"]},
      {id: "audit-2", receiptIndex: 1, checkpointSha256, order: receipts[1].evidence.order,
        archiveOk: false, bootOk: false, fields: ["bootElapsedMs"]}
    ]);
    return true;
  });
  // Equal full-pair costs, but only the later archive-first row has the
  // first duration. Zero is a valid observation and must not be requested.
  const partial = pair([{id: "audit-1", bootElapsedMs: 5}, {id: "audit-3", archiveElapsedMs: 0}]);
  assert.throws(() => replayTimingHistory([partial, pair([{id: "audit-2", bootElapsedMs: 2}])]), error => {
    assert.deepEqual(error.failureDelayComparisonRecovery.bothFailed,
      {missingFirstChecks: [], minimumAdditionalTimings: 0, timingRequestIds: []});
    assert.equal(error.orderComparisonRecovery.bothFailed.minimumAdditionalTimings, 2);
    assert.equal(error.coverage.complete, 0);
    assert.equal(error.observedDelayMs, undefined);
    return true;
  });

  const dir = mkdtempSync(join(tmpdir(), "failure-comparison-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, "qa.json"), bytes);
  writeFileSync(join(dir, "times.json"), partial[1]);
  for (const [script, args] of [["observed-cost.mjs", []], ["replay-timing-file.mjs", ["times.json"]]]) {
    const cli = fileURLToPath(new URL(script, import.meta.url));
    const result = spawnSync(process.execPath, [cli, "--score-window", "1", "3", "qa.json", ...args],
      {cwd: dir, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr).failureDelayComparisonRecovery, {
      bothFailed: args.length ? {missingFirstChecks: [], minimumAdditionalTimings: 1, timingRequestIds: ["audit-2"]}
        : expected.bothFailed
    });
  }
});

test("timing replies bind the verified archive and guest version across partial joins", t => {
  const archiveSha256 = "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382";
  const archive = {ok: true, sha256: archiveSha256, bytes: 4459466, runtime: "rust-wasmi-wasip1"};
  const boot = {ok: true, debianVersion: "13.4", bootMs: 15};
  const receipts = [[archive, {ok: false}], [{ok: false}, boot], [archive, boot]].map(([a, b], i) => ({
    id: "audit-" + (i + 1), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: a, boot: b}
  }));
  const bytes = JSON.stringify({schema: 1, receipts});
  const digest = text => createHash("sha256").update(text).digest("hex");
  const checkpointSha256 = digest(bytes);
  const timing = rows => JSON.stringify({model: "full-check-elapsed-ms-v1", checkpointSha256, rows});
  const legacy = receipts.map(({id}) => ({id, archiveElapsedMs: 20, bootElapsedMs: 200}));
  const before = replayTimingFile(bytes, timing(legacy));
  assert.equal(before.observedDelayMs, 460);
  assert.equal(before.v1ModeledDelayMs, 82);
  const dir = mkdtempSync(join(tmpdir(), "timing-artifact-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, "checkpoint.json"), bytes);
  const command = (file, ...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL(file, import.meta.url)), ...args
  ], {cwd: dir, encoding: "utf8"});
  for (const [index, field, value] of [
    [0, "archiveSha256", "0".repeat(64)], [0, "debianVersion", "13.4"],
    [1, "archiveSha256", archiveSha256], [1, "debianVersion", "13.5"],
    [2, "archiveSha256", "private marker"], [2, "debianVersion", null]
  ]) {
    const invalid = timing(legacy.map((row, i) => i === index ? {...row, [field]: value} : row));
    const partial = timing([{id: receipts[index].id, archiveElapsedMs: 20, [field]: value}]);
    for (const [input, rowIndex, run] of [
      [invalid, index, () => replayTimingFile(bytes, invalid)],
      [partial, 0, () => replayTimingHistory([[bytes, timing(legacy)], [bytes, partial]])]
    ]) {
      assert.throws(run, error => {
        assert.deepEqual(error.timingSourceMismatch, {
          checkpointSha256, timingsSha256: digest(input), field, rowIndex, receiptIndex: index
        });
        return true;
      });
    }
    writeFileSync(join(dir, "reply.json"), invalid);
    const rejected = command("./replay-timing-file.mjs", "checkpoint.json", "reply.json");
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    assert.deepEqual(JSON.parse(rejected.stderr), {error: "timing-source-mismatch",
      checkpointSha256, timingsSha256: digest(invalid), field, rowIndex: index, receiptIndex: index});
  }
  const raw = command("./observed-cost.mjs", "checkpoint.json");
  assert.equal(raw.status, 1);
  const requests = JSON.parse(raw.stderr).missingTimingRequests;
  assert.equal(requests[0].archiveSha256, archiveSha256);
  assert.ok(!Object.hasOwn(requests[0], "debianVersion"));
  assert.ok(!Object.hasOwn(requests[1], "archiveSha256"));
  assert.equal(requests[1].debianVersion, "13.4");
  assert.equal(requests[2].archiveSha256, archiveSha256);
  assert.equal(requests[2].debianVersion, "13.4");
  const first = timing(requests.map(row => ({...row, archiveElapsedMs: 20})));
  let pending;
  assert.throws(() => replayTimingFile(bytes, first), error => {
    pending = error.missingTimingRequests;
    assert.deepEqual(pending, requests.map(row => ({...row, fields: ["bootElapsedMs"]})));
    return true;
  });
  const second = timing(pending.map(row => ({...row, bootElapsedMs: 200})));
  const joined = replayTimingHistory([[bytes, first], [bytes, second]]);
  assert.equal(joined.observedDelayMs, before.observedDelayMs);
  assert.equal(joined.v1ModeledDelayMs, before.v1ModeledDelayMs);
});

test("numbered windows minimize checkpoint bindings separately for each timing request list", () => {
  const rows = Array.from({length: 66}, (_, i) => ({
    id: "audit-" + (i * 2 + 10), mode: "audit", actualMoneyMovedCents: 0,
    evidence: {order: ["archive", "boot"], archive: {ok: true}, boot: {ok: i !== 2 && i !== 65}}
  }));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const snapshot = generation => JSON.stringify({schema: 1, generation,
    receipts: rows.slice(generation - 64, generation)});
  const pair = (bytes, entries = []) => [bytes, JSON.stringify({model: "full-check-elapsed-ms-v1",
    checkpointSha256: digest(bytes), rows: entries})];
  const early = snapshot(64), middle = snapshot(65), latest = snapshot(66);
  const inputs = [early, middle, latest];
  const recover = pairs => {
    let requests;
    assert.throws(() => replayTimingHistory(pairs), error => {
      assert.equal(error.observedDelayMs, undefined);
      requests = error.missingTimingRequests;
      assert.deepEqual(error.savingsTimingRequests.map(r => [r.id, r.checkpointSha256, r.receiptIndex, r.fields]), [
        ["audit-14", digest(latest), 0, ["archiveElapsedMs"]],
        ["audit-140", digest(latest), 63, ["archiveElapsedMs"]]
      ]);
      return error.v1ModeledDelayMs === 66 * 29;
    });
    return requests;
  };
  const pairs = inputs.map(bytes => pair(bytes));
  const requests = recover(pairs);
  assert.deepEqual(recover([...pairs].reverse().concat([pairs[1]])), requests);
  assert.equal(requests.length, 66);
  assert.deepEqual([...new Set(requests.map(r => r.checkpointSha256))], [digest(early), digest(latest)]);
  const additions = [early, latest].map(bytes => pair(bytes, requests
    .filter(r => r.checkpointSha256 === digest(bytes))
    .map(r => ({...r, archiveElapsedMs: 7, bootElapsedMs: 4}))));
  const score = replayTimingHistory([...pairs, ...additions]);
  assert.equal(score.observedDelayMs, 66 * 11);
  assert.equal(score.v1ModeledDelayMs, 66 * 29);
});

test("request bindings match exhaustive covers across disjoint and overlapping ledger windows", () => {
  const index = createTimingRequestIndex();
  const rows = Array.from({length: 162}, (_, i) => ({id: "audit-" + (2 * i + 1)}));
  const sources = new Map();
  for (const generation of [64, 96, 128, 162, 96]) {
    const receipts = rows.slice(generation - 64, generation);
    const snapshot = {schema: 1, generation, receipts};
    const digest = createHash("sha256").update(JSON.stringify(snapshot) + " ".repeat(sources.size)).digest("hex");
    index.add(digest, snapshot);
    sources.set(digest, receipts);
  }
  function subsets(items) {
    return items.reduce((sets, item) => sets.concat(sets.map(set => [...set, item])), [[]]);
  }
  const covers = subsets([...sources.values()]).sort((a, b) => a.length - b.length);
  const boundaries = [0, 32, 63, 64, 95, 96, 98, 127, 161].map(i => rows[i]);
  for (const needed of subsets(boundaries)) {
    const best = covers.find(group => needed.every(row => group.some(window => window.includes(row))));
    const requests = index.requests({archive: [], boot: needed.map(row => row.id).reverse()});
    assert.equal(new Set(requests.map(r => r.checkpointSha256)).size, best.length);
    assert.deepEqual(requests.map(r => sources.get(r.checkpointSha256)[r.receiptIndex]), needed);
  }
  // An unnumbered slice can skip arbitrary rows. Preserve per-row digest selection.
  const partial = {schema: 1, receipts: [rows[0], rows.at(-1)]};
  const digest = createHash("sha256").update(JSON.stringify(partial)).digest("hex");
  index.add(digest, partial);
  sources.set(digest, partial.receipts);
  for (const r of index.requests({archive: boundaries.map(row => row.id), boot: []})) {
    const matches = [...sources].filter(([, window]) => window.some(row => row.id === r.id));
    assert.equal(r.checkpointSha256, matches.map(([sha]) => sha).sort()[0]);
    assert.equal(sources.get(r.checkpointSha256)[r.receiptIndex].id, r.id);
  }
});
