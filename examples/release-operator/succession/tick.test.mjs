import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  SuccessionLedger,
  createAnchor,
  endorse,
  identity,
  proposal,
} from "./ledger.mjs";
import { tick } from "./tick.mjs";

const { instance } = await WebAssembly.instantiate(
  readFileSync(new URL("../policy.wasm", import.meta.url)),
);
const keys = () => {
  const k = generateKeyPairSync("ed25519");
  return { pub: identity(k.publicKey), priv: k.privateKey };
};
const envelope = (body, roles) => ({
  body,
  signatures: Object.fromEntries(
    Object.entries(roles).map(([role, key]) => [
      role,
      endorse(body, role, key),
    ]),
  ),
});
const runtime = async () => ({
  policy: instance.exports,
  reviewer: () => ({ fixture: true }),
});
const verify = async (order) => ({
  order,
  passed: true,
  archive: { ok: true },
  boot: { ok: true },
});
const clock = () => 21600000;
const fail = () => assert.fail("Unexpected verifier or runtime load");

test("local tick skips paused/completed slots before any diagnostics or loading", async () => {
  const db = new SuccessionLedger(":memory:"),
    steward = keys(),
    p = keys();
  try {
    db.bootstrap(createAnchor({ publisher: p.pub, steward: steward.pub }));
    await assert.rejects(
      tick(db, steward.priv, null, { runtime: fail, verify: fail, clock }),
      /Wrong publisher/,
    );
    const recorded = await tick(db, p.priv, null, { runtime, verify, clock });
    assert.equal(recorded.status, "recorded");
    assert.equal(recorded.receipt.id, "audit-1");
    assert.equal(recorded.generation, 1);
    assert.equal(
      (await tick(db, p.priv, null, { runtime: fail, verify: fail, clock }))
        .status,
      "already recorded",
    );
    db.apply(
      envelope(proposal(db.state(), { type: "pause", paused: true }), {
        steward: steward.priv,
      }),
    );
    assert.equal(
      (
        await tick(db, p.priv, null, {
          runtime: fail,
          verify: fail,
          clock: () => clock() * 2,
        })
      ).status,
      "paused",
    );
  } finally {
    db.close();
  }
});

test("pause during verification fences the proposal; retired home cannot probe with either key", async () => {
  const db = new SuccessionLedger(":memory:"),
    s = keys(),
    p = keys(),
    p2 = keys(),
    s2 = keys();
  try {
    db.bootstrap(createAnchor({ steward: s.pub, publisher: p.pub }));
    const pause = () =>
      db.apply(
        envelope(proposal(db.state(), { type: "pause", paused: true }), {
          steward: s.priv,
        }),
      );
    await assert.rejects(
      tick(db, p.priv, null, {
        runtime,
        clock,
        verify: async (order) => {
          pause();
          return verify(order);
        },
      }),
      /Stale/,
    );
    assert.equal(db.state().checkpoint.generation, 0);
    const body = proposal(db.state(), {
      type: "handoff",
      home: "independent-test",
      steward: s2.pub,
      publisher: p2.pub,
    });
    db.apply(
      envelope(body, {
        steward: s.priv,
        incomingSteward: s2.priv,
        incomingPublisher: p2.priv,
      }),
    );
    for (const who of [p, p2])
      await assert.rejects(
        tick(db, who.priv, null, { runtime: fail, verify: fail, clock }),
        /retired/,
      );
  } finally {
    db.close();
  }
});

test("two local invocations generate a single accepted slot", async () => {
  const db = new SuccessionLedger(":memory:"),
    s = keys(),
    p = keys();
  try {
    db.bootstrap(createAnchor({ steward: s.pub, publisher: p.pub }));
    const both = await Promise.allSettled([
      tick(db, p.priv, null, { runtime, verify, clock }),
      tick(db, p.priv, null, { runtime, verify, clock }),
    ]);
    assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(db.state().checkpoint.generation, 1);
  } finally {
    db.close();
  }
});

test("retry returns the original receipt and never claims a missing slot", async () => {
  const db = new SuccessionLedger(":memory:");
  const steward = keys(),
    publisher = keys();
  const run = (slot, options) =>
    tick(db, publisher.priv, null, {
      ...options,
      clock: () => slot * 21600000,
    });
  try {
    db.bootstrap(
      createAnchor({ steward: steward.pub, publisher: publisher.pub }),
    );
    const failed = async (order) => ({
      order,
      passed: false,
      archive: { ok: false, error: "Archive verification failed" },
      boot: { ok: true },
    });
    const original = await run(1, { runtime, verify: failed });
    assert.equal(original.receipt.evidence.passed, false);
    const latest = await run(3, { runtime, verify });
    for (const result of [original, latest]) {
      const retry = await run(result.slot, { runtime: fail, verify: fail });
      assert.equal(retry.status, "already recorded");
      assert.deepEqual(retry.receipt, result.receipt);
    }
    assert.deepEqual(await run(2, { runtime: fail, verify: fail }), {
      status: "slot superseded",
      slot: 2,
      lastSlot: 3,
    });
    assert.equal(db.state().checkpoint.generation, 2);
  } finally {
    db.close();
  }
});
