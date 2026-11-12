# Historical Fences and Transactional Pruning Implementation Plan

> Execution: use the existing exclusive-writer workflow in this active checkout. The parent owns canonical checks, bounded independent reviews, staged inspection and local commits.

**Goal:** Implement F029 as default-deny maintenance code with durable partial evidence and atomic known-Session pruning, validated only with ephemeral keys and disposable histories.

**Architecture:** Keep signed historical enrollment separate from ordinary retirement and deletion. Reuse native retirement membership, execution fences, Session projectors, jobs and Bus persistence, but explicitly distinguish partial prune evidence from complete root retirement and defer publication until committed cleanup has joined. No second runner, speculative cleanup certificate or durable notification outbox.

**Tech stack:** Effect 4, native Drizzle SQLite transactions/migrations, Node Ed25519 primitives, Schema/Protocol/Server APIs and generated native clients.

## Authority and boundaries

- Implement only in `/home/savochek/ExternalProjects/opencode-v2.2.5`, common Git directory `/home/savochek/ExternalProjects/opencode/.git`; starting HEAD is `1f49c8ad1b0d4c9329e2647c01881603dfa0191e`.
- Read the complete kickoff `specs/F029-historical-fences-pruning.md`. V1 references are immutable Git objects at `e89cc42867c3eef2509233952dc19a6f2de92aed` through this checkout, never another source checkout.
- F027 and F024's model-lease addendum are permanently retired, not prerequisites. Preserve all closed reviews and F024's known concurrent projection-deletion/terminal-Bus-FK failure and conservative drain veto.
- Never access `/tmp/opencode/f024-work`. No real archive, signing authority, maintenance operation, WorkQueue, account, credential, installed service or production database. No operational capability is enabled by this plan.
- Use `unit-tests` and `effect` guidance before test changes. All executable validation uses a cleared, explicitly constructed private environment and retained diagnostics. No Context7 calls remain available.

## Task 1: Canonical proof and fixed authority

**Files:** create `packages/schema/src/historical-fence.ts`, `packages/core/src/historical-fence.ts`, `packages/server/src/historical-fence-authority.ts`; add owning Core/Server tests.

1. Write negative codec/signature tests before implementation, using ephemeral Ed25519 keypairs only.
2. Build canonical UTF-8 JSON with exact top-level order: `version`, `databaseID`, `projectID`, `directory`, `workspaceID`, `rootSessionID`, `members`, `membershipCoverage`, `artifact`, `issuer`, `issuedAt`, `nonce`. Member order is `sessionID`, `parentSessionID`, `role`; artifact order is `reference`, `sha256`. No whitespace or trailing newline.
3. Require version 1, `attested-partial`, 1-1000 unique strictly ascending members, one declared root with null parent, listed descendant parents, no cycles and every chain reaching that root. Require nonempty strings, lowercase 64-hex digest, safe nonnegative nonfuture issue time and standard padded base64 signature.
4. Verify canonical bytes with a trusted Ed25519 PEM public key captured before project bootstrap and fixed for handler lifetime. Derive signer fingerprint from SPKI DER SHA-256. A request never selects or replaces the key. Missing or invalid authority fails closed.
5. Reject a signature over reordered, extra-field or otherwise noncanonical bytes. Do not fetch, parse or validate the referenced archive, and never claim its digest was independently verified by the server.
6. Run owning package tests through `bun run script/test.ts` in `packages/core` and the native Server package test command. Keep genuine product reds separate from fixture-authoring failures.

## Task 2: Durable identity, immutable evidence and membership

**Files:** create `packages/core/src/historical-fence.sql.ts` and narrowly owned guard/schema modules as necessary; update native database schema/migrations, F026 preflight stage fixtures and Core tests using the repository generators.

1. Add a singleton durable logical database ID, immutable signed proof records with signer/nonce uniqueness, and immutable `observed-partial` prune evidence. No projection foreign keys may erase these records.
2. Test concurrent identity initialization, reopen and closed synthetic database copying: new databases get distinct IDs; a copied database retains its logical ID. This is replica identity, not host ownership.
3. In one immediate transaction, verify binding, exact replay, nonce/root conflicts and complete current projected/runtime ancestry. Exact replay returns the original recorded time; every different proof, signer, signature or binding for that root conflicts.
4. Bind database ID, native project ID, canonical directory and nullable workspace ID. Reject foreign or ambiguous current ownership and retired identity conflicts before any partial proof or fence is written.
5. Persist the exact signed membership separately from the observed descendant/ownership snapshot. Install permanent admission membership and revoke affected execution generations atomically; never reconstruct Sessions or messages or fabricate missing descendants.
6. Historical enrollment must irreversibly invalidate native cleanup coverage. Carry explicit partial-evidence provenance through later ordinary retirement and its public result; every shared coverage calculation must refuse to promote historical evidence to `drained`. Test enrollment followed by ordinary retirement on an otherwise coverage-eligible root, including reopen. Evolve the experimental result schema and regenerate clients as needed.
7. Child-prune membership must not create a complete `session_retirement` marker for its live root or pretend the child is a root. Prefer a separate immutable prune-scope evidence record with true-root provenance, reusing existing membership only if lookup/guards can recognize that provenance. Later complete root retirement must union same-root previously pruned members without overwriting evidence or treating a partial record as complete.
8. Test both child-prune then root-retire and root-prune then retry, including surviving siblings, unknown already-pruned descendants, conflicting parent graphs, rollback and reopen. Preserve true-root retirement error semantics.
9. Generate additive migrations and prove historical migrations unchanged, incremental application/fresh-schema equivalence and current preflight admission. Do not edit generated files manually.

## Task 3: Native transactional prune and deferred Bus dispatch

**Files:** update `packages/core/src/bus.ts` through one narrow reusable persistence/dispatch seam; create `packages/core/src/session/prune.ts`; integrate native Session/execution/job services and owning Bus/Session tests.

1. Write an outer-transaction rollback regression proving no routing-cache update, durable wake or listener/typed/live notification escapes a rolled-back deletion batch. An inner savepoint succeeding is not the outer commit.
2. Reuse Bus event validation, projectors and sequence/event writes while returning deferred post-commit routing/wake/notification effects. Do not implement a parallel event publisher. Include transactional event-log removal and deferred routing-cache removal; do not call current `Bus.remove` inside an outer transaction and assume its cache mutation is deferred.
3. Implement an explicit known-Session prune operation, not indiscriminate retirement of every ordinary delete. Preserve ordinary `Session.remove` behavior unless a documented native prerequisite requires a shared implementation. Pruning must validate the whole observed tree and both parent graphs, record immutable partial evidence/fences and delete child before parent within one immediate transaction.
4. Only a complete true-root prune installs a complete root-retirement marker. A child prune fences that observed subtree only. Unknown IDs do not receive invented ancestry or ordinary enrollment.
5. After successful commit, revoke retained managed handles and cancel/join the exact captured native coordinator/jobs/transports/environment ownership outside SQL, then dispatch deferred deletion effects in order. Protect this cleanup/notification sequence from request interruption. Capture failures without skipping other required joins; notification failure must never prevent cleanup.
6. No cleanup or notification runs on rollback. No SQL/projector/foreign-key failure is swallowed. No hard timeout or elapsed-time promotion of `unknown` is added. The known F024 terminal-deletion race remains an explicit limit, not a repaired-drain claim.
7. Test finalizers taking the same database, cancellation at commit, notification failure, active/native child jobs, stale successor ownership, two-connection admission races, immutable earlier evidence and child-before-parent notification order. A process crash can still lose notifications; no outbox or exactly-once claim.

## Task 4: Default-deny experimental HTTP and native generation

**Files:** add `packages/protocol/src/groups/maintenance.ts`, `packages/server/src/handlers/maintenance.ts` and schema errors; wire native experimental groups/handlers; extend Server/Protocol/Client/CLI owning tests.

1. Add normally authenticated experimental identity and historical-enrollment endpoints under `/api/experimental/maintenance/...`, identifiers `experimental.maintenance.<method>`. Add an explicit experimental known-Session prune operation here rather than changing stable deletion defaults.
2. Require fixed trusted maintenance authority for all maintenance operations; absent authority disables them. Identity is read through the native Location/project context, never caller-forged ownership. Historical enrollment additionally verifies the detached signature and exact binding.
3. Return exact signed members separately from observed evidence, `attested-partial`/`observed-partial` labels as applicable, `admissionFence: permanent`, and `historicalCleanup`/`commandStatus: unknown`. A successful HTTP response is not permission to reuse a workspace.
4. Exercise actual authenticated handlers with generated clients, post-commit response loss, exact retry after reopen, key rotation, wrong bindings, root-only proofs and pruning. Use ephemeral keys and synthetic records only.
5. Update Protocol OpenAPI, then run `bun run generate` in `packages/client`, followed by `bun run api:generate` and `bun run api:check` in `packages/cli`. Repeat generation to prove byte stability. Unsupported transports remain explicit, never silently excluded.

## Task 5: Acceptance and handoff

**Files:** add `docs/personal-migration/historical-fences.md`; prepend current bounded status to `docs/personal-migration/PORT-STATUS.md` without changing its historical body.

1. Map all 12 contracts, 28 acceptance scenarios and 10 diagnostics to actual native tests, source-only limits or unavailable operational evidence. Document signing/key storage/rotation/archive review as an unactivated operator procedure, not an authority exercised here.
2. Run focused owning and adjacent tests, randomized risk repetitions, separate `bun typecheck` and `bun run typecheck:tsc` in affected packages, native migration/API checks and focused lint/format/whitespace. Root tests and raw `tsc` are forbidden.
3. Produce exact changed-path/canonical/hash manifests, generated and dependency/migration comparisons, retained command/environment/exit logs and verified scoped cleanup. Do not delete protected caches or kill unfamiliar processes.
4. Stop the exclusive writer for parent inspection and `bun run check`. The parent compresses before each independent review, uses at most three passes and stops after a clean verdict, then reads every actual cached path including new files before a local conventional commit with separate affected `Behavior-Spec` trailers. No push.
5. After F029 acceptance, continue available F030-F036 autonomously. Missing F037-F039 definitions do not block available work and must not be invented.
