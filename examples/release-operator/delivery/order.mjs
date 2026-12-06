// The release channel is data. The audit's checks, permissions and spending
// decisions live in the separately pinned operator.
import { createHash, createPublicKey, verify } from "node:crypto";
import { openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const regimes = ["stable", "reversal", "correlated", "quiet"];
const hash = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const windows = [2, 4, 8, 16, 32];
const priors = [1, 2, 4, 8];
const day = 86400;
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const source = "6a29fc3839db7443102218e99577ccd9d8126bf71daf7dd0e5b4a1de692fc87d";
const driver = "029e72c3ff6d25dff601883c0a2523015c0acf88e19c676a3cc23bb7239db37b";

function need(condition) {
  if (!condition) throw Error("Policy evidence rejected");
}
function keys(obj, names) {
  need(obj && typeof obj === "object" && !Array.isArray(obj));
  need(Object.keys(obj).sort().join(" ") === names.split(" ").sort().join(" "));
}
function int(n, lo, hi) {
  return Number.isSafeInteger(n) && n >= lo && n <= hi;
}
function json(path, limit) {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    need(st.isFile() && st.size > 0 && st.size <= limit);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function signedBytes(data) {
  function canonical(obj) {
    if (Array.isArray(obj)) return obj.map(canonical);
    if (!obj || typeof obj !== "object") return obj;
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, canonical(obj[k])]));
  }
  return Buffer.from("rvm-release-order-field-v1\n" + JSON.stringify(canonical(data)));
}
export function confirm(state, candidate) {
  const r = state.last?.result;
  need(state.schema === 1 && state.paused === false && state.last?.mode === "confirmation");
  need(state.last.sourceSha256 === source && state.last.driverSha256 === driver);
  need(r?.model === "paired-release-order-v1" && r.slot === state.lastSlot &&
    int(r.slot, 0, 0xffffffff) && r.creator === "rUv" && r.confirm_parent === true &&
    r.parent_id === candidate && r.candidate_id === candidate && state.parent === candidate &&
    r.episodes === 1250000 && r.validation_episodes === 250000 && r.arms === 8 &&
    r.steps_per_episode === 100 && r.policy_evaluations === 1000000000 && r.screen_pass === true);
  const name = "cost" + windows[candidate % 5] + "p" + priors[Math.floor(candidate / 5)];
  const i = r.arm_order.indexOf(name);
  need(i >= 3 && r.frozen_candidate === name && r.validation_total_modeled_ms.length === 8);
  const totals = r.validation_total_modeled_ms;
  need(totals.every(v => int(v, 1, 1e13)) && 4 * totals[i] <= 3 * Math.min(...totals.slice(0, 3)));
  need(r.gain_fraction >= 0.25 && r.max_gain_fraction_on_validation >= 0.25);
  const validIntervals = ["cold64","raw64","legacy4"].every(key => {
    const interval = r.paired_delta_95ci_ms[key];
    return Array.isArray(interval) && interval.length === 2 && interval.every(Number.isFinite) &&
      interval[0] <= interval[1] && interval[1] < 0;
  });
  need(validIntervals && r.strata?.length === 4 && regimes.every(regime => r.strata.some(s =>
    s.world === regime && s.episodes === 62500 && Number.isFinite(s.candidate_ms) &&
    Number.isFinite(s.baseline_ms) && s.candidate_ms > 0 && s.candidate_ms <= s.baseline_ms)));
}
function field(rows) {
  need(Array.isArray(rows) && int(rows.length, 100, 512));
  const seen = new Set();
  const groups = new Map(regimes.map(name => [name, { n: 0, baseline: 0, next: 0 }]));
  for (const row of rows) {
    keys(row, "incident regime baselineMs candidateMs correctBoth bothChecks interventionsBase interventionsNext revoked spendCents");
    need(hash.test(row.incident) && !seen.has(row.incident));
    seen.add(row.incident);
    const g = groups.get(row.regime);
    need(g && int(row.baselineMs, 1, 300000) && int(row.candidateMs, 1, 300000) &&
      row.correctBoth === true && row.bothChecks === true && row.revoked === false && row.spendCents === 0 &&
      int(row.interventionsBase, 0, 100) && int(row.interventionsNext, 0, row.interventionsBase));
    g.n++; g.baseline += row.baselineMs; g.next += row.candidateMs;
  }
  let base = 0, next = 0;
  for (const g of groups.values()) {
    need(g.n >= 8 && g.next <= g.baseline);
    base += g.baseline; next += g.next;
  }
  need(4 * next <= 3 * base);
}
export function validate(bytes, confirmation, trust, now) {
  const manifest = JSON.parse(bytes);
  const digest = sha(bytes);
  if (manifest.mode === "baseline") {
    keys(manifest, "schema mode");
    need(manifest.schema === 1);
    return { digest, status: "baseline" };
  }
  keys(manifest, "schema mode data signature");
  need(manifest.schema === 1 && manifest.mode === "field");
  const d = manifest.data;
  keys(d, "candidate previous confirmationCommit confirmationSha256 signer started ended expires protocol rows");
  need(int(d.candidate, 0, 19) && hash.test(d.previous) && commit.test(d.confirmationCommit) &&
    hash.test(d.confirmationSha256) && d.confirmationSha256 === sha(confirmation) &&
    d.protocol === "independent-paired-holdout-v1" && hash.test(d.signer));
  const pem = Object.hasOwn(trust, d.signer) && trust[d.signer];
  need(typeof pem === "string");
  const key = createPublicKey(pem);
  need(key.asymmetricKeyType === "ed25519" && sha(key.export({type:"spki",format:"der"})) === d.signer);
  need(typeof manifest.signature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(manifest.signature) &&
    verify(null, signedBytes(d), key, Buffer.from(manifest.signature, "base64")));
  const state = JSON.parse(confirmation);
  confirm(state, d.candidate);
  // Start strictly after the UTC confirmation hour has closed.
  need(int(d.started, (state.lastSlot + 1) * 3600, now) && int(d.ended, d.started, now) &&
    int(d.expires, now + 1, d.ended + 30 * day) && d.ended - d.started <= 30 * day);
  field(d.rows);
  return {status:"eligible", digest, candidate:d.candidate, previous:d.previous, expires:d.expires,
    confirmationCommit:d.confirmationCommit};
}
export function readChannel(manifest, confirmation, now = Math.floor(Date.now()/1000)) {
  try {
    const raw = json(manifest, 196608);
    const proof = confirmation ? json(confirmation, 32768) : Buffer.alloc(0);
    const trust = JSON.parse(readFileSync(new URL("./enrollment.json", import.meta.url)));
    return validate(raw, proof, trust, now);
  } catch { return {status:"rejected"}; }
}
export function select(channel, history, baseline, now = Math.floor(Date.now()/1000)) {
  if (channel.status !== "eligible") return {order:baseline, delivery:channel};
  const {candidate, digest, expires} = channel;
  const prior = history.filter(r => r.evidence.delivery?.digest === digest);
  const failed = prior.some(r => ["canary","active","rollback"].includes(r.evidence.delivery.status) &&
    (r.evidence.delivery.status === "rollback" || r.evidence.passed !== true));
  if (failed || now >= expires) return {order:baseline, delivery:{digest, status:"rollback"}};
  const width = windows[candidate % 5], p = priors[Math.floor(candidate / 5)];
  // Match the simulator's declared initial history and replace it with actual
  // paired observations as they arrive, oldest to newest.
  const recent = history.slice(-width).map(r => r.evidence);
  const missing = width - recent.length;
  let a = p + Math.min(23, missing), b = p;
  for (const e of recent) {
    if (!e.archive.ok) a++;
    if (!e.boot.ok) b++;
  }
  const order = 5 * a >= 24 * b ? ["archive","boot"] : ["boot","archive"];
  return {order, delivery:{digest, candidate, status:prior.length ? "active" : "canary"}};
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [manifest, confirmation, ...extra] = process.argv.slice(2);
  if (!manifest || extra.length) throw Error("Usage: node order.mjs MANIFEST [CONFIRMATION]");
  const result = readChannel(manifest, confirmation);
  console.log(JSON.stringify(result));
  if (result.status === "rejected") process.exitCode = 1;
}
