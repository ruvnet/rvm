import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DAY,
  BASE,
  ID,
  START,
  END,
  report,
  readAttestations,
} from "./report.mjs";

const hash = (b) => createHash("sha256").update(b).digest("hex");
const iso = (n) => new Date(n).toISOString();
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "rvm-trial-test-"));
  mkdirSync(join(dir, "sources"));
  const roles = [["provider", "steward", "billing", "sponsor"], ["examiner"]];
  const keys = roles.map(() => generateKeyPairSync("ed25519"));
  const trust = {
    trial: ID,
    issuers: keys.map(({ publicKey }, i) => ({
      id: "s" + i,
      organization: "org" + i,
      roles: roles[i],
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    })),
  };
  function enroll() {
    const buf = JSON.stringify(trust);
    writeFileSync(join(dir, "trust.json"), buf);
    return hash(buf);
  }
  function docs(kind, overrides = {}) {
    const finance = kind.startsWith("service");
    const bytes = "local fixture only: " + kind;
    const sourceSha256 = hash(bytes);
    writeFileSync(join(dir, "sources", sourceSha256), bytes);
    return {
      trial: ID,
      kind,
      environment: "production",
      start: iso(START + (finance ? 0 : DAY / 2)),
      end: iso(finance ? END : START + DAY),
      issuedAt: iso(END),
      sourceSha256,
      currency: "USD",
      cents: 500,
      coverage:
        kind === "serviceSupport" ? "all-service-support" : "all-service-costs",
      reconciled: true,
      beforeCommit: "c0",
      afterCommit: "c2",
      outcome: "recovered",
      failedProvider: "one",
      recoveryProvider: "two",
      formerSteward: "Alice",
      successor: "Bill",
      formerWriterFenced: true,
      voluntary: true,
      spendStopped: true,
      ...overrides,
    };
  }
  function signed(statement) {
    const s = JSON.stringify(statement);
    return {
      statement: s,
      signatures: keys.map(({ privateKey }, i) => ({
        issuer: "s" + i,
        signature: sign(
          null,
          Buffer.from("rvm.trial.v1\n" + s),
          privateKey,
        ).toString("base64"),
      })),
    };
  }
  function set(rows) {
    writeFileSync(join(dir, "attestations.json"), JSON.stringify(rows));
  }
  return {
    dir,
    enroll,
    docs,
    signed,
    set,
    trust,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const history = () => ({
  tip: BASE,
  paused: false,
  observed: Array.from({ length: 90 }, (_, i) => ({
    id: "slot" + i,
    timestamp: START + i * DAY,
    commit: "c" + i,
    passed: true,
  })),
});
test("deduplicate days and keep elapsed time, run outcomes and unknown costs separate", () => {
  const ledger = history();
  assert.equal(report(ledger, {}, START - 1).status, "registered");
  assert.equal(report(ledger, {}, START + 10 * DAY).elapsedDays, 10);
  assert.equal(report(ledger, {}, END - 1).gates.elapsed90Days, false);
  ledger.observed = Array(90).fill(ledger.observed[0]);
  const r = report(ledger, {}, END);
  assert.equal(r.observedDays, 1);
  assert.equal(r.costUsdCents, null);
  assert.notEqual(r.status, "complete");
});
test("requires production origin, distinct organizations, actual source bytes and independent cost evidence", () => {
  const f = fixture(),
    ledger = history();
  try {
    const trustHash = f.enroll();
    const good = f.docs("serviceCost");
    const read = () => readAttestations(f.dir, trustHash, ledger, END);
    for (const variant of [
      { environment: "simulation" },
      { reconciled: false },
      { cents: -1 },
      { start: iso(START + 1) },
    ]) {
      f.set([f.signed({ ...good, ...variant })]);
      assert.throws(read);
    }
    f.set([f.signed(good), f.signed(good)]);
    assert.throws(read, /Duplicate/);
    const bad = f.signed(good);
    bad.statement = JSON.stringify({ ...good, cents: 0 });
    f.set([bad]);
    assert.throws(read, /signature/);
    f.set([f.signed(good)]);
    writeFileSync(join(f.dir, "sources", good.sourceSha256), "changed");
    assert.throws(read);
    f.docs("serviceCost");
    f.trust.issuers[1].organization = "org0";
    const same = f.enroll();
    assert.throws(
      () => readAttestations(f.dir, same, ledger, END),
      /organization/,
    );
  } finally {
    f.remove();
  }
});
test("independently witnessed full-period fixture, pause fencing and funding gap qualification", () => {
  const f = fixture(),
    ledger = history();
  try {
    const digest = f.enroll();
    const kinds = [
      "providerOutage",
      "stewardHandoff",
      "fundingInterruption",
      "serviceCost",
      "serviceSupport",
    ];
    const check = (override = {}) => {
      f.set(kinds.map((k) => f.signed(f.docs(k, override[k]))));
      return report(ledger, readAttestations(f.dir, digest, ledger, END), END);
    };
    assert.equal(check().status, "complete");
    assert.notEqual(check({ serviceSupport: { cents: 1 } }).status, "complete");
    assert.throws(() =>
      check({ stewardHandoff: { formerWriterFenced: false } }),
    );
    assert.throws(() => check({ fundingInterruption: { voluntary: false } }));
    assert.throws(() => check({ providerOutage: { afterCommit: "absent" } }));
  } finally {
    f.remove();
  }
});
