// Offline replay of recorded diagnostic order. The only accepted duration is
// full per-check elapsedMs, measured from invocation through completion.
// Guest bootMs, review latency, and total job wall time have different scopes.
import { ReceiptLog, hash } from "@metaharness/harness";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const utf8 = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

const integerEvidence = new Map([
  ["generation", "checkpoint generation"], ["lastSlot", "checkpoint slot"],
  ["candidate", "field candidate"],
  ["bytes", "archive byte count"], ["bootMs", "guest startup time"]
]);

// JSON numbers can agree as binary64 but disagree as measurements. Retain
// decimal identity outside the scored objects, only for source comparisons.
const durationSources = new WeakMap();

function decimalKey(token) {
  const [mantissa, exponent = "0"] = token.toLowerCase().split("e");
  const fraction = mantissa.split(".")[1]?.length ?? 0;
  const digits = mantissa.replace(".", "").replace(/^0+/, "");
  let end = digits.length;
  while (end && digits[end - 1] === "0") end--;
  return digits.slice(0, end) + "e" + (Number(exponent) - fraction + digits.length - end);
}

function rememberDuration(object, field, value, key) {
  if (!durationSources.has(object)) durationSources.set(object, new Map());
  durationSources.get(object).set(field, {value, key});
}

export function durationKey(object, field) {
  const value = object[field];
  if (!Number.isFinite(value) || value <= 0) return value;
  const entry = durationSources.get(object)?.get(field);
  return entry?.value === value ? entry.key : decimalKey(String(value));
}

export function attachDuration(result, row, field) {
  result.elapsedMs = row[field];
  rememberDuration(result, "elapsedMs", row[field], durationKey(row, field));
}

// A joined copy may already have additional sidecar timings. Compare just
// the embedded measurements after checking the original object structure.
export function sameEmbeddedDurations(original, joined) {
  const review = original.evidence?.review;
  if (review?.version === 1 && Array.isArray(review.steps) &&
      review.steps.some((step, i) => workKey(step, "latencyMs") !==
        workKey(joined.evidence.review.steps[i], "latencyMs"))) return false;
  return ["archive", "boot"].every(check => {
    const result = original.evidence?.[check];
    return result?.elapsedMs === undefined ||
      workKey(result, "elapsedMs") === workKey(joined.evidence[check], "elapsedMs");
  });
}

export function parseReplaySource(bytes, roundedBootRows = new WeakSet(), roundedReceiptIndices) {
  const roundedEmbeddedDurations = new WeakSet();
  const source = typeof bytes === "string" ? bytes : utf8.decode(bytes);
  const roundedSchemas = new WeakSet();
  const roundedVersions = new WeakSet();
  const parsed = JSON.parse(source, function (key, value, context) {
    if (["elapsedMs", "archiveElapsedMs", "bootElapsedMs", "latencyMs"].includes(key) &&
        Number.isFinite(value) && value > 0 && (key === "latencyMs" || value <= maxDurationMs))
      rememberDuration(this, key, value, decimalKey(context.source));
    if ((key === "schema" || key === "version") && value === 1 && context.source !== "1") {
      // Among numbers that decode to one, exact decimal one has only a
      // single significant digit after removing leading and trailing zeros.
      const mantissa = context.source.split(/[eE]/, 1)[0];
      if (mantissa.replace(".", "").replace(/^0+|0+$/g, "") !== "1")
        (key === "schema" ? roundedSchemas : roundedVersions).add(this);
    }
    // A full check just below the guest startup floor can round up to
    // the same half millisecond. At that boundary the decimal orders match,
    // so compare significant digits before losing the original JSON token.
    if ((key === "elapsedMs" || key === "bootElapsedMs") &&
        value > 0 && value <= maxDurationMs && value % 1 === 0.5) {
      const mantissa = context.source.split(/[eE]/, 1)[0];
      const digits = mantissa.replace(".", "").replace(/^0+|0+$/g, "");
      if (digits < String(value * 10))
        (key === "elapsedMs" ? roundedEmbeddedDurations : roundedBootRows).add(this);
    }
    // Values rounding to the cap have the same decimal order of magnitude.
    // Compare their significant digits to distinguish either side of the limit.
    if (value === maxDurationMs && ["elapsedMs", "archiveElapsedMs", "bootElapsedMs"].includes(key)) {
      const mantissa = context.source.split(/[eE]/, 1)[0];
      const digits = mantissa.replace(".", "").replace(/^0+|0+$/g, "");
      if (digits > String(maxDurationMs).replace(/0+$/, "")) {
        const error = Error("Invalid full check duration");
        error.durationAboveLimit = {key, maximumMs: maxDurationMs};
        throw error;
      }
    }
    // JSON numbers below the binary64 range round to zero before scoring.
    if (value === 0 && /^[^eE]*[1-9]/.test(context.source)) {
      if (key === "receiptIndex") roundedReceiptIndices?.add(this);
      if (["elapsedMs", "archiveElapsedMs", "bootElapsedMs"].includes(key)) {
        const error = Error("Full check duration underflow");
        error.durationUnderflow = {key};
        throw error;
      }
      if (key === "generation" || key === "lastSlot" || key === "candidate")
        throw Error("Fractional " + integerEvidence.get(key));
      if (key === "bootMs" || key === "latencyMs")
        throw Error("Diagnostic evidence timing underflow");
      if (["actualMoneyMovedCents", "simulatedNetCents", "simulatedCostCents", "costUsd"].includes(key))
        throw Error("Audit cost underflow");
    }
    // Fractional source literals can round to a valid integer in binary64.
    const timingIndex = key === "receiptIndex" && roundedReceiptIndices;
    if ((integerEvidence.has(key) || timingIndex) && value !== 0 && Number.isSafeInteger(value)) {
      const [mantissa, exponent = "0"] = context.source.toLowerCase().split("e");
      const fractionDigits = mantissa.split(".")[1]?.length ?? 0;
      const trailingZeros = mantissa.replace(".", "").match(/0*$/)[0].length;
      if (Number(exponent) + trailingZeros < fractionDigits) {
        if (timingIndex) roundedReceiptIndices.add(this);
        else throw Error("Fractional " + integerEvidence.get(key));
      }
    }
    return value;
  });
  // JSON.parse validates the grammar but keeps only the last duplicate member.
  // Scan the original valid tokens, so escaped names compare by decoded value.
  const objects = [];
  const tokens = /[{}]|("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?/g;
  for (const [token, quoted, colon] of source.matchAll(tokens)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (colon) {
      const name = JSON.parse(quoted);
      const members = objects.at(-1);
      if (members.has(name)) {
        const error = new SyntaxError("Duplicate JSON member in replay source");
        error.code = "ERR_REPLAY_DUPLICATE_MEMBER";
        throw error;
      }
      members.add(name);
    }
  }
  if (Array.isArray(parsed?.receipts)) {
    if (roundedSchemas.has(parsed)) throw Error("Fractional checkpoint schema");
    for (const receipt of parsed.receipts) {
      const boot = receipt?.evidence?.boot;
      if (roundedEmbeddedDurations.has(boot) && Number.isSafeInteger(boot.bootMs) &&
          boot.elapsedMs === boot.bootMs - 0.5)
        throw Error("Full boot duration is inconsistent with recorded guest startup");
      if (roundedVersions.has(receipt)) throw Error("Unsupported audit receipt version");
      if (roundedVersions.has(receipt?.evidence?.review)) throw Error("Unsupported diagnostic review version");
    }
  }
  return parsed;
}

// SHA256 of the rGi policy used by the pinned release operator.
const reviewedPolicyDigest = "b00a48aafd1b1d70ed968085b57eaa171cb2294cd69925143a665d269b33a5a5";
// Canonical hashes of the two fixed rGi decision inputs in the pinned QA reviewer.
const reviewInputDigest = {
  archive: "43f021c2063178af9bd6156b005cd906715cc4c48cf7510a6bdaa792996fb012",
  boot: "1a84bc693836cc61244d08938d05dce2390d80299eb9814f6d0b8636bc5e9277"
};
const admittedReorderDigest = hash({admissible: true});
const allowedDecisionDigest = hash({allowed: true, reason: "allowed"});
// Exact SHA256 of the commissioned ADR 162 baseline manifest.
const baselineManifestDigest = "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e";
// Digest of PURPOSE.md at the trusted QA operator revision.
const auditPurposeDigest = "45d7822c8b37f08ee4bce080347bef2a58321980a28385f51d5616f8217d9cec";
const failureCategory = {archive: "Archive verification failed", boot: "Guest boot verification failed"};
// Archive identity recorded by probe.mjs at the commissioned operator pin.
const archiveFixture = {
  sha256: "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382",
  bytes: 4459466,
  runtime: "rust-wasmi-wasip1"
};
// probe.mjs returns these fields only after a successful diagnostic.
const successFields = {archive: Object.keys(archiveFixture), boot: ["debianVersion", "bootMs"]};
const maxDurationMs = 86400000;
export const v1Costs = Object.freeze({archive: 24, boot: 5});

export function v1ReportingDelayMs(evidence, first) {
  const second = first === "archive" ? "boot" : "archive";
  return v1Costs[first] + (evidence[first].ok ? v1Costs[second] : 0);
}

export function replay(checkpoint) {
  if (checkpoint?.schema !== 1 || !Array.isArray(checkpoint.receipts) ||
      !checkpoint.receipts.length || checkpoint.receipts.length > 64)
    throw Error("Expected 1 to 64 retained audit receipts");
  if (Object.hasOwn(checkpoint, "paused") && typeof checkpoint.paused !== "boolean")
    throw Error("Invalid checkpoint pause flag");
  const {receipts, generation, lastSlot} = checkpoint;
  if (Object.hasOwn(checkpoint, "generation") &&
      (!Number.isSafeInteger(generation) || receipts.length !== Math.min(generation, 64)))
    throw Error("Declared generation differs from retained checkpoint history");
  if (Object.hasOwn(checkpoint, "lastSlot") &&
      (!Number.isSafeInteger(lastSlot) || receipts.at(-1)?.id !== "audit-" + lastSlot))
    throw Error("Declared last slot differs from retained checkpoint history");
  const generationById = generation === undefined ? undefined : new Map(
    receipts.map((row, index) => [row?.id, generation - receipts.length + index + 1])
  );
  return replayReceipts(receipts, -1, {singleRetainedHistory: generation !== undefined && lastSlot !== undefined, generationById});
}

// With fixed durations, a failing second check can report sooner if moved first.
export function maximumFixedDurationSavingMs(first, second) {
  if (second.ok) return 0;
  return Math.max(0, first.elapsedMs - (first.ok ? 0 : second.elapsedMs));
}

// The measured guest startup is nested within the full check and rounded to milliseconds.
export function bootDurationLowerMs(boot) {
  return boot.elapsedMs ?? Math.max(0, (boot.bootMs ?? 0) - 0.5);
}

// Neumaier compensation preserves small residuals when paired gains and losses cancel.
export function sumPairedDeltas(deltas) {
  let sum = 0;
  let correction = 0;
  for (const delta of deltas) {
    const next = sum + delta;
    correction += Math.abs(sum) >= Math.abs(delta)
      ? (sum - next) + delta
      : (delta - next) + sum;
    sum = next;
  }
  return sum + correction;
}

const fieldWindows = [2, 4, 8, 16, 32];
const fieldPriors = [1, 2, 4, 8];

function emptyOrderCoverage() {
  return {archive: {recorded: 0, timed: 0}, boot: {recorded: 0, timed: 0}};
}

function emptyOutcomeCoverage() {
  return {
    bothPassed: emptyOrderCoverage(), archiveFailedOnly: emptyOrderCoverage(),
    bootFailedOnly: emptyOrderCoverage(), bothFailed: emptyOrderCoverage()
  };
}

function diagnosticOutcome(evidence) {
  return evidence.archive.ok
    ? (evidence.boot.ok ? "bothPassed" : "bootFailedOnly")
    : (evidence.boot.ok ? "archiveFailedOnly" : "bothFailed");
}

// Minimum evidence for one descriptive comparison per observed outcome.
// Each receipt covers only its recorded order. A missing order cannot be
// recovered by timing the other one. Full scoring still needs every pair.
function orderComparisonRecovery(receipts, missingByCheck) {
  // Count the same fields that the corresponding request list exposes.
  // Failure reporting stops at the first failure even though both probes run.
  const needed = new Map();
  for (const ids of Object.values(missingByCheck)) {
    for (const id of ids) needed.set(id, (needed.get(id) ?? 0) + 1);
  }
  const cheapest = {};
  const checks = ["archive", "boot"];
  for (const {id, evidence} of receipts) {
    const outcome = diagnosticOutcome(evidence);
    const first = evidence.order[0];
    const count = needed.get(id) ?? 0;
    const group = cheapest[outcome] ??= {};
    // Validated receipts are chronological. Keep the earliest on ties.
    if (!group[first] || count < group[first].count) group[first] = {id, count};
  }

  const plans = {};
  for (const [outcome, group] of Object.entries(cheapest)) {
    const missingFirstChecks = checks.filter(check => !group[check]);
    const plan = {missingFirstChecks, minimumAdditionalTimings: null, timingRequestIds: []};
    if (!missingFirstChecks.length) {
      plan.minimumAdditionalTimings = group.archive.count + group.boot.count;
      // Resolve IDs through the matching full or failure delay request list.
      for (const check of checks) {
        if (group[check].count) plan.timingRequestIds.push(group[check].id);
      }
    }
    plans[outcome] = plan;
  }
  return plans;
}

function recordOutcomeCoverage(coverage, evidence, first, timed) {
  const cell = coverage[diagnosticOutcome(evidence)][first];
  cell.recorded++;
  if (timed) cell.timed++;
}

export function validateDeliveryHistory(receipts, singleRetainedHistory = false, generationById) {
  const candidateByDigest = new Map();
  const lastFence = new Map();
  const lastFieldReceipt = new Map();
  let previousGeneration;
  let previousSlot;
  let consecutive = 0;
  for (const [index, receipt] of receipts.entries()) {
    const slot = Number(receipt.id.slice(6));
    // There is no room for an intervening commit between consecutive occupied slots.
    const generation = generationById?.get(receipt.id) ??
      (previousGeneration !== undefined && slot === previousSlot + 1 ? previousGeneration + 1 : undefined);
    // The ledger commits at most once per slot. Either clock can prove adjacency.
    const adjacent = slot === previousSlot + 1 ||
      (generation !== undefined && generation === previousGeneration + 1);
    consecutive = adjacent ? consecutive + 1 : 1;
    previousSlot = slot;
    previousGeneration = generation;
    const e = receipt.evidence;
    if (!e.delivery) continue;
    const {status, digest, candidate} = e.delivery;
    const fence = lastFence.get(digest);
    const admitted = status === "canary" || status === "active";
    const retained = entry => entry && (singleRetainedHistory || slot - entry.slot <= 64 ||
      (generation !== undefined && entry.generation !== undefined && generation - entry.generation <= 64));
    function previousWindow(width) {
      const count = generation === undefined ? width : Math.min(width, generation - 1);
      const start = Math.max(0, index - count);
      const recent = receipts.slice(start, index);
      // A receipt known to be inside the window also places all later receipts inside it.
      const firstKnown = recent.findIndex((row, offset) =>
        singleRetainedHistory || index - (start + offset) < consecutive || slot - Number(row.id.slice(6)) <= width ||
        generation - generationById?.get(row.id) <= width);
      return {count, known: firstKnown < 0 ? [] : recent.slice(firstKnown)};
    }
    if (!admitted) {
      const bootFirst = e.order[0] === "boot";
      const recent = previousWindow(3);
      const archiveFailures = rows => rows.filter(row => !row.evidence.archive.ok && row.evidence.boot.ok).length;
      if (bootFirst && archiveFailures(recent.known) >= 2)
        throw Error("Incumbent boot-first order contradicts recent archive-only failures");
      // The pinned learner needs three boot-only failures in training and two
      // in holdout. Give every unseen predecessor the most favorable outcome.
      const {count, known} = previousWindow(64);
      const training = {minimum: 3, bootOnly: 0, penalty: 0};
      const holdout = {minimum: 2, bootOnly: 0, penalty: 0};
      for (const {id, evidence} of known) {
        if (evidence.archive.ok && evidence.boot.ok) continue;
        const cohort = createHash("sha256").update(id).digest()[0] % 4 === 0 ? holdout : training;
        if (evidence.archive.ok) cohort.bootOnly++;
        else cohort.penalty += evidence.boot.ok ? 5 : 4;
      }
      const unseen = count - known.length;
      if (bootFirst && training.bootOnly + holdout.bootOnly + unseen < 5)
        throw Error("Incumbent boot-first order requires five boot-only failures");
      // Each additional boot-only failure can help just one cohort. The
      // pinned learner requires a strict cost improvement in each.
      const deficit = cohort => Math.max(0, Math.max(cohort.minimum, cohort.penalty + 1) - cohort.bootOnly);
      const missing = deficit(training) + deficit(holdout);
      if (bootFirst && missing > unseen)
        throw Error("Incumbent boot-first order contradicts cohort outcomes");
      if (!bootFirst) {
        // An unseen archive-only failure adds the largest possible penalty.
        const stillFavorsBoot = cohort => cohort.bootOnly >= cohort.minimum &&
          cohort.bootOnly > cohort.penalty + 5 * unseen;
        const recentKnown = unseen === 0 ? known.slice(-3) : recent.known;
        const reversalPossible = archiveFailures(recentKnown) + recent.count - recentKnown.length >= 2;
        if (!reversalPossible && stillFavorsBoot(training) && stillFavorsBoot(holdout))
          throw Error("Incumbent archive-first order contradicts boot-favoring history");
      }
    }
    if (admitted) {
      const width = fieldWindows[candidate % 5];
      const {count: previousCount, known} = previousWindow(width);
      if (candidateByDigest.has(digest) && candidateByDigest.get(digest) !== candidate)
        throw Error("Conflicting candidates for one recorded field manifest");
      // Missed audit slots do not evict a receipt. A later admission still sees
      // a failure in any of the previous 64 generations.
      if (retained(fence))
        throw Error("Field admission contradicts a retained failure or rollback");
      if (status === "canary" && retained(lastFieldReceipt.get(digest)))
        throw Error("Repeated canary contradicts a retained field receipt");
      // The operator calls a digest active only if it appeared in its prior 64 receipts.
      // A partial snapshot can establish absence only with a complete predecessor window.
      const needed = generation === undefined ? 64 : Math.min(64, generation - 1);
      if (status === "active" && consecutive - 1 >= needed &&
          !receipts.slice(index - needed, index).some(row => row.evidence.delivery?.digest === digest))
        throw Error("Recorded active manifest has no prior receipt in the operator history");
      const unknown = previousCount - known.length;
      const prior = fieldPriors[Math.floor(candidate / 5)];
      let archive = prior + Math.min(23, width - previousCount);
      let boot = prior;
      for (const row of known) {
        if (!row.evidence.archive.ok) archive++;
        if (!row.evidence.boot.ok) boot++;
      }
      // Give each possible order its most favorable assignment of missing outcomes.
      const possible = e.order[0] === "archive"
        ? 5 * (archive + unknown) >= 24 * boot
        : 5 * archive < 24 * (boot + unknown);
      if (!possible) throw Error("Recorded field order contradicts the candidate history");
      candidateByDigest.set(digest, candidate);
    }
    if (admitted || status === "rollback")
      lastFieldReceipt.set(digest, {slot, generation: generation ?? lastFieldReceipt.get(digest)?.generation});
    if (status === "rollback" || (admitted && (e.archive?.ok === false || e.boot?.ok === false)))
      lastFence.set(digest, {slot, generation: generation ?? fence?.generation});
  }
}

// Each ledger generation consumes the prior checkpoint before probing.
// Unanchored research samples can overlap, so slot order alone is insufficient.
function appendMinimumWork(terms, evidence) {
  if (evidence.review?.version === 1)
    for (const step of evidence.review.steps) terms.push(step.latencyMs);
  terms.push(evidence.archive.elapsedMs ?? 0, bootDurationLowerMs(evidence.boot));
}

// A raw JSON token is a decimal measurement. A caller passing a Number
// directly instead supplies a binary fraction. Preserve that value exactly:
// n / 2^k = (n * 5^k) / 10^k, with k bounded by binary64 precision and range.
function workKey(object, field, fallback = 0) {
  const value = object[field] ?? fallback;
  if (!value) return null;
  const source = durationSources.get(object)?.get(field);
  if (source?.value === value) return source.key;
  if (Number.isInteger(value)) return decimalKey(String(value));
  const [whole, fraction] = value.toString(2).split(".");
  const numerator = BigInt("0b" + whole + fraction);
  return String(numerator * 5n ** BigInt(fraction.length)) + "e-" + fraction.length;
}

// Bind the exact value used by the cutoff. Preserve the historic numeric
// encoding when its JSON spelling denotes precisely the same duration.
export function boundDuration(record, field = "elapsedMs") {
  const value = record[field];
  if (!value) return value;
  const key = workKey(record, field);
  return key === decimalKey(String(value)) ? value : key;
}

// Completion timestamps define exclusive integer millisecond endpoints.
// Compensating binary64 addition cannot undo rounding of the source tokens.
// Accumulate nonnegative decimal work by column, retaining fractional carry
// between audits. Use for timing comparisons only, never v1 scores.
function workClock(whole = 0, fraction = []) {
  function add(key, sign = 1) {
    if (!key) return;
    const [digits, exponent] = key.split("e");
    const point = digits.length + Number(exponent);
    if (point > 0) whole += sign * Number(digits.slice(0, point).padEnd(point, "0"));
    let carry = 0;
    for (let i = digits.length - point - 1; i >= 0; i--) {
      const sum = (fraction[i] ?? 0) + sign * Number(digits[point + i] ?? 0) + carry;
      // Borrow across columns when comparing two exact timing gaps.
      carry = Math.floor(sum / 10);
      fraction[i] = sum - 10 * carry;
    }
    whole += carry;
    while (fraction.at(-1) === 0) fraction.pop();
  }
  function chargeCheck(e, check, sign = 1) {
    add(workKey(e[check], "elapsedMs", check === "boot" ? bootDurationLowerMs(e.boot) : 0), sign);
  }
  function charge(e, sign = 1) {
    if (e.review?.version === 1)
      for (const step of e.review.steps) add(workKey(step, "latencyMs"), sign);
    chargeCheck(e, "archive", sign);
    chargeCheck(e, "boot", sign);
  }
  function compare(ms) {
    return whole === ms ? Math.sign(fraction.length) : Math.sign(whole - ms);
  }
  function gap([high, low], sign = 1) {
    add(high, sign);
    add(low, -sign);
  }
  // Borrowing leaves a floor and a nonnegative fraction without trailing
  // zeros. Their lexicographic order is exact, even for negative margins.
  function parts() {
    return {whole, digits: fraction.join("")};
  }
  return {charge, chargeCheck, compare, gap, parts, copy: () => workClock(whole, fraction.slice())};
}

// Measured archive-first delay minus boot-first delay. A check contributes
// its duration only if the other check fails. Review time cancels. Keep
// the two signs separately so even a negative residual rounds only once.
export function trainingDifference(receipts) {
  return orderDifferenceTotals(receipts)();
}

function applyOrderDifference(e, a, b, sign) {
  if (!e.boot.ok) {
    a.chargeCheck(e, "archive", sign);
    b.chargeCheck(e, "archive", -sign);
  }
  if (!e.archive.ok) {
    a.chargeCheck(e, "boot", -sign);
    b.chargeCheck(e, "boot", sign);
  }
}

// Sum once. For each omission subtract its contribution from a copy
// before rounding, including when a missing check is at its timing floor.
function orderDifferenceTotals(receipts) {
  const forward = workClock(), reverse = workClock();
  for (const row of receipts) applyOrderDifference(row.evidence, forward, reverse, 1);
  return omitted => {
    if (!omitted) return readDifference(forward, reverse);
    const a = forward.copy(), b = reverse.copy();
    applyOrderDifference(omitted.evidence, a, b, -1);
    return readDifference(a, b);
  };
}

function compareClockParts({whole, digits}, other) {
  return Math.sign(whole - other.whole) ||
    (digits === other.digits ? 0 : digits < other.digits ? -1 : 1);
}

function readDifference(forward, reverse) {
  const sign = forward.compare(0);
  const {whole, digits} = forward.parts();
  return {
    whole, digits, sign,
    selected: sign <= 0 ? "archiveFirst" : "bootFirst",
    compare: other => compareClockParts({whole, digits}, other),
    milliseconds() {
      const magnitude = sign < 0 ? reverse.parts() : {whole, digits};
      return sign * Number(magnitude.whole + "." + magnitude.digits);
    }
  };
}

// A training audit cannot finish before its slot opens plus the recorded
// work, or before its timestamp floor. Keep the latest of those bounds
// without adding fractional durations to an epoch timestamp.
export function trainingCutoff(receipts) {
  let latestStart, latestWork;
  let recorded = -Infinity;
  for (const {id, verifiedAt, evidence} of receipts) {
    if (verifiedAt) recorded = Math.max(recorded, Date.parse(verifiedAt));
    const start = Number(id.slice(6)) * 21600000;
    const difference = workClock();
    difference.charge(evidence);
    if (latestWork) difference.charge(latestWork, -1);
    if (!latestWork || difference.compare(latestStart - start) > 0) {
      latestStart = start;
      latestWork = evidence;
    }
  }
  let cutoff = workClock();
  cutoff.charge(latestWork);
  if (cutoff.compare(recorded - latestStart) < 0) {
    latestStart = recorded;
    cutoff = workClock();
  }

  // ISO timestamps omit a fractional millisecond. The first result must
  // precede the end of that millisecond minus the second check. For the
  // audit start, reserve both probes and the sequential review steps.
  function overlaps(end, evidence, firstResult) {
    const clock = cutoff.copy();
    if (firstResult) clock.chargeCheck(evidence, evidence.order[1]);
    else clock.charge(evidence);
    return clock.compare(end + 1 - latestStart) >= 0;
  }
  return {
    completion: end => cutoff.compare(end - latestStart) >= 0,
    firstResult: (end, evidence) => overlaps(end, evidence, true),
    start: (end, evidence) => overlaps(end, evidence, false)
  };
}

// Build the exact minimum only when a comparison needs it. Each
// hypothetical ordering gets its own copy of the same remaining budget.
function minimumClock(receipts, begin, end) {
  let clock;
  return () => {
    if (!clock) {
      clock = workClock();
      for (let i = begin; i <= end; i++) clock.charge(receipts[i].evidence);
    }
    return clock.copy();
  };
}

// A pooled scoring window can omit the rows which constrain its timing.
// Associate the original ledger geometry with the replay, not the receipts.
const orderWindowsByLedger = new WeakMap();

// A backwards clock makes the timeline unreliable for replay. Compare known
// completions in ledger order, allowing ties at the recorded resolution.
function recordLedgerLimits(receipts, ledgerLimits) {
  const startDelays = new Map();
  const windows = new Map();
  orderWindowsByLedger.set(ledgerLimits, windows);
  const accumulated = workClock(), prefix = [accumulated.parts()];
  let previous, anchor, begin;
  // Keep elapsed terms separate from epoch milliseconds. Rounding each
  // completion independently would give each audit another millisecond.
  const work = [];
  let clock = workClock();
  for (const [index, {id, verifiedAt, evidence}] of receipts.entries()) {
    const start = Number(id.slice(6)) * 21600000;
    // On equality the preceding work reaches the slot opening exactly.
    // Any extra duration still delays this audit, so keep the same pool.
    if (!anchor || clock.compare(start - anchor.time) < 0) {
      anchor = {id, time: start};
      begin = index;
      work.length = 0;
      clock = workClock();
    }
    startDelays.set(id, {anchor, begin, earlier: [...work]});
    accumulated.charge(evidence);
    prefix.push(accumulated.parts());
    appendMinimumWork(work, evidence);
    clock.charge(evidence);
    if (verifiedAt === undefined) continue;
    const time = Date.parse(verifiedAt);
    if (previous && time < previous.time) {
      const error = Error("Audit completion precedes an earlier ledger entry");
      error.timingInterval = {reason: "completion-order", previousReceiptId: previous.id, receiptId: id};
      throw error;
    }
    // The true completion lies in [time, time + 1). Carry the later of
    // the timestamp floor and earliest feasible completion to the next row.
    if (clock.compare(time + 1 - anchor.time) >= 0) {
      const error = Error("Sequential audit work exceeds the completion interval");
      error.timingInterval = {reason: "sequential-overlap", previousReceiptId: anchor.id, receiptId: id};
      throw error;
    }
    previous = {id, time};
    if (clock.compare(time - anchor.time) < 0) {
      anchor = previous;
      begin = index + 1;
      work.length = 0;
      clock = workClock();
    }
  }

  // Subtract the minimum work up to each boundary. In this time
  // coordinate only extra probe durations occupy space. Keep decimal
  // precision through the subtraction, including half ms startup floors.
  const places = Math.max(1, ...prefix.map(p => p.digits.length));
  const unit = 10n ** BigInt(places);
  const offsets = prefix.map(({whole, digits}) =>
    BigInt(whole) * unit + BigInt(digits.padEnd(places, "0")));

  // Walk back from the tightest known completion. Its exclusive millisecond
  // endpoint applies once to the whole sequence, including untimestamped rows.
  let deadline, budget, endIndex;
  const laterWork = [];
  let laterClock = workClock();
  for (let index = receipts.length - 1; index >= 0; index--) {
    const {id, verifiedAt, evidence} = receipts[index];
    if (verifiedAt !== undefined) {
      const time = Date.parse(verifiedAt);
      // A tied earlier deadline is already implied by the later one.
      // Splitting here would spend the same fractional millisecond twice.
      if (deadline === undefined || laterClock.compare(deadline - time) < 0) {
        deadline = time;
        endIndex = index;
        budget = undefined;
        laterWork.length = 0;
        laterClock = workClock();
      }
    }
    if (deadline === undefined) continue;
    laterClock.charge(evidence);
    const {anchor: startAnchor, begin: startIndex, earlier} = startDelays.get(id);
    const start = Number(id.slice(6)) * 21600000;
    windows.set(id, {
      start: BigInt(startAnchor.time) * unit - offsets[startIndex],
      end: BigInt(deadline + 1) * unit - offsets[endIndex + 1],
      unit, places
    });
    if (!earlier.length && !laterWork.length && startAnchor.time === start) {
      // An isolated receipt already has its own slot limit.
      appendMinimumWork(laterWork, evidence);
      continue;
    }
    const reserved = [startAnchor.time - start, ...earlier, ...laterWork];
    appendMinimumWork(laterWork, evidence);
    // Between the same start anchor and deadline every probe draws from
    // one pool, including work outside the selected scoring window.
    if (budget?.anchor !== startAnchor) {
      const minimum = [...earlier, ...laterWork];
      const duration = deadline + 1 - startAnchor.time;
      // Reserve the same source decimals for aggregate bounds and tie tests,
      // including measured work outside the selected window.
      const tieClock = minimumClock(receipts, startIndex, endIndex);
      budget = {anchor: startAnchor, slack: remainingMs(duration, tieClock()), tieClock, minimum, duration};
    }
    ledgerLimits.set(id, {elapsedMs: deadline - start, reserved, budget});
  }
}

function* generationIntervals(receipts, generations) {
  if (!generations) return;
  // Slot and receipt indices start at zero. The first committed receipt is generation one.
  let previousAnchor = {index: -1, generation: 0, slot: -1};
  for (const [index, row] of receipts.entries()) {
    const generation = generations.get(row.id);
    if (generation === undefined) continue;
    const slot = Number(row.id.slice(6));
    // Each observed receipt between anchors already consumes one generation,
    // including partial records outside the requested window.
    const unseen = generation - previousAnchor.generation - (index - previousAnchor.index);
    // At most one audit can commit per slot. Equal anchor distances in
    // generation and slot therefore prove every intervening slot committed.
    const skippedSlots = (slot - generation) - (previousAnchor.slot - previousAnchor.generation);
    yield {left: previousAnchor.slot, right: slot, unseen, skippedSlots};
    previousAnchor = {index, generation, slot};
  }
}

// Compare consecutive retained records before filtering. A missing startup
// or a change of plan or reported Debian version breaks the comparison.
// A slot gap gives only a net change between endpoints, never a measurement
// of a single interval.
function* guestStartupPairs(receipts) {
  for (let i = 1; i < receipts.length; i++) {
    const {id: from, evidence: a} = receipts[i - 1];
    const {id: to, evidence: b} = receipts[i];
    if (!a.boot.ok || !b.boot.ok || !Number.isSafeInteger(a.boot.bootMs) ||
        !Number.isSafeInteger(b.boot.bootMs) || a.archive.ok !== b.archive.ok ||
        a.boot.debianVersion !== b.boot.debianVersion ||
        a.order[0] !== b.order[0] || a.delivery?.digest !== b.delivery?.digest ||
        a.delivery?.status !== b.delivery?.status) continue;
    const adjacent = Number(to.slice(6)) - Number(from.slice(6)) === 1;
    yield {from, to, adjacent, deltaMs: b.boot.bootMs - a.boot.bootMs};
  }
}

// Select the slowest recorded startups before filtering on timing availability.
// Include every tie at the cutoff. Startup is never a full diagnostic duration.
function guestStartupTailCoverage(startups) {
  if (!startups.length) return null;
  const times = startups.map(row => row.evidence.boot.bootMs).sort((a, b) => a - b);
  const p95Ms = times[Math.ceil(95 * times.length / 100) - 1];
  const tail = startups.filter(row => row.evidence.boot.bootMs >= p95Ms);
  const missingPairIds = tail
    .filter(({evidence: {archive, boot}}) => archive.elapsedMs === undefined || boot.elapsedMs === undefined)
    .map(row => row.id);
  return {
    startups: startups.length, p95Ms, atOrAbove: tail.length,
    completePairs: tail.length - missingPairIds.length, missingPairIds
  };
}

// Sensitivity of the retained guest startup sample only. Removing both
// observations in a slow pair can expose dependence that single omissions miss.
function startupP95LeavePairOut(receipts, sorted) {
  const remainingCases = sorted.length - 2;
  if (remainingCases < 1) return null;
  const rank = Math.ceil(95 * remainingCases / 100);
  const positions = new Map(sorted.map(({receiptId}, i) => [receiptId, i]));
  const originalP95 = sorted[Math.ceil(95 * sorted.length / 100) - 1].bootMs;
  let pairs = 0, changedPairs = 0, minimum = null, maximum = null;
  for (const {from, to, adjacent} of guestStartupPairs(receipts)) {
    if (!adjacent || !positions.has(from) || !positions.has(to)) continue;
    pairs++;
    // Skip the lower index first. Its removal can move the second
    // omitted observation onto the cut, including when durations tie.
    const a = positions.get(from), b = positions.get(to);
    let index = rank - 1;
    if (Math.min(a, b) <= index) index++;
    if (Math.max(a, b) <= index) index++;
    const p95Ms = sorted[index].bootMs;
    if (p95Ms !== originalP95) changedPairs++;
    if (!minimum || p95Ms < minimum.p95Ms) minimum = {from, to, p95Ms};
    if (!maximum || p95Ms > maximum.p95Ms) maximum = {from, to, p95Ms};
  }
  return pairs ? {pairs, changedPairs, remainingCases, rank, minimum, maximum} : null;
}

// Consecutive observations can straddle empty slots or missing committed
// receipts. Walk ledger intervals once without expanding the slots in a gap.
// Bounds are per gap. Several gaps can share the same unseen generations.
function receiptGaps(receipts, generations) {
  const gaps = new Map();
  const intervals = generationIntervals(receipts, generations);
  let interval = intervals.next().value;
  for (let i = 1; i < receipts.length; i++) {
    const from = receipts[i - 1].id;
    const toSlot = Number(receipts[i].id.slice(6));
    const missingSlots = toSlot - Number(from.slice(6)) - 1;
    if (!missingSlots) continue;
    while (interval && interval.right < toSlot) interval = intervals.next().value;
    const missingCommittedCountBounds = interval ? {
      lower: Math.max(0, missingSlots - interval.skippedSlots),
      upper: Math.min(missingSlots, interval.unseen)
    } : {lower: 0, upper: missingSlots};
    gaps.set(from, {missingSlots, missingCommittedCountBounds});
  }
  return gaps;
}

function guestStartupChanges(receipts, gaps) {
  const group = () => ({pairs: 0, largestIncrease: null, largestDecrease: null});
  const result = {adjacent: group(), acrossGaps: group()};
  for (const {from, to, adjacent, deltaMs} of guestStartupPairs(receipts)) {
    const bucket = adjacent ? result.adjacent : result.acrossGaps;
    bucket.pairs++;
    if (deltaMs > (bucket.largestIncrease?.deltaMs ?? 0))
      bucket.largestIncrease = {from, to, deltaMs};
    if (deltaMs < (bucket.largestDecrease?.deltaMs ?? 0))
      bucket.largestDecrease = {from, to, deltaMs};
  }
  for (const change of [result.acrossGaps.largestIncrease, result.acrossGaps.largestDecrease]) {
    if (change) Object.assign(change, gaps.get(change.from));
  }
  return result;
}

// Each extra millisecond can increase a delay or saving by at most one
// millisecond. Cap each aggregate separately, keeping tighter per-row limits.
// For a negative contribution we bound its magnitude before negating it.
function sharedTimeBounds() {
  const groups = new Map();
  function add(budget, output, upper, base, sign = 1) {
    if (!budget) {
      for (const ms of upper) output.push(sign * ms);
      return;
    }
    if (!groups.has(budget)) groups.set(budget, new Map());
    const metrics = groups.get(budget);
    if (!metrics.has(output)) metrics.set(output, {upper: [], cap: [budget.slack], sign});
    const metric = metrics.get(output);
    metric.upper.push(...upper);
    metric.cap.push(...base);
  }
  function flush() {
    for (const metrics of groups.values()) {
      for (const [output, {upper, cap, sign}] of metrics) {
        const useCap = sumPairedDeltas([...upper, ...cap.map(ms => -ms)]) > 0;
        for (const ms of useCap ? cap : upper) output.push(sign * ms);
      }
    }
  }
  return {add, flush};
}

// Both probes run, but a first failure ends the recorded reporting delay.
function recordMissingReportingTimings(missing, key, evidence) {
  const [first, second] = evidence.order;
  if (!Object.hasOwn(evidence[first], "elapsedMs")) missing[first].push(key);
  if (evidence[first].ok && !Object.hasOwn(evidence[second], "elapsedMs")) missing[second].push(key);
}

// A duration has zero weight in the fixed order difference when the other
// check passes. Use the same rule for slot coverage and source-bound requests.
function recordMissingOrderTimings(missing, key, evidence) {
  if (!evidence.boot.ok && !Object.hasOwn(evidence.archive, "elapsedMs")) missing.archive.push(key);
  if (!evidence.archive.ok && !Object.hasOwn(evidence.boot, "elapsedMs")) missing.boot.push(key);
}

// Subtract before rounding. At an exclusive deadline even a positive
// remainder smaller than one binary64 step can justify a timing request.
function remainingMs(end, used) {
  if (used.compare(end) >= 0) return 0;
  const {whole, digits} = used.parts();
  const rest = workClock(end - whole);
  if (digits) rest.gap([null, decimalKey("0." + digits)]);
  const value = rest.parts();
  return Number(value.whole + "." + value.digits) || Number.MIN_VALUE;
}

// With both checks failing, the missing first check can save at most
// its cap minus the second duration. A shared deadline may be tighter.
function missingFirstSavingMs(evidence, first, second, slotElapsedMs, budget) {
  const secondTime = workClock();
  secondTime.chargeCheck(evidence, second);
  const cap = remainingMs(maxDurationMs, secondTime);
  if (slotElapsedMs === undefined) return cap;
  // Replace the missing first check's floor with the time needed to tie.
  const tie = budget?.tieClock() ?? workClock();
  if (!budget) tie.charge(evidence);
  tie.chargeCheck(evidence, first, -1);
  tie.chargeCheck(evidence, second);
  return Math.min(cap, remainingMs(budget?.duration ?? slotElapsedMs + 1, tie));
}

// Sum only increases in reporting delay if each recorded order is reversed
// at fixed durations. Improvements elsewhere cannot offset these penalties.
function swapPenalties(receipts, ledgerLimits) {
  const missing = {archive: [], boot: []};
  const clock = workClock();
  const jointFailures = [];
  const windows = orderWindowsByLedger.get(ledgerLimits);
  let v1ExtraMs = 0;
  for (const row of receipts) {
    const {id, evidence: e} = row;
    const [first, second] = e.order;
    if (e[first].ok) continue;
    v1ExtraMs += Math.max(0, v1ReportingDelayMs(e, second) - v1ReportingDelayMs(e, first));
    // Reuse the window analysis, including shared deadlines. A penalty
    // is possible exactly when going back to the recorded order can help.
    if (!swapBenefit(row, Number(id.slice(6)), second, first, ledgerLimits.get(id)).possible) continue;
    if (e[second].elapsedMs === undefined || (!e[second].ok && e[first].elapsedMs === undefined)) {
      recordMissingOrderTimings(missing, id, e);
      if (e[second].ok) {
        clock.chargeCheck(e, second);
      } else if (e[second].elapsedMs !== undefined) {
        // A failed first probe has a zero timing floor. Its duration
        // can offset the second delay only up to the point of a tie.
        const window = windows?.get(id);
        if (window) {
          const delay = workClock();
          delay.chargeCheck(e, second);
          jointFailures.push({window, ...delay.parts()});
        } else if (row.verifiedAt !== undefined) {
          // No ledger anchor. Only this row's own deadline applies.
          const duration = Date.parse(row.verifiedAt) - Number(id.slice(6)) * 21600000 + 1;
          const work = workClock();
          work.charge(e);
          work.chargeCheck(e, second);
          if (work.compare(duration) > 0) {
            const {whole, digits} = work.parts();
            clock.gap([decimalKey(whole + "." + digits), decimalKey(String(duration))]);
          }
        }
      }
      continue;
    }
    // A passing second check adds its whole duration. With two failures
    // only the difference matters. Accumulate before rounding to ms.
    clock.chargeCheck(e, second);
    if (!e[second].ok) clock.chargeCheck(e, first, -1);
  }
  for (const group of orderGroups(jointFailures)) {
    const {scaled, places} = scaleOrderWindows(group);
    const measured = scaled.reduce((sum, row) => sum + row.capacity, 0n);
    const avoidable = fillOrderWindows(scaled, row => row.capacity).total;
    if (measured > avoidable) clock.gap([(measured - avoidable) + "e-" + places, null]);
  }
  const {whole, digits} = clock.parts();
  const lowerMs = Number(whole + "." + digits);
  const extraMs = missing.archive.length || missing.boot.length ? null : lowerMs;
  return {missing, penalty: {lowerMs, extraMs, v1ExtraMs}};
}

// Distinct deadlines can still overlap. A check occupying an earlier
// interval then consumes part of the next one. Unanchored samples have
// no sequencing evidence, so retain their independent limits.
function* orderGroups(rows) {
  let group = [];
  for (const row of rows) {
    if (group.length && (!row.window || row.window.start >= group.at(-1).window.end)) {
      yield group;
      group = [];
    }
    if (row.window) group.push(row);
    else yield [row];
  }
  if (group.length) yield group;
}

// A review and probe can sum to an integer, so a single delay may
// need finer ticks than the ledger prefix sums. Scale both exactly.
function scaleOrderWindows(group) {
  const places = group.reduce((n, row) => Math.max(n, row.digits.length), group[0].window.places);
  const unit = 10n ** BigInt(places);
  const scale = unit / group[0].window.unit;
  const scaled = group.map(({window, whole, digits}) => ({
    window: {start: window.start * scale, end: window.end * scale},
    capacity: BigInt(whole) * unit + BigInt(digits.padEnd(places, "0"))
  }));
  return {scaled, places};
}

function extraCapacity(row, check, limit = maxDurationMs) {
  const floor = (check ?? row.evidence.order[0]) === "boot" ? row.bootLower : row.archiveLower;
  return BigInt(2 * (limit - floor)) * (row.window.unit / 2n);
}

// Releases and deadlines are both nondecreasing in ledger order. Fill
// each interval as early as possible: moving a unit earlier displaces
// at most one later unit. Reaching a deadline makes the sum exclusive,
// even if a probe cap ends exactly there.
function fillOrderWindows(group, capacity, before) {
  let cursor = group[0].window.start, total = 0n, exclusive = false;
  for (const row of group) {
    before?.set(row, {cursor, total});
    const {start, end} = row.window;
    if (cursor < start) cursor = start;
    const stop = cursor + capacity(row);
    if (stop >= end) exclusive = true;
    const next = stop < end ? stop : end;
    total += next - cursor;
    cursor = next;
  }
  return {total, exclusive};
}

// Sum the measured work and floors for one part of the audit. Windows
// already reserve those terms, including work outside the selected rows.
// Only missing checks in this part can use the remaining time.
function elapsedUpperBound() {
  const terms = [], pending = [];
  function add(row, checks, independentTerms) {
    if (!row.window) {
      terms.push(...independentTerms);
      return;
    }
    let capacity = 0n;
    for (const check of checks) {
      terms.push(row[check + "Lower"]);
      if (row.receipt.evidence[check].elapsedMs === undefined)
        capacity += extraCapacity(row, check);
    }
    if (capacity) pending.push({window: row.window, capacity});
  }
  function sum(measured = []) {
    const values = [...measured, ...terms];
    for (const group of orderGroups(pending)) {
      const {total} = fillOrderWindows(group, row => row.capacity);
      values.push(Number(total + "e-" + group[0].window.places));
    }
    return sumPairedDeltas(values);
  }
  return {add, sum};
}

// For an omission, join the earliest prefix and latest suffix. Their
// overlap is occupied in both schedules (all prefix releases precede
// all suffix releases), so subtract it exactly once.
function sequentialOrderRoom(group, check) {
  const {places} = group[0].window;
  const gap = ticks => [ticks ? ticks + "e-" + places : null, null];
  const before = new Map();
  const full = gap(fillOrderWindows(group, row => extraCapacity(row, check), before).total);
  const omitted = new Map();
  let cursor = group.at(-1).window.end, total = 0n;
  for (let i = group.length - 1; i >= 0; i--) {
    const row = group[i], left = before.get(row);
    const overlap = left.cursor > cursor ? left.cursor - cursor : 0n;
    omitted.set(row, gap(left.total + total - overlap));
    const {start, end} = row.window;
    if (cursor > end) cursor = end;
    const stop = cursor - extraCapacity(row, check);
    const next = stop > start ? stop : start;
    total += cursor - next;
    cursor = next;
  }
  return {full, without: row => omitted.get(row)};
}

// An independent check has only its own slot deadline and probe cap.
// Subtract its floor before adding room to an order comparison.
function orderTimingRoom(group, check) {
  const [row] = group;
  if (row.window) return sequentialOrderRoom(group, check);
  const floor = workKey(row.evidence[check], "elapsedMs", row[check + "Lower"]);
  let full = [decimalKey(String(maxDurationMs)), floor];
  if (row.slotElapsedMs !== undefined) {
    const end = row.slotElapsedMs + 1;
    const other = workClock();
    other.charge(row.evidence);
    other.chargeCheck(row.evidence, check, -1);
    if (other.compare(end - maxDurationMs) > 0) {
      other.chargeCheck(row.evidence, check);
      const {whole, digits} = other.parts();
      full = [decimalKey(String(end)), decimalKey(whole + "." + digits)];
    }
  }
  return {full, without: () => [null, null]};
}

function applyOrderRoom(a, b, room, check) {
  const sign = check === "archive" ? -1 : 1;
  a.gap(room, sign);
  b.gap(room, -sign);
}

// Boot first minus archive first. A missing archive can only lower the
// difference, a missing boot can only raise it. Compare the exact endpoints
// before converting to milliseconds, including in leave one out results.
function fixedOrderIntervals(rows) {
  const forward = workClock(), reverse = workClock();
  for (const {evidence} of rows) applyOrderDifference(evidence, forward, reverse, -1);
  function endpoint(check, counterpart) {
    const a = forward.copy(), b = reverse.copy();
    const adjustments = new Map();
    const missing = rows.filter(row => row[counterpart + "Failed"] && row.evidence[check].elapsedMs === undefined);
    for (const group of orderGroups(missing)) {
      const room = orderTimingRoom(group, check);
      applyOrderRoom(a, b, room.full, check);
      // Only the omitted row's own pool can change. All other pools keep
      // their contribution, even when they share a diagnostic.
      for (const row of group) adjustments.set(row, room);
    }
    return omitted => {
      if (!omitted) return readDifference(a, b);
      const left = a.copy(), right = b.copy();
      applyOrderDifference(omitted.evidence, left, right, 1);
      const adjustment = adjustments.get(omitted);
      if (adjustment) {
        applyOrderRoom(right, left, adjustment.full, check);
        applyOrderRoom(left, right, adjustment.without(omitted), check);
      }
      return readDifference(left, right);
    };
  }
  const minimum = endpoint("archive", "boot"), maximum = endpoint("boot", "archive");
  return omitted => {
    const low = minimum(omitted), high = maximum(omitted);
    return {lower: low.milliseconds(), upper: high.milliseconds(),
      sign: low.sign > 0 ? 1 : high.sign < 0 ? -1 : 0};
  };
}

// Only a check whose counterpart failed affects the fixed order difference.
// With one such measurement absent, solve for the duration that would tie
// the pooled delays. Other missing timings still preclude a complete score.
function fixedOrderCrossover(rows, missing) {
  if (missing.archive.length + missing.boot.length !== 1) return null;
  const diagnostic = missing.archive.length ? "archive" : "boot";
  return orderTieAtFloors(rows, missing, diagnostic).crossover;
}

// For one missing duration on each side, put the opposite term at its
// minimum. A measurement at or below this cutoff rules out a strict win
// for the other order even if the opposite duration later increases.
// Above it the comparison may still be unresolved. Only show attainable
// cutoffs, using the same exclusive deadlines as the single missing case.
function fixedOrderScreens(rows, missing) {
  if (missing.archive.length !== 1 || missing.boot.length !== 1) return undefined;
  const screens = [];
  for (const diagnostic of ["archive", "boot"]) {
    const {crossover, exact} = orderTieAtFloors(rows, missing, diagnostic);
    if (!crossover.tiePossible) continue;
    const other = diagnostic === "archive" ? "boot" : "archive";
    const [otherId] = missing[other];
    const otherFloorMs = rows.find(row => row.id === otherId)[other + "Lower"];
    screens.push({id: crossover.id, diagnostic, atOrBelowMsExact: exact,
      rulesOutStrictWinFor: crossover.fasterAbove, otherId, otherFloorMs});
  }
  return screens;
}

// At a fixed-order tie the sum of archive times on boot failures
// equals the sum of boot times on archive failures. Put unknown opposing
// terms at their floors. Increasing them can only raise this cutoff.
function fixedOrderSumScreens(rows, missing) {
  const screens = [];
  for (const diagnostic of ["archive", "boot"]) {
    const ids = missing[diagnostic];
    if (ids.length < 2) continue;
    const other = diagnostic === "archive" ? "boot" : "archive";
    const targets = [];
    const tie = workClock();
    for (const row of rows) {
      if (row[diagnostic + "Failed"]) tie.chargeCheck(row.evidence, other);
      if (!row[other + "Failed"]) continue;
      if (row.evidence[diagnostic].elapsedMs === undefined) targets.push(row);
      else tie.chargeCheck(row.evidence, diagnostic, -1);
    }
    const aboveFloor = tie.copy();
    for (const row of targets) aboveFloor.chargeCheck(row.evidence, diagnostic, -1);
    if (aboveFloor.compare(0) < 0 || exceedsTimingBudget(targets, tie, {diagnostic, scale: 1})) continue;
    const {whole, digits} = tie.parts();
    screens.push({ids, diagnostic, atOrBelowTotalMsExact: whole + (digits ? "." + digits : ""),
      rulesOutStrictWinFor: other + "First"});
  }
  return screens.length ? screens : undefined;
}

// Necessary timing evidence only. With fixed check durations, a 25%
// reduction requires 4 * fixed delay <= 3 * recorded delay. A check
// counted only in the recorded delay has coefficient -3. Pool those
// missing durations per fixed order and put all other unknowns at their floors.
// Keep the cutoff as an exact fraction, including repeating thirds.
function fixedOrder25PctRequirements(receipts, failures, exclusions) {
  const requirements = [];
  const sums = [];
  const omissions = [];
  const omissionBounds = [];
  for (const fixed of ["archive", "boot"]) {
    const diagnostic = fixed === "archive" ? "boot" : "archive";
    const opportunities = failures.filter(row => row.evidence.order[0] === diagnostic && row[fixed + "Failed"]);
    const targets = opportunities.filter(row => row.evidence[diagnostic].elapsedMs === undefined);
    const required = workClock();
    for (const {evidence: e} of receipts) {
      const [first, second] = e.order;
      required.chargeCheck(e, fixed, 4);
      if (e[fixed].ok) required.chargeCheck(e, diagnostic, 4);
      required.chargeCheck(e, first, -3);
      if (e[first].ok) required.chargeCheck(e, second, -3);
    }
    // A pooled result may depend on one unusually slow check. While
    // timings are missing, test each potential saving separately, even
    // when a measured duration already clears the pooled cutoff.
    if (targets.length && opportunities.length > 1) {
      const pooled = required.copy();
      const combined = workClock();
      let smallestDeficit;
      const byBudget = new Map();
      for (const row of targets) pooled.chargeCheck(row.evidence, diagnostic, 3);
      for (const row of opportunities) {
        const {id, evidence: e} = row;
        const remaining = targets.filter(row => row.id !== id);
        const deficit = pooled.copy();
        // A swapped failure contributes y - 3x, or 4y - 3x if both
        // checks failed. Missing x terms were already removed above.
        deficit.chargeCheck(e, fixed, e[diagnostic].ok ? -1 : -4);
        if (e[diagnostic].elapsedMs !== undefined) deficit.chargeCheck(e, diagnostic, 3);
        const positive = deficit.compare(0) > 0;
        // Sum only omissions of untimed checks. For n missing times each
        // occurs in n - 1 remaining sums, and each sum is nonnegative.
        const omittedUntimed = targets.length > 1 && e[diagnostic].elapsedMs === undefined;
        if (omittedUntimed && (!smallestDeficit || compareClockParts(deficit.parts(), smallestDeficit.parts()) < 0))
          smallestDeficit = deficit;
        if (positive && omittedUntimed) {
          const {whole, digits} = deficit.parts();
          const term = [decimalKey(whole + "." + digits), null];
          combined.gap(term);
          if (row.budget) {
            if (!byBudget.has(row.budget)) byBudget.set(row.budget, workClock());
            byBudget.get(row.budget).gap(term);
          }
        }
        // Drop the score contribution only. The original deadline still
        // reserves work for the omitted check and any surrounding receipts.
        omissions.push({
          fixedOrder: fixed + "First", omittedId: id, remainingTimingCount: remaining.length,
          ...(remaining.length === 1 ? {soleRemainingId: remaining[0].id} : {}),
          minimumRemainingTotalMs: positive && remaining.length ? durationRatio(deficit, 3) : null,
          ruledOut: positive && (!remaining.length || exceedsTimingBudget(remaining, deficit))
        });
      }
      // Necessary for every omission to clear 25% with the same timings.
      // This sensitivity check never excludes the original pooled score.
      if (combined.compare(0) > 0) {
        const scale = 3 * (targets.length - 1);
        const bound = timingRequirement(targets, combined, scale);
        // Sum just the omissions within each shared deadline too. Across
        // k such omissions, each duration inside occurs k-1 times, while
        // each outside occurs k times. A global sum can hide this limit.
        for (const group of timingGroups(targets)) {
          if (bound.ruledOut || group.length === targets.length) break;
          if (group.length < 2) continue;
          const budget = group[0].budget;
          const subtotal = byBudget.get(budget);
          if (subtotal && exceedsTimingBudget(targets, subtotal, {
            scale: 3 * group.length, omittedBudget: budget
          })) bound.ruledOut = true;
        }
        // Omit the largest untimed check. Its n-1 peers are each at
        // most the second largest and must cover at least the smallest
        // deficit. A nonpositive minimum gives no positive lower bound.
        if (!bound.ruledOut && smallestDeficit.compare(0) > 0)
          bound.minimumSecondLargestMs = durationRatio(smallestDeficit, scale);
        omissionBounds.push({fixedOrder: fixed + "First", ...bound});
      }
    }
    // No additional duration is necessary if the floors already suffice.
    if (required.compare(0) <= 0) continue;
    const fixedOrder = fixed + "First";
    // With all possible savings timed, remaining unknowns can only
    // increase this positive deficit. Equality still permits the target.
    if (!targets.length) {
      exclusions.push(fixedOrder);
      continue;
    }
    for (const target of targets) required.chargeCheck(target.evidence, diagnostic, 3);
    const bound = pooledTimingRequirement(targets, required);
    if (bound.ruledOut) exclusions.push(fixedOrder);
    if (targets.length === 1) requirements.push({fixedOrder, ...bound});
    else sums.push({fixedOrder, ...bound});
  }
  return {
    fixedOrder25PctOmissions: omissions.length ? omissions : undefined,
    fixedOrder25PctOmissionBounds: omissionBounds.length ? omissionBounds : undefined,
    fixedOrder25PctRequirements: requirements.length ? requirements : undefined,
    fixedOrder25PctSumRequirements: sums.length ? sums : undefined
  };
}

// Necessary, never sufficient. Allow a different order on every audit,
// holding both check durations fixed. For first and second durations x,y,
// 4 * cheapest delay - 3 * recorded delay contributes x+y on a pass,
// x on first-only failure, y-3x on second-only failure, and
// min(x, 4y-3x) on joint failure. Only an unknown x with a failed
// second check can help by increasing. When multiple first checks
// are missing, their sum has a single cutoff only on the linear branch.
function anyOrder25PctRequirements(receipts, failures, exclusions) {
  const targets = failures.filter(({evidence: e}) =>
    !e[e.order[1]].ok && e[e.order[0]].elapsedMs === undefined);
  const joints = targets.filter(({evidence: e}) => !e[e.order[0]].ok);
  const required = workClock();
  for (const {evidence: e} of receipts) {
    const [first, second] = e.order;
    // A missing failed first check has a zero floor. Account for its
    // optional swap only after the shared time budget is known.
    if (!e[first].ok && !e[second].ok && e[first].elapsedMs === undefined) continue;
    if (e[second].ok) {
      required.chargeCheck(e, first);
      if (e[first].ok) required.chargeCheck(e, second);
    } else if (e[first].ok) {
      required.chargeCheck(e, second);
      required.chargeCheck(e, first, -3);
    } else {
      const difference = workClock();
      difference.chargeCheck(e, first);
      difference.chargeCheck(e, second, -1);
      required.chargeCheck(e, difference.compare(0) > 0 ? second : first, 4);
      required.chargeCheck(e, first, -3);
    }
  }
  if (required.compare(0) <= 0) {
    if (!joints.length || joints.length !== targets.length) return {};
    // A tie at a positive recorded delay already meets the target. If
    // every recorded floor is zero, choosing all zeros gives 0/0 instead.
    const recorded = workClock();
    for (const {evidence: e} of receipts) {
      const [first, second] = e.order;
      recorded.chargeCheck(e, first);
      if (e[first].ok) recorded.chargeCheck(e, second);
    }
    if (recorded.compare(0) > 0) return {};
    // A positive weighted average saving of at least 25% requires one
    // row to reach it. Test 3x >= 4y for each joint failure separately,
    // retaining the other checks' reserved work in its timing budget.
    if (joints.length > 1) {
      const possible = joints.some(row => {
        const threshold = workClock();
        threshold.chargeCheck(row.evidence, row.evidence.order[1], 4);
        return !exceedsTimingBudget([row], threshold);
      });
      if (!possible) exclusions.push("anyOrder");
      return {};
    }
    // For a single joint failure use the ordinary exact cutoff below.
    // With a zero second duration floor, any positive x can suffice.
    const e = joints[0].evidence;
    if (!e[e.order[1]].elapsedMs) return {};
  }
  if (!targets.length) {
    exclusions.push("anyOrder");
    return {};
  }
  for (const {evidence: e} of targets) {
    if (e[e.order[0]].ok) required.chargeCheck(e, e.order[0], 3);
  }
  if (joints.length && targets.length > 1) {
    // Different choices of swaps have different cutoffs. Only report an
    // exclusion if even the best choice misses the target.
    const chosen = chooseJointSwaps(targets, required);
    // This subset is optimal for independent pools only. Tightening
    // just its windows could incorrectly exclude a different subset.
    if (exceedsTimingBudget(chosen, required, {independentPools: true})) exclusions.push("anyOrder");
    return {};
  }
  if (joints.length) {
    const e = joints[0].evidence;
    required.chargeCheck(e, e.order[1], 4);
  }
  const bound = pooledTimingRequirement(targets, required);
  if (bound.ruledOut) exclusions.push("anyOrder");
  return targets.length === 1 ? {anyOrder25PctRequirement: bound} : {anyOrder25PctSumRequirement: bound};
}

// Find the largest whole millisecond cap that makes the pooled cutoff
// impossible. This is a necessary condition, never an observed duration.
// A tight deadline on one receipt can force another above the average.
function pooledTimingRequirement(targets, required) {
  const bound = timingRequirement(targets, required);
  if (targets.length < 2 || bound.ruledOut) return bound;
  let lower = 0;
  for (const row of targets) {
    const floor = row.evidence.order[0] === "boot" ? row.bootLower : row.archiveLower;
    lower = Math.max(lower, Math.ceil(floor) - 1);
  }
  let upper = maxDurationMs;
  while (upper - lower > 1) {
    const limit = Math.floor((lower + upper) / 2);
    if (exceedsTimingBudget(targets, required, {limit})) lower = limit;
    else upper = limit;
  }
  return {...bound, oneTimingMustExceedMs: lower};
}

function timingRequirement(targets, required, scale = 3) {
  const ruledOut = exceedsTimingBudget(targets, required, {scale});
  const minimum = durationRatio(required, scale);
  if (targets.length === 1) {
    const [target] = targets;
    return {id: target.id, diagnostic: target.evidence.order[0], minimumElapsedMs: minimum, ruledOut};
  }
  return {
    timings: targets.map(({id, evidence}) => ({id, diagnostic: evidence.order[0]})),
    minimumTotalElapsedMs: minimum,
    ruledOut
  };
}

function durationRatio(required, denominator) {
  const {whole, digits} = required.parts();
  return {numerator: whole + (digits ? "." + digits : ""), denominator};
}

// By default each target is the recorded first check. A probe cap
// admits equality, but a shared completion deadline is exclusive. Reserve
// other work once per pool, including receipts outside the score window.
function timingGroups(targets) {
  const groups = new Map();
  for (const target of targets) {
    const key = target.budget ?? target;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(target);
  }
  return groups.values();
}

function timingRoom(group, diagnostic) {
  const [target] = group;
  if (target.slotElapsedMs === undefined) return {end: Infinity, reserved: workClock()};
  const end = target.budget?.duration ?? (target.slotElapsedMs + 1);
  const reserved = target.budget?.tieClock() ?? workClock();
  if (!target.budget) reserved.charge(target.evidence);
  for (const {evidence: e} of group) reserved.chargeCheck(e, diagnostic ?? e.order[0], -1);
  return {end, reserved};
}

// Each swap can use up to one more probe cap at a benefit of 3 per ms.
// Single failures already earn this benefit. Each additional joint swap
// costs four times its second duration, so the cheapest prefix is optimal.
// Stop on a tie to preserve equality at an inclusive cap.
function chooseJointSwaps(targets, required) {
  const chosen = [];
  for (const group of timingGroups(targets)) {
    const singles = group.filter(({evidence: e}) => e[e.order[0]].ok);
    const joints = group.filter(({evidence: e}) => !e[e.order[0]].ok);
    chosen.push(...singles);
    if (!joints.length) continue;
    const {end, reserved} = timingRoom(group);
    const {whole, digits} = reserved.parts();
    const reservedKey = whole || digits ? decimalKey(whole + "." + digits) : null;
    let cap = singles.length * maxDurationMs;
    joints.sort(({evidence: a}, {evidence: b}) => {
      const diff = workClock();
      diff.chargeCheck(a, a.order[1]);
      diff.chargeCheck(b, b.order[1], -1);
      return diff.compare(0);
    });
    for (const row of joints) {
      const e = row.evidence;
      const cost = workClock();
      cost.chargeCheck(e, e.order[1], 4);
      if (cost.compare(3 * maxDurationMs) >= 0) break;
      cost.gap([reservedKey, null], 3);
      if (cost.compare(3 * (end - cap)) >= 0) break;
      chosen.push(row);
      required.chargeCheck(e, e.order[1], 4);
      cap += maxDurationMs;
    }
  }
  return chosen;
}

// The 25% comparisons charge three units per ms. A tie uses one.
function exceedsTimingBudget(targets, required, {
  diagnostic, scale = 3, omittedBudget, independentPools = false, limit = maxDurationMs
} = {}) {
  const total = required.copy();
  let capacity = 0;
  let exclusive = false;
  // Equal weights permit a single forward fill in ledger order.
  // Retain the independent upper bound for unequal omission weights.
  const sequential = !omittedBudget && !independentPools;
  for (const group of sequential ? orderGroups(targets) : timingGroups(targets)) {
    if (sequential && group.length > 1) {
      const room = fillOrderWindows(group, row => extraCapacity(row, diagnostic, limit));
      // Windows already reserve every floor. The cutoff is in full
      // durations, so credit each target's floor once as well.
      for (const {evidence: e} of group) total.chargeCheck(e, diagnostic ?? e.order[0], -scale);
      total.gap([room.total + "e-" + group[0].window.places, null], -scale);
      exclusive ||= room.exclusive;
      continue;
    }
    const weight = omittedBudget && group[0].budget === omittedBudget ? scale - 3 : scale;
    const cap = group.length * limit;
    const {end, reserved} = timingRoom(group, diagnostic);
    if (reserved.compare(end - cap) < 0) {
      capacity += weight * cap;
      continue;
    }
    exclusive = true;
    capacity += weight * end;
    const {whole, digits} = reserved.parts();
    if (whole || digits) total.gap([decimalKey(whole + "." + digits), null], weight);
  }
  const comparison = total.compare(capacity);
  return comparison > 0 || (exclusive && comparison === 0);
}

function orderTieAtFloors(rows, missing, diagnostic) {
  const other = diagnostic === "archive" ? "boot" : "archive";
  const [id] = missing[diagnostic];
  const target = rows.find(row => row.id === id);
  const lowerMs = target[diagnostic + "Lower"];
  const upperBoundMs = target[diagnostic + "Upper"];
  // Solve for the missing duration using the recorded decimal values.
  // The same signed sum must fit both the probe cap and the audit clock.
  function addTie(clock, sign = 1) {
    for (const row of rows) {
      if (row[diagnostic + "Failed"]) clock.chargeCheck(row.evidence, other, sign);
      if (row !== target && row[other + "Failed"]) clock.chargeCheck(row.evidence, diagnostic, -sign);
    }
    return clock;
  }
  const tie = addTie(workClock());
  const sign = tie.compare(0);
  const {whole, digits} = (sign < 0 ? addTie(workClock(), -1) : tie).parts();
  const aboveFloor = tie.copy();
  aboveFloor.chargeCheck(target.evidence, diagnostic, -1);
  let tiePossible = aboveFloor.compare(0) >= 0 && tie.compare(maxDurationMs) <= 0;
  if (tiePossible && target.slotElapsedMs !== undefined) {
    // Replace the missing check's floor once. A pooled deadline includes
    // review and probe work from outside the selected scoring window.
    const total = target.budget?.tieClock() ?? workClock();
    if (!target.budget) total.charge(target.evidence);
    total.chargeCheck(target.evidence, diagnostic, -1);
    const end = target.budget?.duration ?? (target.slotElapsedMs + 1);
    tiePossible = addTie(total).compare(end) < 0;
  }
  const exact = (sign < 0 ? "-" : "") + whole + (digits ? "." + digits : "");
  const crossover = {
    id, diagnostic, tieMs: Number(exact), lowerMs, upperBoundMs,
    fasterBelow: diagnostic + "First", fasterAbove: other + "First", tiePossible
  };
  return {crossover, exact};
}

// Omit one contribution, not the evidence that this audit ran. Its
// measured durations and timing floors still constrain the shared budget.
// Null means there was no strict preference. An empty list means it held
// after every omission. A tie counts as losing a strict preference.
function fixedOrderLeaveOneOut(rows, count, full, interval) {
  if (count < 2) return null;
  const lost = full.sign ? [] : null;
  // Omitting any double pass leaves the original interval unchanged.
  let minimumLowerMs = rows.length < count ? full.lower : Infinity;
  let maximumUpperMs = rows.length < count ? full.upper : -Infinity;
  for (const row of rows) {
    const {lower, upper, sign} = interval(row);
    minimumLowerMs = Math.min(minimumLowerMs, lower);
    maximumUpperMs = Math.max(maximumUpperMs, upper);
    if (lost && sign !== full.sign) lost.push(row.id);
  }
  return {remainingCases: count - 1, minimumLowerMs, maximumUpperMs, lostStrictPreferenceByOmitting: lost};
}

function samePlan(a, b) {
  return a.order[0] === b.order[0] && a.delivery?.status === b.delivery?.status &&
    a.delivery?.digest === b.delivery?.digest && a.delivery?.candidate === b.delivery?.candidate;
}

// Receipt slots are strictly increasing. A span of two guarantees no gaps.
// Condition on the first failure and recovery, never the followup outcome.
function isRecoveryWindow(receipts, start) {
  const {id, evidence: first} = receipts[start];
  const pass = receipts[start + 1].evidence;
  const next = receipts[start + 2];
  return first.archive.ok !== first.boot.ok && pass.archive.ok && pass.boot.ok &&
    Number(next.id.slice(6)) - Number(id.slice(6)) === 2 &&
    samePlan(first, pass) && samePlan(first, next.evidence);
}

// Within one prior failure group, bound each score over all largest
// sets of windows sharing no receipts. Disjoint does not imply independent.
// Immediate windows span one slot. Recovery windows span two and
// cannot start on consecutive slots because their middle slot passes.
// In either case only the preceding window can overlap the current one.
function disjointFollowupBounds(rows, complete, span, fixedOrderFailures) {
  const slot = row => Number(row.id.slice(6));
  const overlaps = i => i > 0 && slot(rows[i]) - slot(rows[i - 1]) === span;
  if (!rows.some((_, i) => overlaps(i))) return;

  const failures = complete ? null : new Map(fixedOrderFailures.map(row => [row.id, row]));
  // First optimize with each missing duration at its floor. Also optimize
  // with each adverse duration at its individual cap. Neither calculation
  // allows a smaller set of windows to win by selecting favorable outcomes.
  function extend(pair, e, failure, check) {
    const a = pair.a.copy(), b = pair.b.copy();
    applyOrderDifference(e, a, b, -1); // boot first minus archive first
    if (check && failure && e[check].elapsedMs === undefined &&
        !(check === "archive" ? e.boot.ok : e.archive.ok)) {
      applyOrderRoom(a, b, orderTimingRoom([failure], check).full, check);
    }
    return {a, b, value: readDifference(a, b)};
  }
  const zero = {a: workClock(), b: workClock()};
  let best = {count: 0, low: 0, high: 0, min: zero, max: zero, lower: zero, upper: zero};
  let prior = best;
  for (const [i, {evidence: e}] of rows.entries()) {
    const base = overlaps(i) ? prior : best;
    const delta = v1ReportingDelayMs(e, "boot") - v1ReportingDelayMs(e, "archive");
    const take = {count: base.count + 1, low: base.low + delta, high: base.high + delta};
    take.min = extend(base.min, e);
    take.max = extend(base.max, e);
    if (!complete) {
      const failure = failures.get(rows[i].id);
      take.lower = extend(base.lower, e, failure, "archive");
      take.upper = extend(base.upper, e, failure, "boot");
    }
    // Adding one window can increase the prefix maximum by at most one.
    // On equal coverage include both skipping and taking this window.
    if (take.count === best.count) {
      take.low = Math.min(take.low, best.low);
      take.high = Math.max(take.high, best.high);
      if (best.min.value.compare(take.min.value) < 0) take.min = best.min;
      if (best.max.value.compare(take.max.value) > 0) take.max = best.max;
      if (!complete && best.lower.value.compare(take.lower.value) < 0) take.lower = best.lower;
      if (!complete && best.upper.value.compare(take.upper.value) > 0) take.upper = best.upper;
    }
    prior = best;
    best = take;
  }
  const result = {maxWindows: best.count,
    v1BootFirstMinusArchiveFirstMs: {lower: best.low, upper: best.high},
    fixedDurationBootFirstMinusArchiveFirstMs: complete ?
      {lower: best.min.value.milliseconds(), upper: best.max.value.milliseconds()} : null};
  if (complete) return result;

  // A chain of 2k+1 overlapping windows has one largest selection (even
  // indices). In a chain of 2k, both alternating selections are largest.
  // Only ask for timings that can affect at least one such selection.
  const missingTimingIds = {archive: [], boot: []};
  for (let start = 0, end; start < rows.length; start = end) {
    end = start + 1;
    while (end < rows.length && overlaps(end)) end++;
    const stride = (end - start) % 2 ? 2 : 1;
    for (let i = start; i < end; i += stride) {
      const {id, evidence} = rows[i];
      recordMissingOrderTimings(missingTimingIds, id, evidence);
    }
  }
  // The individual caps can spend one shared budget multiple times.
  // Intersect with the floor extrema plus all available slack, counted
  // once per budget. The resulting envelope need not be attainable.
  function pooled(pair, check) {
    const a = pair.a.copy(), b = pair.b.copy();
    const targets = missingTimingIds[check].map(id => failures.get(id));
    for (const group of orderGroups(targets)) applyOrderRoom(a, b, orderTimingRoom(group, check).full, check);
    return readDifference(a, b).milliseconds();
  }
  result.bootFirstMinusArchiveFirstBounds = {
    lowerMs: Math.max(best.lower.value.milliseconds(), pooled(best.min, "archive")),
    upperMs: Math.min(best.upper.value.milliseconds(), pooled(best.max, "boot")),
    missingTimingIds
  };
  return result;
}

// Count every exclusive failure before selecting comparable outcomes.
// A window boundary says nothing about events beyond the scored sample.
function immediateFailureFollowups(receipts, fixedOrderFailures, gaps) {
  const groups = {archive: [], boot: []};
  const coverage = [];
  for (const previousFailure of ["archive", "boot"]) {
    const gapIds = [], planChangeIds = [], windowEndIds = [], gapEndpoints = [];
    const rows = groups[previousFailure];
    let exclusiveFailures = 0;
    for (const [i, {id, evidence: first}] of receipts.entries()) {
      if (first[previousFailure].ok || first.archive.ok === first.boot.ok) continue;
      exclusiveFailures++;
      const next = receipts[i + 1];
      if (!next) windowEndIds.push(id);
      else if (gaps.has(id)) {
        // The later outcome describes only the endpoint. Never add it to
        // the immediate followups, even when no committed receipt is missing.
        gapIds.push(id);
        gapEndpoints.push({failureId: id, nextObservedId: next.id,
          nextObservedOutcome: diagnosticOutcome(next.evidence),
          samePlanAtEndpoints: samePlan(first, next.evidence), ...gaps.get(id)});
      } else if (!samePlan(first, next.evidence)) planChangeIds.push(id);
      else rows.push(next);
    }
    if (exclusiveFailures > rows.length) {
      coverage.push({previousFailure, exclusiveFailures, comparable: rows.length,
        gapIds, planChangeIds, windowEndIds, ...(gapEndpoints.length ? {gapEndpoints} : {})});
    }
  }
  return {coverage, outcomes: summarizeFollowups(groups, 1, fixedOrderFailures)};
}

// Each comparison uses seven slots including both histories. First
// maximize the number of disjoint comparisons, then retain both extrema
// across all such selections. Disjoint windows need not be independent.
// Positive means boot first saves more after recovery than the prior day.
function disjointContrasts(priorDay, afterRecovery, complete) {
  const slot = row => Number(row.id.slice(6));
  const advantage = e => v1ReportingDelayMs(e, "archive") - v1ReportingDelayMs(e, "boot");
  const zero = {a: workClock(), b: workClock()};
  const best = [{count: 0, low: 0, high: 0, min: zero, max: zero}];
  let compatible = 0;
  for (const [i, row] of afterRecovery.entries()) {
    // All earlier endpoints before the current window form a prefix.
    while (compatible < i && slot(afterRecovery[compatible]) < slot(row) - 6) compatible++;
    const skip = best[i], base = best[compatible];
    const count = base.count + 1;
    if (count < skip.count) {
      best.push(skip);
      continue;
    }
    const control = priorDay[i].evidence;
    const change = advantage(row.evidence) - advantage(control);
    const take = {count, low: base.low + change, high: base.high + change};
    if (complete) {
      // Keep both signs in source precision across the whole selection.
      const extend = pair => {
        const a = pair.a.copy(), b = pair.b.copy();
        applyOrderDifference(row.evidence, a, b, 1);
        applyOrderDifference(control, a, b, -1);
        return {a, b, value: readDifference(a, b)};
      };
      take.min = extend(base.min);
      take.max = extend(base.max);
    }
    if (count === skip.count) {
      take.low = Math.min(take.low, skip.low);
      take.high = Math.max(take.high, skip.high);
      if (complete && skip.min.value.compare(take.min.value) < 0) take.min = skip.min;
      if (complete && skip.max.value.compare(take.max.value) > 0) take.max = skip.max;
    }
    best.push(take);
  }
  const {count, low, high, min, max} = best.at(-1);
  return {maxDisjointComparisons: count, disjointBootFirstAdvantageChangeMs: {
    v1: {lower: low, upper: high},
    fixedDuration: complete ? {lower: min.value.milliseconds(), upper: max.value.milliseconds()} : null
  }};
}

// Use the same UTC slot one day earlier after two passes as a
// descriptive comparator. Require one uninterrupted plan across all
// seven slots. Neither compared outcome nor its timing selects a match.
function priorDayComparison(receipts, indices) {
  const priorDay = [], afterRecovery = [], matches = [];
  let fullyTimedComparisons = 0;
  const timed = ({evidence: e}) => e.archive.elapsedMs !== undefined && e.boot.elapsedMs !== undefined;
  for (const end of indices) {
    const start = end - 6;
    if (start < 0) continue;
    const followup = receipts[end], control = receipts[end - 4];
    if (Number(followup.id.slice(6)) - Number(receipts[start].id.slice(6)) !== 6 ||
        diagnosticOutcome(receipts[start].evidence) !== "bothPassed" ||
        diagnosticOutcome(receipts[start + 1].evidence) !== "bothPassed" ||
        !receipts.slice(start, end).every(row => samePlan(row.evidence, followup.evidence))) continue;
    priorDay.push(control);
    afterRecovery.push(followup);
    matches.push({priorDayId: control.id, priorDayOutcome: diagnosticOutcome(control.evidence),
      followupId: followup.id, followupOutcome: diagnosticOutcome(followup.evidence)});
    if (timed(control) && timed(followup)) fullyTimedComparisons++;
  }
  if (!matches.length) return;
  const modeled = rows => rows.reduce((sum, {evidence: e}) =>
    sum + v1ReportingDelayMs(e, "boot") - v1ReportingDelayMs(e, "archive"), 0);
  const measured = rows => 0 - trainingDifference(rows).milliseconds();
  const complete = fullyTimedComparisons === matches.length;
  return {matches, fullyTimedComparisons, ...disjointContrasts(priorDay, afterRecovery, complete),
    v1BootFirstMinusArchiveFirstMs: {priorDay: modeled(priorDay), afterRecovery: modeled(afterRecovery)},
    fixedDurationBootFirstMinusArchiveFirstMs: complete
      ? {priorDay: measured(priorDay), afterRecovery: measured(afterRecovery)} : null};
}

function recoveryFollowups(receipts, fixedOrderFailures) {
  const indices = {archive: [], boot: []};
  for (let i = 0; i + 2 < receipts.length; i++) {
    if (!isRecoveryWindow(receipts, i)) continue;
    const failed = receipts[i].evidence.archive.ok ? "boot" : "archive";
    indices[failed].push(i + 2);
  }
  const groups = {archive: indices.archive.map(i => receipts[i]), boot: indices.boot.map(i => receipts[i])};
  const results = summarizeFollowups(groups, 2, fixedOrderFailures);
  for (const group of results) {
    const comparison = priorDayComparison(receipts, indices[group.previousFailure]);
    if (comparison) group.priorDayComparison = comparison;
  }
  return results;
}

// A failed counterpart determines which timing affects order. Preserve
// the original clock reservations, including work outside this group.
// These endpoints describe possible differences, never a measured score.
function followupBounds(rows, fixedOrderFailures) {
  const ids = new Set();
  const missingTimingIds = {archive: [], boot: []};
  for (const {id, evidence} of rows) {
    ids.add(id);
    recordMissingOrderTimings(missingTimingIds, id, evidence);
  }
  const failures = fixedOrderFailures.filter(row => ids.has(row.id));
  const {lower, upper} = fixedOrderIntervals(failures)();
  return {lowerMs: lower, upperMs: upper, missingTimingIds};
}

// Descriptive only. Windows may overlap. Positive total differences favor
// archive first, assuming the same durations in both orders. Never select a
// measured subset when only part of a followup group has both durations.
function summarizeFollowups(groups, span, fixedOrderFailures) {
  const results = [];
  for (const [previousFailure, rows] of Object.entries(groups)) {
    if (!rows.length) continue;
    const outcomes = {bothPassed: 0, archiveFailedOnly: 0, bootFailedOnly: 0, bothFailed: 0};
    let pairedCases = 0, v1BootFirstMinusArchiveFirstMs = 0;
    for (const {evidence: e} of rows) {
      outcomes[diagnosticOutcome(e)]++;
      if (e.archive.elapsedMs !== undefined && e.boot.elapsedMs !== undefined) pairedCases++;
      v1BootFirstMinusArchiveFirstMs += v1ReportingDelayMs(e, "boot") - v1ReportingDelayMs(e, "archive");
    }
    // Match the sign of the whole sample comparison.
    const delta = pairedCases === rows.length ? trainingDifference(rows) : null;
    const disjoint = disjointFollowupBounds(rows, delta !== null, span, fixedOrderFailures);
    results.push({previousFailure, followupIds: rows.map(row => row.id), pairedCases, outcomes,
      ...(disjoint && {disjoint}),
      ...(delta === null && {bootFirstMinusArchiveFirstBounds: followupBounds(rows, fixedOrderFailures)}),
      v1BootFirstMinusArchiveFirstMs,
      fixedDurationBootFirstMinusArchiveFirstMs: delta ? 0 - delta.milliseconds() : null});
  }
  return results;
}

// A zero lower bound for recorded delay can make 4 * best <= 3 * recorded
// hold only at zero. Match the complete replay when the denominator is
// known to be zero. Otherwise require at least one possible strict saving
// before leaving the target open for a positive recorded duration.
function omissionTarget(retained, remaining, ledgerLimits) {
  const zeroDelay = retained.every(({evidence: e}) => {
    const [first, second] = e.order;
    return e[first].elapsedMs === 0 && (!e[first].ok || e[second].elapsedMs === 0);
  });
  if (zeroDelay) return {anyOrder25PctRuledOut: null};
  const exclusions = [];
  const requirements = anyOrder25PctRequirements(retained, remaining, exclusions);
  const ruledOut = exclusions.includes("anyOrder") || !retained.some(row => {
    const [first, second] = row.evidence.order;
    return swapBenefit(row, Number(row.id.slice(6)), first, second, ledgerLimits.get(row.id)).possible;
  });
  return {anyOrder25PctRuledOut: ruledOut, ...requirements};
}

// The original stress test requires one double pass between repeats.
// The cluster test also allows adjacent failures and reports only groups
// containing at least one adjacent pair, to avoid duplicating the original.
// Neither pattern establishes a shared cause. Keep all work in the clock.
function failureOmissions(receipts, failures, full, ledgerLimits, allowAdjacent) {
  const results = [];
  for (let start = 0; start + 1 < receipts.length; start++) {
    const {id, evidence: first} = receipts[start];
    if (first.archive.ok === first.boot.ok) continue;
    const diagnostic = first.archive.ok ? "boot" : "archive";
    const omitted = new Set([id]);
    let end = start;
    let hasAdjacent = false;
    while (end + 1 < receipts.length) {
      const current = receipts[end];
      const following = receipts[end + 1];
      const adjacent = allowAdjacent && !following.evidence[diagnostic].ok &&
        Number(following.id.slice(6)) - Number(current.id.slice(6)) === 1 &&
        samePlan(current.evidence, following.evidence);
      if (!adjacent && (end + 2 >= receipts.length || !isRecoveryWindow(receipts, end))) break;
      const index = end + (adjacent ? 1 : 2);
      const {id: nextId, evidence: next} = receipts[index];
      if (next.archive.ok !== first.archive.ok || next.boot.ok !== first.boot.ok) break;
      omitted.add(nextId);
      hasAdjacent ||= adjacent;
      end = index;
    }
    start = end; // Count each maximal sequence once.
    // Removing the entire sample leaves no comparison.
    if (omitted.size < 2 || omitted.size === receipts.length || (allowAdjacent && !hasAdjacent)) continue;
    const remaining = failures.filter(row => !omitted.has(row.id));
    const {lower, upper, sign} = fixedOrderIntervals(remaining)();
    // A fixed order comparison can miss gains from switching between
    // audits. Keep passing rows in the denominator and the original
    // timing budgets on failures. A missing exclusion is not a pass.
    const retained = receipts.filter(row => !omitted.has(row.id));
    results.push({
      diagnostic, omittedIds: [...omitted], remainingCases: retained.length,
      ...omissionTarget(retained, remaining, ledgerLimits),
      bootFirstMinusArchiveFirstMs: {lower, upper},
      lostStrictPreference: full.sign ? sign !== full.sign : null
    });
  }
  return results;
}

// Unknown durations can close a shortfall against v1 by at most the
// remaining time in their common ledger interval. Keep this constraint
// separate from individual errors used for ranking and attribution.
function meanErrorFloor() {
  const fixed = [];
  const groups = new Map();
  function add(budget, known, deltaTerms, floor) {
    if (!budget || known || sumPairedDeltas(deltaTerms) >= 0) {
      fixed.push(floor);
      return;
    }
    if (!groups.has(budget)) groups.set(budget, {floors: [], deficit: []});
    const group = groups.get(budget);
    group.floors.push(floor);
    group.deficit.push(...deltaTerms.map(ms => -ms));
  }
  function mean(count) {
    const totals = [...fixed];
    for (const [{minimum, duration}, {floors, deficit}] of groups) {
      // Subtract the unrounded slack once. A tighter individual deadline
      // still applies, so take the stronger bound without adding them.
      totals.push(Math.max(sumPairedDeltas(floors),
        sumPairedDeltas([...deficit, ...minimum, -duration])));
    }
    return sumPairedDeltas(totals) / count;
  }
  return {add, mean};
}

// Omit one paired error floor from the retained sample, keeping all timing
// evidence fixed. At the reduced rank, only two adjacent values are possible.
// Removing a value below or at the cut moves its successor into that place.
// Equal neighbors make the choice irrelevant, including ties at the cut.
function leaveOneOutErrorP95(receipts, floors, sorted, fullP95) {
  const remainingCases = receipts.length - 1;
  if (!remainingCases) return null;
  const rank = Math.ceil(95 * remainingCases / 100);
  const minimumMs = sorted[rank - 1];
  const maximumMs = sorted[rank];
  const changedByOmitting = [];
  for (const [index, floor] of floors.entries()) {
    const reducedP95 = floor <= minimumMs ? maximumMs : minimumMs;
    if (reducedP95 !== fullP95) changedByOmitting.push(receipts[index].id);
  }
  return {remainingCases, rank, minimumMs, maximumMs, changedByOmitting};
}

// Bound order statistics within each shared deadline before pooling them.
// If k delays exceed t, their sum exceeds k*t. Even the k largest floors
// plus all slack in the group must then exceed k*t. Keep the independent
// endpoint bound too, since known durations cannot consume extra slack.
function sharedReportingUpper(intervals, rank) {
  const groups = new Map();
  const pooled = [];
  for (const row of intervals) {
    if (!row.budget || row.reportingLower === row.reportingUpper) {
      pooled.push(row.reportingUpper);
      continue;
    }
    if (!groups.has(row.budget)) groups.set(row.budget, []);
    groups.get(row.budget).push(row);
  }
  for (const [budget, rows] of groups) {
    const floors = rows.map(row => row.reportingLower).sort((a, b) => b - a);
    const caps = rows.map(row => row.reportingUpper).sort((a, b) => b - a);
    // To reach a common delay t, the k largest floors need the least
    // extra time: sum(max(0, t - floor)). A floor above the tentative
    // mean needs no slack and cannot donate its excess to another row.
    // Adding smaller floors can only lower t, so exclusions are permanent.
    let first = 0;
    const count = Math.min(rows.length, intervals.length - rank + 1);
    for (let i = 0; i < count; i++) {
      let ceiling;
      for (;;) {
        const active = floors.slice(first, i + 1);
        ceiling = sumPairedDeltas([budget.slack, ...active]) / active.length;
        if (first === i || floors[first] <= ceiling) break;
        first++;
      }
      pooled.push(Math.min(caps[i], ceiling));
    }
  }
  return pooled.sort((a, b) => b - a)[intervals.length - rank];
}

// Plan recovery of whole reporting delays at their optimistic floors. A
// receipt costs one or two missing measurements, excluding work after a
// first failure. Use independent interval caps, and report only improvements
// over the existing shared deadline bound. This is never an observed score.
function recoveryByTimingBudget(intervals, rank, currentUpper) {
  const events = [];
  for (const {reportingLower, reportingUpper, missingTimings} of intervals) {
    if (reportingLower >= currentUpper) continue;
    events.push({delay: reportingLower, cost: missingTimings});
    if (reportingUpper < currentUpper) events.push({delay: reportingUpper, cost: 0,
      previousCost: missingTimings});
  }
  events.sort((a, b) => a.delay - b.delay);
  const counts = [0, 0, 0];
  const improvements = [];
  let cheapest = Infinity;
  for (let i = 0; i < events.length;) {
    const bound = events[i].delay;
    // Include all equal endpoints before computing a cost at this rank.
    while (i < events.length && events[i].delay === bound) {
      const {cost, previousCost} = events[i++];
      if (previousCost !== undefined) counts[previousCost]--;
      counts[cost]++;
    }
    // Rows whose caps fit are free. Fill remaining places with the
    // cheapest eligible rows first. A higher bound must cost less to help.
    const needed = rank - counts[0];
    if (needed <= 0) break;
    if (needed > counts[1] + counts[2]) continue;
    const timingsNeeded = needed + Math.max(0, needed - counts[1]);
    if (timingsNeeded < cheapest) {
      improvements.push({timingsNeeded, bestUpperMs: bound});
      cheapest = timingsNeeded;
    }
  }
  return improvements.reverse();
}

// Name one minimum set of missing checks for the first improvement on
// the timing curve. This assumes optimistic floors, not measured delays.
function firstRecoveryTimings(intervals, receipts, rank, improvement) {
  const missing = {archive: [], boot: []};
  if (!improvement) return missing;
  const {bestUpperMs} = improvement;
  const eligible = [];
  let needed = rank;
  for (const [index, row] of intervals.entries()) {
    if (row.reportingUpper <= bestUpperMs) needed--;
    else if (row.reportingLower <= bestUpperMs) eligible.push(index);
  }
  // Each recovered receipt supplies one rank place. Prefer fewer checks,
  // then more room below the target, then the earlier receipt.
  eligible.sort((a, b) => intervals[a].missingTimings - intervals[b].missingTimings ||
    intervals[a].reportingLower - intervals[b].reportingLower || a - b);
  for (const index of eligible.slice(0, needed)) {
    const {id, evidence} = receipts[index];
    recordMissingReportingTimings(missing, id, evidence);
  }
  return missing;
}

// Only break binary64 ties. The source keys strip trailing zeros, so
// equal decimal orders can be compared lexically, including prefixes.
export function compareDurations(archive, boot) {
  const difference = archive.elapsedMs - boot.elapsedMs;
  if (difference !== 0 || archive.elapsedMs === 0) return difference;
  const [a, aExponent] = durationKey(archive, "elapsedMs").split("e");
  const [b, bExponent] = durationKey(boot, "elapsedMs").split("e");
  const order = (a.length + Number(aExponent)) - (b.length + Number(bExponent));
  if (order !== 0) return order;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// Counts use source precision. Displayed durations and v1 scores keep their
// existing arithmetic. Call only for measured checks or known reporting times.
export function v1UnderestimatesCheck(evidence, check) {
  return compareDurations(evidence[check], {elapsedMs: v1Costs[check]}) > 0;
}

// Compare residuals before converting them to displayed milliseconds.
// The clock already holds the original decimal digits, including borrows.
function errorMagnitude(clock, offset = 0) {
  const parts = clock.parts();
  const whole = parts.whole + offset, digits = parts.digits;
  return {
    whole, digits, ms: Number(whole + "." + digits),
    compare: other => compareClockParts({whole, digits}, other)
  };
}

function reportingChecks(evidence) {
  const [first] = evidence.order;
  return evidence[first].ok ? evidence.order : [first];
}

// Compare complete reports before rounding either measurement to binary64.
export function measuredReportingDelay(evidence) {
  const clock = workClock();
  for (const check of reportingChecks(evidence)) clock.chargeCheck(evidence, check);
  return errorMagnitude(clock);
}

// A failed first check ends reporting even if the second timing is absent.
// For unknown reporting times this compares only the minimum with v1.
export function v1ReportingError(evidence) {
  const [first] = evidence.order;
  return costError(evidence, reportingChecks(evidence), v1ReportingDelayMs(evidence, first));
}

export function v1CheckError(evidence, check) {
  return costError(evidence, [check], v1Costs[check]);
}

function costError(evidence, checks, cost) {
  function residual(direction) {
    const clock = workClock(-direction * cost);
    for (const check of checks) clock.chargeCheck(evidence, check, direction);
    return clock;
  }
  const delta = residual(1);
  const sign = delta.compare(0);
  return {sign, magnitude: errorMagnitude(sign < 0 ? residual(-1) : delta)};
}

export function v1UnderestimatesReportingDelay(evidence) {
  return v1ReportingError(evidence).sign > 0;
}

function diagnosticCosts(receipts, complete) {
  // Compare each full measurement with v1 on exactly the same receipts.
  // Different diagnostics can have different samples when pairs are incomplete.
  const measuredDiagnosticCosts = {};
  for (const check of ["archive", "boot"]) {
    const durations = receipts.map(row => row.evidence[check].elapsedMs).filter(ms => ms !== undefined);
    measuredDiagnosticCosts[check] = {
      cases: durations.length,
      observedMs: durations.length ? sumPairedDeltas(durations) : null,
      v1ModeledMs: durations.length ? durations.length * v1Costs[check] : null
    };
  }
  // Use the intersection for a paired comparison; the marginal samples can differ.
  const pairedTerms = [];
  // Compare the measured archive minus boot gap with v1 within each
  // complete pair before pooling, so opposite errors cannot cancel.
  const gapErrors = [];
  // Duration rankings describe observed pairs only. They do not estimate
  // the reporting delay saved by changing order, even when one check is faster.
  const pairedDurationByFirstCheck = {
    archive: {archiveFaster: 0, bootFaster: 0, tied: 0},
    boot: {archiveFaster: 0, bootFaster: 0, tied: 0}
  };
  for (const {evidence: {archive, boot, order}} of receipts) {
    if (archive.elapsedMs === undefined || boot.elapsedMs === undefined) continue;
    pairedTerms.push(archive.elapsedMs, -boot.elapsedMs);
    gapErrors.push(Math.abs(sumPairedDeltas([
      archive.elapsedMs, -boot.elapsedMs, -v1Costs.archive, v1Costs.boot
    ])));
    const counts = pairedDurationByFirstCheck[order[0]];
    const comparison = compareDurations(archive, boot);
    if (comparison < 0) counts.archiveFaster++;
    else if (comparison > 0) counts.bootFaster++;
    else counts.tied++;
  }
  const pairedArchiveMinusBoot = {
    cases: complete,
    observedMs: complete ? sumPairedDeltas(pairedTerms) : null,
    v1ModeledMs: complete ? complete * (v1Costs.archive - v1Costs.boot) : null
  };
  const pairedGapMeanAbsoluteErrorMs = complete ? sumPairedDeltas(gapErrors) / complete : null;
  return {measuredDiagnosticCosts, pairedArchiveMinusBoot, pairedDurationByFirstCheck, pairedGapMeanAbsoluteErrorMs};
}

// Count committed audits, not elapsed slots. Only the prefix through the last
// declared generation has a known denominator. Overlapping rows are already deduplicated.
function ledgerCoverageThroughLastGeneration(rows, generations) {
  if (!generations?.size) return;
  const last = rows.findLastIndex(({receipt}) => generations.has(receipt.id));
  if (last < 0) return;
  const throughId = rows[last].receipt.id;
  const throughGeneration = generations.get(throughId);
  const includedReceipts = last + 1;
  let pairedReceipts = 0;
  for (let i = 0; i <= last; i++) if (rows[i].complete) pairedReceipts++;
  return {throughGeneration, throughId, includedReceipts,
    missingReceipts: throughGeneration - includedReceipts, pairedReceipts};
}

function replayReceipts(receipts, previousSlot = -1,
    {singleRetainedHistory = false, generationById, startupGenerations = generationById, ledgerLimits = new Map()} = {}) {
  const validated = [];
  const byFirstCheck = emptyOrderCoverage();
  const reportingDurations = [];
  const reportingIntervals = [];
  const failureIntervals = [];
  const unpairedFirstFailureDurations = [];
  let unpairedFirstFailureModeledMs = 0;
  let v1ModeledDelayMs = 0, previous = previousSlot;
  const coverage = { total: receipts.length, complete: 0, missingArchive: 0, missingBoot: 0 };
  const missingSlotRanges = [];
  const missingTimingIds = {archive: [], boot: []};
  const missingOrderDifferenceTimingIds = {archive: [], boot: []};
  const outcomes = { bothPassed: 0, onlyFirstFailed: 0, onlySecondFailed: 0, bothFailed: 0 };
  const timedOutcomes = {...outcomes};
  const timingCoverageByOutcome = emptyOutcomeCoverage();
  let timedV1ModeledDelayMs = 0;
  const timingPriorityIds = [];
  let widestReportingDelayInterval = null;
  let widestSavingsInterval = null;
  let widestRegressionInterval = null;
  const minimumReportingDelayLowerTerms = [];
  const minimumReportingDelayUpperTerms = [];
  const archiveErrorLower = meanErrorFloor();
  const bootErrorLower = meanErrorFloor();
  const reportingMeanError = meanErrorFloor();
  const reportingErrorLower = [];
  const failureErrorLower = [];
  const afterFailureLower = [], afterFailureUpper = elapsedUpperBound();
  const diagnosticLower = [], diagnosticUpper = elapsedUpperBound();
  let afterFailureMeasured = 0, afterFailureModeledMs = 0;
  const missingFailureDelayTimingIds = {archive: [], boot: []};
  let largestMagnitude = null;
  let largestErrorLower = null;
  const underestimateGroups = new Map();
  const reportingUnderestimates = {lower: 0, upper: 0};
  const v1ArchiveUnderestimatedCases = {lower: 0, upper: 0};
  const v1BootUnderestimatedCases = {lower: 0, upper: 0};
  const incompleteReportingLowerTerms = [];
  const incompleteReportingUpper = elapsedUpperBound();
  const incompleteLowerSavings = [];
  const incompleteUpperSavings = [];
  const savingProbeTime = elapsedUpperBound();
  const timedSavings = [];
  const bounds = sharedTimeBounds();
  const fixedOrderFailures = [];
  for (const receipt of receipts) {
    if (typeof receipt?.id !== "string") throw Error("Invalid audit sequence");
    if (Object.hasOwn(receipt, "version") && receipt.version !== 1)
      throw Error("Unsupported audit receipt version");
    if (Object.hasOwn(receipt, "provider") && receipt.provider !== "internal")
      throw Error("Unexpected audit provider for the pinned diagnostic workload");
    if (Object.hasOwn(receipt, "purposeSha256") && receipt.purposeSha256 !== auditPurposeDigest)
      throw Error("Recorded audit charter differs from pinned purpose");
    const slot = Number(/^audit-(0|[1-9][0-9]*)$/.exec(receipt.id)?.[1]);
    if (!Number.isSafeInteger(slot) || slot <= previous || receipt.mode !== "audit" ||
        receipt.actualMoneyMovedCents !== 0) throw Error("Invalid audit sequence");
    // The audit ledger reserves the internal provider at zero cost and zero net.
    // Partial timing fixtures may omit these fields; declared amounts must agree.
    if (["simulatedNetCents", "simulatedCostCents"].some(field =>
      Object.hasOwn(receipt, field) && receipt[field] !== 0))
      throw Error("Expected zero simulated audit amounts");
    const generation = generationById?.get(receipt.id);
    if (generation !== undefined && generation - 1 > slot)
      throw Error("Checkpoint generation exceeds the available audit slots");
    // A check may finish in a later slot, including across a UTC day boundary.
    let slotElapsedMs;
    if (Object.hasOwn(receipt, "verifiedAt")) {
      const completed = typeof receipt.verifiedAt === "string" ? Date.parse(receipt.verifiedAt) : NaN;
      if (!Number.isFinite(completed) || new Date(completed).toISOString() !== receipt.verifiedAt ||
          Math.floor(completed / 21600000) < slot)
        throw Error("Invalid completion time for the recorded audit slot");
      slotElapsedMs = completed - slot * 21600000;
    }
    // A training cutoff also bounds the leading gap in a holdout. Missing slots have no observed outcome.
    if (previous >= 0 && slot - previous > 1)
      missingSlotRanges.push({first: previous + 1, last: slot - 1});
    previous = slot;
    const e = receipt.evidence;
    const order = JSON.stringify(e?.order);
    if (!['["archive","boot"]','["boot","archive"]'].includes(order))
      throw Error("Invalid diagnostic order");
    if (Object.hasOwn(e, "delivery") && e.review?.version !== 1)
      throw Error("Recorded diagnostic delivery requires version 1 review");
    if (Object.hasOwn(e, "delivery")) {
      const status = e.delivery?.status;
      if (!["baseline", "rejected", "canary", "active", "rollback"].includes(status))
        throw Error("Unknown recorded delivery status");
      // The pinned channel reader returns only the status when verification fails.
      if (status === "rejected" && (Object.hasOwn(e.delivery, "digest") || Object.hasOwn(e.delivery, "candidate")))
        throw Error("Rejected delivery cannot carry a policy identity");
      if ((status === "baseline" || status === "rollback") && Object.hasOwn(e.delivery, "candidate"))
        throw Error("Incumbent delivery cannot carry a candidate");
      if ((status === "baseline") !== (e.delivery.digest === baselineManifestDigest))
        throw Error("Delivery status and digest disagree on the commissioned baseline");
      if (["canary", "active", "rollback"].includes(status)) {
        const {candidate, digest} = e.delivery;
        if (typeof digest !== "string" || digest.length !== 64 || /[^a-f0-9]/.test(digest))
          throw Error("Incomplete or invalid field policy identity");
        if (status !== "rollback" && (!Number.isInteger(candidate) || candidate < 0 || candidate >= 20))
          throw Error("Incomplete or invalid field policy identity");
        if (status !== "rollback" && e.order[0] === "archive") {
          const width = fieldWindows[candidate % 5];
          const prior = fieldPriors[Math.floor(candidate / 5)];
          // Even a full window of archive failures and zero boot failures
          // cannot exceed these odds in the pinned delivery rule.
          if (5 * (prior + width) < 24 * prior)
            throw Error("Recorded field candidate cannot select archive first");
        }
      }
    }
    let reviewElapsedMs = 0;
    if (Object.hasOwn(e, "review")) {
      const versioned = e.review?.version === 1;
      if (e.review && Object.hasOwn(e.review, "version") && !versioned)
        throw Error("Unsupported diagnostic review version");
      if (e.review && (versioned || Object.hasOwn(e.review, "policyDigest")) && e.review.policyDigest !== reviewedPolicyDigest)
        throw Error("Recorded policy digest differs from pinned review policy");
      if (e.review && (versioned || Object.hasOwn(e.review, "planHash")) &&
          e.review.planHash !== createHash("sha256").update(order).digest("hex"))
        throw Error("Recorded plan digest differs from diagnostic order");
      const steps = e.review?.steps;
      const bootFirst = e.order[0] === "boot";
      const expectedSteps = bootFirst ? [...e.order, "admit-reorder"] : e.order;
      if (!Array.isArray(steps) || steps.length !== expectedSteps.length ||
          steps.some((step, i) => step?.runId !== receipt.id || step.step !== expectedSteps[i]))
        throw Error("Diagnostic review run or step differs from receipt");
      if (steps.slice(0, e.order.length).some(step => step.agent !== "rGi"))
        throw Error("Unexpected diagnostic review agent");
      if (bootFirst && steps.at(-1).agent !== "autogenous-wasm")
        throw Error("Unexpected reorder review agent");
      if (steps.some(step => step.verdict !== "pass"))
        throw Error("Expected a passing review verdict for each diagnostic");
      if (versioned || steps.some(step => Object.hasOwn(step, "prevHash") || Object.hasOwn(step, "thisHash")))
        ReceiptLog.fromJSON({receipts: steps});
      // The pinned reviewer completes its sequential decisions before verify(order).
      if (versioned) {
        for (const step of steps) {
          if (!Number.isFinite(step.latencyMs) || step.latencyMs < 0)
            throw Error("Invalid recorded review latency");
          reviewElapsedMs += step.latencyMs;
        }
      }
      if (steps.some(step => (versioned || Object.hasOwn(step, "model")) && step.model !== "deterministic"))
        throw Error("Recorded review model differs from the pinned deterministic reviewer");
      if (steps.some(step => (versioned || Object.hasOwn(step, "costUsd")) && step.costUsd !== 0))
        throw Error("Recorded review cost differs from the pinned zero-cost reviewer");
      if (bootFirst && (versioned || Object.hasOwn(steps.at(-1), "outputHash")) &&
          steps.at(-1).outputHash !== admittedReorderDigest)
        throw Error("Recorded reorder admission output differs from pinned approval");
      for (const step of steps.slice(0, e.order.length)) {
        if ((versioned || Object.hasOwn(step, "inputHash")) && step.inputHash !== reviewInputDigest[step.step])
          throw Error("Recorded diagnostic review input differs from pinned capability request");
        if ((versioned || Object.hasOwn(step, "outputHash")) && step.outputHash !== allowedDecisionDigest)
          throw Error("Recorded diagnostic review output differs from pinned policy approval");
      }
    }
    const internalV1 = receipt.version === 1 && receipt.provider === "internal";
    let complete = true;
    for (const check of e.order) {
      const result = e[check];
      if (typeof result?.ok !== "boolean") throw Error("Invalid diagnostic outcome");
      if ((Object.hasOwn(result, "error") || (internalV1 && !result.ok)) &&
          (result.ok || result.error !== failureCategory[check]))
        throw Error("Diagnostic failure category disagrees with recorded outcome or check");
      if (internalV1 && !result.ok && successFields[check].some(field => Object.hasOwn(result, field)))
        throw Error("Internal diagnostic failure contains success evidence");
      // Even a minimal row can narrow timing bounds before a pair is complete.
      // The probe returns guest startup only on successful boot verification.
      if (Object.hasOwn(result, "bootMs") && (check !== "boot" || !result.ok))
        throw Error("Recorded guest startup requires a successful boot");
      if (check === "archive" && result.ok &&
          (internalV1 ||
           Object.keys(archiveFixture).some(key => Object.hasOwn(result, key))) &&
          Object.entries(archiveFixture).some(([key, expected]) => result[key] !== expected))
        throw Error("Recorded archive fixture differs from pinned QA probe");
      if (check === "boot" && result.ok && (internalV1 || Object.hasOwn(result, "debianVersion")) &&
          (typeof result.debianVersion !== "string" || !/^13(?:\.\d+)*$/.test(result.debianVersion)))
        throw Error("Recorded Debian version differs from pinned boot probe");
      if (Object.hasOwn(result, "elapsedMs") && (!Number.isFinite(result.elapsedMs) ||
          result.elapsedMs < 0 || result.elapsedMs > maxDurationMs))
        throw Error("Full paired check durations and outcomes required");
      // The workbench rounds the nested guest startup interval to the nearest ms.
      if (check === "boot" && internalV1 && result.ok && !Object.hasOwn(result, "bootMs"))
        throw Error("Successful internal boot is missing its recorded guest startup time");
      if (check === "boot" && Object.hasOwn(result, "bootMs") &&
          (!Number.isSafeInteger(result.bootMs) || result.bootMs < 0 ||
           (result.elapsedMs ?? maxDurationMs) < result.bootMs - 0.5))
        throw Error("Full boot duration is inconsistent with recorded guest startup");
      if (!Object.hasOwn(result, "elapsedMs")) {
        if (check === "archive") coverage.missingArchive++;
        else coverage.missingBoot++;
        missingTimingIds[check].push(receipt.id);
        complete = false;
        continue;
      }
    }
    recordMissingOrderTimings(missingOrderDifferenceTimingIds, receipt.id, e);
    // A rounded guest startup bounds full boot time even when the full timing is missing.
    const bootLower = bootDurationLowerMs(e.boot);
    const archiveLower = e.archive.elapsedMs ?? 0;
    // Both probes run sequentially, including after a failure. Allow the
    // receipt timestamp its millisecond resolution when checking fractional timings.
    // The next ISO millisecond is excluded. Keep the displayed budget
    // separate from the exact comparison against that endpoint.
    const reviewTerms = e.review?.version === 1 ? e.review.steps.map(step => step.latencyMs) : [];
    let intervalUpper = Infinity;
    if (slotElapsedMs !== undefined) {
      // Subtract each review step before rounding the remaining diagnostic budget.
      intervalUpper = Number.isFinite(reviewElapsedMs)
        ? sumPairedDeltas([slotElapsedMs + 1, ...reviewTerms.map(ms => -ms)])
        : -Infinity;
    }
    const clock = workClock();
    if (slotElapsedMs !== undefined) clock.charge(e);
    if (slotElapsedMs !== undefined && clock.compare(slotElapsedMs + 1) >= 0) {
      const error = Error("Recorded diagnostic elapsed time exceeds the audit slot interval");
      error.timingInterval = {receiptId: receipt.id, archiveLowerMs: archiveLower,
        bootLowerMs: bootLower, availableUpperMs: intervalUpper};
      throw error;
    }
    if ((internalV1 || Object.hasOwn(e, "passed")) && e.passed !== (e.archive.ok && e.boot.ok))
      throw Error("Recorded verdict disagrees with diagnostic outcomes");
    validated.push({receipt, complete, archiveLower, bootLower, reviewTerms, slotElapsedMs});
  }
  // Pooled windows already include constraints from outside the scoring range.
  if (generationById) recordLedgerLimits(receipts, ledgerLimits);
  for (const row of validated) {
    const {receipt, complete, archiveLower, bootLower, reviewTerms} = row;
    const e = receipt.evidence;
    const [first, second] = e.order;
    row.window = orderWindowsByLedger.get(ledgerLimits)?.get(receipt.id);
    const limit = ledgerLimits.get(receipt.id);
    const slotElapsedMs = limit?.elapsedMs ?? row.slotElapsedMs;
    // Replace only the checks being compared with their v1 cost.
    // Reserve the remaining ledger work, including review and any
    // check after a failure. A zero shortfall at the exclusive end
    // precludes a strict underestimate. Null means it still fits.
    function deadlineShortfall(cost, checks) {
      if (slotElapsedMs === undefined) return null;
      const budget = limit?.budget;
      const reserved = budget?.tieClock() ?? workClock();
      if (!budget) reserved.charge(e);
      for (const check of checks) reserved.chargeCheck(e, check, -1);
      const available = (budget?.duration ?? slotElapsedMs + 1) - cost;
      return reserved.compare(available) < 0 ? null : errorMagnitude(reserved, -available);
    }
    // A ledger window has already reserved the minimum work of both
    // checks and the review. Only the additional time to reach v1
    // competes with other receipts, separately for each statistic.
    function countPossible(bounds, cost, checks) {
      bounds.upper++;
      if (!row.window) return;
      const gap = workClock(cost);
      for (const check of checks) gap.chargeCheck(e, check, -1);
      if (gap.compare(0) <= 0) return;
      if (!underestimateGroups.has(bounds)) underestimateGroups.set(bounds, []);
      underestimateGroups.get(bounds).push({window: row.window, ...gap.parts()});
    }
    const occupiedTerms = limit ? [...limit.reserved, ...reviewTerms] : reviewTerms;
    const availableTerms = slotElapsedMs === undefined ? [] :
      [slotElapsedMs + 1, ...occupiedTerms.map(ms => -ms)];
    const intervalUpper = slotElapsedMs === undefined ? Infinity : sumPairedDeltas(availableTerms);
    // Count actual outcomes even when the elapsed time for a check is missing.
    const outcome = e[first].ok
      ? (e[second].ok ? "bothPassed" : "onlySecondFailed")
      : (e[second].ok ? "onlyFirstFailed" : "bothFailed");
    outcomes[outcome]++;
    recordOutcomeCoverage(timingCoverageByOutcome, e, first, complete);
    byFirstCheck[first].recorded++;
    const modeledDelay = v1ReportingDelayMs(e, first);
    v1ModeledDelayMs += modeledDelay;
    const firstLower = first === "boot" ? bootLower : archiveLower;
    const nextLower = second === "boot" ? bootLower : archiveLower;
    // A first failure fixes the reporting time even if the second timing is absent.
    const delayTerms = [firstLower, e[first].ok ? nextLower : 0, -modeledDelay];
    const reportingTimeKnown = complete || (!e[first].ok && e[first].elapsedMs !== undefined);
    const residual = v1ReportingError(e);
    let magnitude = residual.magnitude;
    if (residual.sign > 0) reportingUnderestimates.lower++;
    if (reportingTimeKnown) {
      if (residual.sign > 0) reportingUnderestimates.upper++;
    } else {
      const checks = e[first].ok ? e.order : [first];
      const shortfall = deadlineShortfall(modeledDelay, checks);
      if (!shortfall) countPossible(reportingUnderestimates, modeledDelay, checks);
      if (residual.sign <= 0) magnitude = shortfall ?? errorMagnitude(workClock());
    }
    const absoluteErrorLowerMs = magnitude.ms;
    reportingErrorLower.push(absoluteErrorLowerMs);
    reportingMeanError.add(limit?.budget, reportingTimeKnown, delayTerms, absoluteErrorLowerMs);
    if (outcome !== "bothPassed") {
      failureErrorLower.push(absoluteErrorLowerMs);
      recordMissingReportingTimings(missingFailureDelayTimingIds, receipt.id, e);
    }
    // Compare the original terms so display rounding cannot create a false tie.
    // Chronological order keeps the earliest witness on an exact positive tie.
    if ((magnitude.whole || magnitude.digits) && (!largestMagnitude || magnitude.compare(largestMagnitude) > 0)) {
      largestMagnitude = magnitude;
      largestErrorLower = {receiptId: receipt.id, absoluteErrorLowerMs};
    }
    // Subtract the other probe and review together before rounding the budget.
    const remainingProbeMs = otherLower => slotElapsedMs === undefined ? maxDurationMs :
      Math.min(maxDurationMs, sumPairedDeltas([...availableTerms, -otherLower]));
    const firstUpper = e[first].elapsedMs ?? remainingProbeMs(nextLower);
    const nextUpper = e[second].elapsedMs ?? remainingProbeMs(firstLower);
    // An isolated pair can use at most its own deadline or the sum
    // of its probe caps. Ledger windows also constrain adjacent pairs.
    diagnosticLower.push(archiveLower, bootLower);
    const caps = [e.archive.elapsedMs ?? maxDurationMs, e.boot.elapsedMs ?? maxDurationMs];
    const limited = !complete && !row.window && availableTerms.length > 0 &&
      sumPairedDeltas([...availableTerms, -caps[0], -caps[1]]) < 0;
    diagnosticUpper.add(row, e.order, limited ? availableTerms : caps);
    // The reporting clock stops on a first failure, but the second check
    // still runs. Accumulate it directly, without subtracting rounded totals.
    if (!e[first].ok) {
      afterFailureLower.push(nextLower);
      afterFailureUpper.add(row, [second], [nextUpper]);
      if (e[second].elapsedMs !== undefined) afterFailureMeasured++;
      afterFailureModeledMs += v1Costs[second];
    }
    const reportingLower = firstLower + (e[first].ok ? nextLower : 0);
    const reportingUpper = Math.min(intervalUpper, firstUpper + (e[first].ok ? nextUpper : 0));
    const missingTimings = Number(e[first].elapsedMs === undefined) +
      Number(e[first].ok && e[second].elapsedMs === undefined);
    const interval = {reportingLower, reportingUpper, modeledDelay, missingTimings, budget: limit?.budget};
    reportingIntervals.push(interval);
    if (outcome !== "bothPassed") failureIntervals.push(interval);
    // Both probes run even on a first failure. Apply the same deadline
    // comparison to each probe and to its reporting delay.
    function recordCheckError(bounds, errors, check, minimum) {
      const cost = v1Costs[check];
      const known = e[check].elapsedMs !== undefined;
      let floor;
      if (known) {
        const error = v1CheckError(e, check);
        if (error.sign > 0) {
          bounds.lower++;
          bounds.upper++;
        }
        floor = error.magnitude.ms;
      } else {
        if (minimum > cost) bounds.lower++;
        const shortfall = deadlineShortfall(cost, [check]);
        if (!shortfall) countPossible(bounds, cost, [check]);
        floor = Math.max(minimum - cost, shortfall?.ms ?? 0);
      }
      errors.add(limit?.budget, known, [minimum, -cost], floor);
    }
    recordCheckError(v1ArchiveUnderestimatedCases, archiveErrorLower, "archive", archiveLower);
    recordCheckError(v1BootUnderestimatedCases, bootErrorLower, "boot", e.boot.ok ? bootLower : (e.boot.elapsedMs ?? 0));
    if (!e.archive.ok || !e.boot.ok) fixedOrderFailures.push({
      window: row.window,
      id: receipt.id, evidence: e, slotElapsedMs, budget: limit?.budget, archiveFailed: !e.archive.ok, bootFailed: !e.boot.ok,
      archiveLower, bootLower, archiveUpper: first === "archive" ? firstUpper : nextUpper,
      bootUpper: first === "boot" ? firstUpper : nextUpper
    });
    // Even perfect ordering must incur the cheaper of the two reporting delays.
    minimumReportingDelayLowerTerms.push(Math.min(
      firstLower + (e[first].ok ? nextLower : 0),
      nextLower + (e[second].ok ? firstLower : 0)
    ));
    // With two failures either order stops reporting at its first failure.
    // The quicker probe takes at most half of their shared elapsed time budget.
    const oracleIntervalUpper = outcome === "bothFailed" ? intervalUpper / 2 : intervalUpper;
    minimumReportingDelayUpperTerms.push(Math.min(
      oracleIntervalUpper,
      firstUpper + (e[first].ok ? nextUpper : 0),
      nextUpper + (e[second].ok ? firstUpper : 0)
    ));
    if (!complete) {
      // A measured first failure fixes the reporting delay for the recorded order.
      // The missing second duration still prevents a paired comparison.
      if (!e[first].ok && Object.hasOwn(e[first], "elapsedMs")) {
        unpairedFirstFailureDurations.push(e[first].elapsedMs);
        unpairedFirstFailureModeledMs += modeledDelay;
      }
      // With fixed durations, moving a failing second check forward can save time
      // only if the first check took time. An unknown duration may be positive.
      incompleteReportingLowerTerms.push(firstLower);
      if (e[first].ok) incompleteReportingLowerTerms.push(nextLower);
      incompleteReportingUpper.add(row, e[first].ok ? e.order : [first],
        reportingUpper === intervalUpper ? [intervalUpper] : [firstUpper, e[first].ok ? nextUpper : 0]);
      const reportingWidth = reportingUpper - reportingLower;
      if (reportingWidth > (widestReportingDelayInterval?.widthMs ?? 0))
        widestReportingDelayInterval = {id: receipt.id, widthMs: reportingWidth};
      // Moving a passing check before the recorded first failure costs its
      // entire duration. For two failures the penalty is the excess duration.
      if (!e[first].ok) {
        const competingLower = e[second].ok ? 0 : firstLower;
        const competingUpper = e[second].ok ? 0 : firstUpper;
        const widthMs = nextLower > competingUpper
          ? sumPairedDeltas([nextUpper, -nextLower, competingUpper, -competingLower])
          : Math.max(0, nextUpper - competingLower);
        if (widthMs > (widestRegressionInterval?.widthMs ?? 0))
          widestRegressionInterval = {id: receipt.id, widthMs};
      }
      const secondLower = e[first].ok ? 0 : nextLower;
      const upperSaving = outcome === "bothFailed" && e[first].elapsedMs === undefined
        ? missingFirstSavingMs(e, first, second, slotElapsedMs, limit?.budget)
        : firstUpper - secondLower;
      if (!e[second].ok && upperSaving > 0) {
        // If the first check passed, the failing second check reports earlier by
        // the full first duration. For joint failures subtract the largest
        // possible second duration to obtain the smallest possible saving.
        const secondUpper = e[first].ok ? 0 : nextUpper;
        const lower = Math.max(0, firstLower - secondUpper);
        const widthMs = upperSaving - lower;
        // Input is chronological. Keep the earliest receipt on an equal width.
        if (widthMs > (widestSavingsInterval?.widthMs ?? 0))
          widestSavingsInterval = {id: receipt.id, widthMs};
        if (limit?.budget && firstLower > secondLower && secondUpper > secondLower) {
          // Each extra ms of a second failure erases at most one ms of
          // hindsight savings, stopping at a tie. Deduct the shared slack
          // only once across all joint failures in this interval.
          incompleteLowerSavings.push(firstLower, -secondLower);
          bounds.add(limit.budget, incompleteLowerSavings,
            [Math.min(firstLower, secondUpper), -secondLower], [], -1);
        } else incompleteLowerSavings.push(lower);
        timingPriorityIds.push(receipt.id);
        // Even with a different order per case, savings cannot exceed
        // the time spent on the first checks that could be skipped.
        savingProbeTime.add(row, [first], [upperSaving]);
        bounds.add(limit?.budget, incompleteUpperSavings, [upperSaving], [Math.max(0, firstLower - secondLower)]);
      }
      continue;
    }
    timedSavings.push(maximumFixedDurationSavingMs(e[first], e[second]));
    timedOutcomes[outcome]++;
    timedV1ModeledDelayMs += modeledDelay;
    coverage.complete++;
    byFirstCheck[first].timed++;
    reportingDurations.push(e[first].elapsedMs);
    if (e[first].ok) reportingDurations.push(e[second].elapsedMs);
  }
  bounds.flush();
  for (const [counts, rows] of underestimateGroups) counts.upper -= excludedThresholds(rows);
  const observedDelayMs = sumPairedDeltas(reportingDurations);
  const diagnosticFloor = sumPairedDeltas(diagnosticLower);
  const totalDiagnosticElapsed = {
    lowerMs: diagnosticFloor, upperMs: diagnosticUpper.sum(),
    observedMs: coverage.complete === coverage.total ? diagnosticFloor : null,
    v1ModeledMs: receipts.length * (v1Costs.archive + v1Costs.boot)
  };
  const afterFailureCases = afterFailureLower.length;
  const afterFailureFloor = sumPairedDeltas(afterFailureLower);
  const elapsedAfterFirstFailure = afterFailureCases ? {
    cases: afterFailureCases, measuredCases: afterFailureMeasured,
    lowerMs: afterFailureFloor, upperMs: afterFailureUpper.sum(),
    observedMs: afterFailureMeasured === afterFailureCases ? afterFailureFloor : null,
    v1ModeledMs: afterFailureModeledMs
  } : null;
  validateDeliveryHistory(receipts, singleRetainedHistory, generationById);
  // A holdout intentionally excludes training receipts.
  const ledgerCoverage = previousSlot < 0
    ? ledgerCoverageThroughLastGeneration(validated, startupGenerations) : undefined;
  // Rank the same receipts independently for each metric. The v1 percentile
  // need not come from the audit that determines the observed percentile.
  const rank = Math.ceil(95 * receipts.length / 100);
  const ranked = (key, rows = reportingIntervals) => rows.map(row => row[key]).sort((a, b) => a - b);
  const v1ModeledMs = ranked("modeledDelay")[rank - 1];
  const lowerMs = ranked("reportingLower")[rank - 1];
  // Compare each receipt with its own v1 prediction before ranking. Matching
  // marginal percentiles can conceal offsetting errors on different receipts.
  // Ranking the individual lower bounds is conservative until all pairs exist.
  const sortedErrorFloors = reportingErrorLower.toSorted((a, b) => a - b);
  const absoluteErrorP95LowerMs = sortedErrorFloors[rank - 1];
  // Passing both checks makes the reporting delay independent of order.
  // Rank failures separately, counting a joint failure once. No failures
  // means no evidence about failure delay, even with complete timings.
  const allFailureDelaysKnown = !missingFailureDelayTimingIds.archive.length && !missingFailureDelayTimingIds.boot.length;
  const failureRank = Math.ceil(95 * failureErrorLower.length / 100);
  const failureLowerMs = failureErrorLower.sort((a, b) => a - b)[failureRank - 1];
  // Compare the two delay percentiles on the same failure sample. Each
  // percentile can come from a different audit. Keep the paired error below.
  const failureDelayFloor = ranked("reportingLower", failureIntervals)[failureRank - 1];
  const failureReportingDelayP95 = failureRank ? {
    cases: failureIntervals.length, rank: failureRank, lowerMs: failureDelayFloor,
    upperMs: allFailureDelaysKnown ? failureDelayFloor : sharedReportingUpper(failureIntervals, failureRank),
    observedMs: allFailureDelaysKnown ? failureDelayFloor : null,
    v1ModeledMs: ranked("modeledDelay", failureIntervals)[failureRank - 1]
  } : null;
  const v1FailureDelayAbsoluteErrorP95 = failureRank ? {
    cases: failureErrorLower.length, rank: failureRank, lowerMs: failureLowerMs,
    observedMs: allFailureDelaysKnown ? failureLowerMs : null
  } : null;
  // Completing the last pair narrows the interval to a point. Keep the
  // same omission analysis and avoid subtracting rounded order totals.
  const interval = fixedOrderIntervals(fixedOrderFailures);
  const full = interval();
  const fixedDurationBootFirstMinusArchiveFirstMs = {lower: full.lower, upper: full.upper};
  const fixedDurationOrderLeaveOneOut = fixedOrderLeaveOneOut(
    fixedOrderFailures, receipts.length, full, interval
  );
  const omissions = failureOmissions(receipts, fixedOrderFailures, full, ledgerLimits, false);
  const sensitivity = omissions.length ? {fixedDurationAlternatingFailureOmissions: omissions} : {};
  const clusters = failureOmissions(receipts, fixedOrderFailures, full, ledgerLimits, true);
  if (clusters.length) sensitivity.fixedDurationFailureClusterOmissions = clusters;
  const gaps = receiptGaps(receipts, startupGenerations);
  const immediate = immediateFailureFollowups(receipts, fixedOrderFailures, gaps);
  if (immediate.coverage.length) sensitivity.immediateFollowupCoverage = immediate.coverage;
  if (immediate.outcomes.length) sensitivity.immediateFollowups = immediate.outcomes;
  const followups = recoveryFollowups(receipts, fixedOrderFailures);
  if (followups.length) sensitivity.recoveryFollowups = followups;
  const {missing: missingRegressionTimingIds, penalty: fixedDurationSwapPenalty} = swapPenalties(receipts, ledgerLimits);
  // Compare source durations before rounding gains. For incomplete pairs
  // these are one-sided exclusions. With complete pairs they identify
  // exactly which orders miss 25% at the measured durations.
  const exclusions = [];
  const fixedRequirements = fixedOrder25PctRequirements(receipts, fixedOrderFailures, exclusions);
  const anyRequirements = anyOrder25PctRequirements(receipts, fixedOrderFailures, exclusions);
  if (coverage.complete !== coverage.total) {
    const error = new Error("Full paired check durations required");
    error.coverage = coverage;
    if (ledgerCoverage) error.ledgerCoverage = ledgerCoverage;
    // Keep independent endpoints for the separate recovery scenarios.
    const upperBounds = ranked("reportingUpper");
    const upperMs = sharedReportingUpper(reportingIntervals, rank);
    error.retainedReportingDelayP95 = {
      cases: receipts.length, rank, lowerMs, upperMs, v1ModeledMs
    };
    // For a candidate bound, at least rank floors must fit below or at it.
    // With k recoveries, rank - k current upper bounds must also fit. These
    // conditions suffice: fill the remaining places from eligible floors.
    // Report only improvements over the shared bound that the independent
    // endpoints alone certify when recovered times equal their floors.
    error.p95UpperRecoveryByTimingBudget = recoveryByTimingBudget(reportingIntervals, rank, upperMs);
    error.p95RecoveryTimingIds = firstRecoveryTimings(
      reportingIntervals, receipts, rank, error.p95UpperRecoveryByTimingBudget[0]
    );
    error.p95UpperRecoveryByBudget = [];
    let previousBest = upperMs;
    for (let receiptsNeeded = 1; receiptsNeeded <= rank && previousBest > lowerMs; receiptsNeeded++) {
      const bestUpperMs = Math.max(lowerMs, upperBounds[rank - receiptsNeeded - 1] ?? 0);
      if (bestUpperMs < previousBest) {
        error.p95UpperRecoveryByBudget.push({receiptsNeeded, bestUpperMs});
        previousBest = bestUpperMs;
      }
    }
    // Recovering one receipt can move the rank down by at most one place.
    // Its own floor also limits that improvement. Keep all other bounds fixed.
    const previousUpper = upperBounds[rank - 2] ?? 0;
    error.p95UpperRecovery = [];
    for (const [index, {reportingLower, reportingUpper}] of reportingIntervals.entries()) {
      const bestUpperMs = Math.max(previousUpper, reportingLower);
      if (reportingUpper < upperMs || bestUpperMs >= upperMs) continue;
      const {id, evidence} = receipts[index];
      const [first] = evidence.order;
      const contributing = evidence[first].ok ? evidence.order : [first];
      const missing = contributing.filter(check => evidence[check].elapsedMs === undefined);
      error.p95UpperRecovery.push({id, missing, bestUpperMs});
    }
    Object.assign(error, diagnosticCosts(receipts, coverage.complete));
    const recordedStartups = receipts.filter(({evidence: {boot}}) =>
      boot.ok && Number.isSafeInteger(boot.bootMs));
    error.guestStartupTailCoverage = guestStartupTailCoverage(recordedStartups);
    const startup = recordedStartups.filter(row => row.evidence.boot.elapsedMs === undefined)
      .map(({id, evidence: {boot}}) => ({receiptId: id, bootMs: boot.bootMs}))
      .sort((a, b) => a.bootMs - b.bootMs);
    error.v1ReportingDelayUnderestimatedCases = reportingUnderestimates;
    error.v1ArchiveUnderestimatedCases = v1ArchiveUnderestimatedCases;
    error.v1BootUnderestimatedCases = v1BootUnderestimatedCases;
    error.largestV1ReportingDelayErrorLower = largestErrorLower;
    error.v1ReportingDelayMeanAbsoluteErrorLowerMs = reportingMeanError.mean(receipts.length);
    error.v1ReportingDelayAbsoluteErrorP95LowerMs = absoluteErrorP95LowerMs;
    error.v1ErrorP95LowerLeaveOneOut = leaveOneOutErrorP95(
      receipts, reportingErrorLower, sortedErrorFloors, absoluteErrorP95LowerMs
    );
    error.failureReportingDelayP95 = failureReportingDelayP95;
    error.elapsedAfterFirstFailure = elapsedAfterFirstFailure;
    error.totalDiagnosticElapsed = totalDiagnosticElapsed;
    error.v1FailureDelayAbsoluteErrorP95 = v1FailureDelayAbsoluteErrorP95;
    error.v1ArchiveMeanAbsoluteErrorLowerMs = archiveErrorLower.mean(receipts.length);
    error.v1BootMeanAbsoluteErrorLowerMs = bootErrorLower.mean(receipts.length);
    const count = startup.length;
    error.guestStartupChanges = guestStartupChanges(receipts, gaps);
    error.guestStartupP95LeavePairOut = startupP95LeavePairOut(receipts, startup);
    error.guestStartupWithoutFullBoot = {
      cases: count,
      medianMs: count ? (startup[Math.floor((count - 1) / 2)].bootMs + startup[Math.floor(count / 2)].bootMs) / 2 : null,
      // Nearest rank describes this retained sample. Stable sort preserves receipt order on ties.
      p95Ms: count ? startup[Math.ceil(95 * count / 100) - 1].bootMs : null,
      slowest: count ? startup.find(row => row.bootMs === startup.at(-1).bootMs) : null
    };
    error.fixedDurationBootFirstMinusArchiveFirstMs = fixedDurationBootFirstMinusArchiveFirstMs;
    error.fixedDurationOrderLeaveOneOut = fixedDurationOrderLeaveOneOut;
    Object.assign(error, sensitivity);
    error.fixedOrderCrossover = fixedOrderCrossover(fixedOrderFailures, missingOrderDifferenceTimingIds);
    error.fixedOrderScreens = fixedOrderScreens(fixedOrderFailures, missingOrderDifferenceTimingIds);
    error.fixedOrderSumScreens = fixedOrderSumScreens(fixedOrderFailures, missingOrderDifferenceTimingIds);
    Object.assign(error, fixedRequirements, anyRequirements);
    if (exclusions.length) error.fixedDuration25PctExclusions = exclusions;
    // Savings are recorded delay minus fixed delay. Only cases whose
    // order changes contribute. Their windows still reserve work from
    // the full ledger, including cases outside each subset.
    const recordedBoot = fixedOrderIntervals(fixedOrderFailures.filter(row => row.evidence.order[0] === "boot"))();
    const recordedArchive = fixedOrderIntervals(fixedOrderFailures.filter(row => row.evidence.order[0] === "archive"))();
    error.fixedOrderSavingsLowerMs = {archiveFirst: recordedBoot.lower, bootFirst: 0 - recordedArchive.upper};
    error.fixedOrderSavingsUpperMs = {archiveFirst: recordedBoot.upper, bootFirst: 0 - recordedArchive.lower};
    error.byFirstCheck = byFirstCheck;
    error.missingTimingIds = missingTimingIds;
    error.missingFailureDelayTimingIds = missingFailureDelayTimingIds;
    error.missingOrderDifferenceTimingIds = missingOrderDifferenceTimingIds;
    error.v1ModeledDelayMs = v1ModeledDelayMs;
    error.outcomes = outcomes;
    error.timedOutcomes = timedOutcomes;
    error.timingCoverageByOutcome = timingCoverageByOutcome;
    error.orderComparisonRecovery = orderComparisonRecovery(receipts, missingTimingIds);
    error.failureDelayComparisonRecovery = orderComparisonRecovery(
      receipts.filter(({evidence}) => diagnosticOutcome(evidence) !== "bothPassed"), missingFailureDelayTimingIds);
    error.timedV1ModeledDelayMs = timedV1ModeledDelayMs;
    error.timedObservedDelayMs = coverage.complete ? observedDelayMs : null;
    error.unpairedFirstFailureDelay = {
      cases: unpairedFirstFailureDurations.length,
      observedMs: unpairedFirstFailureDurations.length ? sumPairedDeltas(unpairedFirstFailureDurations) : null,
      v1ModeledMs: unpairedFirstFailureDurations.length ? unpairedFirstFailureModeledMs : null
    };
    error.timingPriorityIds = timingPriorityIds;
    // Hindsight savings are the positive part of the improvement from a
    // swap. Ignore cases that cannot improve and durations that cancel in
    // the difference. This does not reduce the evidence needed for a score.
    const canSave = new Set(timingPriorityIds);
    error.missingSavingsTimingIds = {
      archive: missingOrderDifferenceTimingIds.archive.filter(id => canSave.has(id)),
      boot: missingOrderDifferenceTimingIds.boot.filter(id => canSave.has(id))
    };
    error.widestReportingDelayInterval = widestReportingDelayInterval;
    error.widestSavingsInterval = widestSavingsInterval;
    error.widestRegressionInterval = widestRegressionInterval;
    error.missingRegressionTimingIds = missingRegressionTimingIds;
    error.fixedDurationSwapPenalty = fixedDurationSwapPenalty;
    error.retainedReportingDelayLowerMs = sumPairedDeltas([...reportingDurations, ...incompleteReportingLowerTerms]);
    error.retainedReportingDelayUpperMs = incompleteReportingUpper.sum(reportingDurations);
    // The first probe bound accounts for overlapping deadlines. The
    // separate savings bound also deducts the cost of a second failure.
    const savingsCeiling = measured => Math.min(
      savingProbeTime.sum(measured), sumPairedDeltas([...measured, ...incompleteUpperSavings])
    );
    error.incompleteFixedDurationSavingsUpperMs = savingsCeiling([]);
    error.retainedFixedDurationSavingsLowerMs = sumPairedDeltas([...timedSavings, ...incompleteLowerSavings]);
    error.retainedFixedDurationSavingsUpperMs = savingsCeiling(timedSavings);
    // Recorded delay equals oracle savings plus the unavoidable reporting delay.
    // Bounding the latter separately avoids counting a longer saved check against its own gain.
    const savingsLower = error.retainedFixedDurationSavingsLowerMs;
    error.retainedFixedDurationGainLowerFraction = null;
    if (error.retainedReportingDelayLowerMs > 0) {
      error.retainedFixedDurationGainLowerFraction = savingsLower === 0 ? 0 : Math.max(
        savingsLower / error.retainedReportingDelayUpperMs,
        savingsLower / sumPairedDeltas([savingsLower, ...minimumReportingDelayUpperTerms])
      );
    }
    // Gain = saving / (saving + unavoidable delay). Bound each term in
    // the direction that maximizes gain, withholding ratios for possible zero totals.
    const savingsUpper = error.retainedFixedDurationSavingsUpperMs;
    error.retainedFixedDurationGainUpperFraction = null;
    if (error.retainedReportingDelayLowerMs > 0) {
      error.retainedFixedDurationGainUpperFraction = savingsUpper === 0 ? 0 : Math.min(
        savingsUpper / error.retainedReportingDelayLowerMs,
        savingsUpper / sumPairedDeltas([savingsUpper, ...minimumReportingDelayLowerTerms])
      );
    }
    if (missingSlotRanges.length) error.missingSlotRanges = missingSlotRanges;
    throw error;
  }
  return {model:"observed-cost-replay-v1", cases:receipts.length,
    ...(ledgerCoverage ? {ledgerCoverage} : {}),
    ...diagnosticCosts(receipts, coverage.complete),
    // With both full durations present every lower endpoint is exact.
    reportingDelayP95: {rank, observedMs: lowerMs, v1ModeledMs},
    v1ReportingDelayAbsoluteErrorP95Ms: absoluteErrorP95LowerMs,
    failureReportingDelayP95, v1FailureDelayAbsoluteErrorP95, elapsedAfterFirstFailure,
    fixedDurationBootFirstMinusArchiveFirstMs, fixedDurationOrderLeaveOneOut, fixedDurationSwapPenalty,
    ...sensitivity,
    // A zero recorded delay has no defined percentage reduction.
    fixedDuration25PctExclusions: observedDelayMs > 0 ? exclusions : null,
    observedDelayMs, v1ModeledDelayMs, totalDiagnosticElapsed,
    ...(missingSlotRanges.length ? {missingSlotRanges} : {})};
}
// Each snapshot must pass the single-checkpoint sequence and outcome checks.
// Defer only timing coverage so that overlapping snapshots report unique cases.
export function validateSnapshotForPooling(snapshot) {
  try {
    replay(snapshot);
  } catch (error) {
    if (!error.coverage) throw error;
  }
}

export function recordSnapshotGenerations(snapshot, generationById) {
  if (snapshot.generation === undefined) return;
  for (const [index, receipt] of snapshot.receipts.entries()) {
    const generation = snapshot.generation - snapshot.receipts.length + index + 1;
    if (generationById.has(receipt.id) && generationById.get(receipt.id) !== generation) {
      const error = Error("Conflicting generation for " + receipt.id);
      error.generationConflict = {receiptId: receipt.id, previous: generationById.get(receipt.id), incoming: generation};
      throw error;
    }
    generationById.set(receipt.id, generation);
  }
}

function uniqueReceipts(snapshots, trainingCases = 0, generationById = new Map(), ledgerLimits) {
  if (!Number.isSafeInteger(trainingCases) || trainingCases < 0 || trainingCases > 360)
    throw Error("Invalid training case count");
  if (typeof snapshots === "string") throw Error("Expected a collection of audit snapshots");
  const byId = new Map();
  for (const snapshot of snapshots) {
    validateSnapshotForPooling(snapshot);
    recordSnapshotGenerations(snapshot, generationById);
    for (const receipt of snapshot.receipts) {
      if (byId.has(receipt.id) && (!isDeepStrictEqual(byId.get(receipt.id), receipt) ||
          !sameEmbeddedDurations(receipt, byId.get(receipt.id))))
        throw Error("Conflicting copies of receipt " + receipt.id);
      byId.set(receipt.id, receipt);
      // Four six-hour audit slots per day across the 90-day continuity trial.
      if (trainingCases + byId.size > 360) throw Error("Expected at most 360 unique receipts");
    }
  }
  const receipts = [...byId.values()].sort((a, b) => Number(a.id.slice(6)) - Number(b.id.slice(6)));
  validatePooledHistory(receipts, generationById, ledgerLimits);
  return receipts;
}

export function validatePooledHistory(receipts, generationById, ledgerLimits = new Map()) {
  // Every unique receipt consumes one generation, including receipts from partial snapshots.
  let minimumGeneration = 1;
  let previousSlotOffset;
  let previousAnchor = -1;
  const knownGenerations = new Map(generationById);
  for (const [index, receipt] of receipts.entries()) {
    const declared = generationById.get(receipt.id);
    if (declared !== undefined) {
      // With at most one audit per slot, slot minus generation cannot decrease.
      const slotOffset = Number(receipt.id.slice(6)) - declared;
      if (previousSlotOffset !== undefined && slotOffset < previousSlotOffset)
        throw Error("Checkpoint generation advanced faster than elapsed audit slots");
      previousSlotOffset = slotOffset;
      // Each intervening receipt consumes one generation. When all are
      // accounted for, even nonconsecutive slots have exact generations.
      const allGenerationsObserved = declared === minimumGeneration;
      let nextSlot = Number(receipt.id.slice(6));
      for (let i = index - 1; i > previousAnchor; i--) {
        const slot = Number(receipts[i].id.slice(6));
        // Even with missing generations elsewhere, adjacent occupied slots
        // immediately before the anchor are exact ledger predecessors.
        if (!allGenerationsObserved && nextSlot - slot !== 1) break;
        knownGenerations.set(receipts[i].id, declared - (index - i));
        nextSlot = slot;
      }
      previousAnchor = index;
    } else if (index > 0) {
      // An occupied next slot leaves no room for an intervening generation.
      const previous = receipts[index - 1];
      const previousGeneration = knownGenerations.get(previous.id);
      if (previousGeneration !== undefined && Number(receipt.id.slice(6)) === Number(previous.id.slice(6)) + 1)
        knownGenerations.set(receipt.id, previousGeneration + 1);
    }
    const generation = declared ?? minimumGeneration;
    if (generation < minimumGeneration) throw Error("Conflicting checkpoint generation order");
    minimumGeneration = generation + 1;
  }
  // Every receipt between known generations consumes a commit, even when
  // gaps allow several generation numbers. Charge its work in slot order
  // without assigning it a generation or constraining unanchored samples.
  const anchored = row => knownGenerations.has(row.id);
  const first = receipts.findIndex(anchored);
  if (first !== -1) {
    const last = receipts.findLastIndex(anchored);
    recordLedgerLimits(receipts.slice(first, last + 1), ledgerLimits);
  }
  validateDeliveryHistory(receipts, false, knownGenerations);
}

function validateWindow(firstSlot, lastSlot) {
  if (!Number.isSafeInteger(firstSlot) || !Number.isSafeInteger(lastSlot) ||
      firstSlot < 0 || lastSlot < firstSlot || lastSlot - firstSlot >= 360)
    throw Error("Expected a window of 1 to 360 audit slots");
}

export function parseWindowSlots(first, last) {
  if (![first, last].every(slot => /^(0|[1-9][0-9]*)$/.test(slot)))
    throw Error("Expected decimal audit slot numbers");
  const slots = [Number(first), Number(last)];
  validateWindow(...slots);
  return slots;
}

// Count only the order actually executed. Missing slots have no observed order.
export function receiptWindowCoverage(snapshots, firstSlot, lastSlot) {
  validateWindow(firstSlot, lastSlot);
  const generations = new Map();
  const ledgerLimits = new Map();
  const receipts = uniqueReceipts(snapshots, 0, generations, ledgerLimits);
  return coverageForReceipts(receipts, firstSlot, lastSlot, generations, ledgerLimits);
}

// With fixed durations, switching to the second check first can only save
// time if it failed. When both failed, it must finish strictly sooner.
function swapBenefit(row, slot, first, second, limit) {
  const {evidence} = row;
  if (evidence[second].ok) return {guaranteed: false, possible: false};
  // With both failure durations recorded, the source decimals settle the
  // order even when the numerical delay difference rounds to zero.
  if (!evidence[first].ok && evidence[first].elapsedMs !== undefined && evidence[second].elapsedMs !== undefined) {
    const beneficial = compareDurations(evidence[first], evidence[second]) > 0;
    return {guaranteed: beneficial, possible: beneficial};
  }
  const firstLower = first === "boot" ? bootDurationLowerMs(evidence.boot) : (evidence.archive.elapsedMs ?? 0);
  if (evidence[first].ok) return {guaranteed: firstLower > 0,
    possible: (evidence[first].elapsedMs ?? maxDurationMs) > 0};

  // A tie needs exactly the difference between the two minimum durations.
  // Test this difference against the exclusive deadline before rounding.
  const x = workKey(evidence[first], "elapsedMs", firstLower);
  const secondLower = second === "boot" ? bootDurationLowerMs(evidence.boot) : (evidence.archive.elapsedMs ?? 0);
  const y = workKey(evidence[second], "elapsedMs", secondLower);
  const difference = workClock();
  difference.gap([x, y]);
  const order = difference.compare(0);
  const gap = order > 0 ? [x, y] : [y, x];
  let fits = true;
  if (limit || row.verifiedAt !== undefined) {
    const clock = limit ? limit.budget.tieClock() : workClock();
    if (!limit) clock.charge(evidence);
    clock.gap(gap);
    const end = limit ? limit.budget.duration : Date.parse(row.verifiedAt) - slot * 21600000 + 1;
    fits = clock.compare(end) < 0;
  }
  // A strict win requires either an existing lead at the floors or
  // enough time for the missing first check to exceed the second.
  const secondMinimum = evidence[second].elapsedMs === undefined ? {elapsedMs: secondLower} : evidence[second];
  const canPass = evidence[first].elapsedMs === undefined &&
    compareDurations(secondMinimum, {elapsedMs: maxDurationMs}) < 0;
  return {guaranteed: order > 0 && (!fits || evidence[second].elapsedMs !== undefined),
    possible: order > 0 || (fits && canPass), order, gap};
}

// At a joint failure a missing duration can reach or cross a tie.
// Count each direction separately without resolving individual slots.
function countSwaps(bounds, swap, window, groups) {
  if (swap.guaranteed) bounds.lower++;
  if (swap.possible) bounds.upper++;
  if (!window || swap.guaranteed || !swap.possible || swap.order === 0) return;
  const clock = workClock();
  clock.gap(swap.gap);
  if (!groups.has(bounds)) groups.set(bounds, {avoid: [], achieve: []});
  const {avoid, achieve} = groups.get(bounds);
  const rows = swap.order > 0 ? avoid : achieve;
  rows.push({window, ...clock.parts()});
}

// Keep the earliest possible finish for each attainable threshold count.
// Skipping a threshold leaves its measured work reserved by the ledger.
// Iterate backwards so a receipt contributes once. Strict deadlines
// leave room for an arbitrarily small improvement beyond a feasible tie.
function excludedThresholds(rows) {
  let excluded = 0;
  for (const group of orderGroups(rows)) {
    const {scaled} = scaleOrderWindows(group);
    const earliest = [scaled[0].window.start];
    for (const {window, capacity} of scaled) {
      for (let n = earliest.length - 1; n >= 0; n--) {
        const start = earliest[n] > window.start ? earliest[n] : window.start;
        const end = start + capacity;
        if (end < window.end && (earliest[n + 1] === undefined || end < earliest[n + 1]))
          earliest[n + 1] = end;
      }
    }
    excluded += group.length - (earliest.length - 1);
  }
  return excluded;
}

function coverageForReceipts(receipts, firstSlot, lastSlot, generations, ledgerLimits) {
  const bySlot = new Map(receipts.map(row => [Number(row.id.slice(6)), row]));
  const slotsWithoutCommittedReceipt = [];
  const missingCommittedSlots = [];
  let excessMissingSlots = 0;
  let minimumMissingCommits = 0;
  for (const {left, right, unseen, skippedSlots} of generationIntervals(receipts, generations)) {
    const start = Math.max(firstSlot, left + 1);
    const end = Math.min(lastSlot, right - 1);
    let missing = 0;
    for (let gap = start; gap <= end; gap++) {
      if (bySlot.has(gap)) continue;
      missing++;
      if (unseen === 0) slotsWithoutCommittedReceipt.push(gap);
      else if (skippedSlots === 0) missingCommittedSlots.push(gap);
    }
    // Even if every skip occurred inside the window, its remaining
    // missing slots must have committed receipts.
    minimumMissingCommits += Math.max(0, missing - skippedSlots);
    excessMissingSlots += Math.max(0, missing - unseen);
  }

  const byFirstCheck = emptyOrderCoverage();
  const timingCoverageByOutcome = emptyOutcomeCoverage();
  const failingCases = {recorded: 0, timed: 0};
  const jointFailureCases = {recorded: 0, timed: 0};
  const reversals = {lower: 0, upper: 0, unresolvedSlots: []};
  const swapBenefitSlots = {positiveAtRecordedDurations: [], secondFailureMissingTiming: [], unresolvedWithMissingTiming: []};
  const swapGroups = new Map();
  const windows = orderWindowsByLedger.get(ledgerLimits);
  const beneficialSwapCountBounds = {lower: 0, upper: 0};
  const committedHarmfulSwapCountBounds = {lower: 0, upper: 0};
  const timingPairs = {both: 0, archiveOnly: 0, bootOnly: 0, neither: 0};
  const expected = lastSlot - firstSlot + 1;
  const missingSlots = [];
  const missingTimingSlots = {archive: [], boot: []};
  const missingReportingDelayTimingSlots = {archive: [], boot: []};
  const missingOrderDifferenceTimingSlots = {archive: [], boot: []};
  for (let offset = 0; offset < expected; offset++) {
    const slot = firstSlot + offset;
    const row = bySlot.get(slot);
    if (!row) {
      missingSlots.push(slot);
      beneficialSwapCountBounds.upper++;
      continue;
    }
    const evidence = row.evidence;
    const [first, second] = evidence.order;
    const limit = ledgerLimits.get(row.id);
    const benefit = swapBenefit(row, slot, first, second, limit);
    const jointWindow = !evidence.archive.ok && !evidence.boot.ok ? windows?.get(row.id) : undefined;
    countSwaps(beneficialSwapCountBounds, benefit, jointWindow, swapGroups);
    if (benefit.possible && !benefit.guaranteed)
      swapBenefitSlots.unresolvedWithMissingTiming.push(slot);

    // A strict loss is a strict benefit in the reverse comparison. Ties
    // count in neither direction, so subtracting wins would overstate harm.
    const harm = swapBenefit(row, slot, second, first, limit);
    countSwaps(committedHarmfulSwapCountBounds, harm, jointWindow, swapGroups);
    const group = byFirstCheck[first];
    group.recorded++;
    const archiveTimed = Object.hasOwn(evidence.archive, "elapsedMs");
    const bootTimed = Object.hasOwn(evidence.boot, "elapsedMs");
    recordOutcomeCoverage(timingCoverageByOutcome, evidence, first, archiveTimed && bootTimed);
    if (!archiveTimed) missingTimingSlots.archive.push(slot);
    if (!bootTimed) missingTimingSlots.boot.push(slot);
    recordMissingReportingTimings(missingReportingDelayTimingSlots, slot, evidence);
    recordMissingOrderTimings(missingOrderDifferenceTimingSlots, slot, evidence);
    if (!evidence.archive.ok && !evidence.boot.ok) {
      // Compare the order v1 prefers with its opposite, independent of
      // which check ran first. A tie is not a reversal. Exclude missing rows.
      const reversal = v1ReportingDelayMs(evidence, first) < v1ReportingDelayMs(evidence, second)
        ? benefit : harm;
      countSwaps(reversals, reversal, jointWindow, swapGroups);
      if (reversal.possible && !reversal.guaranteed) reversals.unresolvedSlots.push(slot);
      jointFailureCases.recorded++;
      if (archiveTimed && bootTimed) jointFailureCases.timed++;
    }
    if (!evidence.archive.ok || !evidence.boot.ok) {
      failingCases.recorded++;
      if (archiveTimed && bootTimed) {
        failingCases.timed++;
        if (benefit.guaranteed)
          swapBenefitSlots.positiveAtRecordedDurations.push(slot);
      } else if (!evidence[second].ok) {
        swapBenefitSlots.secondFailureMissingTiming.push(slot);
      }
    }
    if (archiveTimed && bootTimed) {
      timingPairs.both++;
      group.timed++;
    } else if (archiveTimed) timingPairs.archiveOnly++;
    else if (bootTimed) timingPairs.bootOnly++;
    else timingPairs.neither++;
  }
  for (const [bounds, {avoid, achieve}] of swapGroups) {
    bounds.lower += excludedThresholds(avoid);
    bounds.upper -= excludedThresholds(achieve);
  }
  // Unobserved slots may contain beneficial swaps, except where the ledger
  // proves no audit was committed. Neither bound estimates elapsed time.
  const missingCommittedCountBounds = {
    lower: minimumMissingCommits,
    upper: missingSlots.length - excessMissingSlots
  };
  // These are separate worst cases. A missing audit can contribute to
  // either upper bound, but cannot be a win and a loss at the same time.
  committedHarmfulSwapCountBounds.upper += missingCommittedCountBounds.upper;
  const committedBeneficialSwapCountBounds = {
    lower: beneficialSwapCountBounds.lower,
    upper: beneficialSwapCountBounds.upper - excessMissingSlots
  };
  return {firstSlot, lastSlot, expected, recorded: expected - missingSlots.length, missingSlots, slotsWithoutCommittedReceipt, missingCommittedSlots, missingCommittedCountBounds, missingTimingSlots, missingReportingDelayTimingSlots, missingOrderDifferenceTimingSlots, byFirstCheck, timingCoverageByOutcome, timingPairs, failingCases, jointFailureCases, swapBenefitSlots, beneficialSwapCountBounds, committedBeneficialSwapCountBounds, committedHarmfulSwapCountBounds,
    recordedJointFailureV1Reversals: jointFailureCases.recorded ? reversals : null};
}

// An explicit window can be scored only when every requested slot is observed.
export function replayWindow(snapshots, firstSlot, lastSlot) {
  validateWindow(firstSlot, lastSlot);
  const generations = new Map();
  const ledgerLimits = new Map();
  const history = uniqueReceipts(snapshots, 0, generations, ledgerLimits);
  const receipts = history.filter(receipt => {
    const slot = Number(receipt.id.slice(6));
    return slot >= firstSlot && slot <= lastSlot;
  });
  const expected = lastSlot - firstSlot + 1;
  if (receipts.length !== expected) {
    const {missingSlots, slotsWithoutCommittedReceipt, missingCommittedSlots, missingCommittedCountBounds, missingTimingSlots,
      timingPairs, failingCases} = coverageForReceipts(history, firstSlot, lastSlot, generations, ledgerLimits);
    const error = Error("Missing audit receipts within the requested scoring window");
    error.incompleteWindow = {firstSlot, lastSlot, missingSlots, slotsWithoutCommittedReceipt, missingCommittedSlots, missingCommittedCountBounds, missingTimingSlots,
      timingPairs, failingCases};
    throw error;
  }
  return {firstSlot, lastSlot, ...replayReceipts(receipts, -1, {ledgerLimits})};
}

export function replayHistoryWithReceipts(snapshots, validateSample, trainingCases, previousSlot, generationById = new Map()) {
  const ledgerLimits = new Map();
  const receipts = uniqueReceipts(snapshots, trainingCases, generationById, ledgerLimits);
  if (!receipts.length) throw Error("Expected at least one retained audit receipt");
  validateSample?.(receipts);
  return {receipts, generationById, score: replayReceipts(receipts, previousSlot, {startupGenerations: generationById, ledgerLimits})};
}

export function replayHistory(snapshots) {
  return replayHistoryWithReceipts(snapshots).score;
}

// The same diagnostic order can come from different policies. Copy only
// the identity fields recorded by the operator, never extra receipt data.
export function timingDelivery(evidence) {
  const delivery = evidence?.delivery;
  if (!delivery) return undefined;
  const identity = {status: delivery.status};
  if (Object.hasOwn(delivery, "digest")) identity.digest = delivery.digest;
  if (Object.hasOwn(delivery, "candidate")) identity.candidate = delivery.candidate;
  return identity;
}

// Only a successful probe establishes the artifact it checked. Keep
// absent identities out of requests, including for older receipts.
export function timingArtifacts(evidence) {
  const identity = {};
  const {archive, boot} = evidence ?? {};
  if (archive?.ok === true && archive.sha256 === archiveFixture.sha256)
    identity.archiveSha256 = archive.sha256;
  if (boot?.ok === true && typeof boot.debianVersion === "string" && /^13(?:\.\d+)*$/.test(boot.debianVersion))
    identity.debianVersion = boot.debianVersion;
  return identity;
}

// Keep one source per receipt while streaming raw checkpoints. Validation
// still rejects conflicting copies before any timing requests are emitted.
export function indexTimingSources(sources, checkpointSha256, checkpoint) {
  if (!Array.isArray(checkpoint?.receipts) || checkpoint.receipts.length > 64) return;
  for (const [receiptIndex, row] of checkpoint.receipts.entries()) {
    const id = row?.id;
    if (typeof id !== "string") continue;
    const previous = sources.get(id);
    if (!previous || checkpointSha256 < previous.checkpointSha256) {
      const source = {checkpointSha256, receiptIndex, ...timingArtifacts(row.evidence)};
      // A slot ID can cover multiple attempts. Preserve the committed
      // timestamp so a copied request uses the existing verifiedAt check.
      if (Object.hasOwn(row, "verifiedAt")) source.verifiedAt = row.verifiedAt;
      // Echo the optional identifiers checked by attachTimings. Startup
      // identifies a successful guest attempt, never a full check duration.
      const {order, archive, boot} = row.evidence ?? {};
      const delivery = timingDelivery(row.evidence);
      if (delivery) source.delivery = delivery;
      if (typeof archive?.ok === "boolean") source.archiveOk = archive.ok;
      if (typeof boot?.ok === "boolean") source.bootOk = boot.ok;
      if (Array.isArray(order) && order.length === 2 &&
          ((order[0] === "archive" && order[1] === "boot") ||
           (order[0] === "boot" && order[1] === "archive"))) source.order = [...order];
      if (boot?.ok === true && Number.isSafeInteger(boot.bootMs)) source.bootMs = boot.bootMs;
      sources.set(id, source);
    }
  }
}

// Each missing duration needs one exact checkpoint binding. Identical
// overlapping receipts can use either source. Choose the lowest digest so
// changing input order never changes a request. Never emit full check durations.
export function missingTimingRequests(missing, sources) {
  const requests = new Map();
  for (const check of ["archive", "boot"]) {
    for (const id of missing[check]) {
      if (!requests.has(id)) requests.set(id, {id, ...sources.get(id), fields: []});
      requests.get(id).fields.push(check + "ElapsedMs");
    }
  }
  return [...requests.values()].sort((a, b) => Number(a.id.slice(6)) - Number(b.id.slice(6)));
}

// A numbered snapshot covers a contiguous interval of committed generations,
// even across skipped UTC slots. Keep only the furthest reaching interval for
// each receipt. Unnumbered slices may have holes, so retain the digest rule
// for the entire input if any generation is absent.
export function createTimingRequestIndex() {
  const sources = new Map();
  let windows = new Map();
  function add(checkpointSha256, checkpoint) {
    indexTimingSources(sources, checkpointSha256, checkpoint);
    if (!Number.isSafeInteger(checkpoint?.generation)) windows = undefined;
    if (!windows || !Array.isArray(checkpoint.receipts) || checkpoint.receipts.length > 64) return;
    const end = checkpoint.generation;
    const indices = new Map(checkpoint.receipts.map((row, i) => [row?.id, i]));
    const window = {end, checkpointSha256, indices};
    for (const id of indices.keys()) {
      const previous = windows.get(id);
      if (!previous || end > previous.end ||
          (end === previous.end && checkpointSha256 < previous.checkpointSha256))
        windows.set(id, window);
    }
  }
  function requests(missing) {
    const rows = missingTimingRequests(missing, sources);
    if (!windows) return rows;
    // Each list is a separate recovery task. For its earliest uncovered row
    // any cover needs a window containing that row. Choosing the latest end
    // covers at least as many later rows as any other such choice.
    let selected;
    for (const row of rows) {
      if (!selected?.indices.has(row.id)) selected = windows.get(row.id);
      row.checkpointSha256 = selected.checkpointSha256;
      row.receiptIndex = selected.indices.get(row.id);
    }
    return rows;
  }
  return {add, requests};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const scoreWindow = process.argv[2] === "--score-window";
  const slots = (scoreWindow || process.argv[2] === "--window") ? parseWindowSlots(process.argv[3], process.argv[4]) : null;
  const paths = process.argv.slice(slots ? 5 : 2);
  if (!paths.length) throw Error("Usage: node observed-cost.mjs [(--window | --score-window) FIRST_SLOT LAST_SLOT] CHECKPOINT.json [CHECKPOINT.json ...]");
  const hashes = [];
  const timingSources = createTimingRequestIndex();
  function* snapshots() {
    for (const path of paths) {
      let bytes;
      try {
        bytes = readFileSync(path);
      } catch (error) {
        error.invalidInput = {error: "replay-input-unavailable", input: "checkpoint",
          inputIndex: hashes.length, code: error.code};
        throw error;
      }
      hashes.push(createHash("sha256").update(bytes).digest("hex"));
      let snapshot;
      try {
        snapshot = parseReplaySource(bytes);
      } catch (cause) {
        const invalidUtf8 = cause.code === "ERR_ENCODING_INVALID_ENCODED_DATA";
        let category;
        if (invalidUtf8) category = "invalid-utf8";
        else if (cause.code === "ERR_REPLAY_DUPLICATE_MEMBER") category = "duplicate-json-member";
        else if (cause.durationAboveLimit) category = "duration-above-limit";
        else if (cause.durationUnderflow) category = "duration-underflow";
        else if (cause instanceof SyntaxError) category = "invalid-json";
        else throw cause;
        const error = Error("Unreadable replay checkpoint");
        error.invalidInput = {error: category, ...cause.durationUnderflow, ...cause.durationAboveLimit,
          inputIndex: hashes.length - 1, inputSha256: hashes.at(-1)};
        throw error;
      }
      if (scoreWindow || !slots) timingSources.add(hashes.at(-1), snapshot);
      yield snapshot;
    }
  }
  const provenance = () => paths.length === 1 ? {inputSha256: hashes[0]} : {inputSha256s: hashes};
  try {
    let result;
    if (scoreWindow)
      result = replayWindow(snapshots(), ...slots);
    else if (slots)
      result = receiptWindowCoverage(snapshots(), ...slots);
    else
      result = paths.length === 1 ? replay(snapshots().next().value) : replayHistory(snapshots());
    console.log(JSON.stringify({...result, ...provenance()}));
  } catch (error) {
    if (error.invalidInput) {
      console.error(JSON.stringify(error.invalidInput));
    } else if (error.incompleteWindow) {
      console.error(JSON.stringify({error: "missing-audit-slots", ...error.incompleteWindow, ...provenance()}));
    } else if (error.timingInterval) {
      console.error(JSON.stringify({error: "invalid-timing-interval", ...error.timingInterval, ...provenance()}));
    } else if (error.coverage) {
      console.error(JSON.stringify({error: "incomplete-timings", coverage: error.coverage, byFirstCheck: error.byFirstCheck, missingTimingIds: error.missingTimingIds,
        ledgerCoverage: error.ledgerCoverage,
        missingTimingRequests: timingSources.requests(error.missingTimingIds),
        failureDelayTimingRequests: timingSources.requests(error.missingFailureDelayTimingIds),
        orderDifferenceTimingRequests: timingSources.requests(error.missingOrderDifferenceTimingIds),
        savingsTimingRequests: timingSources.requests(error.missingSavingsTimingIds),
        regressionTimingRequests: timingSources.requests(error.missingRegressionTimingIds),
        fixedDurationSwapPenalty: error.fixedDurationSwapPenalty,
        p95RecoveryRequests: timingSources.requests(error.p95RecoveryTimingIds),
        outcomes: error.outcomes, timedOutcomes: error.timedOutcomes, timingPriorityIds: error.timingPriorityIds,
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
        incompleteFixedDurationSavingsUpperMs: error.incompleteFixedDurationSavingsUpperMs,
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
        v1ModeledDelayMs: error.v1ModeledDelayMs, timedV1ModeledDelayMs: error.timedV1ModeledDelayMs, missingSlotRanges: error.missingSlotRanges, ...provenance()}));
    } else {
      throw error;
    }
    process.exitCode = 1;
  }
}
