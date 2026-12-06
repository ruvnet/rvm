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

test("recent archive regressions reverse a previously learned boot-first order", () => {
  const db = openLedger(":memory:");
  try {
    function record(id, archive, boot) {
      finish(db, reserve(db, policy, id, "audit"), {
        passed: archive && boot,
        archive: { ok: archive },
        boot: { ok: boot },
      });
    }
    for (let i = 0; i < 60; i++) record("boot-regression-" + i, true, false);
    assert.deepEqual(checkOrder(db, policy), ["boot", "archive"]);
    assert.deepEqual(checkOrder(db, policy, "merchant-test"), [
      "archive",
      "boot",
    ]);
    record("new-1", false, true);
    assert.deepEqual(checkOrder(db, policy), ["boot", "archive"]);
    record("new-2", false, true);
    assert.deepEqual(checkOrder(db, policy), ["archive", "boot"]);
  } finally {
    db.close();
  }
});

import { publishProposal } from "./scheduled.mjs";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
test(
  "replacement runner preserves the prior checkpoint and concurrent publishers cannot overwrite a receipt",
  { timeout: 15000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "rvm-crash-"));
    let child;
    try {
      const prior = join(dir, "prior.json"),
        next = join(dir, "next.json");
      const seed = {
        schema: 1,
        generation: 0,
        lastSlot: -1,
        paused: false,
        receipts: [],
      };
      writeFileSync(prior, JSON.stringify(seed));
      const worker = join(dir, "worker.mjs");
      const scheduledURL = new URL("./scheduled.mjs", import.meta.url).href;
      writeFileSync(
        worker,
        `
      import {advance,publishProposal} from ${JSON.stringify(scheduledURL)};
      import {readFile} from "node:fs/promises";
      const seed=JSON.parse(await readFile(process.argv[2],"utf8"));
      const next=await advance(seed,1,{authorize:()=>1,boot_first:()=>0},async()=>{
        process.send("probe-started");
        await new Promise(()=>setInterval(()=>{},1000));
      });
      await publishProposal(process.argv[3],next);
    `,
      );
      child = fork(worker, [prior, next], { execArgv: [], silent: true });
      assert.deepEqual((await once(child, "message"))[0], "probe-started");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      assert.equal(existsSync(next), false);
      const original = JSON.parse(readFileSync(prior, "utf8"));
      assert.deepEqual(original, seed);
      const recovered = await advance(original, 1, policy, async () => pass);
      const attempts = await Promise.allSettled([
        publishProposal(next, recovered),
        publishProposal(next, recovered),
      ]);
      assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(
        attempts.find((r) => r.status === "rejected").reason.code,
        "EEXIST",
      );
      const saved = JSON.parse(readFileSync(next, "utf8"));
      assert.deepEqual(saved, recovered);
      const held = { ...saved, paused: true };
      assert.equal(
        await advance(held, 2, policy, () =>
          assert.fail("paused runner executed"),
        ),
        held,
      );
    } finally {
      child?.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
