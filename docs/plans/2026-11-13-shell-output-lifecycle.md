# Ordinary Shell Output and Lifecycle Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task.

**Goal:** Complete the applicable F033 ordinary-shell output, cancellation and capture contracts using native V2 process, Job and cursor owners.

**Architecture:** Keep `Shell.Service` file-backed capture and existing GUI/TUI cursor consumers, without per-chunk durable metadata. Add opt-in experimental first-output waiting to the existing cursor API so an initially empty read is awakened by captured bytes rather than the next polling interval; retain ordinary immediate reads for callers that do not opt in. Correct demonstrated lifecycle gaps at the owner that can terminate the process and settle capture. Managed Linux permits, containment and cleanup remain separate and unchanged.

**Tech Stack:** Bun, TypeScript, installed Effect 4.0.6, native Environment/ChildProcessSpawner, SQLite-backed Session/Job services, deterministic Effect and controlled subprocess tests.

---

## Authority and boundaries

- Implementation checkout: `/home/savochek/ExternalProjects/opencode-v2.2.5`, common Git directory `/home/savochek/ExternalProjects/opencode/.git`, starting HEAD `8525995fe8133a158e5f18180ca6cbbcffddb90d`.
- Authority: `/tmp/opencode/migration-kickoff.BTC4eB/OpenCode-V2-Migration-Kickoff-2026-11-04/specs/F033-shell-streaming-cleanup.md`, all 9 contracts, 26 acceptance and 8 diagnostic rows. Target released v2.2.5 plus accepted changes, not the authority's old upstream-dev comparison.
- Preserve B06's initial-progress cleanup and timeout/TERM evidence. Its clean historical review uses one round; at most two additional independent F033 rounds remain. No budget reset or new F032/F022 review.
- Only private disposable profiles, workspaces and controlled owned subprocesses. Never read/search/glob `/tmp/opencode/f024-work`; no live account/provider/service/profile, real WorkQueue, user window, protected historical workflow or production operation.
- Use freshly constructed private environment allowlists, `--no-env-file`, explicit empty/disabled Config sources and offline models where graphs need them. No Context7 calls, ambient auth/signing/relay/compiler environment, process census cleanup, blind signals or cache deletion.
- Read applicable tool instructions and unit-tests/effect/TDD skills before edits. Core tests run only through `bun run script/test.ts` from `packages/core`; use separate package Bun/official typechecks, never raw tsc. Parent owns canonical root check, independent reviews and local commit.

## Task 1: Characterize native progressive capture without duplicate publication

**Files:** `packages/core/test/tool-shell.test.ts`, `packages/core/src/shell.ts`, `packages/schema/src/shell.ts`, the native Protocol/Server shell output declarations and handler, `packages/session-ui/src/tools/shell-output.ts` and its test, and the existing TUI shell output consumers. Read their applicable test skills/instructions before edits.

1. Exercise the actual registered ordinary tool and `Shell.output` while controlled commands emit first output, many bursts and concurrent distinct outputs. Hold/release commands through explicit barriers, not short sleeps.
2. Assert exact final stdout/stderr content, bounded initial-progress writes, monotonic nonduplicating cursor results and no writes after terminal tool settlement. Slow or failed initial progress must not serialize another command's capture.
3. Exercise existing small-output, nonzero-exit, line/byte truncation and retained output-file routes. Verify actual saved bytes, not only an output-path string. Characterize multibyte/invalid-byte presentation explicitly without claiming universal byte-stream equivalence.
4. Preserve immediate/one-second polling after first output and bounded display caches, but close the cold-read gap: the first read can precede the first byte. Add an explicitly experimental opt-in waiting parameter under `experimental`, wake that read only after actual available capture or terminal settlement, and cancel it on consumer disposal. Test first output without advancing the polling clock, fast completion, silent termination, abort and remount. Do not add a second publisher or per-chunk durable events merely to reproduce V1's 250ms implementation.
5. Generate Protocol OpenAPI -> Client -> CLI natively for the parameter change. Preserve all existing operation IDs and ordinary non-waiting read semantics; no new endpoint or generic event stream is needed.

## Task 2: Make ordinary invocation ownership survive publication and Job handoff

**Files:** `packages/core/src/tool/plugin/shell.ts`, `packages/core/src/shell.ts`, `packages/core/test/tool-shell.test.ts`; relevant Job callers only if a demonstrated handoff failure requires it.

1. Write native regressions that interrupt the tool while its initial progress callback is blocked uninterruptibly, and verify process termination begins before that callback is released. Separately retain the timeout-while-publication-is-blocked regression. Preserve the original failure or interruption.
2. Cover synchronous throw/defect, TERM-ignoring escalation, cancellation after first output, create-to-Job handoff/start failure, background return and explicit backgrounding. Do not leave an unowned shell when a callback or Job admission fails.
3. Reproduce failures before production changes, then install the smallest interruption-safe owner/finalizer boundary using current Effect semantics. Keep process-kill initiation independent of blocked metadata, while retaining joined ownership where observable; do not claim a strict wall-clock return for uninterruptible user callbacks.
4. No registry-owned executor, second runner, generic exception swallowing, new public execution capability, or managed-launcher fallback. Preserve original captured Session, Location, permission, retirement and Job identity.
5. Cancellation must not use backing-file deletion as its result protocol. Retain captured partial bytes in the native shell history, publish an explicit killed/cancelled terminal indication and keep result/read/copy surfaces usable. Explicit shell deletion remains deletion. Test observable partial output and cancellation indication after termination and after parent interruption; do not convert interruption into successful execution.

## Task 3: Coordinate process outcome, pipe capture and deadline

**Files:** `packages/core/src/shell.ts`, `packages/core/test/tool-shell.test.ts` or a focused native shell-lifecycle owner; `packages/util/src/cross-spawn-spawner.ts` and its process tests only if the real shared spawner boundary requires a narrow correction.

1. Test normal parent exit with inherited stdout/stderr that emit late output AFTER the current one-second cutoff but BEFORE a finite command deadline, and inherited pipes remaining open PAST that deadline. Also abort after parent exit. Assert partial/final bytes and winning timeout/cancel classification separately, rather than accepting early successful truncation.
2. Test a reader that does not finish after termination. Kill initiation and a bounded post-termination reader wait must not depend on successful metadata or EOF; timeout must not become success merely because a TERM handler exits zero.
3. Inspect the native spawner's one-second post-exit capture bound and three-second kill escalation rather than assuming it matches V1. Retain native behavior when it meets the observable contract; any necessary capture-policy option must be a narrow real lifecycle option, not a test-only production seam or global unbounded wait.
4. Keep scope/finalizers and output fibers owned. Terminal visibility follows the final available file flush; truncation/early capture loss cannot be falsely described as complete. Process exit or pipe closure is not detached-descendant cleanup attestation.

## Task 4: Surface capture failures without false success

**Files:** `packages/core/src/shell.ts`, `packages/core/src/shell/result.ts` only if required, and native capture tests.

1. Demonstrate actual output-file open/write failures and stream error/defect cleanup through existing filesystem/process boundaries, without global module mocks or speculative injection layers. Exercise synchronous initial metadata throws separately. Investigate synchronous capture-write defects, but if no real bounded native fault boundary exists, record the unforced case rather than presenting an unrelated open failure or invalid typed fixture as proof.
2. Assert the original error reaches the tool, process cleanup starts, all known capture resources settle and no successful complete-output result is fabricated.
3. Preserve ordinary public shapes unless a demonstrated requirement needs explicit evolution. If public Schema/Protocol/HttpApi changes, use native Protocol OpenAPI -> Client -> CLI generation; never edit generated files by hand.

## Task 5: Validate and record the complete bounded matrix

**Files:** new `docs/personal-migration/shell-output-lifecycle.md`, current prepend only in `docs/personal-migration/PORT-STATUS.md`.

1. Record all 43 authority rows, native adaptations, genuine red/green evidence, exact matched owners and source-only/unforced/platform limits. Preserve the entire accepted F032-and-older ledger suffix verbatim.
2. Run focused Core owners via the private runner, including `test/tool-shell.test.ts`, `test/job.test.ts`, `test/shell.test.ts`, `test/shell-cleanup.test.ts`, `test/shell-retention.test.ts`, `test/process/process.test.ts`, `test/session-shell.test.ts` and relevant managed-shell adjacency. Repeat risky cases with a recorded seed without retries, arbitrary sleeps or timeout inflation.
3. Run the shared cursor helper owner from `packages/session-ui` with its package flags. Run affected package `bun typecheck` and separate `bun run typecheck:tsc`, focused lint/formatting, storage/API drift checks when applicable, and whitespace checks.
4. Retain every nonzero receipt, separate fixture mistakes from product reds, preserve known non-greens, and report only actual scoped cleanup. Store exact argv/cwd/constructed env/PIDs/exits and private logs under `/tmp/opencode/f033-work`, with current canonical source hashes and unchanged public/dependency/migration inventories.
5. Stop the writer for parent intake. Parent independently validates, compresses ROOT before each remaining review, inspects every actual cached hunk/new file, and commits locally with separate affected Behavior-Spec trailers. Never push or rewrite history.
