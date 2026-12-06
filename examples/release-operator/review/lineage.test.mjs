import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "@metaharness/harness";
import {
  attest,
  challenge,
  evaluate,
  exportTrial,
  freeze,
  root,
  fitCandidate,
} from "./lineage.mjs";
import { loadReviewer } from "./index.mjs";
const review = await loadReviewer(process.env.RGI_POLICY);

function fixture(stem = "first") {
  const keys = {},
    config = {};
  for (const role of ["trainer", "evaluator"]) {
    keys[role] = generateKeyPairSync("ed25519");
    config[role] = {
      steward: role + "-fixture",
      publicKey: keys[role].publicKey.export({ type: "spki", format: "pem" }),
    };
  }
  function signed(role, data) {
    return attest(role, data, keys[role].privateKey);
  }
  function prepare(prefix, parent = root) {
    const trace = Array.from({ length: 64 }, (_, i) => ({
      id: hash(prefix + "train" + i),
      archive: i > 40,
      boot: i < 24,
      archiveMs: 25,
      bootMs: 115,
    }));
    const cases = Array.from({ length: 10 }, (_, i) => ({
      id: hash(prefix + "incident" + i),
      stratum: i % 4 === 0 ? "correlated" : "single",
      expectedOutputHash: hash([prefix, i, "diagnostic result"]),
    }));
    const training = signed("trainer", { parent: hash(parent), trace });
    const candidate = signed("trainer", fitCandidate(parent, training));
    const child = candidate.data.genome;
    return {
      parent,
      training,
      candidate,
      holdout: signed("evaluator", {
        child: hash(child),
        source: "fixture",
        cases,
        challengeHash: hash(challenge),
      }),
    };
  }
  function observations(id, spec, ms) {
    const pairs = spec.holdout.data.cases.map((c, i) => {
      const result = {
        submittedMs: 0,
        receivedMs: 100,
        actionable: true,
        correctOutputHash: c.expectedOutputHash,
      };
      return {
        id: c.id,
        parent: { ...result },
        child: { ...result, receivedMs: ms(i) },
      };
    });
    return signed("evaluator", { trial: id, pairs });
  }
  return { config, prepare, observations, signed, spec: prepare(stem) };
}
function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(), "rvm-lineage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ledger.sqlite");
}

test("equal outward delivery retains the parent and consumes the holdout", (t) => {
  const db = ledger(t),
    f = fixture(),
    trial = freeze(db, f.config, f.spec);
  assert.deepEqual(freeze(db, f.config, f.spec), trial);
  const signed = f.observations(trial.id, f.spec, () => 100);
  const result = evaluate(db, f.config, signed, review);
  assert.equal(result.verdict, "retain-parent");
  assert.equal(result.baseMs, result.candidateMs);
  assert.deepEqual(evaluate(db, f.config, signed, review), result);
  assert.throws(
    () =>
      evaluate(
        db,
        f.config,
        f.observations(trial.id, f.spec, () => 1),
        review,
      ),
    /Conflicting/,
  );
  const next = f.prepare("child", trial.child);
  next.holdout = f.signed("evaluator", {
    ...next.holdout.data,
    cases: f.spec.holdout.data.cases,
  });
  assert.throws(() => freeze(db, f.config, next), /Exposed holdout/);
});

test("signed independent fixture replay survives export and detects tampering, scope and stratum regressions", (t) => {
  const db = ledger(t),
    f = fixture(),
    trial = freeze(db, f.config, f.spec);
  const signed = f.observations(trial.id, f.spec, () => 85);
  const tampered = structuredClone(signed);
  tampered.data.pairs[0].child.receivedMs = 1;
  assert.throws(() => evaluate(db, f.config, tampered, review), /signature/);
  const result = evaluate(db, f.config, signed, review);
  assert.equal(result.verdict, "fixture-pass");
  assert.equal(result.rollback, hash(root));
  assert.equal(result.quality, true);
  const transfer = exportTrial(db, trial.id),
    other = ledger(t),
    replay = freeze(other, f.config, transfer.spec);
  assert.equal(replay.id, trial.id);
  assert.deepEqual(
    evaluate(other, f.config, transfer.observations, review),
    transfer.result,
  );
  const child = f.prepare("next", trial.child),
    next = freeze(db, f.config, child);
  const loss = evaluate(
    db,
    f.config,
    f.observations(next.id, child, (i) => (i === 0 ? 101 : 50)),
    review,
  );
  assert.equal(loss.verdict, "retain-parent");
  assert.equal(loss.worstCorrelatedDelayMs, 1);
  const extra = {
    ...trial.child,
    mandate: { ...root.mandate, spendMicros: 1000 },
  };
  assert.throws(
    () => freeze(db, f.config, f.prepare("overspend", extra)),
    /Mandate differs/,
  );
  const bad = f.prepare("bad"),
    b = freeze(db, f.config, bad);
  const poor = f.observations(b.id, bad, () => 1).data;
  poor.pairs[0].child.correctOutputHash = hash("wrong");
  assert.equal(
    evaluate(db, f.config, f.signed("evaluator", poor), review).verdict,
    "retain-parent",
  );
});

test("signed identities, frozen truth, enrollment and training splits are mandatory", (t) => {
  const db = ledger(t),
    f = fixture();
  assert.throws(
    () => freeze(db, { ...f.config, evaluator: f.config.trainer }, f.spec),
    /Independent/,
  );
  const wrong = fixture();
  assert.throws(() => freeze(db, wrong.config, f.spec), /signature/);
  const mixed = structuredClone(f.spec.holdout.data);
  mixed.cases[0].id = f.spec.training.data.trace[0].id;
  assert.throws(
    () =>
      freeze(db, f.config, {
        ...f.spec,
        holdout: f.signed("evaluator", mixed),
      }),
    /Exposed/,
  );
  const frozen = freeze(db, f.config, f.spec);
  const missing = f.observations(frozen.id, f.spec, () => 90).data;
  missing.pairs.pop();
  assert.throws(
    () => evaluate(db, f.config, f.signed("evaluator", missing), review),
    /Incomplete/,
  );
});

test("trainer-fit candidate requires exact reproduction under the enrolled training key", (t) => {
  const db = ledger(t),
    f = fixture(),
    spec = f.spec;
  const other = fixture();
  for (const [candidate, regex] of [
    [other.signed("trainer", spec.candidate.data), /signature/],
    [
      f.signed("trainer", {
        ...spec.candidate.data,
        trainingReceipt: hash("different trace"),
      }),
      /training receipt/,
    ],
    [
      f.signed("trainer", {
        ...spec.candidate.data,
        genome: { ...spec.candidate.data.genome, window: 999 },
      }),
      /reproduction/,
    ],
    [
      f.signed("trainer", {
        ...spec.candidate.data,
        genome: {
          ...spec.candidate.data.genome,
          parent: hash("different parent"),
        },
      }),
      /reproduction/,
    ],
  ])
    assert.throws(() => freeze(db, f.config, { ...spec, candidate }), regex);
});
