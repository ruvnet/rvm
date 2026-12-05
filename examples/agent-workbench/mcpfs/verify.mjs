import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const mount = "/mnt/cognitum";
const tool = mount + "/tools/read_episode";
const opts = { timeout: 10000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 16384 };
assert.equal(readFileSync(mount + "/resources/episode/fixture/demo", "utf8"), "RVM fixture episode 1\n");
assert.equal(readFileSync(mount + "/skills/fixture/inspect/SKILL.md", "utf8"), "# Inspect a fixture episode\n");
const latencies = [];
for (let sequence = 0; sequence < 100; sequence++) {
  const start = performance.now();
  const output = execFileSync(tool, ["--id=demo", "--sequence=" + sequence], opts);
  latencies.push(performance.now() - start);
  assert.equal(output.trimEnd(), "episode:demo:" + sequence);
}
const denied = spawnSync(tool, ["--id=private", "--sequence=0"], opts);
assert.ifError(denied.error);
assert.equal(denied.signal, null);
assert.ok(denied.status > 0);
assert.match(denied.stderr + denied.stdout, /DENIED_FIXTURE_SCOPE/);
latencies.sort((a, b) => a - b);
console.log(JSON.stringify({ calls: latencies.length, resource: true, skill: true, denied: true,
  p50Ms: latencies[49], p95Ms: latencies[94] }));
