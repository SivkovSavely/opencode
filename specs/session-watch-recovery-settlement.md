# Finished Recovery And Pending Ordinary Watch History

Status: source-only investigation against Native HEAD `5004b422e3`. No live
operation access or runtime change. Existing resource, effect, ownership, pause,
result and queue gates remain unchanged. No settlement endpoint is added.

## Reproduction

`packages/opencode/test/server/handoff-agent-restart.test.ts` now registers three
ordinary watches in the disposable fixture database, runs their source Sessions
through the real model/runtime, and lets the production watch worker admit their
notifications before the original enrolled worker is killed. These are not
watch-prefixed user prompts. The source execution/event/delivery history is
retained and checked along with the exact pending queue rows.

The `single` case performs one explicit same-action recovery with the original
agent/model and nine verified completed children. It records a typed
`no_remaining_effect` disposition for the old interrupted call, persists the
successful final assistant and completes the runtime. Its exact recovery queue
authority stays `owned` with reason `queue_not_empty_or_paused`; all three watch
entries and all ten root/descendant recovery holds remain. Repeating the exact
recovery request returns its existing applied receipt and does not dispatch a
model, replay the old tool, consume a notification, or clear a hold.

The other existing cases retain their pre-dispatch crash and incomplete-
investigation restart checks, now with actual ordinary watch deliveries too.

## Historical Authentication Blocker

The present schema links watch, source execution, event, delivery and destination
queue ID, but does not bind an ordinary watch admission to the immutable queue
submission or prove that the watch worker inserted that queue row.

`SessionWatch.engine.tick` in `packages/opencode/src/session/watch.ts` calls
`queue.enqueue` only when the delivery's queue ID is absent. If the ID already
exists in the destination, the pending delivery can become accepted without
comparing the existing submission/payload to the freshly constructed notification.
The queue row may have been submitted through an ordinary user queue path.

Two disposable tests in `packages/opencode/test/session/watch.test.ts` demonstrate
this using the actual watch store, source runtime journal, queue service and watch
worker. One queues a user instruction at the delivery ID; the other queues the
complete synthetic notification body through that same ordinary queue path. In
both cases the worker marks the delivery accepted while preserving the original
queue row byte-for-byte, all source/watch/event/execution joins match, and no model
dispatch occurs. Thus matching IDs, state, canonical submission, synthetic text,
or even a complete rendered-body comparison do not establish non-user origin.

An after-terminal operator recheck that consumes these historical inputs based
only on the available joins could consume user input. This violates the required
boundary. No retrospective backfill or prefix/text heuristic is sound evidence
that the watch worker originally admitted the row. This investigation does not
claim that the actual operational entries are user inputs; it establishes that
the existing persisted format cannot always distinguish them safely.

Ordinary queue PATCH deletion is not a workaround: it changes queue state and
revision outside recovery-owned settlement, and the recovery queue invalidation
triggers deliberately retire that authority. It does not produce a supported
after-terminal settlement receipt.

## Smallest Sound Future Contract

The following is a design prerequisite, **not an implemented or authorized live
operation**:

1. The ordinary watch worker must atomically insert a dedicated immutable
   watch-admission receipt with a newly inserted queue row, inside its existing
   immediate writer transaction. Bind the exact destination/project/directory,
   source/watch submission, source execution/event, delivery ID, queue ID,
   delivery mode, payload/submission digest and initial queue attributes. An
   already-existing queue ID may reconcile only through an exact prior admission
   receipt; it must never acquire new provenance merely because content matches.
2. A separate explicit operator request may recheck only a finished same-action
   recovery, not launch or resume it. Bind its stable request ID to the original
   recovery request, exact action/fence/recovery revision, owned queue revision,
   input-proof digest, successful ordinary result assistant and an exact manifest
   of pending watch-admission receipts. Require the current owner and no active
   worker, pending control, pause, cancellation, managed work, background Task
   notification, unresolved effect/resource or descendant. Re-run every existing
   finish gate in the same writer transaction. Claimed/uncertain, steering,
   scheduled-origin, user and unmatched entries refuse the entire batch.
3. If all checks pass, atomically retain an immutable settlement audit and convert
   only those authenticated pending ordinary notifications to record-only history.
   Preserve their original queue payload/submission/position and all watch/source/
   delivery records. Retire the exact recovery barrier before guarded queue
   mutations, advance its queue revision once, and finalize through the existing
   finish/receipt machinery. Any failure rolls the entire transaction back; do not
   rearm an invalidated stamp or bypass a changed revision/input proof. Identical
   request replay returns the same audit; conflicting reuse fails. No prompt,
   message admission, queue wake, model dispatch or execution lease is created.

This would support future positively authenticated entries. It does **not** make
already-historical entries without admission receipts safe to backfill or discard.
Resolving such entries requires separately authorized semantics that distinguish
them from user work; that policy cannot be invented from their text or IDs.

## Explicit Operator Archival Checkpoint

The owner has separately authorized investigating exact-input archival, including
ordinary user inputs, for the five preselected operational entries. This is not
watch authentication and does not authorize clearing a queue by classification.
No live IDs or live state have been read for this source-only investigation.

The proposed bounded capability is `terminalRecoverySettlement: exact-inputs/1`.
Its proposed route is `POST /session/:sessionID/recovery/:recoveryRequestID/settlement`.
Neither is advertised or implemented until the prerequisites below are resolved.

The request must bind a stable `requestID`, explicit operator attestation and
reason, exact original action identity, applied recovery receipt digest,
`recoveryFence`, `recoveryRevision`, current action revision/context digest,
retained evidence digest, and the successful root result message ID. Its exact
manifest binds each selected Session, expected queue revision/flags/input-proof
digest, and every selected pending entry's ID, delivery, position, immutable
submission digest, payload digest, origin, message ID, owner and creation time.
For a historical child it also binds the exact persisted Task invocation/link,
original user and successful result, runtime identity/fence, and observed proof.
The operational request must enumerate exactly five IDs, not a prefix or filter.
The manifest is operator authorization to archive those inputs even if they are
user instructions; it makes no assertion about their original creator.

The receipt must retain the canonical request identity and full original rows,
before/after queue revisions and evidence digests, exact old recovery authority,
operator attestation, final ordinary finish decision and audit identity. Exact
retry returns that immutable receipt without rechecking into a new mutation;
conflicting reuse fails. No prompt, control admission, model, execution lease,
queue wake, validation adoption, report cleanup or V2 budget change is permitted.

All changes must occur in one immediate writer transaction under durable
admission. Validate all bindings before changes; retire only the selected inputs;
then run fresh inspection and the normal whole-batch finish gates. Both historical
children must actually become verified completed terminal evidence. Remaining
ambiguity, extra pending input, control/pause, unresolved resources/effects,
changed result/owner/fence/action, unowned block or any other finish hold must
roll back every archival and audit write. A prior sealed evidence record must
not be rewritten or replaced to make this operation appear valid.

### Existing Authority Prerequisite

`SessionQueueV1.State` has only `pending`, `claimed`, `delivered`, `deleted` and
`uncertain`. Neither `delivered` (no message was delivered) nor `deleted` (the
requested operation is archival, explicitly not deletion) truthfully implements
the proposed operation. There is no existing cancelled/record-only queue state.
A truthful durable archival state and its consumers need a separate contract.

More fundamentally, `handoff_queue_entry_update` invalidates every owned stamp
for a mutated queue's Session, even for an otherwise exact pending-row update.
`handoff_queue_identity` forbids changing its queue revision;
`handoff_queue_no_rearm` forbids restoring invalidated authority. Normal
`SessionHandoffRecoveryQueue.finish` requires that exact owned stamp, blocked
queue, unchanged revision and input proof before clearing anything. Calling
finish before retiring inputs instead holds for the pending queue. Transactional
ordering alone cannot satisfy both requirements.

Consequently, a new narrowly scoped, durable authorization transition would be
needed to carry the old barrier through exact archival. Merely marking it
restored first, suppressing the invalidation trigger, editing its revision,
rearming it, substituting a caller-supplied Frame or relaxing finish would bypass
the existing authority rules. None is implemented here. The proposed endpoint is
not a ready operational request until this prerequisite has an approved design.

The existing claim-time `frame()` also cannot be called after completion: it
requires an active runtime. A future record-only settlement must validate the
retained stamp and original persisted owner/fence against the completed runtime,
not mint a new claim using the new Serve identity. `authentic(..., false)` checks
the persisted runtime owner, not the current Serve's process identity. A restart
alone therefore need not change that authority, whereas an actual runtime owner,
fence, desired-active or identity change invalidates it and cannot be adopted.

### Isolated Prerequisite Evidence

`packages/core/test/session-handoff-recovery-queue.test.ts` exercises two linked
historical foreground children, each with a successful original result and one
pending ordinary caller input, plus three root inputs. With the exact delivered
prior parent input, fresh inspection changes both children from
`ambiguous_lineage` to `verified` after counterfactual retirement. Without that
binding, both remain ambiguous. Normal finish refuses the former with
`unowned_block` and the latter with `unresolved_descendant`. Both transactions
roll back, preserving all queue rows, flags/revisions, authority and holds.

This diagnostic uses the existing `deleted` state only inside an always-rolled-
back fixture transaction to test the authority conflict; it is not an archival
implementation, API or suggested operational workaround. It does not assert
that the five live rows have the fixture's historical evidence.

Two further tests reopen the disposable database after runtime completion. They
show that claim-time Frame minting refuses completion, while an existing exact
Frame can pass normal finish with the retained persisted owner. Changing that
runtime owner invalidates the stamp and refuses finish. These are storage-reopen
tests, not an actual Serve restart qualification or a newly implemented durable
Frame reconstruction path.

### Checkpoint Verification

All commands used `baila-build.slice` and private
`TMPDIR=/tmp/opencode-explicit-settlement-RmfeI8`, from the relevant package
directory for tests/typechecking. The focused run of
`session-handoff-recovery.test.ts`, `session-agent-disposition.test.ts` and
`session-handoff-recovery-queue.test.ts` passed: 141 tests, 650 assertions.
Core typechecking, the two-file Prettier check and `git diff --check` passed.
Read-only review passed after adding an exact post-retirement child-ID assertion.

The full Core `bun run test` attempt did not pass or finish: it was terminated
at the 120-second command limit after reporting these failures. No production
build or install was attempted at this blocked checkpoint.

- `session-runner.test.ts`: `runs steering input accepted while the active provider turn fails`
  expected two requests but saw one. An isolated rerun reproduced this failure.
- `event-verify.test.ts`: `bounds keyless tables and rejects generated columns and nullable primary-key layouts`
  timed out at five seconds.
- `event-verify.test.ts`: `compares all known virtual definitions and shadow data after VACUUM INTO`
  timed out at five seconds.
- `event-verify.test.ts`: `compares exact stored shadow segments` timed out at five seconds.
- `event-verify.test.ts`: `compares exact stored shadow index` timed out at five seconds.
- `event-verify.test.ts`: `compares exact stored shadow document sizes` timed out at five seconds.
- `event-verify.test.ts`: `compares exact stored shadow configuration types` timed out at five seconds.
- `event-verify.test.ts`: `compares exact stored shadow content` timed out at five seconds.
- `event-verify.test.ts`: `rejects changed external-content rowid mappings for transcript_search_v2 after VACUUM INTO`
  timed out at five seconds.
- `event-verify.test.ts`: `does not misclassify triggers sharing virtual-table names`
  timed out at five seconds.
- `event-verify.test.ts`: `does not exclude ordinary prefix lookalikes or allow generated columns`
  timed out at five seconds.

These failures were not repaired or established as pre-existing by this
source-only prerequisite investigation. No Native HTTP route, capability,
production schema, runtime authority, V2 budget/report logic or live state was
changed. Concurrent UI edits and the prior watch tests remain untouched.
