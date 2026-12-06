// Offline benchmark. Policy choices precede observation of either diagnostic.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { AgentPool, ReceiptLog, hash } from "@metaharness/harness";
import { openLedger, checkOrder } from "../ledger.mjs";

const plans = ["archive", "boot"];
const worlds = ["stable", "switching", "quiet", "correlated"];
const candidates = [4, 12, 32];
const steps = 120;
const { instance } = await WebAssembly.instantiate(
  readFileSync(new URL("../policy.wasm", import.meta.url)),
);

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
function trace(world, seed) {
  const rng = random(seed);
  return Array.from({ length: steps }, (_, i) => {
    const phase = Math.floor(i / 24) % 2;
    let archiveRate = 0.025,
      bootRate = 0.55;
    if (world === "switching" && phase) {
      archiveRate = 0.65;
      bootRate = 0.03;
    }
    if (world === "quiet") {
      archiveRate = 0.012;
      bootRate = 0.025;
    }
    const common = world === "correlated" && rng() < 0.25;
    return {
      archive: rng() < archiveRate || common,
      boot: rng() < bootRate || common,
    };
  });
}
// Both checks always finish. The score is work before a failure is visible,
// or all six work units if the release passes.
function cost(first, outcome) {
  return outcome[first] ? (first === "archive" ? 1 : 5) : 6;
}
function predict(history, width) {
  let archive = 0,
    boot = 0;
  for (const obs of history.slice(-width)) {
    archive += Number(obs.archive);
    boot += Number(obs.boot);
  }
  const n = Math.min(history.length, width);
  return { archive: (archive + 1) / (n + 2), boot: (boot + 1) / (n + 2) };
}
export function decide(history, width) {
  const p = predict(history, width);
  return 5 * p.archive >= p.boot ? "archive" : "boot";
}
function experiment(seed, world, width) {
  const data = trace(world, seed),
    history = [];
  const pool = new AgentPool(
    plans.map((id) => ({ id, handles: ["audit"] })),
    { rng: random(seed + 10000) },
  );
  const db = openLedger(":memory:");
  const insert = db.prepare(
    "INSERT INTO jobs(id,mode,net,state,receipt) VALUES(?,'audit',0,'delivered',?)",
  );
  const totals = { archive: 0, boot: 0, shipped: 0, ucb: 0, lookahead: 0 };
  let brier = 0;
  try {
    for (let i = 0; i < data.length; i++) {
      const chosen = decide(history, width),
        predicted = predict(history, width);
      const ucb = pool.select("audit").id;
      const shipped = checkOrder(db, instance.exports)[0];
      const obs = data[i];
      const options = {
        archive: "archive",
        boot: "boot",
        shipped,
        ucb,
        lookahead: chosen,
      };
      for (const [method, first] of Object.entries(options))
        totals[method] += cost(first, obs);
      brier +=
        ((predicted.archive - Number(obs.archive)) ** 2 +
          (predicted.boot - Number(obs.boot)) ** 2) /
        2;
      pool.update(ucb, 1 - cost(ucb, obs) / 6);
      const id = "audit-" + seed + "-" + i;
      insert.run(
        id,
        JSON.stringify({
          id,
          evidence: { archive: { ok: !obs.archive }, boot: { ok: !obs.boot } },
        }),
      );
      history.push(obs);
    }
  } finally {
    db.close();
  }
  return { totals, brier };
}
function trainingCost(width) {
  let sum = 0;
  for (let seed = 1; seed <= 8; seed++)
    for (const world of worlds) {
      const history = [];
      for (const obs of trace(world, seed)) {
        sum += cost(decide(history, width), obs);
        history.push(obs);
      }
    }
  return sum;
}
export function simulate() {
  const training = candidates.map((width) => ({
    width,
    cost: trainingCost(width),
  }));
  const selected = training.reduce((a, b) => (a.cost <= b.cost ? a : b)).width;
  const byWorld = {};
  let totalGain = 0,
    wins = 0,
    ties = 0;
  const paired = Array.from({ length: 16 }, () => ({ gain: 0, baseline: 0 }));
  for (const world of worlds) {
    const totals = { archive: 0, boot: 0, shipped: 0, ucb: 0, lookahead: 0 };
    let brier = 0;
    for (let seed = 101; seed <= 116; seed++) {
      const trial = experiment(seed, world, selected);
      brier += trial.brier;
      for (const k of Object.keys(totals)) totals[k] += trial.totals[k];
      const gain = trial.totals.shipped - trial.totals.lookahead;
      paired[seed - 101].gain += gain;
      paired[seed - 101].baseline += trial.totals.shipped;
      totalGain += gain;
      wins += Number(gain > 0);
      ties += Number(gain === 0);
    }
    const n = steps * 16;
    byWorld[world] = {
      meanWork: Object.fromEntries(
        Object.entries(totals).map(([k, v]) => [k, v / n]),
      ),
      meanBrier: brier / n,
    };
  }
  // Resample whole seeds so all four worlds for a seed stay together.
  const bootstrap = random(72901),
    draws = [];
  for (let i = 0; i < 2000; i++) {
    let gain = 0,
      base = 0;
    for (let n = 0; n < paired.length; n++) {
      const p = paired[Math.floor(bootstrap() * paired.length)];
      gain += p.gain;
      base += p.baseline;
    }
    draws.push((100 * gain) / base);
  }
  draws.sort((a, b) => a - b);
  const gainPercent =
    (100 * totalGain) / paired.reduce((sum, p) => sum + p.baseline, 0);
  const interval95 = [draws[49], draws[1949]];
  const report = {
    schema: 1,
    gainPercent,
    interval95,
    training,
    selected,
    holdoutSeeds: [101, 116],
    steps,
    byWorld,
    totalGain,
    wins,
    ties,
    trials: worlds.length * 16,
  };
  const log = new ReceiptLog();
  log.append({
    runId: "rvm-simulation-v1",
    step: "select-window",
    agent: "simulator",
    model: "paired-order-cost",
    input: { candidates, trainSeeds: [1, 8] },
    output: training,
    costUsd: 0,
    latencyMs: 0,
    verdict: "pass",
  });
  log.append({
    runId: "rvm-simulation-v1",
    step: "held-out-evaluation",
    agent: "simulator",
    model: "paired-order-cost",
    input: { selected, worlds, steps, holdoutSeeds: report.holdoutSeeds },
    output: report,
    costUsd: 0,
    latencyMs: 0,
    verdict: "pass",
  });
  if (!log.verify().ok) throw Error("Simulation receipt chain failed");
  return { ...report, reportHash: hash(report), receipts: log.entries() };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(simulate(), null, 2));
