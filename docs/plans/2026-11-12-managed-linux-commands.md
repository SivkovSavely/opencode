# Managed Linux Commands Implementation Plan

**Goal:** Implement F025's opt-in, execution-fenced shell launcher and durable cleanup evidence without changing ordinary shell execution.

**Architecture:** Keep the Linux gate/helper protocol separate from native command ownership. A captured Session execution capability admits a durable command, authorizes its synchronous gate publication in an immediate transaction, and retains the launcher until cleanup settles. Retirement and Stop revoke future authorization; successful publication never implies transactional filesystem effects.

**Tech stack:** Effect 4, Bun FFI and process APIs, native SQLite/Drizzle migrations, Bubblewrap, glibc pidfds, and a fixed C helper.

## Authority and boundaries

- Implement all F025 C01-C09, L01-L09, A01-A58 and D01-D15 from the November 4 migration archive.
- F027 and F024's model-lease addendum are permanently retired. F025 A47-A49 are different, still-required cleanup and coverage scenarios.
- Work only in the active checkout. Research V1 through immutable Git objects, never its checkout.
- Reuse the `e89cc42867c3eef2509233952dc19a6f2de92aed` helper-build containment protocol after reading its complete implementation. Its later read-only/Git snapshot additions belong to F031, not this batch.
- Use only disposable, explicitly delegated staging directories and private environment allowlists. No installed services, live profiles, real providers, WorkQueue authority, signing, or protected historical workflows.
- Parent prerequisite probes establish usable mandatory Bubblewrap flags and Bun/libc `mkfifo`, pidfd open, signal-zero and poll. They do not establish helper or cleanup correctness.
- One exclusive writer at a time. Complete both phases before independent feature review. Parent owns canonical checks, at most three independent reviews, actual staged inspection and the authorized local commit.

## Phase 1: Linux launcher and owned native fixtures

### 1. Define the handle and validate without launching

Files: `packages/core/src/managed-linux.ts`, `packages/core/src/managed-linux/pidfd.ts`, `packages/core/src/managed-linux/wait.ts`, and `packages/core/test/managed-linux.test.ts`.

1. Read applicable instructions, `effect`, `unit-tests`, and native process/FFI patterns before editing.
2. Write failing tests for preparation without processes or FIFO allocation; invalid finite deadlines, output budgets, workspace identities, special files and hardlinks.
3. Implement `prepare`, idempotent `startPaused`, synchronous single-publication `authorize`, separate acknowledgement, completion, cancellation and async disposal.
4. Validate a canonical, exclusively delegated staging root and cwd underneath it. Do not infer delegation from project configuration or an arbitrary selected directory.
5. Keep all unsupported prerequisites fail-closed, with no host-shell, numeric-PID, reduced-namespace or external-mkfifo fallback.

### 2. Build the fixed helper inside a separately gated namespace

Files: the launcher modules above and test-only compiler/supervisor fixtures under `packages/core/test/fixture/`.

1. Add failing native tests for cancellation during setup, supervisor death before setup authorization, stopped compiler workers and hostile inherited compiler variables.
2. Launch only fixed `/usr/bin/cc` arguments and trusted helper source inside a restricted setup namespace with a cleared environment and no project/workspace bind.
3. Pin and verify monitor and namespace-init identity, parent relationship and distinct PID namespace before publishing the independent compiler gate token.
4. Validate compiled output as owned, regular, executable, single-link ELF. Reject missing or substituted output.
5. On any setup failure, revoke, terminate through pidfds, join namespace/monitor/pipes, and remove only verified private artifacts. Retain uncertainty rather than invent cleanup success.

### 3. Execute through a separate user gate and verify cleanup

1. Add failing native tests for token publication versus peer acknowledgement, false/throwing authorization, stale callbacks, exec error versus explicit exit 127, signal versus exit 143, and missing reporter output.
2. Require user, PID, network, IPC, UTS and cgroup namespaces, dropped capabilities and disabled nested user namespaces.
3. Mount only trusted read-only runtime/toolchain data, private proc/dev/home/tmp/Cargo directories, and the one writable staging workspace at `/work`.
4. Drain stdout and stderr continuously into one combined bounded byte budget. Record truncation without claiming lossless UTF-8 at the cutoff.
5. Enforce a positive finite monotonic deadline at gate publication and lifecycle boundaries, including after an event-loop stall.
6. Test detached/double-fork descendants and the main-command-exited case. Confirm cleanup only after independent namespace-init termination and both output EOF observations.
7. Test host network/home/tmp/descriptor/control-channel refusal only in owned throwaway fixtures. Document the static trusted-runtime and exclusive-host-mutation assumptions.

Phase 1 is a source contribution, not complete F025 acceptance. Leave source unstaged for Phase 2.

## Phase 2: Durable ownership and native integration

### 4. Add native command permits and ancestry generations

Files: `packages/core/src/managed-command.ts`, `packages/core/src/managed-command.sql.ts`, native database schema/guard/migration owners, `packages/core/src/database/compatibility.ts`, and `packages/core/test/managed-command.test.ts`.

1. Add real two-connection SQLite tests before implementation for admission and authorization against retirement in both transaction orders.
2. Keep command rows independent of projection deletion. Store original execution identity, root identity, monotonic ancestry generation, pending/running/confirmed/unknown state and bounded cleanup evidence.
3. Resolve a single valid root across projected parentage and native child links. Reject ambiguity, cycles, missing ownership, retired roots and stale execution fences.
4. Maintain durable per-Session/subtree ancestry generations on both graph mutations, including out-and-back changes and deletion/reconstruction. Unrelated roots must not invalidate one another.
5. Revalidate relevant current child links and parent execution revocation inside admission and authorization transactions. A cancelled parent must deny before descendant cancellation reaches the child; legitimate completed-parent/background-child semantics must not be replaced by an all-ancestors-active rule.
6. Generate additive native schema/migration artifacts and evolve the F026 version-sensitive preflight fixtures. Never paste V1 SQL or edit generated artifacts by hand.

### 5. Publish under the original execution fence

Files: native `session/execution.ts`, runner/step and tool execution owners as required by actual call paths, plus managed-command tests.

1. Capture the original `SessionExecutionStore.Permit` capability at the existing runner handoff. Do not acquire a replacement by Session ID when a delayed tool begins.
2. Keep this ownership capability Core-internal, not model input, serialized metadata or a public schema field. Shell is currently `codemode: false`; extend only genuinely reachable invocation paths.
3. Admit pending ownership in an immediate transaction before any user-code gate can publish.
4. In a short immediate authorization transaction, recheck original owner/fence, current ancestry generation, parent/current-link revocation and retirement; mark running and invoke only the synchronous bounded token publisher.
5. On every unsuccessful authorization transaction exit, including commit failure after successful publication, revoke and join the retained handle outside SQL. Settle from cleanup evidence; rollback never means the command could not have run.
6. Add forced post-publication commit failure, parent-Stop-before-child-cancellation, stale-generation and callback receipt regressions.

### 6. Integrate managed shell and retirement without a second runner

Files: `packages/core/src/tool/plugin/shell.ts`, `packages/core/src/managed-profile.ts`, native execution/retirement status owners, and owning shell/execution tests.

1. Capture trusted `OPENCODE_MANAGED_WORKSPACE` authority at startup and require canonical staging identity matching the owning Location. This launcher binding is not F031 HTTP, skill or Git isolation.
2. Preserve ordinary shell behavior and managed Session-shell/template refusal. Reject missing original runtime capability, foreign cwd, unavailable prerequisites, or unsupported background mode explicitly.
3. Register the prepared handle and protected finalizer before awaiting setup. Cancellation must revoke immediately even during setup or late handle arrival, then join what is owned.
4. Use existing execution ownership and Job lifetimes; do not add another Session coordinator or tool loop. If background support is offered, retain the same command ownership through actual cleanup. Otherwise fail explicitly rather than spawning untracked work.
5. Retirement commits its barrier first, then revokes local command gates and requests nonjoining cleanup outside SQL. Root status includes unresolved durable command evidence even after projection or owner death.
6. Preserve F024's irreversible input/history/execution/descendant coverage invalidation. Confirmed command cleanup must not repair lost root coverage or introduce retired model accounting. Invalidated roots remain unknown.
7. Allow already-admitted retired command rows to settle confirmed/unknown; retirement must not prevent evidence recording.

### 7. Complete evidence and integration

Files: owning tests, `docs/personal-migration/managed-linux-commands.md`, and the current ledger prepend in `docs/personal-migration/PORT-STATUS.md`.

1. Map every F025 contract, acceptance and diagnostic row to actual native assertions or explicit bounded evidence limits. Keep F028/F030 gateway integration later-owned where it does not yet exist; never call synthetic authority a real WorkQueue test.
2. Run owning tests from `packages/core` using `bun run script/test.ts <owners>`, then risky randomized repetitions with no retries or arbitrary sleeps.
3. Run separate package `bun typecheck` and `bun run typecheck:tsc`, native migration checks, affected lint/formatting and generated drift checks. Public API changes, if actually necessary, require native Protocol/OpenAPI, Client and CLI catalog generation in order.
4. Record all real reds, fixture mistakes, non-green suites and uncertain cleanup separately. Preserve private caches and uncertain owned artifacts rather than deleting evidence.
5. Parent runs root `bun run check`, compresses before each bounded independent review, verifies fixes, inspects every actual staged file including new files, and commits locally with separate behavior-spec trailers for affected specifications.

## Limits that must remain explicit

- Token publication, acknowledgement, command termination, namespace cleanup and root coverage are different facts.
- No hard teardown deadline for uninterruptible kernel I/O, arbitrary-crash cleanup certificate, transactional side effects, distributed exactly-once guarantee, seccomp/resource quotas, or hostile multi-tenant isolation.
- Concurrent host mutation, mount-source replacement and untrusted runtime/toolchain trees remain outside the delegated-workspace assumptions.
- Generated workspace files may be malicious and must not be automatically loaded or executed on the host.
- F024's documented concurrent projection-deletion settlement failure is not silently repaired or declared neutral by this work.
