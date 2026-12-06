// One explicitly invoked release audit. Remote access is limited to the
// existing public preview diagnostics. Only the supplied local ledger is updated.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { advance } from "../scheduled.mjs";
import { probe } from "../probe.mjs";
import { SuccessionLedger, endorse, identity, proposal } from "./ledger.mjs";

async function loadRuntime(policySource) {
  const { loadReviewer } = await import("../review/index.mjs");
  const reviewer = await loadReviewer(policySource);
  const { instance } = await WebAssembly.instantiate(
    await readFile(new URL("../policy.wasm", import.meta.url)),
  );
  return { reviewer, policy: instance.exports };
}

export async function tick(
  ledger,
  publisherKey,
  policySource,
  { verify = probe, runtime = loadRuntime, clock = Date.now } = {},
) {
  const publisher = identity(createPublicKey(publisherKey));
  if (
    publisherKey.type !== "private" ||
    publisherKey.asymmetricKeyType !== "ed25519"
  )
    throw Error("Expected Ed25519 private key");
  function authorized() {
    const state = ledger.activeState();
    if (publisher !== state.publisher)
      throw Error("Wrong publisher for current home");
    return state;
  }
  const base = authorized();
  const slot = Math.floor(clock() / 21600000);
  if (base.checkpoint.paused) return { status: "paused", slot };
  if (base.checkpoint.lastSlot >= slot) {
    const receipt = base.checkpoint.receipts.find(
      (r) => r.id === "audit-" + slot,
    );
    if (receipt) return { status: "already recorded", slot, receipt };
    return {
      status: "slot superseded",
      slot,
      lastSlot: base.checkpoint.lastSlot,
    };
  }
  const { reviewer, policy } = await runtime(policySource);
  if (typeof reviewer !== "function") throw Error("Plan reviewer required");
  if (authorized().tip !== base.tip)
    throw Error("State changed before diagnostics");
  const next = await advance(base.checkpoint, slot, policy, verify, reviewer);
  if (Math.floor(clock() / 21600000) !== slot)
    throw Error("Audit slot expired");
  const receipt = next.receipts.at(-1);
  if (
    next.generation !== base.checkpoint.generation + 1 ||
    next.lastSlot !== slot ||
    !receipt.evidence.review
  )
    throw Error("Expected one reviewed audit");
  const body = proposal(base, { type: "audit", slot, receipt });
  const state = ledger.apply({
    body,
    signatures: { publisher: endorse(body, "publisher", publisherKey) },
  });
  return {
    status: "recorded",
    slot,
    tip: state.tip,
    revision: state.revision,
    generation: state.checkpoint.generation,
    receipt,
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [file, keyFile, policySource, ...extra] = process.argv.slice(2);
  if (!file || !keyFile || !policySource || extra.length)
    throw Error(
      "Usage: node succession/tick.mjs EXISTING_LEDGER.sqlite PUBLISHER_PRIVATE.pem PINNED_RGI_POLICY.ts",
    );
  if (!(await stat(file)).isFile())
    throw Error("Existing local ledger required");
  const publisherKey = createPrivateKey(await readFile(keyFile));
  const ledger = new SuccessionLedger(file);
  try {
    console.log(JSON.stringify(await tick(ledger, publisherKey, policySource)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}
