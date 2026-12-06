# Signed diagnostic strategy lineage

The trainer proposes one reversible parameter, the history window used by the offline frequency policy. The first parent represents the shipped release operator. Its identity includes the immutable RVM genesis digest, both required checks, the zero spend ceiling and the pause requirement. Only a locally constructed child drawn from windows 4, 12 or 32 is accepted. Its digest binds its parent's digest and signed training trace content. The evaluator can freeze parents from previously evaluated branches. A field evaluation requires a root parent or a previously field-qualified parent. Production activation is a separate steward decision. The measured trial is compatible with the operator and simulation implementation in this checkout; preserve the Git revision with the evidence.

The evaluator freezes a paired cohort, stratum and reference output digest for every case before receiving outcomes. Incident IDs must be stable, content-based IDs across stewards. Never give the withheld cases to the trainer. A local SQLite transaction retires every holdout at freeze time, even if an experiment is abandoned or fails. Training observations cannot serve as holdouts. Once a trial is concluded its cases may inform training only. Keep the authoritative steward registry intact when evaluating further descendants. A new empty database is for enrollment or historical replay, not resetting experimental exposure.

The reporter reads actual NDJSON diagnostic events from stdout of an independent producer using the same probe callback as `scheduled.mjs --events`. Receiver timestamps are measured on a single monotonic clock per run. The duration starts when the receiver submits the case to an already prepared process and ends at receipt of its first actionable failure. Both final outputs are checked against the same frozen semantic digest. The drill alternates parent and child execution order and retains correlated failures separately. Fixture delays and labels are synthetic; transport timing is measured. Fixture seats are independent Ed25519 key pairs and do not certify separate human stewards, physical hosts, field incidents or experimental blinding.

## Run on separate runners

Install the locked review dependencies on each host. Use Node 24 or later. On the trainer run:

```sh
node review/lineage-drill.mjs train /tmp/rvm-transfer
```

The trainer fits the child before transfer and signs its exact genome alongside the digest of the signed training record. Transfer only `trainer.json`, `training.json` and `candidate.json` to the evaluator via an authenticated channel. On the evaluator:

```sh
RGI_POLICY=/trusted/rGi/src/policy.ts node review/lineage-drill.mjs evaluate /tmp/rvm-transfer
```

The embedded trainer and evaluator identities are ephemeral CI fixtures; the evaluator trusts the training public key supplied via the CI artifact boundary. In field use, enroll the public keys and two distinct stewards out of band in a trusted enrollment file before accepting any observations. Keep private keys on their respective hosts. Authentic signatures establish provenance, not independence, truth or permanent availability of a signer. The evaluation registry and independent source of case ground truth belong to the steward.

The evaluator verifies both trainer signatures against its enrolled training key, recomputes the child from the signed observations and parent digest, and requires an exact match before freezing its holdouts. It uses the received genome for the paired measurements. The evaluator writes `lineage-report.json`, `lineage-enrollment.json` and `lineage-export.json`. The export carries the signed frozen benchmark, signed training trace and signed receiver observations. To audit the trial on another host, use its trusted enrollment, replay `spec` then `observations` in ancestry order and compare the complete result.

## Field interface

```sh
node review/lineage.mjs freeze lineage.sqlite enrollment.json spec.json
node review/lineage.mjs evaluate lineage.sqlite enrollment.json signed-pairs.json /trusted/rGi/src/policy.ts
node review/lineage.mjs export lineage.sqlite TRIAL_DIGEST
```

The code exports `root`, `challenge`, `train` and the domain-separated `attest` helper. Use the signed schemas in `lineage-drill.mjs`. For real outward observations, capture the `scheduled.mjs --events` stream using an independent receiver and compare both final reports with a precommitted ground-truth digest. Set `submittedMs` and `receivedMs` to elapsed integer milliseconds on that receiver's clock, from the same local origin. A valid field comparison requires real incidents, source and release provenance, unique incident identity, and common admission, resource and timing boundaries on both sides. The evaluator's signed source designation distinguishes field and fixture inputs; the CLI cannot establish that assertion independently. Store raw observations separately for auditor inspection.

MetaHarness hashes the resulting verdict. Autogenous Wasm checks mutation scope, reversible ancestry and preserved invariants. The digest-checked rGi reviewer checks both permissible diagnostic orders. The fixed pilot gate requires at least eight incidents including at least two correlated failures, complete correct actionable reports from both sides, at least 5% lower summed outward latency, and zero additional delay on any correlated incident. Equal outward delivery retains the parent regardless of proxy score. This pilot gate is a screening rule, not a statistical demonstration of generalization. Field use needs independently gathered evidence and a steward's final review. No verdict changes the canonical publisher or live strategy.

## Handoff to a different implementation

The JavaScript trainer can exit before a Python successor starts. The successor uses Python 3.11+ and OpenSSL 3. Its inputs are the three public training artifacts above and a trusted SHA256 digest of the trainer enrollment file supplied separately. The CI fixture pins that digest via the trainer job output. Both jobs remain under the same GitHub administration. Production requires independent steward enrollment.

```sh
python3 -I review/successor.py /path/to/transfer "$EXPECTED_ENROLLMENT_SHA256" > successor-report.json
```

The reader verifies both Ed25519 signatures and reconstructs the v1 candidate from signed, schema-checked observations. For this ASCII and integer schema, sign the SHA256 of compact JSON with recursively sorted keys using the lineage domain separator. Reproduction must preserve the original binary64 division before comparison. Algebraically cancelling the common denominator can change a tie and select a different window. Archive test vectors and the parent mandate with this implementation. A future change of arithmetic or signature scheme needs an explicit version.

The offline benchmark uses 10 seeded sequences of 100 synthetic scheduling incidents each. Archive and boot cost 24 and 5 modeled milliseconds. Both checks complete for every scored case; delay is time to the first failure or to completion if both pass. At the midpoint the more frequent failure switches from archive to boot. Every policy picks an order before seeing the case. Reversal lag counts observations before three consecutive boot-first choices. It is a behavioral measure, not detection by an explicit alarm.

The cold and raw-history controls use a 64-observation cost-aware policy, respectively starting empty and starting with the historical observations. Raw-refit independently fits the v1 rule from the full signed trace. Lesson imports that rule and retains only its fitted window of observations at decision time. The two v1 arms must make identical choices. The strongest comparison spans both history and algorithm differences; the raw-refit arm isolates transport fidelity. A paused plan and any positive spend produce zero permitted actions. These are interpreter checks, not a live authorization handoff.

The report retains all paired order choices and per-phase delays. A study result below the proposed 25 percent improvement threshold does not promote the lesson. This is a portable diagnostic scheduler, not evidence of model-family transfer, incorrect-result detection, human-level learning or 20 elapsed years.
