import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openLedger,
  reserve,
  release,
  finish,
  pause,
  refund,
  checkOrder,
} from "./ledger.mjs";
import { probe } from "./probe.mjs";
const { instance } = await WebAssembly.instantiate(
  readFileSync(new URL("./policy.wasm", import.meta.url)),
);
const policy = instance.exports;
const pass = { passed: true, archive: { ok: true }, boot: { ok: true } };
test("fixed Wasm policy enforces the earned budget and whole-pilot ceiling", () => {
  assert.equal(policy.authorize(0, 0, 1), 0);
  assert.equal(policy.authorize(2400, 200, 280), 1);
  assert.equal(policy.authorize(2400, 200, 281), 0);
  assert.equal(policy.authorize(90000, 500, 1), 0);
  assert.equal(policy.authorize(90000, 0xffffffff, 1), 0);
  assert.equal(policy.authorize(0, 0, 0), 1);
});
test("recover on a second runner, reject a stale result and deliver once", () => {
  const dir = mkdtempSync(join(tmpdir(), "rvm-recover-"));
  try {
    const first = join(dir, "one.sqlite"),
      second = join(dir, "two.sqlite");
    let db = openLedger(first);
    const job = reserve(db, policy, "recovery", "demo", 0);
    const competitor = openLedger(first);
    assert.throws(
      () => reserve(competitor, policy, "recovery", "demo", 1),
      /leased/,
    );
    competitor.close();
    db.close();
    copyFileSync(first, second);
    db = openLedger(second);
    const retry = reserve(db, policy, "recovery", "demo", 300001);
    assert.throws(() => finish(db, job, pass, 300002), /Expired lease/);
    const report = finish(db, retry, pass, 300003);
    assert.equal(report.simulatedCostCents, 20);
    assert.equal(report.actualMoneyMovedCents, 0);
    assert.deepEqual(reserve(db, policy, "recovery", "demo").receipt, report);
    assert.equal(
      db.prepare("SELECT count(*) n FROM jobs WHERE state='delivered'").get().n,
      1,
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("refund and operator pause fence active jobs", () => {
  const db = openLedger(":memory:");
  const first = reserve(db, policy, "refund", "demo", 0);
  refund(db, first.id);
  assert.throws(() => finish(db, first, pass, 1), /Expired lease/);
  assert.throws(() => reserve(db, policy, "refund", "demo", 1), /refunded/);
  const second = reserve(db, policy, "pause", "audit", 0);
  pause(db);
  assert.throws(() => finish(db, second, pass, 1), /paused/);
  db.exec("UPDATE control SET paused=0");
  assert.throws(() => finish(db, second, pass, 1), /Expired lease/);
  assert.equal(reserve(db, policy, "pause", "audit", 2).quoted, 0);
  db.close();
});
test("decline paid orders at the cap while free audits remain available", () => {
  const db = openLedger(":memory:");
  for (let i = 0; i < 25; i++)
    finish(db, reserve(db, policy, "buy-" + i, "demo"), pass);
  assert.throws(() => reserve(db, policy, "one-more", "demo"), /exhausted/);
  assert.equal(reserve(db, policy, "free", "audit").quoted, 0);
  db.close();
});
test("evidence requires both real checks and records a failed diagnostic", async () => {
  const evidence = await probe(["boot", "archive"], {
    boot: async () => {
      throw Error("offline");
    },
    archive: async () => ({ bytes: 12 }),
  });
  assert.equal(evidence.passed, false);
  assert.equal(evidence.boot.error, "Guest boot verification failed");
  assert.equal(evidence.archive.bytes, 12);
});
test("update ordering only when independent cohorts support it", () => {
  const db = openLedger(":memory:");
  assert.deepEqual(checkOrder(db, policy), ["archive", "boot"]);
  assert.equal(policy.boot_first(0, 5, 0, 1, 2, 0), 0);
  assert.equal(policy.boot_first(0, 8, 3, 0, 2, 0), 0);
  for (let i = 0; i < 32; i++)
    finish(db, reserve(db, policy, "fixture-" + i, "audit"), {
      passed: false,
      archive: { ok: true },
      boot: { ok: false },
    });
  assert.deepEqual(checkOrder(db, policy), ["boot", "archive"]);
  db.close();
});
import { advance } from "./scheduled.mjs";
test("portable scheduler checkpoints survive handoff and repeated or late wakes", async () => {
  const seed = {
    schema: 1,
    generation: 0,
    lastSlot: -1,
    paused: false,
    receipts: [],
  };
  let calls = 0;
  const verify = async () => {
    calls++;
    return pass;
  };
  const written = await advance(seed, 51, policy, verify);
  const loaded = JSON.parse(JSON.stringify(written));
  assert.deepEqual(await advance(loaded, 51, policy, verify), written);
  assert.deepEqual(await advance(loaded, 50, policy, verify), written);
  const held = { ...loaded, paused: true };
  assert.deepEqual(await advance(held, 52, policy, verify), held);
  assert.equal(calls, 1);
  assert.equal((await advance(loaded, 52, policy, verify)).generation, 2);
  await assert.rejects(
    advance({ ...loaded, lastSlot: 52 }, 53, policy, verify),
    /cursor/,
  );
});
