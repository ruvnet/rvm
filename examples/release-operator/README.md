# RVM release verification operator

This pilot verifies the pinned MCPFS archive against its recorded SHA256 and boots Debian in the public RVM preview. The browser must return a unique terminal challenge and the Debian release. The operator delivers a diagnostic report even when a check fails.

The Rust spending policy runs as Wasm. An internal audit costs zero in the ledger. The demo creates a synthetic settled order with USD 24.00 net proceeds, compares two fixture quotes and reserves the cheapest eligible quote. Its cumulative ceiling is the lesser of USD 5.00 and 20% of net fixture proceeds. Each reservation has a five minute lease. SQLite transactions fence late workers, refunds and pauses. A durable report is keyed by order ID. Replaying an order returns the original report. Each sandbox ledger mode has a separate allowance. All amounts are simulated.

The scheduled audit learns which diagnostic to run first from the last 64 paired observations. It estimates time to the first failure using fixed work costs and requires improvement on two cohorts partitioned by order ID. Both diagnostics always run. This is a bounded Rust policy experiment. It does not invoke an LLM, modify its implementation or provision infrastructure.

## Run

Use Node 24, curl, and desktop Chromium with Wasm JSPI. The checked-in Wasm runs without a compiler. To reproduce the release build, use Rust 1.100.1 with the wasm32-unknown-unknown target. From this directory:

```sh
npm ci --prefix ../agent-workbench --ignore-scripts --no-audit --no-fund
rustup target add wasm32-unknown-unknown
sh build.sh
node --test operator.test.mjs merchant.test.mjs
CHROMIUM_PATH=/path/to/chrome node run.mjs demo --db pilot.sqlite --id test-order-1
node run.mjs status --db pilot.sqlite
node run.mjs pause --db pilot.sqlite
```

Use `audit` for a real release check with no synthetic settlement. Use `resume` to reenable a paused local ledger and `refund --id ID` to simulate a refund. Copy a closed SQLite database after stopping its previous writer to recover standalone orders on a replacement host. Independent writable copies cannot coordinate external payments.

## Scheduled handoff

`node scheduled.mjs PRIOR.json NEXT.json` runs at most one audit for the current six hour UTC slot. Bootstrap explicitly with `{"schema":1,"generation":0,"lastSlot":-1,"paused":false,"receipts":[]}`. A retry of a completed slot reuses its existing receipt. A missed slot remains missed. A failed diagnostic is preserved. A paused checkpoint performs no probes. Never reset a missing production checkpoint to the seed automatically.

Read the owner's checkpoint and its Git blob SHA. Run the pinned operator and publish the new revision only if the old SHA still matches. On conflict, reread the latest revision, honor pauses, and check whether the slot already completed. This allows duplicate read-only probes across disconnected runners but only one canonical report for a slot. Git history retains earlier checkpoint versions. Set `paused` to true to stop advancement, or disable the external schedule.

The worker has no customer data or payment credentials.

## Signed sandbox order fulfillment

Run `node merchant.mjs pilot.sqlite` with distinct random secrets of at least 32 characters in `RVM_TEST_SIGNING_KEY` and `RVM_TEST_REPORT_TOKEN`. The service prints its loopback HTTP address. Set `PORT` to select a stable local port. An authenticated settlement creates an order. A polling worker reserves a quote, verifies the release and stores the report, including diagnostic failures. Restarting the service with the same database recovers eligible unfinished orders.

POST the raw JSON to `/sandbox/events` with `x-rvm-timestamp` (Unix seconds) and `x-rvm-signature` (hex HMAC SHA256 over the timestamp, a period and the raw request bytes). The five minute freshness window and event ID prevent conflicting replays. Use this test envelope:

```json
{"id":"evt-1","order":"order-1","type":"available","livemode":false,"currency":"USD","grossCents":2500,"feesCents":100}
```

A `refunded` event for the order cancels any unfinished reservation, including when the settlement arrives later. A completed report is retained with the refunded flag. Read the report with `GET /sandbox/orders/order-1` and the test report token as a Bearer credential. This is a local merchant fixture with an operator level report token. Production would need merchant verified settlement data, tenant scoped access and an authorized supplier.

Run the real browser acceptance over HTTP with `CHROMIUM_PATH=/path/to/chrome RVM_LIVE_PREVIEW=1 node --test merchant.test.mjs`. It signs a fixture order, waits for automatic fulfillment, checks the report, and replays the signed event.

A replacement runner resumes from the last acknowledged checkpoint after an interrupted diagnostic. On Linux the CLI flushes its complete proposal to a temporary file in the output directory and publishes it using an exclusive hard link. A process interruption can leave an unused temporary file. Recovery reads only the canonical checkpoint. Two competing publishers cannot overwrite the same proposal. Remote publication still uses the original Git blob SHA.

Two archive only failures in the last three reports restore archive first ordering, even when the longer history favors guest boot first. The next audit still runs both diagnostics. The spending policy and operator pause apply to every ordering.

## Reviewed diagnostic plans

Pass a third argument to the scheduled CLI to opt into upstream plan review. Install the two locked review dependencies using `npm ci --prefix review --ignore-scripts`. Supply `src/policy.ts` from ruvnet/rGi commit `d9382800618cd3cd1caaa735cde852949a3ceb84`. The loader checks its SHA256 before importing the same bytes. This uses the portable rGi evaluator; the rGi supervisor is unnecessary.

Before either diagnostic starts, rGi checks the two permitted capabilities against a zero spend budget. When the existing Rust learner selects boot first, Autogenous 0.1.0 runs its Rust Wasm mutation admission for a reversible routing change. MetaHarness 0.2.1 records the review decisions as one hash chain per plan. A review error stops the run before a probe executes. Approval describes the diagnostic plan; the separate archive and boot results describe the release. GitHub CI exercises the reviewed CLI against the public guest. Existing installations can keep using the two argument CLI.

## Public purpose and offline succession

The [public purpose](PURPOSE.md) defines who the service is for, what a steward can authorize and when operation should pause. New scheduled receipts include the SHA256 of its exact text. Previous receipts retain their original bytes in Git history.

To create a portable snapshot, use a fresh bare Git repository. Fetch the approved operator commit into `refs/heads/operator` and the latest public checkpoint commit into `refs/heads/receipts` with their complete ancestry. Run `python3 continuity.py pack REPO rvm.bundle` and retain its two commit IDs separately. Compare those IDs against the steward's independently published record. The bundle contains the repository source, charter and full reachable Git history, including older checkpoints. External dependencies, hosted guest assets and account credentials are outside the bundle.

On another offline machine with Git and Python 3.10 or newer run `python3 continuity.py verify rvm.bundle OPERATOR_COMMIT RECEIPTS_COMMIT` using a trusted copy of the verifier. It imports into an empty temporary repository and checks both commit anchors and the reachable Git objects. You can also inspect the data using standard Git alone. Preserve independent copies on media you control, and repeat the drill after migrating media or updating a snapshot. A restored copy is historical and offline until a steward confirms current permission and pause state.

## Independent read only observer

A steward can invoke `python3 steward.py /absolute/path/to/pinned/rgi/src/policy.ts proposal.json` from a Linux timer. It reads the canonical public ledger, honors pauses and completed slots, and runs the reviewed diagnostics using the same locked dependencies and Chromium. It records the result in a new local file with the base commit and discards it if the canonical tip changed during the audit. The observer has no push operation and needs no write credential. Only the designated publisher advances the public ledger. If the canonical service disappears, archives remain available for offline inspection until a successor establishes current authority.

## Cloudflare genesis record

The public origin record is available at https://rvm-genesis.ruv.workers.dev/v1/genesis.json. Version 1 fixes the first audit checkpoint, the later stewardship charter, their Git revisions and the SHA256 of each exact file. Its manifest SHA256 is `79cfe85092072e658517088562c1e2ca8fdf8e2fc868c4d064982cd30d78af48`. The current ledger remains the source for pause and progress. The Worker only serves static GET and HEAD responses.

Run `node genesis/build.mjs > genesis-worker.mjs` from this directory to reproduce the Cloudflare ES module. Deploy this generated file as the main module of the dedicated `rvm-genesis` Worker, compatibility date 2026-12-01, with no bindings. Keep the v1 bytes stable and use a distinct version for a subsequent manifest.

## Internal simulation

After installing the locked review dependencies, run `node review/simulation.mjs` to reproduce the offline comparison. On each synthetic audit both checks execute. The objective is simulated work until the first failure is visible, or six units when both pass. The cost model assigns one unit to archive verification and five to guest boot. Each policy sees only prior outcomes before selecting an order. The full feedback candidate scores both orders using recent failure frequencies with a uniform Beta prior. Eight training seeds select its window. Sixteen disjoint evaluation seeds each run 120 audits in four predefined environments. The comparison includes both fixed orders, the actual operator policy from the SQLite ledger and Rust Wasm, and a MetaHarness UCB1 agent pool updated from its chosen order's reward. The candidate can see both results because the real auditor always runs both diagnostics.

The reported interval resamples whole evaluation seeds across all four environments. It describes variation inside this synthetic setup. MetaHarness records the window selection and evaluation in deterministic receipts (latency field zero denotes unmeasured). CI publishes the simulation JSON. Findings are advisory; a simulation cannot deploy a change. Before any production promotion, repeat with independently collected incident traces, recorded check durations, and a predeclared benefit threshold.

## Cloudflare blackout drill

The [offline kit](blackout/README.md) stages 72 pinned assets including both full guest disks. The browser drill boots Debian, checks MCPFS, and releases the mount with the Cloudflare preview explicitly blocked. The [recorded local drill](blackout/verified-drill.json) is independent evidence. The canonical GitHub ledger and its existing publisher are separate. Ordinary CI checks the static server, recovery and corrupt input behavior; the full drill needs the 2.38 GB offline kit.

## Continuity trial and evolutionary acceptance

The [isolated guest recovery workflow](../../.github/workflows/release-recovery-proof.yml) reconstructs the pinned release before disconnecting the hosted runner. Its receipt records the remaining network interfaces, guest boot and fixture results. A hosted VM supplies independent execution. Steward enrollment requires control of an independently verified signing key.

The [signed succession protocol](succession/README.md) retires a source store and transfers its paused state and verified history to a successor. Run the handoff test before designating a replacement authority. During a partition, unaccepted observations remain local. The current public receipt branch is authoritative until a steward explicitly cuts over.

Use `node scheduled.mjs --events PRIOR.json NEXT.json RGI_POLICY.ts` when measuring delivery. Each completed diagnostic emits one NDJSON event. The final checkpoint proposal follows completion of both checks. Receivers can measure when a correct finding actually reaches them; a diagnostic event alone does not commit a canonical receipt.

The [strategy transfer workflow](../../.github/workflows/strategy-transfer.yml) isolates training and evaluation on distinct jobs. Fixture keys and controlled fault traces test the transport and decision process. The shipped strategy remains the baseline until an independently enrolled steward supplies qualifying field evidence.

The [90 day trial](trial/README.md) begins 2026-12-06 at 06:00 UTC. Report the observed days, service costs, funding coverage and independently attested disruptions. Preserve unknown costs as unknown. Use the public ledger and the private enrollment issue ruvnet/core-memory#289 to locate the accepted evidence.

The optional [Rust/Wasm rolling solver](solver/README.md) maintains the deployed policy's sufficient statistics in constant work per encoded observation. When `RVM_SOLVER_WASM` names a trusted local module, the scheduled CLI reconstructs the latest window and checks the solver against the authoritative ledger ordering before either diagnostic runs. Cold recovery still reads the window. Benchmarks record separate timings for classified inputs and receipts that require hashing.

The [enrolled service mesh](mesh/README.md) connects agents to signed service records over HTTP and MCP. It includes optional host LAN announcements, a bounded release status relay and reproducible Wisp and WireGuard transport checks. The [strategy evaluation protocol](review/lineage.README.md) records which results can authorize promotion.
