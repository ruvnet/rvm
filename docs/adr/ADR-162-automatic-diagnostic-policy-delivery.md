# ADR 162. Automatic delivery of diagnostic ordering policies

Creator and release owner: rUv. This decision amends the activation rule in ADR 161 for its twenty fixed policies. The ordering of the archive integrity and Debian boot diagnostics is the entire delegation.

## Inputs and authority

The hourly researcher can propose offline code in review branches. Its delivery authority is narrower. Its sole release target is active.json in ruvnet/rvm on release/rvm-diagnostic-policy. A release PR contains exactly one regular file at that path. The six hour operator reads it as JSON and always uses its own pinned executable, fixed target, rGi review and Wasm budget policy. An independent field evaluator controls an Ed25519 signing key. rUv enrolls its public SPKI fingerprint and PEM in the pinned delivery/enrollment.json and updates the trusted consumer and verifier pins together. The research loop cannot enroll a key. An empty enrollment accepts the baseline only.

| Transition | Required evidence | Effect |
| --- | --- | --- |
| Simulation to eligible proposal | A frozen 1.25 million episode confirmation on the canonical research branch. Gain of at least 25 percent against the strongest baseline, favorable paired intervals and no losing regime. | Bind the exact checkpoint bytes and Git commit to a field trial. |
| Field trial to promotion | Independently signed, previously untouched, paired field observations after freeze. Fixed baseline comparator is the incumbent operator, on identical resources and diagnostic inputs. At least 100 distinct incidents, eight in each of the four regimes. | Recompute pooled gain and each regime. Require at least 25 percent pooled gain, no losing regime, both diagnostics, correct diagnoses, zero spend, no revoked action and no increase in interventions in any pair. |
| Promotion to merge | Current research and QA pause checks pass. Verify the field signer, release parent, confirmed checkpoint ancestry, exact PR head, one ordinary data file, clean mergeability and required GitHub protections. | Merge through GitHub at the verified PR head. Re-fetch active.json and verify its SHA256. A moved base or head requires fresh validation. |
| Merge to deployment | The next eligible six hour audit fetches the immutable release head and confirmation, verifies them and reviews the resulting plan. | A real receipt records the policy digest, candidate ID, order and canary status. Both diagnostics still execute. The following successful audit can use it as active. |
| Failure to rollback | A failed canary or active audit, invalid channel, expiration, or a missing signature. | Use the incumbent rule. Record a fixed diagnostic status. A failed release stays fenced in retained receipts. The hourly publisher can restore the exact baseline through a verified PR and notify rUv. |

## Manifest and operating procedure

The baseline is the exact file delivery/baseline.json. For a candidate, submit a data-only PR to the release branch. active.json has schema 1, mode field, data and a base64 Ed25519 signature. Sign the bytes returned by signedBytes(data) in delivery/order.mjs. Data binds candidate ID, previous manifest SHA256, immutable research confirmation commit and file SHA256, signer fingerprint, trial start, end and expiry (UTC epoch seconds), protocol independent-paired-holdout-v1, and rows. Give each incident a unique opaque digest. Include only its regime and the fixed measurements in the test fixture. The evaluator vouches that the incidents were held out, real, paired, independent of training, and measured against the production incumbent. Cryptography establishes who made that assertion. It cannot establish physical independence.

Before release, run node delivery/order.mjs MANIFEST CONFIRMATION from the pinned operator directory. Production enrollment is distinct from ephemeral test keys. The verifier bounds sizes, validates the signature and evaluates the signed raw pairs. The publisher verifies the research commit on the canonical branch and the exact previous active bytes. A simulation pass by itself never activates a policy. Candidate IDs, timing units, four regimes, both gates and evaluator roles are fixed for this protocol. An altered metric or executable requires separate review.

The publisher repeats base, pause, eligibility and head checks immediately before the expected-head GitHub merge. Refetch and compare after an ambiguous response before retrying. The sole intended publisher serializes policy decisions and existing GitHub review and branch rules apply. No fast-forward ref override or forced merge is part of the procedure. The QA publisher still checks its original checkpoint blob, pause and slot before committing a receipt. Pause and release are held on distinct refs and have no shared atomic transaction. Recheck before the audit and receipt publication, and never infer that a merge ran a diagnostic.

Rollout uses the existing scheduler. There is no Worker redeploy and no new host. The six hour cadence gives a nominal wait of up to six hours to the next eligible canary. The first failed audit records both actual outcomes. At the next eligible run the consumer uses the incumbent ordering even if no publisher is available. A manifest expires at most 30 days after its trial. The hourly publisher restores the baseline on a fenced release, and reports a missed audit or a missing receipt as pending verification. A steward can revoke a key by rotating both trusted pins. The operational acceptance record is the merge commit, verified manifest digest, first actual audit receipt carrying that digest, and a subsequent successful audit or evidence of rollback. Preserve all of these on rollback.

## Reproduction

From the operator directory run the following. The tests generate ephemeral fixture keys and perform no external writes.

```sh
node --test operator.test.mjs delivery/order.test.mjs
node delivery/order.mjs delivery/baseline.json
```
