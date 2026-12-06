import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";

export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS control (singleton INTEGER PRIMARY KEY CHECK(singleton=1), paused INTEGER NOT NULL);
    INSERT OR IGNORE INTO control VALUES(1,0);
    CREATE TABLE IF NOT EXISTS merchant_events (id TEXT PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, net INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', provider TEXT, quoted INTEGER NOT NULL DEFAULT 0,
      lease TEXT, expires INTEGER NOT NULL DEFAULT 0, receipt TEXT
    );
  `);
  return db;
}

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
const lookup = (db, id) => db.prepare("SELECT * FROM jobs WHERE id=?").get(id);
function requireRunning(db) {
  if (db.prepare("SELECT paused FROM control").get().paused)
    throw Error("Operator paused");
}
function totals(db, omit, mode) {
  return db
    .prepare(
      `SELECT coalesce(sum(net),0) net,
    coalesce(sum(CASE WHEN id<>? AND state IN ('reserved','delivered') THEN quoted ELSE 0 END),0) committed
    FROM jobs WHERE mode=?`,
    )
    .get(omit, mode);
}

export function reserve(db, policy, id, mode, now = Date.now()) {
  if (
    typeof id !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id) ||
    !["audit", "demo", "merchant-test"].includes(mode)
  )
    throw Error("Invalid job");
  return transaction(db, () => {
    requireRunning(db);
    if (mode !== "merchant-test")
      db.prepare("INSERT OR IGNORE INTO jobs(id,mode,net) VALUES(?,?,?)").run(
        id,
        mode,
        mode === "demo" ? 2400 : 0,
      );
    const row = lookup(db, id);
    if (!row) throw Error("No settled order");
    if (row.mode !== mode)
      throw Error("Job ID already belongs to a different mode");
    if (row.receipt) return { receipt: JSON.parse(row.receipt) };
    if (mode !== "audit" && row.net === 0) throw Error("Test order refunded");
    if (row.lease && row.expires > now) throw Error("Job is leased");
    const { net, committed } = totals(db, id, mode);
    if (
      ![net, committed].every(
        (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff,
      )
    )
      throw Error("Ledger exceeds policy range");
    const offers =
      mode === "audit"
        ? [["internal", 0]]
        : [
            ["fixture-premium", 45],
            ["fixture-standard", 20],
          ];
    const offer = offers
      .sort((a, b) => a[1] - b[1])
      .find(([, price]) => policy.authorize(net, committed, price));
    if (!offer) throw Error("Budget exhausted");
    const [provider, quoted] = offer;
    const lease = randomUUID();
    db.prepare(
      "UPDATE jobs SET state='reserved',provider=?,quoted=?,lease=?,expires=? WHERE id=?",
    ).run(provider, quoted, lease, now + 300000, id);
    return { id, mode, provider, quoted, lease };
  });
}

export function finish(db, job, evidence, now = Date.now()) {
  return transaction(db, () => {
    requireRunning(db);
    const row = lookup(db, job.id);
    if (!row || !job.lease || row.lease !== job.lease || row.expires <= now)
      throw Error("Expired lease");
    const receipt = {
      version: 1,
      id: row.id,
      mode: row.mode,
      verifiedAt: new Date(now).toISOString(),
      provider: row.provider,
      actualMoneyMovedCents: 0,
      simulatedNetCents: row.net,
      simulatedCostCents: row.quoted,
      evidence,
    };
    db.prepare(
      "UPDATE jobs SET state='delivered',lease=NULL,expires=0,receipt=? WHERE id=?",
    ).run(JSON.stringify(receipt), row.id);
    return receipt;
  });
}

export function release(db, job) {
  db.prepare(
    "UPDATE jobs SET state='queued',lease=NULL,quoted=0,expires=0 WHERE id=? AND lease=?",
  ).run(job.id, job.lease);
}
export function pause(db) {
  transaction(db, () =>
    db.exec(
      "UPDATE control SET paused=1; UPDATE jobs SET state='queued',lease=NULL,expires=0,quoted=0 WHERE state='reserved'",
    ),
  );
}
export function refund(db, id) {
  transaction(db, () => {
    const row = lookup(db, id);
    if (row?.mode !== "demo") throw Error("No such test order");
    db.prepare("UPDATE jobs SET net=0 WHERE id=?").run(id);
    if (row.state === "reserved") release(db, { id, lease: row.lease });
  });
}

export function checkOrder(db, policy, mode = "audit") {
  const samples = db
    .prepare(
      "SELECT receipt FROM jobs WHERE mode=? AND receipt IS NOT NULL ORDER BY rowid DESC LIMIT 64",
    )
    .all(mode);
  const counts = [0, 0, 0, 0, 0, 0];
  let recentArchiveFailures = 0;
  for (let i = 0; i < samples.length; i++) {
    const { id, evidence } = JSON.parse(samples[i].receipt);
    // Only complete paired observations can change the running policy.
    if (
      typeof evidence.archive?.ok !== "boolean" ||
      typeof evidence.boot?.ok !== "boolean"
    )
      continue;
    // Revert quickly when two of the last three paired results indicate an
    // archive-only failure, even if historical cohorts still favor boot.
    if (i < 3 && !evidence.archive.ok && evidence.boot.ok)
      recentArchiveFailures++;
    const offset =
      createHash("sha256").update(id).digest()[0] % 4 === 0 ? 3 : 0;
    if (!evidence.archive.ok && evidence.boot.ok) counts[offset]++;
    if (evidence.archive.ok && !evidence.boot.ok) counts[offset + 1]++;
    if (!evidence.archive.ok && !evidence.boot.ok) counts[offset + 2]++;
  }
  return recentArchiveFailures < 2 && policy.boot_first(...counts)
    ? ["boot", "archive"]
    : ["archive", "boot"];
}

// Only called after the loopback test adapter has verified the signed raw event.
export function recordMerchantEvent(db, event, digest) {
  const validId = (value) =>
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(value);
  if (
    event?.livemode !== false ||
    !validId(event.id) ||
    !validId(event.order) ||
    event.currency !== "USD" ||
    !["available", "refunded"].includes(event.type) ||
    event.grossCents !== 2500 ||
    event.feesCents !== 100
  )
    throw Error("Invalid test event");
  return transaction(db, () => {
    const seen = db
      .prepare("SELECT digest FROM merchant_events WHERE id=?")
      .get(event.id);
    if (seen) {
      if (seen.digest !== digest) throw Error("Conflicting event replay");
      return "duplicate";
    }
    const row = lookup(db, event.order);
    if (row && row.mode !== "merchant-test") throw Error("Conflicting order");
    // A refund creates a tombstone even if its settlement arrives late.
    if (!row)
      db.prepare(
        "INSERT INTO jobs(id,mode,net) VALUES(?, 'merchant-test', ?)",
      ).run(event.order, event.type === "available" ? 2400 : 0);
    if (row && event.type === "refunded") {
      db.prepare("UPDATE jobs SET net=0 WHERE id=?").run(event.order);
      if (row.lease) release(db, { id: row.id, lease: row.lease });
    }
    db.prepare("INSERT INTO merchant_events(id,digest) VALUES(?,?)").run(
      event.id,
      digest,
    );
    return "recorded";
  });
}
