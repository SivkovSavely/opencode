# Native Same-Action Agent Reconciliation

Status: opt-in Native implementation. Detached jobs are not included. The existing
`legacy-queue-prompt-handoff-recovery/4` contract and typed legacy approvals remain
unchanged.

## Two Separate Decisions

Admission permits a trusted agent to investigate an unknown effect on the same
enrolled action. It does not establish process death, tool success, validation
acceptance, a new operation, or additional user authorization. The agent follows
its existing role and tool discipline; this is not a universal OS sandbox.

Settlement requires an explicit `recovery_disposition` assertion for each exact
admitted effect. Arbitrary assistant text or tool output is never parsed as
settlement authority. The trusted agent owns the semantic judgment. Referenced
completed inspection calls provide durable provenance, not machine-verifiable
proof of an OS fact.

## Admission

The runtime must explicitly enable `OPENCODE_AGENT_RECONCILIATION=1`; otherwise it
does not advertise the sibling capability `agentReconciliationRecovery` with
version `same-action/1`. Each recovery request must independently include
`agentReconciliation: "same-action/1"`. Neither owner loss nor capability discovery
activates recovery automatically. The existing recovery endpoint and receipt are
reused, with no new execution engine or database migration.

Existing exact directory, action identity, expected recovery revision, descendant
digest, ownership and selection gates apply. Initial support is root-only unknown
Bash/shell process resources belonging to the enrolled action, with a positively
dead runtime owner and only verified, completed terminal children. Selection must
stay unchanged. Pending controls, cooperative pause, paused queues, known-live
resources, ambiguous lineage, child recovery, and mixed legacy approvals refuse
this path. Other ambiguities stay on the existing strict recovery path. Neither
shell syntax nor historical systemd journal availability is an admission predicate.

In the claim transaction, Native fences ownership and durably changes every
admitted pending/running/interrupted-error tool part to an interrupted error with
an explicit no-result/no-replay notice before scheduling model work. Incomplete
input fragments remain non-executable metadata. Partial output remains diagnostic,
not a successful result. `interrupted`, `crashInterrupted`, `handoffRecovery`, and
`agentReconciliationRequestID` identify this guarded handling without asserting
success. Completed evidence, original user input, model and validation requirements
are retained.

## Disposition

The tool accepts `recoveryRequestID`, stable `requestID`, exact `partID`,
`disposition` (`no_remaining_effect` or `unresolved`), `evidenceCallIDs`, and `reason`.
Native resolves call IDs to the latest prior completed ordinary tool parts in the
same recovery epoch. Interrupted calls and disposition calls cannot be evidence.
The receipt stores those part IDs, the invoking assistant ID, current fence and
timestamp. An identical request ID replays its disposition; conflicting reuse
fails. The active non-wire continuation frame, runtime owner/fence, action,
resource identity, control/pause state and completed descendants are rechecked
inside the writer transaction. A stale owner cannot submit a new disposition.

`no_remaining_effect` resolves only that effect for settlement under the exact
receipt and fence. The historical tool remains an error and its physical liveness
remains unknown, with effects reported as uncertain. A newly known-live resource
cannot be resolved by this mechanism. `unresolved` or a missing disposition keeps
the action recovery-needed rather than manufacturing a successful terminal result.

## Crash And Queue Behavior

Exact recovery retries return the durable receipt; they never dispatch twice or
replay the interrupted call. After owner death, a new explicit request using fresh
identity/revision/digest guards can continue an incomplete investigation, including
one whose last assistant stopped without a disposition. There is no automatic
same-runtime retry or automatic post-crash continuation.

Existing blocked queues and invalidated barrier authorities are not adopted or
rearmed. A fresh explicit recovery can continue investigating after a crash or
missing disposition, but this does not grant authority to clear the old queue
block. Quiet restoration after such a retry remains held by the existing queue
policy, even if the investigation subsequently records a positive disposition.

Existing quiet-settlement gates still apply to notifications, cancellation, pause,
descendants, pending inputs and successful continuation results. In particular,
the BAILA-167-shaped three pending ordinary watches remain in their original
positions and prevent final queue restoration even after a positive investigation.
This implementation does not clear queues or change that acceptance policy.

## Qualification

`handoff-agent-restart.test.ts` uses disposable listeners, database and filesystem,
nine actual completed Task children, two differently spelled benign synthetic
waits and no journal proof. It checks capability opt-in, stable retry/conflict,
original-model history, retained benchmark-style evidence without required
validation adoption, typed settlement, no original-call replay and pending-watch
preservation. Additional restarts cover an incomplete investigation and the
claimed-notice-before-provider-dispatch crash window. Core tests exercise pending,
running and already-error tools plus owner, resource, pause, control and fence
refusals. No operational Baila session or database is used.
