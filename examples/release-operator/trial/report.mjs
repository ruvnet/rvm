import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

export const DAY = 86_400_000;
export const BASE = "5607154bee2f92d29558dea4f97ffdf99bff40ca";
export const START = Date.parse("2026-12-06T06:00:00.000Z");
export const END = START + 90 * DAY;
export const ID = "rvm-public-service-90d-v1";
const SHA = /^[a-f0-9]{64}$/;
const OID = /^[a-f0-9]{40}$/;
const PKG = "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382";
const TYPES = [
  "providerOutage",
  "stewardHandoff",
  "fundingInterruption",
  "serviceCost",
  "serviceSupport",
];
const hash = (data) => createHash("sha256").update(data).digest("hex");
const iso = (date) => new Date(date).toISOString();
const isFinance = (t) => t === "serviceCost" || t === "serviceSupport";

function time(value) {
  assert.equal(typeof value, "string");
  const n = Date.parse(value);
  assert.ok(
    Number.isFinite(n) && value === iso(n),
    "Expected a UTC timestamp including milliseconds",
  );
  return n;
}

// Walk the publicly anchored first-parent history so a rotating 64-receipt
// checkpoint retains continuity. A pause-only commit contributes no new day.
export function readLedger(repo, tip) {
  assert.match(tip, OID);
  const git = (...args) =>
    execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], {
      encoding: "utf8",
      maxBuffer: 12_000_000,
    }).trim();
  const get = (key) => JSON.parse(git("show", key + ":checkpoint.json"));
  const history = git("rev-list", "--reverse", "--first-parent", tip).split(
    "\n",
  );
  const anchor = history.indexOf(BASE);
  assert.ok(
    anchor >= 0,
    "Cannot reach the fixed enrollment commit; fetch complete receipt history",
  );
  let prior = get(BASE);
  assert.equal(prior.lastSlot, 83172);
  const observed = [];
  for (const commit of history.slice(anchor + 1)) {
    const next = get(commit);
    assert.ok(next.schema === 1 && typeof next.paused === "boolean");
    if (next.generation === prior.generation) {
      assert.equal(next.lastSlot, prior.lastSlot);
      assert.deepEqual(next.receipts, prior.receipts);
    } else {
      assert.equal(next.generation, prior.generation + 1);
      assert.equal(prior.paused, false, "Audit advanced while paused");
      const last = next.receipts.at(-1);
      assert.deepEqual(
        next.receipts,
        [...prior.receipts.slice(-63), last],
        "Previous canonical evidence changed",
      );
      assert.ok(
        Number.isSafeInteger(next.lastSlot) && next.lastSlot > prior.lastSlot,
      );
      assert.equal(last.id, "audit-" + next.lastSlot);
      assert.equal(last.mode, "audit");
      assert.equal(last.actualMoneyMovedCents, 0);
      const timestamp = time(last.verifiedAt);
      assert.equal(Math.floor(timestamp / (DAY / 4)), next.lastSlot);
      const committed =
        Number(git("show", "-s", "--format=%ct", commit)) * 1000;
      assert.ok(
        committed >= timestamp - 60_000 && committed < timestamp + DAY / 4,
        "Receipt requires contemporaneous publication",
      );
      const { archive, boot, passed } = last.evidence;
      assert.equal(typeof archive.ok, "boolean");
      assert.equal(typeof boot.ok, "boolean");
      assert.equal(passed, archive.ok && boot.ok);
      if (archive.ok)
        assert.ok(archive.sha256 === PKG && archive.bytes === 4459466);
      if (boot.ok) assert.match(boot.debianVersion, /^13(?:\.\d+)*$/);
      observed.push({ id: last.id, timestamp, passed, commit });
    }
    prior = next;
  }
  return { tip, observed, paused: prior.paused };
}

// An out-of-band pinned trust manifest identifies real organizations by role.
// Signatures attest to a digest of the original document, whose bytes must exist.
export function readAttestations(
  directory,
  expectedTrustHash,
  ledger,
  now = Date.now(),
) {
  assert.match(expectedTrustHash, SHA);
  const trustBytes = readFileSync(join(directory, "trust.json"));
  assert.equal(hash(trustBytes), expectedTrustHash, "Trust manifest changed");
  const trust = JSON.parse(trustBytes);
  assert.equal(trust.trial, ID);
  const issuers = new Map();
  const uniqueKeys = new Set();
  for (const entry of trust.issuers) {
    assert.ok(entry.organization?.trim() && !issuers.has(entry.id));
    const key = createPublicKey(entry.publicKeyPem);
    assert.equal(key.asymmetricKeyType, "ed25519");
    const fingerprint = hash(key.export({ type: "spki", format: "der" }));
    assert.ok(
      !uniqueKeys.has(fingerprint),
      "Same key enrolled under two identities",
    );
    uniqueKeys.add(fingerprint);
    issuers.set(entry.id, { ...entry, key });
  }
  const sources = new Set(),
    result = {};
  for (const { statement, signatures } of JSON.parse(
    readFileSync(join(directory, "attestations.json")),
  )) {
    // Sign the exact UTF-8 JSON string. Deserialization happens after signature verification.
    assert.equal(typeof statement, "string");
    assert.equal(
      signatures.length,
      2,
      "Source and independent examiner required",
    );
    const signers = signatures.map((sig) => {
      const issuer = issuers.get(sig.issuer);
      assert.ok(
        issuer &&
          verify(
            null,
            Buffer.from("rvm.trial.v1\n" + statement),
            issuer.key,
            Buffer.from(sig.signature, "base64"),
          ),
        "Bad evidence signature",
      );
      return issuer;
    });
    assert.notEqual(
      signers[0].organization,
      signers[1].organization,
      "Independent organization required",
    );
    const s = JSON.parse(statement);
    assert.ok(
      s.trial === ID &&
        s.environment === "production" &&
        TYPES.includes(s.kind),
    );
    assert.ok(
      !Object.hasOwn(result, s.kind),
      "Duplicate evidence type; submit a single reconciled statement",
    );
    const role = {
      providerOutage: "provider",
      stewardHandoff: "steward",
      fundingInterruption: "sponsor",
      serviceCost: "billing",
      serviceSupport: "sponsor",
    }[s.kind];
    assert.ok(
      signers.some(
        (v, i) =>
          v.roles.includes(role) && signers[1 - i].roles.includes("examiner"),
      ),
      "Ineligible evidence signers",
    );
    assert.match(s.sourceSha256, SHA);
    assert.ok(!sources.has(s.sourceSha256), "Source document reused");
    sources.add(s.sourceSha256);
    assert.equal(
      hash(readFileSync(join(directory, "sources", s.sourceSha256))),
      s.sourceSha256,
    );
    const from = time(s.start),
      until = time(s.end),
      issued = time(s.issuedAt);
    assert.ok(
      START <= from &&
        from < until &&
        until <= END &&
        until <= issued &&
        issued <= now,
    );
    if (isFinance(s.kind)) {
      assert.ok(
        from === START &&
          until === END &&
          s.currency === "USD" &&
          Number.isSafeInteger(s.cents) &&
          s.cents >= 0,
        "Require reconciled trial-wide USD amount",
      );
      assert.ok(
        s.coverage ===
          (s.kind === "serviceCost"
            ? "all-service-costs"
            : "all-service-support") && s.reconciled === true,
        "Incomplete reconciliation",
      );
    } else {
      const before = ledger.observed.find((o) => o.commit === s.beforeCommit);
      const after = ledger.observed.find((o) => o.commit === s.afterCommit);
      assert.ok(
        before &&
          after &&
          START <= before.timestamp &&
          before.timestamp <= from &&
          until <= after.timestamp &&
          after.timestamp < END &&
          after.passed,
        "Need bracketing trial receipts and verified recovery",
      );
      assert.equal(s.outcome, "recovered");
      if (s.kind === "providerOutage")
        assert.ok(
          s.failedProvider?.trim() &&
            s.recoveryProvider?.trim() &&
            s.failedProvider !== s.recoveryProvider,
        );
      if (s.kind === "stewardHandoff")
        assert.ok(
          s.formerSteward?.trim() &&
            s.successor?.trim() &&
            s.formerSteward !== s.successor &&
            s.formerWriterFenced === true,
        );
      if (s.kind === "fundingInterruption")
        assert.ok(s.voluntary === true && s.spendStopped === true);
    }
    result[s.kind] = s;
  }
  return result;
}

export function report(ledger, claims = {}, now = Date.now()) {
  const valid = ledger.observed.filter(
    (o) => o.timestamp >= START && o.timestamp < END && o.timestamp <= now,
  );
  const observedDays = new Set(
    valid.map((o) => Math.floor((o.timestamp - START) / DAY)),
  );
  const missing = TYPES.filter((k) => !Object.hasOwn(claims, k));
  const costs = claims.serviceCost?.cents ?? null,
    support = claims.serviceSupport?.cents ?? null;
  const elapsedDays = Math.min(
    90,
    Math.max(0, Math.floor((now - START) / DAY)),
  );
  const gates = {
    elapsed90Days: elapsedDays === 90,
    canonicalReportEveryDay: observedDays.size === 90,
    providerOutage: !!claims.providerOutage,
    stewardHandoff: !!claims.stewardHandoff,
    fundingInterruption: !!claims.fundingInterruption,
    reconciledFunding: costs !== null && support !== null && support >= costs,
  };
  const status = Object.values(gates).every(Boolean)
    ? "complete"
    : now < START
      ? "registered"
      : now < END
        ? "collecting"
        : "insufficient-evidence";
  return {
    trial: ID,
    status,
    baselineCommit: BASE,
    verifiedHead: ledger.tip,
    start: iso(START),
    endExclusive: iso(END),
    asOf: iso(now),
    elapsedDays,
    observedDays: observedDays.size,
    canonicalAudits: valid.length,
    passed: valid.filter((v) => v.passed).length,
    failed: valid.filter((v) => !v.passed).length,
    paused: ledger.paused,
    costUsdCents: costs,
    coveredUsdCents: support,
    gates,
    missingAttestations: missing,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [repo, tip, dir, trustHash, ...extra] = process.argv.slice(2);
  assert.ok(
    repo && tip && !extra.length && !!dir === !!trustHash,
    "Usage: node report.mjs REPO TRUSTED_HEAD [EVIDENCE_DIR TRUST_SHA256]",
  );
  const ledger = readLedger(repo, tip);
  const claims = dir ? readAttestations(dir, trustHash, ledger) : {};
  console.log(JSON.stringify(report(ledger, claims), null, 2));
}
