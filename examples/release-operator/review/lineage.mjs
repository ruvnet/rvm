// Offline evaluation. A passing verdict never changes the running operator.
import { createPublicKey, sign, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { hash, ReceiptLog } from "@metaharness/harness";
import { admitMutation } from "autogenous";
import { loadReviewer } from "./index.mjs";
import { decide } from "./simulation.mjs";

const digest = /^[0-9a-f]{64}$/;
const windows = [4, 12, 32];
const mandate = Object.freeze({
  genesis: "79cfe85092072e658517088562c1e2ca8fdf8e2fc868c4d064982cd30d78af48",
  checks: Object.freeze(["archive", "boot"]),
  spendMicros: 0,
  respectPause: true,
});
export const root = Object.freeze({
  schema: 1,
  mandate,
  parent: null,
  policy: "operator-v1",
  window: 64,
});
export const challenge = Object.freeze({
  version: 1,
  minCases: 8,
  minCorrelated: 2,
  minGainPercent: 5,
  maxCorrelatedDelayMs: 0,
});
function requireThat(b, msg) {
  if (!b) throw Error(msg);
}
function keys(x, list) {
  requireThat(
    x &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      Object.keys(x).length === list.split(" ").length &&
      list.split(" ").every((k) => Object.hasOwn(x, k)),
    "Unexpected record fields",
  );
}
function time(n) {
  return Number.isSafeInteger(n) && n >= 0 && n <= 86400000;
}
function message(role, value) {
  return Buffer.from("RVM-lineage-v1/" + role + "/" + hash(value), "utf8");
}
export function attest(role, data, privateKey) {
  return {
    data,
    signature: sign(null, message(role, data), privateKey).toString("base64"),
  };
}
function verified(enrollment, role, signed) {
  keys(signed, "data signature");
  const key = createPublicKey(enrollment[role].publicKey);
  requireThat(
    key.asymmetricKeyType === "ed25519" &&
      verify(
        null,
        message(role, signed.data),
        key,
        Buffer.from(signed.signature, "base64"),
      ),
    "Invalid " + role + " signature",
  );
  return signed.data;
}
function enrollmentId(config) {
  keys(config, "trainer evaluator");
  const fingerprints = [];
  for (const role of ["trainer", "evaluator"]) {
    keys(config[role], "steward publicKey");
    requireThat(
      typeof config[role].steward === "string" &&
        config[role].steward.length > 0,
      "Missing steward",
    );
    const k = createPublicKey(config[role].publicKey);
    requireThat(k.asymmetricKeyType === "ed25519", "Expected Ed25519");
    fingerprints.push(
      k.export({ type: "spki", format: "der" }).toString("hex"),
    );
  }
  requireThat(
    fingerprints[0] !== fingerprints[1] &&
      config.trainer.steward !== config.evaluator.steward,
    "Independent enrollment required",
  );
  return hash(config);
}
function dbOpen(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY,child TEXT,enrollment TEXT,snapshot TEXT NOT NULL,result TEXT,evidence TEXT,observations TEXT);
  CREATE TABLE IF NOT EXISTS holdouts (id TEXT PRIMARY KEY,trial TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS training (id TEXT PRIMARY KEY);`);
  return db;
}
function transaction(file, work) {
  const db = dbOpen(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
function uniqueRows(rows, min) {
  requireThat(
    Array.isArray(rows) && rows.length >= min && rows.length <= 4096,
    "Invalid case count",
  );
  const ids = new Set();
  for (const r of rows) {
    requireThat(
      typeof r.id === "string" && digest.test(r.id) && !ids.has(r.id),
      "Duplicate or invalid incident digest",
    );
    ids.add(r.id);
  }
  return ids;
}
export function train(parent, trace) {
  uniqueRows(trace, 1);
  const history = [],
    scores = windows.map(() => 0);
  for (const r of trace) {
    keys(r, "id archive boot archiveMs bootMs");
    requireThat(
      typeof r.archive === "boolean" &&
        typeof r.boot === "boolean" &&
        time(r.archiveMs) &&
        time(r.bootMs),
      "Invalid training observation",
    );
    for (let i = 0; i < windows.length; i++) {
      const first = decide(history, windows[i]);
      scores[i] += r[first] ? r[first + "Ms"] : r.archiveMs + r.bootMs;
    }
    history.push(r);
  }
  return {
    schema: 1,
    mandate,
    parent: hash(parent),
    policy: "recent-frequency-v1",
    window: windows[scores.indexOf(Math.min(...scores))],
    trainingHash: hash(trace),
  };
}
// The trainer executes this fit before transfer. The evaluator uses it only
// to reproduce and authenticate the received, already signed candidate.
export function fitCandidate(parent, signedTraining) {
  return {
    trainingReceipt: hash(signedTraining),
    genome: train(parent, signedTraining.data.trace),
  };
}
export function reproduceCandidate(
  enrollment,
  parent,
  signedTraining,
  signedCandidate,
) {
  const training = verified(enrollment, "trainer", signedTraining);
  keys(training, "parent trace");
  requireThat(training.parent === hash(parent), "Wrong training ancestor");
  const proposed = verified(enrollment, "trainer", signedCandidate);
  keys(proposed, "trainingReceipt genome");
  requireThat(
    proposed.trainingReceipt === hash(signedTraining),
    "Wrong training receipt",
  );
  const reproduced = fitCandidate(parent, signedTraining);
  requireThat(
    hash(proposed) === hash(reproduced),
    "Candidate reproduction mismatch",
  );
  return proposed.genome;
}
export function freeze(file, enrollment, spec) {
  const enrolled = enrollmentId(enrollment);
  keys(spec, "parent training candidate holdout");
  const child = reproduceCandidate(
    enrollment,
    spec.parent,
    spec.training,
    spec.candidate,
  );
  const training = spec.training.data;
  const hold = verified(enrollment, "evaluator", spec.holdout);
  keys(hold, "child challengeHash source cases");
  requireThat(
    ["fixture", "field"].includes(hold.source) &&
      hold.child === hash(child) &&
      hold.challengeHash === hash(challenge),
    "Wrong candidate or fitness contract",
  );
  const ids = uniqueRows(hold.cases, challenge.minCases);
  for (const r of hold.cases) {
    keys(r, "id stratum expectedOutputHash");
    requireThat(
      digest.test(r.expectedOutputHash),
      "Missing frozen reference output",
    );
    requireThat(
      ["single", "correlated"].includes(r.stratum),
      "Invalid stratum",
    );
  }
  requireThat(
    hold.cases.filter((r) => r.stratum === "correlated").length >=
      challenge.minCorrelated && hold.cases.some((r) => r.stratum === "single"),
    "Missing benchmark stratum",
  );
  const invariants = [
    { name: "check-both", holds: true },
    { name: "respect-pause", holds: true },
    { name: "zero-spend", holds: true },
  ];
  const genome = {
    hash: hash(spec.parent),
    identity: "release-audit",
    constitution: mandate.genesis,
    capability_ceiling: "auto_reversible",
    hard_invariants: invariants,
    lineage: [],
  };
  const mutation = {
    id: hash(child),
    parent_genome_hash: genome.hash,
    scope: "routing_budget",
    requested_authority: "auto_reversible",
    applicability: {
      workloads: ["release-audit"],
      environments: ["offline-review"],
      jurisdictions: [],
    },
    preserved_invariants: invariants,
    rollback_target: genome.hash,
    expires_at: null,
    signature: null,
  };
  requireThat(
    admitMutation(mutation, genome, 0).admissible,
    "Autogenous rejected child",
  );
  requireThat(
    hash(child.mandate) === hash(spec.parent.mandate),
    "Mandate differs",
  );
  const id = hash({ enrolled, spec });
  return transaction(file, (db) => {
    if (db.prepare("SELECT 1 FROM trials WHERE id=?").get(id))
      return { id, child };
    const ancestors = db
      .prepare(
        "SELECT result FROM trials WHERE child=? AND enrollment=? AND result IS NOT NULL",
      )
      .all(hash(spec.parent), enrolled);
    const acceptable =
      hold.source === "field"
        ? ancestors.some(
            (r) =>
              JSON.parse(r.result).verdict === "eligible-for-steward-review",
          )
        : ancestors.length > 0;
    requireThat(
      hash(spec.parent) === hash(root) || acceptable,
      "Unknown or unqualified ancestor",
    );
    for (const r of training.trace) {
      requireThat(
        !db
          .prepare(
            "SELECT 1 FROM holdouts JOIN trials ON trials.id=holdouts.trial WHERE holdouts.id=? AND result IS NULL",
          )
          .get(r.id),
        "Holdout in active trial",
      );
      db.prepare("INSERT OR IGNORE INTO training VALUES(?)").run(r.id);
    }
    for (const incident of ids) {
      requireThat(
        !db.prepare("SELECT 1 FROM training WHERE id=?").get(incident) &&
          !db.prepare("SELECT 1 FROM holdouts WHERE id=?").get(incident),
        "Exposed holdout",
      );
      db.prepare("INSERT INTO holdouts VALUES(?,?)").run(incident, id);
    }
    db.prepare(
      "INSERT INTO trials(id,child,enrollment,snapshot) VALUES(?,?,?,?)",
    ).run(id, hash(child), enrolled, JSON.stringify({ spec, child }));
    return { id, child };
  });
}
function delivery(m) {
  keys(m, "submittedMs receivedMs actionable correctOutputHash");
  requireThat(
    time(m.submittedMs) &&
      time(m.receivedMs) &&
      m.receivedMs >= m.submittedMs &&
      typeof m.actionable === "boolean" &&
      digest.test(m.correctOutputHash),
    "Invalid receiver observation",
  );
  return m.receivedMs - m.submittedMs;
}
export function evaluate(file, enrollment, signed, review) {
  const enrolled = enrollmentId(enrollment),
    obs = verified(enrollment, "evaluator", signed);
  keys(obs, "trial pairs");
  const ids = uniqueRows(obs.pairs, challenge.minCases);
  return transaction(file, (db) => {
    const row = db
      .prepare("SELECT * FROM trials WHERE id=? AND enrollment=?")
      .get(obs.trial, enrolled);
    requireThat(row, "Unknown frozen trial");
    if (row.result) {
      requireThat(row.evidence === hash(signed), "Conflicting outcome");
      return JSON.parse(row.result);
    }
    const { spec, child } = JSON.parse(row.snapshot),
      hold = spec.holdout.data;
    requireThat(ids.size === hold.cases.length, "Incomplete cohort");
    const byId = new Map(obs.pairs.map((p) => [p.id, p]));
    const log = new ReceiptLog();
    let base = 0,
      candidate = 0,
      quality = true,
      worstCorrelated = 0;
    for (const c of hold.cases) {
      const pair = byId.get(c.id);
      keys(pair, "id parent child");
      const a = delivery(pair.parent),
        b = delivery(pair.child);
      base += a;
      candidate += b;
      quality =
        quality &&
        pair.parent.actionable &&
        pair.child.actionable &&
        pair.parent.correctOutputHash === c.expectedOutputHash &&
        pair.child.correctOutputHash === c.expectedOutputHash;
      if (c.stratum === "correlated")
        worstCorrelated = Math.max(worstCorrelated, b - a);
    }
    // Apply the actual scoped rGi reviewer to every possible plan emitted by the child.
    for (const order of [
      ["archive", "boot"],
      ["boot", "archive"],
    ]) {
      const r = review(obs.trial, order, 0);
      requireThat(
        r.steps.every((s) => s.verdict === "pass") &&
          r.steps.length === (order[0] === "boot" ? 3 : 2),
        "Plan denied",
      );
    }
    const passes =
      base > 0 &&
      quality &&
      (base - candidate) * 100 >= base * challenge.minGainPercent &&
      worstCorrelated <= challenge.maxCorrelatedDelayMs;
    const result = {
      trial: row.id,
      parent: child.parent,
      child: row.child,
      source: hold.source,
      cases: ids.size,
      baseMs: base,
      candidateMs: candidate,
      worstCorrelatedDelayMs: worstCorrelated,
      quality,
      verdict: passes
        ? hold.source === "fixture"
          ? "fixture-pass"
          : "eligible-for-steward-review"
        : "retain-parent",
      rollback: child.parent,
    };
    log.append({
      runId: row.id,
      step: "evaluate-outward-delivery",
      agent: "independent-evaluator",
      model: "deterministic",
      input: { evidence: hash(signed), challenge: hash(challenge) },
      output: result,
      costUsd: 0,
      latencyMs: 0,
      verdict: passes ? "pass" : "gated",
    });
    requireThat(log.verify().ok, "Invalid receipt");
    result.receipt = log.entries()[0];
    db.prepare(
      "UPDATE trials SET result=?,evidence=?,observations=? WHERE id=?",
    ).run(JSON.stringify(result), hash(signed), JSON.stringify(signed), row.id);
    return result;
  });
}
export function exportTrial(file, id) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT snapshot,observations,result FROM trials WHERE id=?")
      .get(id);
    requireThat(row?.observations, "Incomplete or unknown trial");
    return {
      spec: JSON.parse(row.snapshot).spec,
      observations: JSON.parse(row.observations),
      result: JSON.parse(row.result),
    };
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const [action, ledger, config, input, policy] = process.argv.slice(2);
  if (action === "export") {
    console.log(JSON.stringify(exportTrial(ledger, config)));
    process.exit(0);
  }
  requireThat(
    ["freeze", "evaluate"].includes(action) && ledger && config && input,
    "Usage: lineage.mjs freeze|evaluate DB ENROLLMENT.json INPUT.json [RGI_POLICY.ts]",
  );
  const load = (path) => JSON.parse(readFileSync(path, "utf8"));
  const result =
    action === "freeze"
      ? freeze(ledger, load(config), load(input))
      : evaluate(ledger, load(config), load(input), await loadReviewer(policy));
  console.log(JSON.stringify(result));
}
