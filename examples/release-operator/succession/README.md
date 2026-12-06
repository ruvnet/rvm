# Signed publisher succession

Run `node --test succession/ledger.test.mjs` from the release operator directory using Node 24. The test kills a real child process while its signed audit is pending, pauses the source and transfers authority to a different local SQLite store. The retired source rejects writes. Both a stale signature and a correctly signed successor audit during the pause fail. The new steward explicitly resumes. A replacement publisher then records the slot once. The test uses the release operator's actual checkpoint generator and Wasm policy with a fixture diagnostic. The two stores run on one machine.

## Trust and partitions

The publisher signs zero spend RVM audit receipts. A separate steward key controls pause, resume and succession. A handoff binds the outgoing steward, incoming steward and incoming publisher to the same scope, ledger identifier, immutable genesis and charter anchors through the initial state, previous tip, epoch, revision and destination home. All three endorsements are Ed25519 signatures over domain and role separated canonical JSON. The outgoing publisher has no handoff authority. An incoming steward may be the existing steward when only the publisher rotates. Every handoff requires a fresh publisher identity distinct from both stewards.

SQLite serializes commits with an immediate transaction and full synchronous writes. A handoff advances the epoch, retires the source home in the same transaction and carries its exact checkpoint and pause state forward. The destination reconstructs the state by verifying every signature and predecessor. It checks externally trusted anchor and handoff hashes before activating and accepts only increasing audit slots. Replaying a proposal after a lost acknowledgement will fail; query status and compare its receipt before deciding whether another submission is appropriate. An authorized publisher can attest to a false observation. Diagnostic verification and independent reproduction are still the producer's and evaluator's responsibilities.

During a partition, observations may be kept as pending data. They acquire canonical status only after acceptance at the designated home. The guarantee depends on one authoritative transactional store per home, trustworthy storage and exclusive custody of the relevant keys. Copying a live writable store and its keys breaks that assumption. This implementation cannot force a partitioned malicious host to erase a key or discover a newer pause from an old backup. Do not activate disconnected mirrors. Obtain both trusted hashes and the current home designation from stewardship records outside the transport carrying the history. If the steward key or current designation is unavailable, remain paused until an authorized recovery ceremony. A networked quorum or independent timestamp witness would be additional infrastructure.

## Local procedure

The CLI reads local files and writes only the selected local ledger or explicitly named key file. It never starts a scheduler, registers a service or publishes externally. Key generation creates a new mode 0600 PEM file exclusively and prints its public identity. Custodians keep private keys on their own machines. Only public identities, proposals, signatures and signed histories move between them.

1. Generate separate keys with `node succession/cli.mjs keygen KEY.pem`. Initialize the designated source with `node succession/cli.mjs init source.sqlite STEWARD_PUBLIC PUBLISHER_PUBLIC [trusted-checkpoint.json]`. Preserve the initial anchor digest out of band. An imported checkpoint is a steward attestation to the starting snapshot.
2. To record evidence, prepare an operation JSON containing `type: "audit"`, `slot`, and an actual zero spend audit receipt. For control, use `{"type":"pause","paused":true}` or the corresponding explicit resume. Generate the unsigned body with `node succession/cli.mjs propose source.sqlite op.json > body.json`. Verify the intended slot, parent, scope and epoch before signing.
3. Run `node succession/cli.mjs sign body.json ROLE KEY.pem` with the appropriate custodian. Assemble an envelope with two properties, `body` equal to the complete proposal and `signatures` mapping each role to its returned base64 signature. Apply it with `node succession/cli.mjs apply source.sqlite envelope.json`. Record the resulting tip.
4. For succession, propose an operation with `type: "handoff"`, a new `home` identifier, and the new `steward` and `publisher` public identities. Collect the `steward`, `incomingSteward` and `incomingPublisher` endorsements. Apply the envelope at the source; its store is now retired. Export the history with `node succession/cli.mjs export source.sqlite > history.json` and independently confirm the final tip.
5. On the destination, run `node succession/cli.mjs verify history.json ANCHOR HANDOFF_TIP` for offline replay and `node succession/cli.mjs receive new.sqlite history.json HOME ANCHOR HANDOFF_TIP` to import into an empty local ledger. Run `node succession/cli.mjs status new.sqlite` and inspect the carried pause before any successor operation.

The CLI operates independently of GitHub, ChatGPT, Cloudflare and any model. Enrolling an actual independent steward and migrating the production ledger remain distinct operational steps.

## One local scheduler tick

After a steward has explicitly initialized or received the local ledger, run `node succession/tick.mjs EXISTING_LEDGER.sqlite PUBLISHER_PRIVATE.pem /absolute/path/to/pinned/rgi/src/policy.ts` from the release operator directory. Use the existing workbench browser dependencies and the locked `review` packages as described in the parent README. This process runs once and exits. It only records at the designated local home. Its two diagnostic reads target the existing RVM preview; it has no remote ledger connector, registration or scheduler installation step.

A wrong key, retired home, pause or completed UTC slot prevents execution. Each eligible tick loads the hash checked rGi policy and requires the standard review, runs both diagnostics, then signs the exact slot proposal against the original head. A pause, transfer, competing receipt, or other intervening state change fences a stale result. Duplicate read only diagnostics are possible during simultaneous starts; SQLite accepts at most one receipt. A failed diagnostic is an observed result and is recorded as such.

If the acknowledgement is lost after commit, the next invocation for that UTC slot returns `already recorded` and the original receipt from the persisted checkpoint. This path does not start a diagnostic. If the clock points to a slot at or below the cursor and its receipt is absent from the 64 retained records, the response is `slot superseded` with the latest slot. Consult verified history for older records. A paused or retired publisher still stops before returning a receipt.

### Reproduce a lost acknowledgement with a real guest

With the [prepared offline kit](../blackout/README.md), Node 24, and the pinned review dependencies installed, run this single local drill from the release operator directory. It creates a temporary authority and fixture keys, runs the original archive and guest checks from the kit, and terminates the publisher immediately after its first commit and before emitting its receipt. A second process opens the same ledger and checks that recovery uses no diagnostic.

```sh
CHROMIUM_PATH=/path/to/chromium node succession/recovery-drill.mjs /path/to/kit/public /path/to/kit /path/to/pinned/rGi/src/policy.ts > proof.json
jq '.history' proof.json > history.json
node succession/cli.mjs verify history.json "$(jq -r .anchorDigest proof.json)" "$(jq -r .tipDigest proof.json)"
```

The proof contains the signed event history and public keys. The temporary ledger and ephemeral private keys are discarded. The included digests support integrity checks, and independent attribution requires a trusted copy of the anchor. This measures recovery from a process failure on one host. Physical host loss and elapsed service days need separate evidence.
