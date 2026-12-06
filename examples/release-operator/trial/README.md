# Public service sustainability trial

Trial `rvm-public-service-90d-v1` is registered against the verified December 6, 2026 baseline `5607154bee2f92d29558dea4f97ffdf99bff40ca`. Observation starts at the next six hour slot, 2026-12-06 06:00 UTC. The 90 full days end on 2027-03-06 06:00 UTC. The pretrial genesis audit does not count toward coverage.

From the repository root run:

```sh
node examples/release-operator/trial/report.mjs /path/to/receipt-repo FULL_TRUSTED_HEAD
node --test examples/release-operator/trial/report.test.mjs
```

Read the full head ID from the authorized canonical publisher. The local checkout must contain its first-parent history back to the enrollment commit, including the checkpoint in each revision. The CLI never fetches, writes, deploys, changes a clock, or publishes. It prints JSON. Running it repeatedly is idempotent with respect to the ledger. The OS UTC clock determines elapsed days. An offline report is an assessment as of its supplied head; it cannot establish that a newer pause or receipt does not exist. A successor ledger must preserve this verifiable history or provide a separately reviewed signed continuity bridge. Never reset the enrollment time after a gap.

One published diagnostic outcome per day measures availability of the reporting service. Successes and failures of the release being tested are counted separately. Each new receipt must match its unique six-hour slot and be published within that same six-hour duration after observation (one minute of publication clock skew allowed). The verifier checks immutable retained history and the pinned release digest on successful checks. Production history is accepted only from the independently verified canonical tip. Git commit IDs prove contents, not firsthand observation or publisher identity. A fabricated or compromised canonical source defeats that trust assumption.

## Additional evidence for completion

Provider bills, a successor handoff, and voluntary interruptions require independent attestations. A zero-money audit receipt records no fund transfer; the full service cost remains unknown until reconciled. Costs should include compute, hosting, and any other resources attributable to this service. Support can include contributed compute with a defensible valuation in USD. Publish redacted evidence when appropriate. A steward should independently approve and preserve the evidence trust fingerprint **before** relying on its signers. There are no pre-enrolled provider, sponsor, or examiner keys.

```sh
node examples/release-operator/trial/report.mjs REPO TRUSTED_HEAD EVIDENCE_DIR APPROVED_TRUST_SHA256
```

Schema:

* `trust.json` contains `trial` and `issuers`. Each issuer has a unique `id`, `organization`, `publicKeyPem` (Ed25519), and `roles` array. Pin the SHA256 of the exact file bytes through a separate steward channel. Verify each organization's identity and authority during enrollment.
* `attestations.json` is an array of `{statement, signatures}`. The statement is an exact UTF-8 JSON string. Each of two distinct organizations signs the UTF-8 bytes of `rvm.trial.v1\n` followed by the statement; the signatures are `{issuer, signature}` with base64 signature bytes. One signer has the specified source role, the other the examiner role. Put the original source document under `sources/<sourceSha256>`. The signatures attest to its production origin and interpretation; the program verifies the exact bytes but does not independently contact the provider.
* Every statement includes `trial`, `environment: "production"`, `kind`, `sourceSha256`, `start`, `end` and `issuedAt` (UTC ISO timestamps including milliseconds). The signature must follow the documented observation. A document or claim kind can appear once.
* Event statements also specify `outcome: "recovered"`, `beforeCommit` and `afterCommit`. These commits must contain actual trial audits bracketing the event, with the later audit passing.
* `providerOutage` needs a provider and an examiner, plus distinct `failedProvider` and `recoveryProvider`. `stewardHandoff` needs a steward and examiner, distinct `formerSteward` and `successor`, and `formerWriterFenced: true`. `fundingInterruption` needs a sponsor and examiner and requires both `voluntary: true` and `spendStopped: true`.
* `serviceCost` needs billing and examiner roles. `serviceSupport` needs sponsor and examiner roles. Each uses the entire trial window, `currency: "USD"`, integer nonnegative `cents`, `reconciled: true`, and `coverage` of `all-service-costs` or `all-service-support` respectively. Coverage of costs is a financial gate, separate from cash flow or profitability.

The report returns complete only after 90 real days have elapsed, every day has a canonical report, all three events have independent evidence, and reconciled support covers costs. Missing inputs remain unknown. The five types require distinct documents. No deliberate disruption, acquisition, enrolment or payment is authorized by this scorer. Synthetic fixture tests exercise the gate's positive and negative paths using temporary keys and records, with no effect on a live trial.
