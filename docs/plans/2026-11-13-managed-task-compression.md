# Managed Task and Compression Implementation Plan

> **For Claude:** Use the executing-plans workflow to implement the reviewed phases below. Parent owns canonical validation, bounded independent reviews and the authorized local commit.

**Goal:** Implement F030's managed foreground delegation, nonforgeable child admission, inherited permissions and tracked native compression without another Session runner.

**Architecture:** Reuse native SessionExecution, SessionChild, SubagentJob, inbox controls and compaction. Add only the durable managed membership/reservation and private runtime capabilities missing from those owners. Keep ordinary nonmanaged behavior, the existing tool registry and F024's conservative coverage rules intact.

**Tech Stack:** Effect v4, native Bun SQLite/Drizzle migrations, native tools and fake-provider integration fixtures.

## Authority and boundaries

- Work only in `/home/savochek/ExternalProjects/opencode-v2.2.5`, initially at `a893e2c74a3901dbd72954bfadd8aa923d935fba`.
- Authority: `F030-managed-task-compression.md` in the verified November 4 kickoff collection: 12 contracts, A01-A40 and D01-D13, including both addenda.
- F027 and the F024 model-lease addendum are permanently retired. No provider restrictions, model leases or new model-accounting subsystem.
- Native names `shell` and `subagent` implement the reference's bash and Task roles; add `compress`, not aliases or a parallel dispatcher.
- Use private synthetic authority, disposable databases/workspaces and fake providers only. No real WorkQueue, historical signing, installed services, accounts or production profiles.
- Never access `/tmp/opencode/f024-work`. Context7 is exhausted. Preserve prior closed reviews, known non-greens and F024's unrepaired terminal-deletion/FK drain veto.
- Before tests, read `unit-tests`, `effect` and the applicable tool instructions. Core tests run only through `bun run script/test.ts` from `packages/core`, in a cleared private environment.

## Phase 1: managed tool and child authority

### Task 1: enforce the native managed tool subset

**Files:** `packages/core/src/tool.ts`, `session/context.ts`, `session/model-request.ts`, `plugin/internal.ts`, the shell/subagent/managed-workqueue producers, and a small Core-internal managed-tool provenance module if needed.

1. Write actual registry/resolver tests for managed `shell`, `subagent`, `compress` and policy-approved WorkQueue only. Include ordinary-mode controls, unsupported custom/generic MCP tools, CodeMode and a later custom override of a permitted name.
2. Run the tests before implementation; separate existing behavior characterizations from genuine missing-behavior failures.
3. Filter the existing registry/snapshot and final request resolution using the original permitted native executable identity, not tool-name prefixes alone. Preserve registration precedence outside managed mode. Do not add another executable entry type, registry or public plugin authorization option.
4. Keep model visibility and actual execution enforcement aligned, including captured snapshots, late hooks and the CodeMode check path. Preserve the native `SessionQueueFormat.tools`-owned `StructuredOutput` wrapper only for the captured JSON-schema intent; a custom registration with that reserved name must not become approved.
5. Rerun owning registry, plugin and request tests in the private runner.

### Task 2: reserve durable managed children before projection

**Files:** new `packages/core/src/session/managed-task.ts` and `managed-task.sql.ts`; native database schema/guard/migration modules; `session.ts`, `session/child.ts`, `session/execution.ts`, `session/execution/restart.ts` and existing ownership helpers where required.

1. Add native file-database tests for same-root/parent/placement membership, depth eight versus nine, stale original parent permits, retirement between reservation and Created projection, foreign/historical child IDs, concurrent reuse and two-connection conflicts.
2. Persist immutable root, parent, placement, agent/policy provenance and depth. Reserve before child Created; recheck the original execution identity and reservation at projection insertion. Evolve SQLite only through additive native migrations and update F026's stage-aware preflight.
3. Bind each Task claim to the original parent execution, current message/call/provider attempt and exact child prompt. Acquire it before any child permission/selection/prompt mutation. No late Session-ID permit lookup or arbitrary existing-child adoption.
4. Use separate one-use object-identity credentials for child prompt admission and its tracked execution. Guard public prompt/reconciliation, queue, shell, resume/wake and independent runner entrypoints for managed children; an ID, metadata or serialized request must not construct authority.
5. Carry private credentials explicitly across `SubagentJob.start`'s global-context handoff; dynamic caller context alone is insufficient because the native job restores its captured global context.
6. Reuse existing recovery only with matching durable membership, root, parent/call/current prompt, placement and valid current ownership. Explicitly gate the existing `SessionRestart.recoverSubagent` and pending-child sweep: they currently promote foreground links and schedule background recovery/notification. A pending managed link must not take that path after restart. Test persisted pending managed links alongside an ordinary-child recovery control; repair only through the authorized foreground parent, never ambiguous/foreign lineage.

### Task 3: foreground Task and joined ownership

**Files:** `tool/plugin/subagent.ts`, `session/subagent-job.ts`, `session/child.ts`, `session/execution.ts`, existing Job/coordinator seams and focused managed-Task tests.

1. Prove exact configured `mode: subagent`; reject missing agents, `mode: all`/primary, background input/promotion/notification and excessive nesting before creating or scheduling work.
2. Keep the model-authored prompt one literal text part. Do not route path or `@agent` strings through reference/attachment expansion.
3. Start the native child only with its captured capabilities. On completion or abort, join the exact prompt waiter, runner and owned cleanup before releasing the Task claim; a losing concurrent caller must never interrupt the winner.
4. Test cancellation during setup, held model/tool work, retirement with a managed shell descendant and already-closing Job finalizers. Preserve unknown cleanup and existing drain vetoes rather than manufacture `drained`.
5. Preserve historical child metadata. Verify reused tool-call IDs and late callbacks cannot replace the current parent attempt's child/prompt/result or create background notifications.

### Task 4: intersect managed ancestry permissions

**Files:** `session/managed-task.ts`, `permission.ts` or a narrow internal permission context, allowed native tool leaves and WorkQueue's existing authority checks.

1. Exercise actual parent-to-child-to-grandchild delegation with conflicting parent/ancestor/child agent and Session policies, including exact WorkQueue names and shell resources.
2. Persist applicable creation-time ancestry policy and revalidate current policy on exact resume. Any relevant deny wins; an ask must still reach normal approval and cannot be erased by another authority's allow.
3. Apply the ceiling at the ordinary leaf permission boundary with its real action/resources/source. Keep normal permission precedence unchanged outside managed authority. Operator WorkQueue allowlisting never substitutes for permission.
4. Assert actual approval events, blocked dispatch counts, current call identity and subsequent allowed work, not just merged rule arrays.

## Phase 2: tracked compression and native consistency

### Task 5: add enqueue-only `compress({})`

**Files:** new `packages/core/src/tool/plugin/compress.ts`; `plugin/internal.ts`; `session/inbox.ts`, `session/runner/llm.ts`, `runner/step.ts`, `session/compaction.ts` only where an owning regression demonstrates a gap.

1. Write real SessionExecution -> SessionStep -> tool tests for no-argument input, missing/stale authority, native root and managed child, and retirement before admission.
2. Validate the original tracked call and enqueue one durable native compaction control. Reject paths, replacement history and extra arguments. Do not recursively compact while the current tool step is running or launch another drain.
3. Let the current runner consume the marker after tool completion, with the same execution identity/fence and ordinary lifecycle checks.
4. Test actual provider requests, inbox/compaction events and original transcript retention, including compression followed by a real private managed shell.

### Task 6: preserve the native logical-step allowance and format

**Files:** existing runner/compaction/history/queue owners and recorded fake-provider tests.

1. Force compression, overflow (including file-only replay), incomplete/output-limit continuation and JSON-schema StructuredOutput through actual runner paths. After compression, test both valid structured completion and invalid output rejection, plus refusal of a custom `StructuredOutput` registration.
2. Prove that internal controls do not reset the selected agent's logical-step allowance and that only genuinely promoted external input resets it. Preserve the current structured-output intent and validation across summary reload.
3. Correct only demonstrated gaps in existing counters/history selection. Do not add a model lease, provider-turn abstraction, second execution loop or accounting table.

### Task 7: adopt and verify native summary/diff consistency

**Files:** `session/diff.ts`, `session/history.ts`, `session/compaction.ts` and `packages/core/test/session-diff.test.ts` or a focused native storage fixture.

1. Native User has no mutable V1 summary field: turn diffs derive from durable boundaries and snapshots. Preserve this read model instead of adding a write path and semaphore solely to copy V1 layout.
2. Add actual concurrent same/independent-message reads, repeated unchanged diff/no new event or row writes, preserved User fields, queued structured-format intent, and metadata changes during held calculation.
3. Interrupt a blocked read and prove later reads/SQLite use proceed. Close/reopen the file database and reconstruct the latest diff from retained snapshots with original fields intact.
4. Record the A33-A40 native adaptation explicitly: no stale summary overwrite or redundant summary event because no summary write occurs. Do not claim serialized V1 read/merge/write or a coherent cross-query snapshot unless separately implemented and proven.

### Task 8: complete integration evidence and handoff

**Files:** `docs/personal-migration/managed-task-compression.md`, a minimal current prepend in `PORT-STATUS.md`, owning tests and native generated artifacts only.

1. Map every 12C/40A/13D row to actual source, test, supported native adaptation or concrete evidence limit. Keep real-operator, crash/platform and breadth limits explicit.
2. Run focused owners, adjacent Session/Job/child/queue/permission/retirement/managed-command tests and randomized repetitions serially through the private runner. Retain genuine reds separately from fixture/type errors and all other nonzero results.
3. Run affected package Bun and official typechecks separately. Generate native Core migrations/schema; if public Protocol/HttpApi/error schemas change, regenerate Protocol -> Client -> CLI and check the catalog. Never edit generated output manually.
4. Seal exact paths/hashes, canonical containment, old migration/dependency preservation, commands/cleared environment/PIDs/exits and cleanup. Preserve the accepted F029 ledger suffix and this parent-owned plan.
5. Stop the exclusive writer for parent intake. Parent runs root `bun run check`, ROOT compression before each independent review (max three, stop after clean), complete actual cached inspection and the authorized local commit. Never push.
