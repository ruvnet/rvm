# ADR 161. Hourly implementation and evaluation of successor policies

**Owner:** rUv
**Decision:** Implemented for offline research. Production authority is unchanged.
**Scope:** The order of two existing diagnostic checks, archive integrity and Debian boot.
**Reference:** The portable successor experiment at commit `eb9969f820ac11022af6d8ed7999f4d0923e371d`.
**Research checkpoint:** `ruvnet/rvm`, branch `research/rvm-successor-hourly`, root file `checkpoint.json`.

## Problem and evidence

An earlier Python successor reconstructed a signed JavaScript lesson on a separate hosted job. In ten synthetic sequences of 100 incidents, the inherited rule took 23.74 modeled milliseconds per incident. A simple cost-aware policy without inherited history took 18.70. Portability succeeded while the performance target failed. A useful improvement loop must preserve that distinction, keep negative results and stop spending compute on an unreachable goal.

## Decision and alternatives

One hourly ChatGPT task advances one bounded research generation. A standalone Rust simulator executes paired experiments without network or crate dependencies. Python validates the local checkpoint, builds and tests that simulator and writes a proposal. GitHub compares the prior blob before accepting a proposal. The published service, receipt operator, steward keys, six-hour QA task and 90-day continuity trial are separate systems.

| Option | Decision and rationale |
| --- | --- |
| Repeat the browser drill millions of times | Retain it as confirmation on real releases. Its measured latency includes real browser behavior; its cost makes exhaustive exploration impractical. |
| Run millions of model calls | Exclude from the hourly loop. Model calls introduce spend and variability that this scheduling question does not require. |
| Fit and compare bounded policies on identical synthetic streams | Adopt for screening. The generator, score and baselines remain inspectable, replayable and cheap. |
| Optimize solely for the synthetic winner | Reject. An oracle bound, per-world loss and downstream field evaluation limit what the score can establish. |

## What one simulation measures

An episode contains 100 incident steps. Each step supplies two hidden binary diagnostic outcomes. A policy chooses the order using only previous observations. Both checks must finish; score is modeled time until a failure is visible or both checks finish. Archive costs 24 units of modeled milliseconds, boot costs 5. A clear incident costs 29 whichever order is chosen. Wall time is reported separately.

Four deterministic scenario families represent stable failures, a midpoint reversal, a correlated failure and a quiet regime. Each family has equal weight. The generator derives streams from UTC hour and episode number. Each policy receives the same outcomes. Distinct seeded incident positions may produce identical outcomes. The episode, rather than the incident or policy comparison, is the uncertainty unit.

The immutable v1 search space is 20 parameter pairs: windows 2, 4, 8, 16 and 32, with symmetric prior counts 1, 2, 4 or 8. A manifest ID encodes prior group then window position. Each hourly slate implements the preceding exploratory winner and four other grid entries. The offset advances by four modulo twenty. Three comparators are always present: a cold and a warm 64-event cost-aware rule and the legacy four-event learner. The latter preserves the v1 binary64 rounding behavior. Core behavior is tested against a separate direct-history implementation.

## Selection, uncertainty and stopping

1. Use 80% of the episode IDs to choose the best of the five research policies by aggregate modeled delay. Break ties in declared slate order. Freeze its ID before processing the remaining 20%. In confirmation mode freeze the previous winner before processing any observations.
2. Report all training and validation totals, the strongest reference rule, paired differences with approximate 95% intervals by episode against each reference, and performance within all four regimes. These intervals are descriptive. Repeated hourly testing, searching across policies and a shared generator preclude treating them as proof of field performance.
3. Screening requires at least 25% lower average delay than the best baseline, a favorable upper interval bound against each baseline, and no regression against the best baseline in any regime. Losing a candidate or a failed threshold is a valid hourly result. The exploratory parent can change even on a loss; it confers no release authority.
4. Compute a hindsight oracle on the same validation incidents. It knows both hidden outcomes and chooses the better legal order. Its score bounds every ordering-only policy on **that batch**. If the possible gain is below target, step down to a 1,000-episode sentinel the next hour. Do not relax the threshold or remove quiet incidents after seeing the result.
5. A normal search uses 25,000 episodes. A passing screen may trigger a fresh, frozen-parent 1,250,000-episode confirmation at most once every 24 UTC hours. The initial commissioning run also uses that budget. One process, one CPU thread, at most 90 seconds of simulation; each compile and parity test is separately time limited. No parallel fleet, provider signup, paid inference, transfers or new infrastructure.
6. After a favorable confirmation, seek validation on untouched workloads independently supplied by another steward. Compare identical model, tools, workload, resources and operator permissions. Measure real time, diagnosis accuracy, cost, human interventions and any revoked action. Freeze the analysis and use new incidents for every decision. Human review governs any production activation.

## Hourly implementation work

The persistent state contains the research parent and grid offset. Each successful generation therefore instantiates, runs and records concrete candidate implementations. When the oracle or a recurring failure identifies a limitation, use remaining time for one reviewable offline implementation increment: a parity regression, measurement adapter, counterexample or a newly versioned research candidate on the same two diagnostic checks. Reproduce the defect on the pinned reference, implement the smallest change and run the relevant tests. Keep one open draft per hypothesis. Search the issue and existing draft PRs before creating anything; commit additional evidence to the existing draft when useful.

Prioritize the largest observed regret by scenario. Initial engineering priority is measuring both checks' elapsed times from read-only, already collected evidence and replaying them against a frozen split. The next priority is measuring the delay from a regime change until the policy adapts. A proposed new metric or workload needs a new version and separate results; a new task may expose a different opportunity but cannot turn the previous loss into a win. If an implementation is incomplete or the hour has no justified code change, record the exact blocker or a measured no-change result. Do not manufacture a PR every hour.

## State, concurrency and failure handling

The state branch contains a research checkpoint. It is initialized once with the measured commissioning result. It has no workflow definitions and receives no executable code. The schedule fetches the original checkpoint and Git blob SHA, uses an isolated checkout of the pinned source and treats external comments and records as data. Its only canonical research write is replacing that file with the locally generated proposal using the original SHA. Source contributions go through separate draft PRs. Commit messages identify the hour and mark receipt commits to skip CI. Git history preserves prior generations without daily copies of unchanged source.

Read `paused` before starting. Stop without writing on pause, a completed or older slot, invalid input, a failed build or expired slot. Refetch before publication and verify the blob, pause and UTC hour. On conflict, reread once. Honor a newer pause or generation; defer any remaining conflict to the next hour. Duplicate computation is possible; duplicate accepted generations are excluded by the compare-and-swap. Do not replay missed hours or add their simulations to cumulative totals. If publication fails after sending, reread and compare slot and receipt before deciding the result.

A receipt includes source and driver digests, Rust version, selected parameters, episode and policy evaluation counts, training and held-out totals, scenario outcomes, uncertainty, oracle ceiling, elapsed kernel time and pass/fail. A signed strategy will require independent enrollment and validation through the existing lineage protocol. A Git research checkpoint alone is not a field attestation.

## Operating budget, visibility and rollback

| Mode | Episodes | Simulated incident positions | Policy evaluations |
| --- | ---: | ---: | ---: |
| Sentinel | 1,000 | 100,000 | 800,000 |
| Search | 25,000 | 2,500,000 | 20,000,000 |
| Pilot or confirmation | 1,250,000 | 125,000,000 | 1,000,000,000 |

Policy evaluations count one arm on one incident. They share the underlying episodes. A billion such evaluations does not mean a billion independent incidents, browser boots or AI calls. Existing ChatGPT, GitHub and runner entitlements may have quotas; the loop has no authority to purchase capacity. Keep progress in Git history and the private tracking issue. Notify rUv on a first result, meaningful improvement, threshold crossing, a new blocker, or recovery. Routine no-change runs can be quiet. Limit optional implementation work to ten minutes per wake.

The steward can set the research checkpoint's `paused` flag using its current blob SHA or disable the schedule. A change to the trusted runner needs its own reviewed commit and explicit schedule pin. Revert candidate code through Git. Preserve historical receipts, including negative ones. The public release ledger and live Worker are outside this rollback.

## Reproduction and acceptance

From `examples/release-operator/review/search`, using a current Rust compiler, run:

```sh
rustc --edition=2021 --test batch.rs -o /tmp/rvm-search-tests
/tmp/rvm-search-tests
rustc --edition=2021 -C opt-level=3 -C target-cpu=native batch.rs -o /tmp/rvm-search
/tmp/rvm-search 499036 1250000 0 0
python3 cycle_test.py
```

Compare every field except elapsed time with `pilot.json`'s result. The pilot recorded 1,000,000 training and 250,000 validation episodes. The winning 16-observation rule gained **0.0132%** against the best aggregate baseline and regressed in three regimes. Even the hindsight oracle could gain only **4.95%** on this held-out batch. Promotion failed and the next eligible batch runs in sentinel mode. The existing signature and cross-runtime tests remain separate acceptance gates. The operational acceptance test is a later scheduled wake recording exactly one new generation with fresh seeds; a duplicate and a pause must produce no proposal.
