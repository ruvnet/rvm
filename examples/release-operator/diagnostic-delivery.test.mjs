import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

// The second diagnostic cannot finish until the separate receiver has read
// and acknowledged the first failure. No sleeps or modeled latency.
test(
  "a subscriber receives the actionable failure before the report completes",
  { timeout: 10000 },
  async () => {
    const producer = `
    import { probe } from ${JSON.stringify(new URL("./probe.mjs", import.meta.url).href)};
    import { once } from "node:events";
    const acknowledged=once(process.stdin, "data");
    const report=await probe(["archive","boot"],{
      archive: async()=>{throw Error("private diagnostic detail")},
      boot: async()=>{await acknowledged;return {debianVersion:"13.7"}}
    },(diagnostic,evidence)=>console.log(JSON.stringify({diagnostic,evidence})));
    console.log(JSON.stringify(report));
  `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", producer],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const exited = once(child, "exit");
    try {
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const first = JSON.parse((await lines.next()).value);
      assert.deepEqual(first, {
        diagnostic: "archive",
        evidence: { ok: false, error: "Archive verification failed" },
      });
      child.stdin.end("received");
      assert.equal(JSON.parse((await lines.next()).value).diagnostic, "boot");
      assert.equal(JSON.parse((await lines.next()).value).passed, false);
      assert.equal((await exited)[0], 0);
    } finally {
      child.kill();
    }
  },
);
