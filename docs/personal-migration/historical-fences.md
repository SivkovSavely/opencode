# Historical Fences: Documented Native Baseline

F029's documented native synthetic baseline is accepted after parent integration.
This is not operational enabling, universal parity, an archive attestation, a
cleanup certificate, production readiness or workspace reuse permission.
Independent reviews are **3/3 EXHAUSTED**; FINALPASS3 returned **NEEDS CHANGES**,
not a clean verdict. The final diagnostic-field correction below was tested and
parent-inspected but NOT independently re-reviewed. No fourth review is claimed.
Every actual cached path, including all new files, was inspected before the
authorized local commit. F027 and F024's model-lease addendum remain permanently
retired. No F030 work is included.

## Parent Integration Evidence

Fresh validation after the final diagnostic correction:

| Boundary                                       | Result                                          |
| ---------------------------------------------- | ----------------------------------------------- |
| Strict native Core, 17 owning files, seed 2997 | 624 pass, zero failures/skips, 4,207 assertions |
| Authenticated Server owners, seed 2998         | 8 pass, zero failures, 88 assertions            |
| Schema owners, seed 2999                       | 19 pass, zero failures, 68 assertions           |
| Client owners, seed 3000                       | 13 pass, zero failures, 218 assertions          |
| Complete Protocol unit suite, seed 3001        | 10 pass, zero failures, 17 assertions           |
| Separate official types, six affected packages | All exit zero                                   |
| Canonical root check                           | 35/35 uncached tasks, 27.719 seconds, exit zero |

The non-overlapping test selections total 674 tests and 4,598 assertions across
32 files; they are not a full-repository test pass. Main lint reported 2,211
warnings and zero errors, not an aggregate warning-free result. Native generation
and the 191-operation catalog are current. The complete 57-path cached source,
44-path generation audit, three manual Schema sources, 85 migrations and 44
dependency metadata files were sealed; 81 historical migrations remain HEAD-byte
identical. Exact commands, full unsuppressed logs, final source/cached inspection
and commit proofs are indexed by `/tmp/opencode/f029-work/PARENT-FINAL-INTEGRATION.md`.

## Implemented Boundary

Schema owns the signed format. Core owns canonical serialization, fixed Ed25519
verification, replica identity and immediate enrollment. Server eagerly captures
`OPENCODE_HISTORICAL_FENCE_PUBLIC_KEY` before Location/project bootstrap. The
captured key is never selected by request, project config, a project `.env` loader,
or tool input; absent, invalid and non-Ed25519 keys disable the authority. A trusted
native constructor/reference is the only synthetic injection seam. Native normally
authenticated identity, enrollment and prune routes live under
`/api/experimental/maintenance/`, with identifiers `experimental.maintenance.*`.
All three require the fixed authority; enrollment additionally verifies the
detached signature. Missing/invalid authority disables all three. Generated Promise
and Effect clients expose only `client.experimental.maintenance`, without stable
aliases. The native API CLI catalog includes all three HTTP operations.

The canonical JSON order is exactly:

```text
version, databaseID, projectID, directory, workspaceID, rootSessionID, members,
membershipCoverage, artifact, issuer, issuedAt, nonce
member: sessionID, parentSessionID, role
artifact: reference, sha256
```

Canonical UTF-8 contains no whitespace or trailing newline. A transported object's
property order is immaterial; a signature over reordered bytes fails. Evidence has
1-1000 strictly ascending unique nonempty historical identity strings, one root,
and connected acyclic lineage. Signatures are standard padded base64. The signer
fingerprint is SPKI DER SHA-256. No archive is fetched, parsed or independently
digest-checked by the server.

`historical_fence_identity` is a durable singleton initialized by additive native
migrations. New databases differ; a closed backup retains its ID. This is logical
replica identity, not host ownership. `historical_fence_evidence` stores immutable
canonical proof, signature, fingerprint, signer/nonce uniqueness, original time,
and a separate observed ownership snapshot without projection foreign keys.

Enrollment checks the captured database/project/canonical-directory/nullable-
workspace binding, both native parent graphs, runtime placement, command ownership
and retired identities. In the same immediate transaction it records evidence,
installs native permanent root membership, and revokes execution fences. It does
not reconstruct Session/message projections, invent unlisted missing descendants,
or perform historical process cleanup. Exact replay verifies the current fixed
key and returns the original evidence/time even after deletion or reopen. Neither
old signatures under a rotated key nor newly signed replacements of an existing
proof are accepted.

Historical evidence irreversibly invalidates positive retirement coverage. Later
ordinary retirement exposes `membershipCoverage: attested-partial`, an
`evidenceHash`, and `historicalCleanup: unknown`. Native local work may genuinely
remain `commandStatus: draining`; once idle it remains `unknown`, never `drained`.
The regression fails with `drained` when coverage invalidation is removed, and
passes with both durable invalidation and the shared coverage veto restored.

Ordinary retirement receipts reuse the existing historical member-array schema,
so a live native `ses_` root can report its signed absent `legacy-child` member.
The receipt root/path and ordinary admission schemas still require native Session IDs;
receipt members use the historical identity domain. Authenticated enrollment
originally succeeded while the retirement encoder returned HTTP 500; the owning
Schema and generated Effect-client decoders also rejected that same member.
The corrected real HTTP case returns 200 with exact mixed members and partial/
unknown provenance through exact retry and closed-service reopen, without creating
the legacy Session. Ordinary invalid-ID admission still returns 400. All-native
retirement controls remain unchanged. Native Protocol, Client and CLI generation
was repeated byte-identically; no DDL or dependency change was needed.

`RuntimeDrainingError.rootID` now reuses the existing historical attestation-root
schema for its diagnostic only. A signed absent `legacy-root` can permanently fence
an absent native `ses_blocked` descendant. Authenticated native Session creation
previously failed with HTTP 500 while constructing that diagnostic; it now returns
the typed 409 with `reason: retired` and the exact historical root. The owning test
checks unchanged Session, message, inbox, execution, event and sequence counts, with
no reconstructed projection. Schema roundtrips reject empty/whitespace roots, and
the generated Effect client decodes both native and historical-root errors.
`RootRetirementError.rootID`, `Result.rootSessionID`, all native request/path schemas
and Core admission logic are unchanged. Native invalid-ID create/retire requests
still return 400. This one handwritten production field and its native generation
were tested, not independently re-reviewed; the review budget remains exhausted.

PASS2 recorded one default-5-second timeout in the initial ten-repeat HTTP batch
(9 pass, 1 timeout; run 7 took 5608.99 ms). Two subsequent ten-repeat diagnostic batches, including the
original seed, passed without a timeout increase or fixture change. The timing
failure remains retained and unexplained, not erased or claimed repaired.

## Transactional Pruning

Pruning is an explicit maintenance operation on a known Session, not a replacement
for stable `Session.remove`. One immediate outer transaction validates the complete
observed projected/runtime graph and placement, records immutable `session_prune`
evidence with the true root, installs membership/fences, deletes durable jobs, and
uses the native Bus projectors to remove children before parents. Native event-log
and sequence removal are in that same transaction. SQL/projector failure rolls back
all these writes and emits no cleanup, routing mutation, wake or notification.

The native `Bus.record` seam reuses event validation, projectors and persistence,
returning deferred native dispatch effects. Its caller owns the outer transaction
and must dispatch only after commit. Ordinary Bus publication is not assumed to be
safe merely because a nested savepoint or an AfterCommit scope exists.

Ordinary publish and replay protect their commit, routing update and durable wake
together from pending interruption, without protecting arbitrary listeners from
cancellation. Native regressions hold the actual SQLite reservation, interrupt the
waiting publication, verify its committed event and drain the existing follower
without a second aggregate publication. Deferred `record` dispatch and batch
publication retain their existing boundaries.

A child prune never plants a complete `session_retirement` marker or pretends the
child is a root. Only its observed subtree is fenced; root and siblings remain
open. Admission lookup recognizes immutable partial scope provenance. A later full
retirement unions earlier same-root pruned members. Full-root pruning also includes
those proven IDs in its cleanup scope without inventing missing parent edges or
rewriting earlier snapshots. Exact retries return the original scope receipt.

After commit, protected cleanup cancels and joins captured managed handles, exact
coordinator/job generations and native queue/child ownership, outside SQL. All joins
are awaited even if one cleanup fails; only then may ordered native deletion
notifications run. Request interruption cannot skip this sequence. Stale captured
generations do not cancel successors. Ordinary listener failures retain native Bus
isolation and happen after cleanup; a cleanup failure returns no success receipt.
Captured cancellation treats a resolved native `cleanup: failed` result as failure,
not just a rejected promise. The native prune regression still joins a held sibling
job finalizer before propagating that failure, with committed permanent proof and
deletion, no deletion notification and no success receipt. Shared-handle structural
fixtures exercise actual SQL, ownership and runtime services; a closed-file reopen
retains unknown command evidence. They do not prove OS namespace or remote gateway
teardown. Confirmed-result and rejected-promise controls remain covered.

The C10 intake correction retains native Job generations until their owner fibers
finish, independently of terminal status or bounded result/history retention. Capture
also joins jobs already cancelling before prune, including removed results and an old
generation replaced by an unrelated same-ID successor. Running blocking ownership is
preserved across cancellation; completed owner generations leave the lifetime registry.
Direct native regressions failed before this correction. Actual standalone-job prune
tests also cover an idle Session coordinator and post-commit notification ordering.
Before PASS1, bounded verification passed 260 owning tests with 1,095 assertions and 60
targeted lifetime repetitions with 490 assertions, using explicit randomized seeds.

A separate coordinator check/interrupt scheduler-window candidate was not reproduced.
A bounded installed-scheduler sweep passed 48 controlled cases; two earlier very-low-
budget probes timed out without proving a product failure. Coordinator production code
is unchanged. The exact check-to-interrupt interleaving remains unconfirmed, not disproved.

Signed membership remains separate from observed descendants/command/runtime
ownership. Prune evidence is `observed-partial`, never an operator signature, and
may separately reference exact prior attested members. Both maintenance responses
remain `admissionFence: permanent`, `historicalCleanup: unknown` and
`commandStatus: unknown`, including after retry/reopen. Positive coverage cannot be
reintroduced through later ordinary retirement. No unknown descendant is invented.

The known F024 projection-deletion race after terminal classification and before
Bus commit remains unfixed: the terminal idle-message FK can fail and a failed
settlement conservatively vetoes drain. No SQL error swallowing, cleanup forgery,
hard-timeout promotion, durable notification outbox or exactly-once claim is added.
Broader NOT GREEN, E2E13 and null-benchmark limits remain unchanged.

## Authority Crosswalk

Primary dispositions partition every pinned 12C/28A/10D row: `EXEC` is executed
native synthetic evidence, `SRC` a source-only guarantee/limit, and `OP` unavailable
operational authority/evidence. A row can have additional evidence without implying
its operational gate was exercised. None proves an OS crash boundary or external
process cleanup. The authoritative specification remains the pinned F029 kickoff
document; this table does not relax it.

Core owners: `historical-fence-codec.test.ts` (codec), `historical-fence.test.ts`
(enrollment/identity), `session-prune.test.ts` (prune), `bus.test.ts` (Bus),
`session-execution.test.ts` (execution), `job.test.ts` and
`session-run-coordinator.test.ts` (generation joins), `managed-command.test.ts`
(captured native cleanup results and reopened durable evidence), `database-migration.test.ts`
and `database-compatibility.test.ts` (database). Server owners:
`maintenance.test.ts` (actual authenticated handlers with generated clients) and
`historical-fence-authority.test.ts` (startup capture). Client
`maintenance.test.ts` checks both experimental transport namespaces, and
`session-retirement.test.ts` exercises the generated Effect mixed-member decoder.
Schema `session-retirement.test.ts` checks receipt round trips and native-ID guards. Protocol
`experimental-identifiers.test.ts` and native CLI `api:check` cover catalog parity.

| Row  | Disposition | Evidence / Limit                                                                                                            |
| ---- | ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| C-01 | EXEC        | Enrollment owner observes ordinary unknown-root not-found; no projections manufactured.                                     |
| C-02 | EXEC        | Codec/capture and authenticated handler tests: fixed Ed25519, all operations gated, 401 without normal auth.                |
| C-03 | EXEC        | Native GET canonical identity, signed binding refusals, independent connections and closed-copy identity.                   |
| C-04 | EXEC        | Codec negatives, object-order distinction, canonical signature, inclusive 1000-member bound and lineage.                    |
| C-05 | EXEC        | Exact attested members separate from observations; nonexistent synthetic archive is never fetched.                          |
| C-06 | EXEC        | Immediate enrollment, forced rollback, full ownership conflicts, membership and native permit revocation.                   |
| C-07 | EXEC        | Generated-client HTTP receipts preserve exact signed versus observed evidence and permanent/unknown fields.                 |
| C-08 | EXEC        | Exact replay/reopen/copy; nonce/root conflicts; rotated key rejects old signatures and newly signed replacements.           |
| C-09 | EXEC        | Root/child native projectors and event logs in one transaction; dual-graph conflict and rollback tests.                     |
| C-10 | EXEC        | Exact native owners join before dispatch; failed cleanup results and rejected promises fail only after sibling joins.       |
| C-11 | EXEC        | Immutable scope/replay, no unknown ID invention, separate observed-partial evidence and no reconstruction.                  |
| C-12 | OP          | Explicit default-deny audited procedure documented; no real signing authority or maintenance operation enabled.             |
| A-01 | EXEC        | Ordinary unknown retirement refuses before signed enrollment.                                                               |
| A-02 | EXEC        | All three authenticated maintenance operations disable for absent and invalid fixed authority.                              |
| A-03 | EXEC        | Each maintenance handler returns 401 without native HTTP authorization despite valid synthetic proof.                       |
| A-04 | EXEC        | Signed root gains permanent fences; historical-root diagnostics return typed native admission 409 without SQL side effects. |
| A-05 | EXEC        | Noncanonical signed bytes rejected; reordered transported object with canonical signature accepted.                         |
| A-06 | EXEC        | Wrong signed DB binding and independently checked actual logical DB identity rejected.                                      |
| A-07 | EXEC        | Wrong project/directory/workspace rejected through HTTP and native graph/placement checks.                                  |
| A-08 | EXEC        | Future, fractional and negative issue times rejected by the owning codec.                                                   |
| A-09 | EXEC        | Same signer/nonce on different root rejected atomically with no partial membership writes.                                  |
| A-10 | EXEC        | Duplicate, unsorted, empty and oversized member lists rejected.                                                             |
| A-11 | EXEC        | Outside parents, cycles, root parents and second roots rejected.                                                            |
| A-12 | EXEC        | Root-only proof accepted with no guessed descendants in Core and authenticated HTTP.                                        |
| A-13 | EXEC        | Exact original receipt/time after native close/reopen, closed-copy and closed server-service reopen.                        |
| A-14 | EXEC        | Signed/current projected/runtime/retired ownership conflicts roll back all evidence/fences.                                 |
| A-15 | EXEC        | Generated client deliberately loses real handler response after commit; exact retry retrieves same proof.                   |
| A-16 | EXEC        | Deleted/missing projections remain absent after enrollment, prune, retry and service reopen.                                |
| A-17 | EXEC        | Coverage red/green and authenticated mixed native/historical receipt red/green; partial/unknown persists on retry/reopen.   |
| A-18 | EXEC        | Root prune snapshots observed descendants plus durable command ownership, then removes native children before parents.      |
| A-19 | EXEC        | Child subtree alone fenced; root/siblings open; later full retirement/prune unions prior proven IDs.                        |
| A-20 | EXEC        | Projected/runtime disagreement, cycles and foreign command/placement ownership rejected before pruning.                     |
| A-21 | EXEC        | Signed projected root with runtime parent refused; prune resolves actual native true root.                                  |
| A-22 | EXEC        | Independent file connection's old permit revoked and controlled late admission denied while post-commit join is held.       |
| A-23 | EXEC        | Interrupt actual active-job prune and abort authenticated request after commit; protected join/retry still complete.        |
| A-24 | EXEC        | Native listener defect occurs only after job join; Bus isolates/logs it. Crash durability remains source-only, D-04.        |
| A-25 | EXEC        | Native Bus rollback leaves listeners, typed/live streams, wake/read count and routing cache untouched.                      |
| A-26 | EXEC        | Earlier immutable child scope unchanged after full-root union and replay; no fabricated relationship is persisted.          |
| A-27 | OP          | Synthetic HTTP 200 is demonstrated, but external process/command cleanup and workspace reuse remain unauthorized.           |
| A-28 | OP          | Parent authorized this synthetic port; an operational signing model and enabling approval remain unavailable.               |
| D-01 | OP          | Owner key custody, archive review, replay control and rotation authorization have not been exercised.                       |
| D-02 | OP          | Operator must refuse unavailable/unreviewed archives; the server cannot verify archive contents.                            |
| D-03 | EXEC        | Closed backup retains logical identity; copied replicas do not become isolated signing authorities.                         |
| D-04 | SRC         | No durable outbox or exactly-once guarantee. Process loss can lose notifications; no OS-crash test claimed.                 |
| D-05 | EXEC        | Native admission guards and partial/complete membership survive deletion and actual service reopen.                         |
| D-06 | EXEC        | Same-DB finalizers join despite failed results or rejected cleanup. Job status/history do not prove owner lifetime.         |
| D-07 | EXEC        | Root-only proof and unknown prune refusal never invent missing historical descendants.                                      |
| D-08 | EXEC        | Historical and observed evidence veto positive coverage through repeated ordinary retirement/reopen; no timer promotion.    |
| D-09 | EXEC        | Observed prune receipt is explicitly unsigned observed-partial; exact prior attested members/hash remain separate.          |
| D-10 | EXEC        | Signed and observed project/directory/workspace/command/execution ownership mismatches reject atomically.                   |

## Unactivated Operator Procedure

An owner must separately define offline Ed25519 private-key custody, approval and
rotation. Before signing, independently review the archive and its SHA-256,
establish isolated replica ownership, obtain authenticated native identity, verify
canonical directory/workspace/project binding, and account for every known native
identity. The server verifies the signature, not this review. Partial membership
does not authorize workspace reuse. Preserve original proof, signature, nonce,
signer fingerprint and immutable receipt; do not re-sign an enrolled root to rotate
authority. A new fixed-key handler must not accept old-key signatures. No real
archive, signing key, account, installed service or live database was used here.

Detailed command/environment/exit evidence, generation/dependency/migration
comparisons and exact canonical path/SHA manifests are retained in
`/tmp/opencode/f029-work/PHASE2-REPORT.md` and its linked private ledger. Phase 1
artifacts and the completed parent intake are preserved under
`/tmp/opencode/f029-work/phase1-sealed/`. The original Phase 2 evidence is separately
preserved under `/tmp/opencode/f029-work/phase2-intake-sealed/`; the bounded C10
correction and unconfirmed coordinator investigation are recorded in
`/tmp/opencode/f029-work/INTAKE-FIX-REPORT.md` with new, complete manifests. PASS1
corrections and their red/green evidence are recorded in
`/tmp/opencode/f029-work/PASS1-REPORT.md`; pre-correction reports, parent proof,
command ledger/logs and all 54 source paths were archived under
`/tmp/opencode/f029-work/pass1-review-sealed/` before editing. No root
canonical check, independent review, staging or commit was performed by this writer.
The PASS2 correction, three original behavioral reds, generation repeats and retained
timing/type-fixture failures are recorded in `/tmp/opencode/f029-work/PASS2-REPORT.md`.
Its pre-correction parent proof, reports, logs and all 55 source paths are preserved
under `/tmp/opencode/f029-work/pass2-review-sealed/`.
The final diagnostic correction, three original behavioral reds, native generation
repeats and final local checks are recorded in `/tmp/opencode/f029-work/PASS3-REPORT.md`.
Its pre-correction parent proof, reports, logs and all 57 source paths are preserved
under `/tmp/opencode/f029-work/pass3-review-sealed/`. Reviews are 3/3 exhausted with
NEEDS CHANGES as the last independent verdict. Parent post-correction validation
and actual cached inspection support only the documented native synthetic baseline;
the final correction remains tested, not independently re-reviewed.
