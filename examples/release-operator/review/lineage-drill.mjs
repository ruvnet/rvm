// Portable, network-free two-runner experiment. Only public artifacts cross hosts.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { hash } from "@metaharness/harness";
import {
  attest,
  challenge,
  evaluate,
  exportTrial,
  freeze,
  root,
  fitCandidate,
  reproduceCandidate,
} from "./lineage.mjs";
import { decide } from "./simulation.mjs";
import { loadReviewer } from "./index.mjs";
import { probe } from "../probe.mjs";
import { openLedger, checkOrder } from "../ledger.mjs";

const [action, dir] = process.argv.slice(2);
const save = (name, obj) =>
  writeFileSync(join(dir, name), JSON.stringify(obj, null, 2) + "\n", {
    flag: "wx",
  });
const load = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
function seat(role) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    identity: {
      steward: "fixture-" + role,
      publicKey: publicKey.export({ format: "pem", type: "spki" }),
    },
    sign: (data) => attest(role, data, privateKey),
  };
}
function incident(i) {
  // Frozen input, including the preceding observations and the failure schedule.
  return {
    fixture: "v1",
    index: i,
    history: Array.from({ length: 7 }, (_, j) => ({
      id: "case-" + i + "-prior-" + j,
      archive: false,
      boot: true,
    })),
    archive: { fail: i % 4 === 0, ms: 24 },
    boot: { fail: true, ms: 5 },
  };
}
function normalized(report) {
  return { archive: report.archive.ok, boot: report.boot.ok };
}
async function producer() {
  const lines = createInterface({ input: process.stdin })[
    Symbol.asyncIterator
  ]();
  console.log(JSON.stringify({ ready: true }));
  const { order, c } = JSON.parse((await lines.next()).value);
  const checks = {};
  for (const name of ["archive", "boot"])
    checks[name] = async () => {
      await wait(c[name].ms);
      if (c[name].fail) throw Error("fixture");
      return {};
    };
  const report = await probe(order, checks, (diagnostic, evidence) =>
    console.log(JSON.stringify({ type: "diagnostic", diagnostic, evidence })),
  );
  console.log(JSON.stringify({ type: "report", report }));
}
async function receive(c, order) {
  const worker = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "produce"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const exit = once(worker, "exit");
  const timeout = setTimeout(() => worker.kill(), 15000);
  try {
    const stream = createInterface({ input: worker.stdout })[
      Symbol.asyncIterator
    ]();
    assert.deepEqual(JSON.parse((await stream.next()).value), { ready: true });
    const start = process.hrtime.bigint();
    worker.stdin.end(JSON.stringify({ order, c }) + "\n");
    let first, report;
    for await (const line of stream) {
      const observed = process.hrtime.bigint();
      const msg = JSON.parse(line);
      if (
        msg.type === "diagnostic" &&
        !msg.evidence.ok &&
        c[msg.diagnostic].fail &&
        first === undefined
      )
        first = Number((observed - start) / 1000000n);
      if (msg.type === "report") report = msg.report;
    }
    assert.equal((await exit)[0], 0);
    assert.ok(report);
    return {
      submittedMs: 0,
      receivedMs: first ?? Number((process.hrtime.bigint() - start) / 1000000n),
      actionable: first !== undefined,
      correctOutputHash: hash(normalized(report)),
    };
  } finally {
    clearTimeout(timeout);
    worker.kill();
  }
}
if (action === "produce") await producer();
else if (action === "train") {
  mkdirSync(dir, { recursive: true });
  const trainer = seat("trainer");
  const trace = Array.from({ length: 64 }, (_, i) => {
    const obs = {
      version: 1,
      i,
      archive: i > 40,
      boot: i < 24,
      archiveMs: 24,
      bootMs: 5,
    };
    return {
      id: hash(obs),
      archive: obs.archive,
      boot: obs.boot,
      archiveMs: 24,
      bootMs: 5,
    };
  });
  const training = trainer.sign({ parent: hash(root), trace });
  save("training.json", training);
  save("candidate.json", trainer.sign(fitCandidate(root, training)));
  save("trainer.json", trainer.identity);
} else if (action === "evaluate") {
  const evaluator = seat("evaluator"),
    training = load("training.json"),
    trainer = load("trainer.json"),
    candidate = load("candidate.json");
  const enrollment = { trainer, evaluator: evaluator.identity };
  const child = reproduceCandidate(enrollment, root, training, candidate);
  const incidents = Array.from({ length: 8 }, (_, i) => incident(i));
  const cases = incidents.map((c) => ({
    id: hash(c),
    stratum: c.archive.fail ? "correlated" : "single",
    expectedOutputHash: hash({ archive: !c.archive.fail, boot: !c.boot.fail }),
  }));
  const spec = {
    parent: root,
    training,
    candidate,
    holdout: evaluator.sign({
      child: hash(child),
      challengeHash: hash(challenge),
      source: "fixture",
      cases,
    }),
  };
  const dbfile = join(dir, "lineage.sqlite");
  const trial = freeze(dbfile, enrollment, spec),
    pairs = [];
  const reviewer = await loadReviewer(process.env.RGI_POLICY);
  const { instance } = await WebAssembly.instantiate(
    readFileSync(new URL("../policy.wasm", import.meta.url)),
  );
  for (const [i, c] of incidents.entries()) {
    const db = openLedger(":memory:");
    let original;
    try {
      for (const { id, archive, boot } of c.history)
        db.prepare(
          "INSERT INTO jobs(id,mode,net,state,receipt) VALUES(?,'audit',0,'delivered',?)",
        ).run(
          id,
          JSON.stringify({
            id,
            evidence: { archive: { ok: !archive }, boot: { ok: !boot } },
          }),
        );
      original = checkOrder(db, instance.exports);
    } finally {
      db.close();
    }
    const first = decide(c.history, child.window),
      candidate = [first, first === "boot" ? "archive" : "boot"];
    const pair = { id: cases[i].id };
    for (const side of i % 2 ? ["child", "parent"] : ["parent", "child"]) {
      const plan = side === "child" ? candidate : original;
      reviewer(trial.id, plan, 0);
      pair[side] = await receive(c, plan);
    }
    pairs.push(pair);
  }
  const signed = evaluator.sign({ trial: trial.id, pairs });
  const result = evaluate(dbfile, enrollment, signed, reviewer);
  save("lineage-report.json", result);
  save("lineage-enrollment.json", enrollment);
  save("lineage-export.json", exportTrial(dbfile, trial.id));
  console.log(JSON.stringify(result));
} else throw Error("Usage: node lineage-drill.mjs train|evaluate DIR");
