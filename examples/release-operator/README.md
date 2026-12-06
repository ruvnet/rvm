# RVM release verification operator

This pilot verifies the pinned MCPFS archive against its recorded SHA256 and boots Debian in the public RVM preview. The browser must return a unique terminal challenge and the Debian release. The operator delivers a diagnostic report even when a check fails.

The Rust spending policy runs as Wasm. An internal audit costs zero in the ledger. The demo creates a synthetic settled order with USD 24.00 net proceeds, compares two fixture quotes and reserves the cheapest eligible quote. Its cumulative ceiling is the lesser of USD 5.00 and 20% of net fixture proceeds. Each reservation has a five minute lease. SQLite transactions fence late workers, refunds and pauses. A durable report is keyed by order ID. Replaying an order returns the original report. No payment or vendor API is connected.

The scheduled audit learns which diagnostic to run first from the last 64 paired observations. It estimates time to the first failure using fixed work costs and requires improvement on two cohorts partitioned by order ID. Both diagnostics always run. This is a bounded Rust policy experiment. It does not invoke an LLM, modify its implementation or provision infrastructure.

## Run

Use Node 24, curl, and desktop Chromium with Wasm JSPI. The checked-in Wasm runs without a compiler. To reproduce the release build, use Rust 1.100.1 with the wasm32-unknown-unknown target. From this directory:

```sh
npm ci --prefix ../agent-workbench --ignore-scripts --no-audit --no-fund
rustup target add wasm32-unknown-unknown
sh build.sh
node --test operator.test.mjs
CHROMIUM_PATH=/path/to/chrome node run.mjs demo --db pilot.sqlite --id test-order-1
node run.mjs status --db pilot.sqlite
node run.mjs pause --db pilot.sqlite
```

Use `audit` for a real release check with no synthetic settlement. Use `resume` to reenable a paused local ledger and `refund --id ID` to simulate a refund. Copy a closed SQLite database after stopping its previous writer to recover standalone orders on a replacement host. Independent writable copies cannot coordinate external payments.

## Scheduled handoff

`node scheduled.mjs PRIOR.json NEXT.json` runs at most one audit for the current six hour UTC slot. Bootstrap explicitly with `{"schema":1,"generation":0,"lastSlot":-1,"paused":false,"receipts":[]}`. A retry of a completed slot reuses its existing receipt. A missed slot remains missed. A failed diagnostic is preserved. A paused checkpoint performs no probes. Never reset a missing production checkpoint to the seed automatically.

Read the owner's checkpoint and its Git blob SHA. Run the pinned operator and publish the new revision only if the old SHA still matches. On conflict, reread the latest revision, honor pauses, and check whether the slot already completed. This allows duplicate read-only probes across disconnected runners but only one canonical report for a slot. Git history retains earlier checkpoint versions. Set `paused` to true to stop advancement, or disable the external schedule.

The worker has no customer data or payment credentials.
