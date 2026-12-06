# Rolling diagnostic policy

Use this Rust/Wasm module to maintain the release operator's existing diagnostic ordering over a stream of receipts. It imports the original Rust admission and ordering code from `../policy.rs`. It changes the computation cost of the order, not the order itself.

## Build and check

From `examples/release-operator`, with Node 24 and Rust's wasm32-unknown-unknown target installed:

```sh
sh solver/build.sh /tmp/rvm-rolling.wasm
export RVM_SOLVER_WASM=/tmp/rvm-rolling.wasm
node --test solver/rolling.test.mjs
node solver/benchmark.mjs
```

`openRollingSolver()` in `rolling.mjs` creates an isolated state machine. Feed `push(receipt)` exactly once for each committed receipt in the relevant mode, in ascending ledger row order. `plan()` returns both diagnostics in the selected order. There is no database, network or publication operation in the module. Concurrent writers, late completion of an older row, duplicates and replacements must be resolved by the authoritative ledger before use. Rebuild by resetting and replaying the latest 64 receipts in ascending row order after a correction, crash or handoff. A process running one audit every six hours may already spend more time loading the module than it saves from an in-memory update.

The ring retains 64 one-byte outcome codes. Its six counters separate archive, boot and joint failures for the existing training and holdout cohorts. Each update evicts one sample and adds one sample. Reading the decision inspects the six counters and the three most recent positions. Empty, successful and incomplete observations contribute no votes. Incomplete paired observations still consume positions, matching the production ledger.

The update and the decision take constant work after classification. Cohort classification hashes the receipt ID and therefore costs time proportional to its byte length. Reading an arbitrary unindexed history of n receipts still takes linear input work. This is a fixed release policy implementation, not a general sublinear solver.

The benchmark reports p50 and p95 of batch-average nanoseconds per event. The preclassified baseline is an allocation-free JS ring rescan using the same Rust ordering rule. It includes the language boundary and measures implementation plus algorithm overhead. The separate object-input measurement includes Node's hashing cost on failures. Neither measurement includes SQLite, receipt signatures, guest boot, operating-system scheduling guarantees or client-observed latency. The receipt-input trace derives real cohorts from synthetic IDs, so its decision checksum need not equal the preclassified benchmark's checksum. Run equivalence against the actual SQLite path with the test suite.

The `incrementalJs` baseline uses an equally incremental typed-array ring and a native JS decision function. All three kernels must agree at every prefix of the same 8,192-code trace before timings are reported. When readable, Linux RAPL counters give aggregate package energy in microjoules across the benchmark interval, including other activity on the package. A missing, reset or unreadable counter produces `null`. Batch timings and package energy do not resolve energy per decision.
