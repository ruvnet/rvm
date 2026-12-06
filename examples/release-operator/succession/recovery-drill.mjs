// A single local crash drill. Both processes use the same temporary SQLite authority.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAnchor,
  digest,
  identity,
  SuccessionLedger,
  verifyHistory,
} from "./ledger.mjs";
import { tick } from "./tick.mjs";

const filename = fileURLToPath(import.meta.url);
const [kit, driver, policy, dbFile] = process.argv.slice(2);
if (!kit || !driver || !policy || process.argv.length > 6)
  throw Error(
    "Usage: node succession/recovery-drill.mjs VERIFIED_PUBLIC_ROOT PLAYWRIGHT_WORKBENCH PINNED_RGI_POLICY.ts",
  );

if (dbFile) {
  const publisher = createPrivateKey(readFileSync(0));
  const db = new SuccessionLedger(dbFile);
  try {
    const verify = async (order) => {
      assert.deepEqual(order, ["archive", "boot"]);
      const script = fileURLToPath(
        new URL("../blackout/drill.mjs", import.meta.url),
      );
      const proof = JSON.parse(
        execFileSync(process.execPath, [script, kit, driver], {
          encoding: "utf8",
          timeout: 300000,
          killSignal: "SIGKILL",
        }),
      );
      return {
        order,
        passed: true,
        archive: { ok: true, ...proof.package },
        boot: { ok: true, debianVersion: proof.debian, bootMs: proof.bootMs },
        offlineDrill: proof,
      };
    };
    const result = await tick(db, publisher, policy, { verify });
    assert.equal(result.status, "recorded");
    // The database commit is durable, but the scheduler has received no output.
    process.kill(process.pid, "SIGKILL");
  } finally {
    db.close();
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), "rvm-recovery-"));
  const started = performance.now();
  try {
    const file = join(dir, "ledger.sqlite");
    const publisher = generateKeyPairSync("ed25519");
    const anchor = createAnchor({
      publisher: identity(publisher.publicKey),
      steward: identity(generateKeyPairSync("ed25519").publicKey),
    });
    const primary = new SuccessionLedger(file);
    try {
      primary.bootstrap(anchor);
    } finally {
      primary.close();
    }
    const crash = spawnSync(
      process.execPath,
      [filename, kit, driver, policy, file],
      {
        input: publisher.privateKey.export({ type: "pkcs8", format: "pem" }),
        encoding: "utf8",
        timeout: 330000,
        killSignal: "SIGKILL",
      },
    );
    if (crash.error) throw crash.error;
    assert.equal(crash.signal, "SIGKILL", crash.stderr);
    assert.equal(crash.stdout, "");
    const replacement = new SuccessionLedger(file);
    try {
      const retryStart = performance.now();
      const fail = () => assert.fail("Recovery attempted another diagnostic");
      const recovered = await tick(replacement, publisher.privateKey, policy, {
        runtime: fail,
        verify: fail,
      });
      const recoveryMs = performance.now() - retryStart;
      assert.equal(recovered.status, "already recorded");
      const history = replacement.exportHistory();
      assert.equal(history.events.length, 1);
      const state = verifyHistory(history, {
        expectedAnchor: digest(anchor),
        expectedTip: replacement.state().tip,
      });
      assert.equal(state.checkpoint.generation, 1);
      assert.deepEqual(state.checkpoint.receipts, [recovered.receipt]);
      console.log(
        JSON.stringify(
          {
            study: "local post-commit crash",
            creator: "rUv",
            acceptedReceipts: history.events.length,
            primaryExit: crash.signal,
            recoveryMs,
            elapsedMs: performance.now() - started,
            status: recovered.status,
            receipt: recovered.receipt,
            anchorDigest: digest(anchor),
            tipDigest: state.tip,
            history,
          },
          null,
          2,
        ),
      );
    } finally {
      replacement.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
