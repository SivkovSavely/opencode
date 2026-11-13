# SQLite Permit and Diagnostic Matrix Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task.

**Goal:** Complete the available F032 native acceptance matrix using deterministic private SQLite fixtures, retaining the accepted permit and diagnostic implementation unless a concrete failure requires correction.

**Architecture:** Exercise the existing shared `Sqlite.makeClient`, installed Effect 4.0.6 acquisition/transaction machinery, real Bun and Node adapters, Drizzle transactions, and native hang sampler. Do not add a replacement SQL stack, production test seam, tracer, or speculative recovery mechanism.

**Tech Stack:** TypeScript, Bun 1.4.4, actual Node 26, Effect 4.0.6, native SQLite, Drizzle, Bun tests.

---

## Authority and boundaries

- Implementation checkout: `/home/savochek/ExternalProjects/opencode-v2.2.5`, common Git directory `/home/savochek/ExternalProjects/opencode/.git`.
- Starting HEAD: `9c52be40f74c2783a0b8626efa165374e786ab9a`, released v2.2.5 plus accepted personal changes. Do not switch checkouts, branches, or history.
- Read the complete `F032-sqlite-permit-contention.md` in the verified November 4 kickoff collection: nine contracts, 26 acceptance rows, eight diagnostics.
- B02 and F022 review budgets are already closed. This batch has no new independent-review allowance; do not invoke a fourth review or claim fresh independent acceptance.
- Only disposable databases, private profiles, owned fixture children and constructed cleared environments. Never access `/tmp/opencode/f024-work`, installed profiles, services, credentials, protected workflows, or a V1 checkout.
- No historical incident-causality, production repair, full-suite, platform-wide, synchronous-native-hang, or cutover certificate follows from these tests. Preserve all earlier non-greens and F027 retirement.

## Task 1: Establish the existing native boundary

**Read:** `packages/core/src/database/{sqlite.ts,sqlite.bun.ts,sqlite.node.ts,diagnostics.ts,after-commit.ts}`, the Drizzle session, installed Effect SQL acquisition/transaction code, and the existing owners below.

1. Verify runtime checkout, root, common directory, HEAD and status.
2. Read the `unit-tests` and `effect` skills before changing tests.
3. Record exact runtime/SQLite/Effect versions through private execution. Do not infer Node evidence from Bun's Node compatibility.
4. Preserve the source/metadata/migration baseline and this plan in private evidence under `/tmp/opencode/f032-work`.

## Task 2: Complete cancellation and transaction ownership cases

**Modify:** `packages/core/test/database-contention.test.ts`, `packages/core/test/fixture/sqlite-node-contention.ts`.

1. Extend the existing counted handoff sweeps to the `values` path where missing, retaining budgets 32 and 2048 and bounded subsequent transaction reuse.
2. Hold one real reservation, start multiple query/values/reservation/Drizzle waiters, cancel them before releasing the holder, and prove no callback or late acquisition occurred. Then release and require a fresh transaction and clean diagnostic counts.
3. Exercise a real native BEGIN/pre-callback failure after reservation acquisition. Assert the callback did not run, scope closure does not double-release, and subsequent transactions remain isolated and usable.
4. Extend actual Node coverage for interruption after writes, nested rollback, child transaction context, normal callback scheduling, concurrent ordinary inserts versus rollback, and `all`/`values` reuse.
5. Keep callback errors, defects, deferred COMMIT failure and negative controls distinct. Do not weaken guards, add sleeps/retries, inflate timeouts, or discard failed receipts.

## Task 3: Complete non-invasive diagnostic lifecycle cases

**Modify:** `packages/core/test/database-diagnostics.test.ts`; reuse the native sampler and existing fixtures rather than introducing another sampler.

1. Execute real BEGIN/SAVEPOINT/ROLLBACK TO/COMMIT statements with sensitive names/parameters. Assert only keyword classes and explicitly approximate depth are exposed, including comment/CTE uncertainty.
2. Close a real diagnostic client normally and interrupt initialization after registration through a deterministic scheduler boundary. Assert aggregate/detail records return to their original values.
3. Run `HangDiagnostics.start` while a real reservation and blocked waiter exist. Trigger its existing interval deterministically, inspect the private JSONL sample, and prove sampling issued no SQL/acquisition and retained no sensitive statement or parameter.
4. Preserve max-16 client/waiter bounds and existing registration-handoff regressions. Optional diagnostic assertions may skip only in the explicit disabled run, with recorded counts.

## Task 4: Bound failed-cleanup evidence

**Inspect:** actual installed Effect failed-COMMIT cleanup and native adapter boundaries.

1. Determine whether rollback failure/poison reuse can be injected at a real existing dependency boundary without production seams or broad mocking.
2. If practical, add a deterministic scoped native regression proving rollback retry and no unsafe reuse; retain original errors and cleanup ownership.
3. Otherwise record the exact unforced fault boundary as an evidence limitation. This diagnostic is not permission to invent recovery code or to manufacture a passing test.

## Task 5: Execute the supported matrix

Run serially from `packages/core` through a from-scratch private environment, once with `OPENCODE_HANG_DIAGNOSTICS=1` and once with `0`:

```sh
bun --no-env-file run script/test.ts test/database-contention.test.ts test/database-diagnostics.test.ts test/hang-diagnostics.test.ts --randomize --seed=3201
```

1. Run the new owning files repeatedly with a recorded seed, without retries; distinguish overlapping repetitions from disjoint owner totals.
2. Run a focused adjacent database/transaction/projection selection without contacting external services.
3. Run `bun typecheck` and separately `bun run typecheck:tsc` from `packages/core`; never raw `tsc` or root tests.
4. Run focused lint/format/whitespace and native storage freshness; preserve public/generated/dependency/migration bytes if unchanged.
5. Parent owns fresh root `bun run check`, final source and actual cached inspection, and any authorized local commit. Writer does not stage, commit, review, or start F033.

## Task 6: Record bounded acceptance and hand off

**Create:** `docs/personal-migration/sqlite-permit-contention.md`.

**Modify:** only a new current prepend in `docs/personal-migration/PORT-STATUS.md`; preserve the entire accepted suffix verbatim.

1. Map all nine contracts, 26 acceptance rows and eight diagnostics to actual native assertions or explicit limits. Separate previous B02/F022 results from this batch's executions.
2. Record exact commands, cleared environments, runtimes, exits, all nonzeros, matched files, skips, source hashes, canonical paths and owned cleanup observations in private evidence.
3. Do not label a baseline-passing characterization test a product red. A production correction requires its own genuine failing regression and green, plus parent agreement on scope.
4. Stop the exclusive writer for parent intake. Earlier closed reviews remain closed; no additional review slot or clean rereview is implied.
