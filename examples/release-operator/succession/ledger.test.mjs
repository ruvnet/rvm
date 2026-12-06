import test from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import {
  SuccessionLedger,
  createAnchor,
  digest,
  endorse,
  identity,
  proposal,
} from "./ledger.mjs";
import { advance } from "../scheduled.mjs";

const pair = () => {
  const k = generateKeyPairSync("ed25519");
  return { pub: identity(k.publicKey), priv: k.privateKey };
};
const envelope = (body, roles) => ({
  body,
  signatures: Object.fromEntries(
    Object.entries(roles).map(([role, privateKey]) => [
      role,
      endorse(body, role, privateKey),
    ]),
  ),
});
const { instance } = await WebAssembly.instantiate(
  readFileSync(new URL("../policy.wasm", import.meta.url)),
);
async function audit(state, slot) {
  const checkpoint = await advance(
    state.checkpoint,
    slot,
    instance.exports,
    async (order) => ({
      order,
      archive: { ok: true },
      boot: { ok: true },
      passed: true,
    }),
  );
  return proposal(state, {
    type: "audit",
    slot,
    receipt: checkpoint.receipts.at(-1),
  });
}
if (process.env.RVM_SUCCESSION_CHILD === "1") {
  process.once("message", async ({ file, privatePEM }) => {
    const db = new SuccessionLedger(file);
    const event = envelope(await audit(db.state(), 1), {
      publisher: createPrivateKey(privatePEM),
    });
    db.close();
    process.send(event);
    // In flight after observing the slot, before any commit. Parent kills us.
    setInterval(() => {}, 10000);
  });
} else {
  test(
    "kill an in-flight publisher; hand off a paused ledger, replay on a fresh store, commit one receipt",
    { timeout: 15000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "rvm-handoff-"));
      const old = new SuccessionLedger(join(dir, "old.sqlite")),
        fresh = new SuccessionLedger(join(dir, "new.sqlite"));
      let child;
      try {
        const steward = pair(),
          publisher = pair(),
          nextSteward = pair(),
          nextPublisher = pair();
        const anchor = createAnchor({
          steward: steward.pub,
          publisher: publisher.pub,
        });
        const root = old.bootstrap(anchor);
        child = fork(fileURLToPath(import.meta.url), [], {
          silent: true,
          execArgv: [],
          env: { ...process.env, RVM_SUCCESSION_CHILD: "1" },
        });
        const reply = once(child, "message");
        child.send({
          file: join(dir, "old.sqlite"),
          privatePEM: publisher.priv.export({ format: "pem", type: "pkcs8" }),
        });
        const [interrupted] = await reply;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
        const paused = old.apply(
          envelope(proposal(root, { type: "pause", paused: true }), {
            steward: steward.priv,
          }),
        );
        assert.throws(() => old.apply(interrupted), /Stale/);
        const handoffBody = proposal(paused, {
          type: "handoff",
          home: "approved-standby",
          steward: nextSteward.pub,
          publisher: nextPublisher.pub,
        });
        const handoff = envelope(handoffBody, {
          steward: steward.priv,
          incomingSteward: nextSteward.priv,
          incomingPublisher: nextPublisher.priv,
        });
        const sealed = old.apply(handoff);
        assert.equal(sealed.checkpoint.paused, true);
        assert.throws(() => old.apply(interrupted), /retired/);
        const exported = JSON.parse(JSON.stringify(old.exportHistory()));
        const pins = {
          home: "approved-standby",
          expectedAnchor: digest(anchor),
          expectedHandoff: sealed.tip,
        };
        assert.throws(
          () =>
            fresh.receive(exported, { ...pins, expectedHandoff: paused.tip }),
          /trusted history tip/,
        );
        const corrupt = structuredClone(exported);
        corrupt.events[0].body.operation.paused = false;
        assert.throws(() => fresh.receive(corrupt, pins), /signature/);
        assert.deepEqual(fresh.receive(exported, pins), sealed);
        assert.throws(() => fresh.apply(interrupted), /Stale/);
        const lateReceipt = interrupted.body.operation;
        assert.throws(
          () =>
            fresh.apply(
              envelope(proposal(sealed, lateReceipt), {
                publisher: nextPublisher.priv,
              }),
            ),
          /paused/,
        );
        assert.throws(
          () =>
            fresh.apply(
              envelope(proposal(sealed, { type: "pause", paused: false }), {
                steward: steward.priv,
              }),
            ),
          /signature/,
        );
        const resumed = fresh.apply(
          envelope(proposal(sealed, { type: "pause", paused: false }), {
            steward: nextSteward.priv,
          }),
        );
        assert.throws(
          () =>
            fresh.apply(
              envelope(proposal(resumed, lateReceipt), {
                publisher: publisher.priv,
              }),
            ),
          /signature/,
        );
        const result = envelope(await audit(resumed, 1), {
          publisher: nextPublisher.priv,
        });
        const accepted = fresh.apply(result);
        const retry = new SuccessionLedger(join(dir, "new.sqlite"));
        try {
          assert.throws(() => retry.apply(result), /Stale/);
          assert.throws(
            () =>
              retry.apply(
                envelope(proposal(accepted, result.body.operation), {
                  publisher: nextPublisher.priv,
                }),
              ),
            /already recorded/,
          );
          assert.equal(retry.state().checkpoint.generation, 1);
          assert.equal(retry.state().checkpoint.receipts[0].id, "audit-1");
        } finally {
          retry.close();
        }
      } finally {
        child?.kill();
        old.close();
        fresh.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  test("foreign anchor, modified body, unacknowledged successor and scope expansion are rejected", async () => {
    const db = new SuccessionLedger(":memory:");
    try {
      const s = pair(),
        p = pair(),
        next = pair(),
        g = pair();
      const root = db.bootstrap(
        createAnchor({ steward: s.pub, publisher: p.pub }),
      );
      const b = proposal(root, {
        type: "handoff",
        home: "next",
        steward: g.pub,
        publisher: next.pub,
      });
      assert.throws(
        () =>
          db.apply(
            envelope(b, { steward: s.priv, incomingPublisher: next.priv }),
          ),
        /incomingSteward/,
      );
      const other = { ...b, id: "another" };
      assert.throws(
        () => db.apply(envelope(other, { steward: s.priv })),
        /foreign/,
      );
      const transfer = envelope(b, {
        steward: s.priv,
        incomingSteward: g.priv,
        incomingPublisher: next.priv,
      });
      transfer.body.operation.home = "unapproved";
      assert.throws(() => db.apply(transfer), /signature/);
      const a = await audit(root, 1);
      a.operation.receipt.actualMoneyMovedCents = 1;
      assert.throws(
        () => db.apply(envelope(a, { publisher: p.priv })),
        /zero spend/,
      );
      assert.throws(
        () =>
          db.apply(
            envelope(proposal(root, { type: "grant" }), { steward: s.priv }),
          ),
        /Unsupported/,
      );
      assert.equal(db.state().revision, 0);
    } finally {
      db.close();
    }
  });
}
