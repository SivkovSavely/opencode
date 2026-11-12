# Managed WorkQueue Gateway Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task.

**Goal:** Add the F028 default-deny WorkQueue adapter and prove its authorization and uncertainty boundaries with private synthetic gateways only.

**Architecture:** Register a dedicated native tool producer, separate from generic MCP configuration and OAuth. Reuse the original execution permit, durable command ownership, ancestry checks, retirement barriers, and retained cleanup lifecycle from F025. A process-free protocol handle performs metadata discovery before its final synchronous dispatch gate; after dispatch, cancellation joins that same bounded request rather than aborting or replaying it.

**Tech Stack:** Effect 4, native Core tool/permission services, SQLite, installed split MCP Client/Core 2.3.1, Bun tests, synthetic loopback servers.

---

## Boundaries

- Work only in the verified active checkout. Keep F024/F025 and earlier accepted review budgets closed.
- F027 model leases, accounting, and provider restrictions remain permanently retired.
- No real WorkQueue, provider, credential, signing authority, production profile, or operational enabling. An absent policy must leave the adapter unavailable.
- Preserve ordinary MCP, shell execution, and F025 cleanup behavior. No host fallback, second runner, registry, scheduler, or generic retry wrapper.
- F029 historical maintenance and F031 dedicated-workspace isolation remain separate features. Do not silently broaden this adapter into either one.
- Read the full F028 specification and the installed SDK implementation before implementing its transport. V1 `@modelcontextprotocol/sdk` 1.29.0 is not the target SDK.

## Task 1: Capture policy and validate the fixed catalog

**Files:** Create `packages/core/src/mcp/managed-workqueue.ts` and a focused owner under `packages/core/test/`; split policy only if a real reusable boundary warrants it.

1. Write failing tests for absent/invalid startup JSON, nonmanaged use, exact numeric-loopback URL and query, canonical directory binding, project identity, duplicate/unknown tool names, and symlink aliases.
2. Capture `OPENCODE_MANAGED_WORK_QUEUE` before project bootstrap, independently of workspace config, `.env`, request headers, or model input. Require managed profile and exact fields `directory`, `project`, `tools`, `url`.
3. Port the fixed 24-name catalog and eight-name read-only metadata set from immutable V1 evidence. The operator list is an upper bound, never permission approval.
4. Reject mutable catalogs, pagination, detached task execution, project schema leakage, and unsupported schemas. Compile and apply current input schemas with the installed SDK validator.
5. Snapshot arguments once, reject project overrides and foreign issue identities, and canonicalize only an allowed matching checkout path. Revalidate the selected definition at invocation.

## Task 2: Build a bounded process-free protocol handle

**Files:** The new MCP adapter and focused protocol tests/fixtures.

1. Use installed `Client` and `StreamableHTTPClientTransport` with an explicitly supported legacy initialize flow. Do not reuse the native generic connection's OAuth, retries, reconnect, subscriptions, DELETE finalizer, or invalid-tool filtering.
2. Permit only the exact configured URL and initialize, initialized notification, tools/list, and tools/call. Refuse redirects, authentication, arbitrary headers, GET subscriptions, DELETE, and automatic replay. Suppress remote cancellation notifications.
3. Enforce one MiB while reading bytes, before SDK parsing, for JSON and buffered SSE. Use the required 39-second HTTP and 40-second SDK deadlines without progress extensions.
4. Construct the handle before asynchronous discovery enters the retained-use phase. `startPaused()` must stop at the SDK's actual tools/call fetch boundary, not merely enqueue a future request.
5. `authorize()` must synchronously publish at most once, validating a monotonic deadline even when timer callbacks are delayed. SDK failure or pre-dispatch cancellation permanently closes the gate.
6. Before dispatch, cancellation can abort metadata and confirm no operation. After dispatch, retain and join the original raw HTTP/SDK operation through its deadline; never forward caller cancellation, detach, DELETE, reconnect, or replay it.
7. Keep confirmed inline success, confirmed no-op, and unknown post-dispatch outcome distinct. Preserve remote completion evidence if later output presentation fails. Do not manufacture OS exit statuses for a remote operation.
8. Test held authorization, held replies, cancellation at both sides of dispatch, response loss, 503, JSON-RPC/MCP errors, invalid/oversized/SSE replies, and exactly one tools/call request.

## Task 3: Reuse durable ownership and native tool execution

**Files:** `packages/core/src/managed-command.ts`, a native tool producer, its built-in registration/composition, and owning integration tests.

1. Add only the minimal reusable prepared-handle/result boundary needed by both Linux and remote commands. Keep the existing Linux entry point and diagnostics intact; do not pretend a remote result is an OS wait result.
2. Reuse the existing acquire/use/release ownership lifecycle, original `ManagedCommand.Current` permit, immediate admission/authorization transactions, parent/current-link validation, and ancestry generation. No late Session-ID permit lookup.
3. Retain the remote handle before interruptible metadata work. Every failed authorization transaction, including COMMIT failure after publication, must revoke/join outside SQL and settle from actual completion evidence.
4. Retain pending/running/unknown ownership through Stop, retirement, shutdown, and caller cancellation. A held post-dispatch request keeps retirement draining; an unknown outcome stays durably unresolved and is never automatically recovered or replayed.
5. Register exact `wq_*` names through the native Location tool transform, with normal `Permission.assert` and canonical invocation source. Add a WorkQueue-local deny ceiling for the calling child agent, inherited Session rules, and the parent's captured delegation authority. Native last-match merging alone is insufficient: an inherited Session allow must not override a child-agent deny, and a child allow must not erase a parent-agent deny. Use native child-link/message provenance or a narrow captured handoff, never a late guess from the parent's current selection. Prove both conflict directions through actual subagent execution; do not change global permission precedence. Use native direct-tool execution so the original captured execution capability reaches the gateway.
6. Bound model-visible output with the existing output service. Include project, command identity, confirmation/uncertainty and truncation metadata without logging raw credentials or request bodies.
7. Exercise the actual SessionExecution -> SessionStep -> tool path, independent SQLite connections, stale original fences, parent revocation, retirement in both transaction orders, concurrent Sessions, and durable reopen without mutation replay.

## Task 4: Validate and document the complete native baseline

**Files:** `docs/personal-migration/managed-workqueue.md`, the current prepend in `PORT-STATUS.md`, and only necessary native schema/migration files if inspection proves they are required.

1. Read the matching unit/Effect skills before changing tests. Use private profiles and controlled loopback fixtures; no real gateway or protected historical workflow.
2. Run owning tests from `packages/core` using `bun run script/test.ts <owners>` and randomized repeats. Test actual implementations, not copied dispatch logic.
3. Recheck F025 managed-command, Linux, shell, retirement, execution and permission owners after any shared lifecycle change. Run `bun typecheck` and separate `bun run typecheck:tsc` from affected packages.
4. Use native schema generation and additive migrations only if needed. Public Protocol changes, if genuinely required, need the prescribed Protocol -> Client -> CLI generation, never handwritten generated files.
5. Record all 10 contracts, 28 acceptance rows and 10 diagnostic rows, with actual red/green evidence, explicit partial proofs, protocol-era scope, and known earlier non-greens.
6. Hand off a complete path/hash/canonical manifest, exact safe command logs and cleanup evidence. Leave root canonical verification, independent reviews, actual cached-content inspection, and the authorized local commit to the parent.
7. Parent runs `bun run check`, compresses ROOT context before each review, uses at most three independent passes and stops after a clean one, then inspects and commits only the intended coherent feature.

## Acceptance limits

Numeric loopback is an operator trust assertion, not cryptographic gateway identity. A client-side timeout cannot prove that a remote mutation stopped. A database transaction cannot roll back remote effects after synchronous dispatch. Neither successful command settlement nor elapsed time repairs F024's irreversible root-coverage loss. Preserve the known concurrent Session-deletion settlement limitation rather than masking it. Synthetic evidence does not authorize production enabling or establish distributed, external exactly-once, or universal cleanup guarantees.
