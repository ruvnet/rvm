// Compare identical preclassified observations, independently warmed kernels,
// and the same Rust decision rule. Timings are amortized per event.
import { openRollingSolver, loadKernel } from "./rolling.mjs";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const wasm = await loadKernel();
class Scan {
  samples = new Uint8Array(64).fill(6);
  counts = new Uint32Array(6);
  next = 0;
  push(code) {
    this.samples[this.next] = code;
    this.next = (this.next + 1) % 64;
    this.counts.fill(0);
    for (const value of this.samples) {
      if (value < 6) this.counts[value]++;
    }
    let recent = 0;
    for (let age = 1; age <= 3; age++) {
      const v = this.samples[(this.next + 64 - age) % 64];
      if (v === 0 || v === 3) recent++;
    }
    const c = this.counts;
    return recent < 2 ? wasm.boot_first(c[0], c[1], c[2], c[3], c[4], c[5]) : 0;
  }
}
const size = 8192;
const codes = Uint8Array.from({ length: size }, (_, i) => {
  const phase = Math.floor(i / 40) % 3;
  if (phase === 0) return i % 4 === 0 ? 4 : 1;
  if (phase === 1) return i % 8 === 0 ? 0 : 6;
  return i % 7;
});
const scan = new Scan();
for (const code of codes) assert.equal(wasm.push_decide(code), scan.push(code));
const batch = 1024,
  blocks = 96;
function measure(push, sequence) {
  let sum = 0;
  const times = [];
  for (let block = -12; block < blocks; block++) {
    const start = performance.now();
    for (let i = 0; i < batch; i++) {
      sum += push(sequence[((block + 12) * batch + i) % sequence.length]);
    }
    if (block >= 0) times.push(((performance.now() - start) * 1e6) / batch);
  }
  times.sort((a, b) => a - b);
  return {
    p50Ns: Math.round(times[Math.ceil(times.length * 0.5) - 1]),
    p95Ns: Math.round(times[Math.ceil(times.length * 0.95) - 1]),
    checksum: sum,
  };
}
wasm.reset();
const fast = measure((code) => wasm.push_decide(code), codes);
const baseline = new Scan();
const full = measure((code) => baseline.push(code), codes);
assert.equal(fast.checksum, full.checksum);
const solver = await openRollingSolver();
const receipts = Array.from({ length: size }, (_, i) => {
  const raw = codes[i];
  return {
    id: "synthetic-" + i,
    evidence: {
      archive: { ok: raw === 6 || raw % 3 === 1 },
      boot: { ok: raw === 6 || raw % 3 === 0 },
    },
  };
});
const withReceipt = measure(
  (receipt) => Number(solver.push(receipt) === "boot"),
  receipts,
);
console.log(
  JSON.stringify(
    {
      node: process.version,
      arch: process.arch,
      platform: process.platform,
      batch,
      measuredBatches: blocks,
      syntheticTrace: true,
      window: 64,
      rolling: fast,
      fullRescan: full,
      rollingFromReceipt: withReceipt,
    },
    null,
    2,
  ),
);
