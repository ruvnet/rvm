// Local reference implementation. The storage owner exclusively controls the one
// authoritative database for each home. The module has no transport or scheduler.
import {
  createHash,
  createPublicKey,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const scope = "rvm.release-audit/v1";
const genesis =
  "79cfe85092072e658517088562c1e2ca8fdf8e2fc868c4d064982cd30d78af48";
const charter =
  "45d7822c8b37f08ee4bce080347bef2a58321980a28385f51d5616f8217d9cec";
const empty = {
  schema: 1,
  generation: 0,
  lastSlot: -1,
  paused: false,
  receipts: [],
};

// Restrict inputs to JSON data, impose stable object key order and reject
// nonfinite values. Wire messages round-trip through JSON before verification.
function canonical(value) {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  throw Error("Expected finite JSON data");
}
export const digest = (value) =>
  createHash("sha256").update(canonical(value)).digest("hex");
export const identity = (publicKey) =>
  publicKey.export({ type: "spki", format: "der" }).toString("base64");
function key(encoded) {
  if (typeof encoded !== "string" || encoded.length > 128)
    throw Error("Invalid key encoding");
  const pub = createPublicKey({
    key: Buffer.from(encoded, "base64"),
    type: "spki",
    format: "der",
  });
  if (pub.asymmetricKeyType !== "ed25519" || identity(pub) !== encoded)
    throw Error("Expected Ed25519 SPKI");
  return pub;
}
function check(condition, message) {
  if (!condition) throw Error(message);
}
function safeId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9._-]{1,96}$/.test(id);
}
function record(receipt, slot) {
  const evidence = receipt?.evidence;
  check(
    Number.isSafeInteger(slot) &&
      slot >= 0 &&
      receipt?.id === "audit-" + slot &&
      receipt.mode === "audit" &&
      receipt.actualMoneyMovedCents === 0 &&
      typeof evidence?.archive?.ok === "boolean" &&
      typeof evidence?.boot?.ok === "boolean" &&
      evidence.passed === (evidence.archive.ok && evidence.boot.ok),
    "Invalid zero spend audit receipt",
  );
}
function initial(anchor) {
  check(
    anchor.scope === scope &&
      anchor.genesis === genesis &&
      anchor.charter === charter &&
      safeId(anchor.id) &&
      safeId(anchor.home),
    "Invalid release anchor",
  );
  key(anchor.steward);
  key(anchor.publisher);
  check(
    anchor.steward !== anchor.publisher,
    "Separate steward and publisher keys required",
  );
  const c = anchor.checkpoint;
  check(
    c?.schema === 1 &&
      typeof c.paused === "boolean" &&
      Number.isSafeInteger(c.generation) &&
      c.generation >= 0 &&
      Array.isArray(c.receipts) &&
      c.receipts.length === Math.min(c.generation, 64),
    "Invalid initial checkpoint",
  );
  let last = -1;
  for (const r of c.receipts) {
    const n = Number(r.id.slice(6));
    record(r, n);
    check(n > last, "Invalid audit chronology");
    last = n;
  }
  check(last === c.lastSlot, "Invalid checkpoint cursor");
  return {
    id: anchor.id,
    home: anchor.home,
    epoch: 0,
    revision: 0,
    tip: digest(anchor),
    steward: anchor.steward,
    publisher: anchor.publisher,
    checkpoint: c,
  };
}
export function createAnchor({
  steward,
  publisher,
  checkpoint = empty,
  home = randomUUID(),
  id = randomUUID(),
}) {
  const anchor = {
    scope,
    genesis,
    charter,
    steward,
    publisher,
    checkpoint,
    home,
    id,
  };
  initial(anchor);
  return anchor;
}
export function proposal(state, operation) {
  return {
    scope,
    id: state.id,
    home: state.home,
    epoch: state.epoch,
    revision: state.revision + 1,
    parent: state.tip,
    operation,
  };
}
function signedBytes(body, role) {
  return Buffer.from(canonical(["rvm-succession-signature/1", role, body]));
}
export function endorse(body, role, privateKey) {
  check(privateKey.asymmetricKeyType === "ed25519", "Expected Ed25519 signer");
  return sign(null, signedBytes(body, role), privateKey).toString("base64");
}
function requireSignature(envelope, role, publicKey) {
  const sig = envelope.signatures?.[role];
  check(
    typeof sig === "string" &&
      sig.length === 88 &&
      Buffer.from(sig, "base64").toString("base64") === sig &&
      verify(
        null,
        signedBytes(envelope.body, role),
        key(publicKey),
        Buffer.from(sig, "base64"),
      ),
    "Missing or invalid " + role + " signature",
  );
}
function transition(state, envelope) {
  const b = envelope.body;
  check(
    b.scope === scope &&
      b.id === state.id &&
      b.home === state.home &&
      b.epoch === state.epoch &&
      b.revision === state.revision + 1 &&
      b.parent === state.tip,
    "Stale or foreign proposal",
  );
  const op = b.operation;
  const next = { ...state, revision: b.revision, tip: digest(b) };
  switch (op.type) {
    case "audit": {
      requireSignature(envelope, "publisher", state.publisher);
      const c = state.checkpoint;
      check(!c.paused, "Steward paused");
      record(op.receipt, op.slot);
      check(op.slot > c.lastSlot, "Slot already recorded or expired");
      check(op.receipt.purposeSha256 === charter, "Charter mismatch");
      next.checkpoint = {
        ...c,
        generation: c.generation + 1,
        lastSlot: op.slot,
        receipts: [...c.receipts.slice(-63), op.receipt],
      };
      break;
    }
    case "pause":
      requireSignature(envelope, "steward", state.steward);
      check(
        typeof op.paused === "boolean" && op.paused !== state.checkpoint.paused,
        "Invalid pause transition",
      );
      next.checkpoint = { ...state.checkpoint, paused: op.paused };
      break;
    case "handoff":
      requireSignature(envelope, "steward", state.steward);
      check(
        safeId(op.home) &&
          op.home !== state.home &&
          op.publisher !== state.publisher &&
          op.steward !== op.publisher &&
          op.publisher !== state.steward &&
          op.steward !== state.publisher,
        "Invalid succession roles or home",
      );
      requireSignature(envelope, "incomingSteward", op.steward);
      requireSignature(envelope, "incomingPublisher", op.publisher);
      Object.assign(next, {
        epoch: state.epoch + 1,
        home: op.home,
        steward: op.steward,
        publisher: op.publisher,
      });
      break;
    default:
      throw Error("Unsupported operation");
  }
  return next;
}
export function verifyHistory(history, { expectedAnchor, expectedTip }) {
  check(digest(history.anchor) === expectedAnchor, "Untrusted anchor");
  let state = initial(history.anchor);
  for (const event of history.events) state = transition(state, event);
  check(state.tip === expectedTip, "Missing trusted history tip");
  return state;
}

export class SuccessionLedger {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS authority (id INTEGER PRIMARY KEY CHECK(id=1), home TEXT NOT NULL, anchor TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (revision INTEGER PRIMARY KEY, event TEXT NOT NULL);`);
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  bootstrap(anchor) {
    return this.transaction(() => {
      const state = initial(anchor);
      this.db
        .prepare("INSERT INTO authority VALUES(1,?,?,?)")
        .run(state.home, canonical(anchor), canonical(state));
      return state;
    });
  }
  state() {
    const row = this.db.prepare("SELECT state FROM authority WHERE id=1").get();
    check(row, "Uninitialized ledger");
    return JSON.parse(row.state);
  }
  activeState() {
    const row = this.db
      .prepare("SELECT home,state FROM authority WHERE id=1")
      .get();
    check(row, "Uninitialized ledger");
    const state = JSON.parse(row.state);
    check(state.home === row.home, "Source home retired");
    return state;
  }
  apply(envelope) {
    return this.transaction(() => {
      const state = this.activeState();
      const next = transition(state, envelope);
      this.db
        .prepare("INSERT INTO events VALUES(?,?)")
        .run(next.revision, canonical(envelope));
      this.db
        .prepare("UPDATE authority SET state=? WHERE id=1")
        .run(canonical(next));
      return next;
    });
  }
  exportHistory() {
    return this.transaction(() => ({
      anchor: JSON.parse(
        this.db.prepare("SELECT anchor FROM authority WHERE id=1").get().anchor,
      ),
      events: this.db
        .prepare("SELECT event FROM events ORDER BY revision")
        .all()
        .map((row) => JSON.parse(row.event)),
    }));
  }
  receive(history, { home, expectedAnchor, expectedHandoff }) {
    return this.transaction(() => {
      const state = verifyHistory(history, {
        expectedAnchor,
        expectedTip: expectedHandoff,
      });
      check(
        state.home === home &&
          history.events.at(-1)?.body.operation.type === "handoff",
        "Missing trusted destination handoff",
      );
      for (const event of history.events) {
        this.db
          .prepare("INSERT INTO events VALUES(?,?)")
          .run(event.body.revision, canonical(event));
      }
      this.db
        .prepare("INSERT INTO authority VALUES(1,?,?,?)")
        .run(home, canonical(history.anchor), canonical(state));
      return state;
    });
  }
  close() {
    this.db.close();
  }
}
