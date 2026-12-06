import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  openLedger,
  reserve,
  finish,
  release,
  pause,
  refund,
  checkOrder,
} from "./ledger.mjs";
import { probe } from "./probe.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { db: { type: "string" }, id: { type: "string" } },
});
const [action] = positionals;
if (positionals.length !== 1 || !values.db)
  throw Error(
    "Usage: node run.mjs audit|demo|pause|resume|refund|status --db PATH [--id ID]",
  );
const db = openLedger(values.db);
try {
  if (action === "pause") pause(db);
  else if (action === "resume") db.exec("UPDATE control SET paused=0");
  else if (action === "refund") refund(db, values.id);
  else if (action === "status")
    console.log(
      JSON.stringify({
        control: db.prepare("SELECT paused FROM control").get(),
        jobs: db
          .prepare("SELECT id,mode,state,quoted,net FROM jobs ORDER BY rowid")
          .all(),
      }),
    );
  else if (action === "audit" || action === "demo") {
    const { instance } = await WebAssembly.instantiate(
      await readFile(new URL("./policy.wasm", import.meta.url)),
    );
    const policy = instance.exports;
    const job = reserve(db, policy, values.id, action);
    let result = job.receipt;
    if (!result) {
      try {
        result = finish(db, job, await probe(checkOrder(db, policy, job.mode)));
      } catch (error) {
        release(db, job);
        throw error;
      }
    }
    console.log(JSON.stringify(result));
    if (!result.evidence.passed) process.exitCode = 1;
  } else throw Error("Unknown action");
} finally {
  db.close();
}
