# F032 SQLite Permit Contention

This is a bounded native characterization, not a production repair or incident-causality certificate. The existing shared SQLite client and installed Effect 4.0.6 ownership and failed-commit cleanup remain unchanged. Bun 1.4.4 used SQLite 3.53.4; actual Node 26.13.0 used SQLite 3.54.0. The Node fixture asserts that `process.versions.bun` is absent. Tests use in-memory databases and private fixtures.

## Crosswalk

`C` denotes `database-contention.test.ts` and its Node fixture, `D` denotes `database-diagnostics.test.ts`, and `H` denotes `hang-diagnostics.test.ts`. An explicit limit is not an acceptance claim.

| Row | Evidence or limit |
| --- | --- |
| C-01 | C: 32/2048 interruption sweeps, both diagnostic modes and both native adapters. |
| C-02 | C: held reservation and cancelled query/values/reservation/Drizzle waiters, including simultaneous waiters on Bun and Node. |
| C-03 | C: interruption, callback defect, native BEGIN preparation defect, nested rollback and deferred COMMIT failure; failed rollback/poison itself unforced. |
| C-04 | C: concurrent ordinary inserts and rollback, child context, nested rollback and callback scheduler reference on both adapters. |
| C-05 | C: Bun and actual Node query, values and reservation sweeps. |
| C-06 | D: bounded diagnostics, actual lifecycle including interrupted registration and real held owner/waiter. |
| C-07 | D: bounded synthetic details, native keywords and secret-free sample; depth explicitly approximate. |
| C-08 | D: native sampler during blocked waiter, query/acquisition counts unchanged; disabled-mode tests. |
| C-09 | Installed Effect 4.0.6 `SqlClient.makeSqliteAcquirers` and repository adapters inspected; tests characterize these pinned versions. |
| A-01 | C: query and values interruption sweep at 32. |
| A-02 | C: query and values interruption sweep at 2048. |
| A-03 | C: reservation sweep at 32. |
| A-04 | C: reservation sweep at 2048 with bounded transaction reuse. |
| A-05 | C: separately run with diagnostics on and off. |
| A-06 | C: held connection and cancelled query waiter. |
| A-07 | C: held connection and cancelled reservation waiter. |
| A-08 | C: Bun and Node simultaneous query, values, reservation and Drizzle waiters; no late callback or acquisition, zero tracked waiting and clean reuse. |
| A-09 | C: interruption after write and subsequent reuse on both adapters. |
| A-10 | C: nested rollback with outer commit on both adapters. |
| A-11 | C: child fiber participates in transaction on both adapters. |
| A-12 | C: deferred foreign-key commit failure, rollback and reuse on both adapters. |
| A-13 | C: invalid native BEGIN preparation defects after reservation, callback not entered and later transaction succeeds on both adapters. |
| A-14 | C: concurrent ordinary inserts survive rollback on both adapters. |
| A-15 | C: ordinary SQL and values followed by transaction reuse. |
| A-16 | C: callback observes `PreventSchedulerYield` false on both adapters. |
| A-17 | C: actual Bun and Node query, values and reservation paths; no broader platform claim. |
| A-18 | D: real parameterized query and sample exclude parameter. |
| A-19 | D: real held owner and blocked waiter snapshot; synthetic clock checks ages. |
| A-20 | D: cancelled waiter count drops while reservation remains held. |
| A-21 | D: 17 synthetic registered clients, 16 details and omitted count. |
| A-22 | D: 17 synthetic waiters, 16 details and omitted count. |
| A-23 | D: native BEGIN, SAVEPOINT, ROLLBACK TO and COMMIT, classified depth and secret exclusion. |
| A-24 | D: normal native layer close and scheduler-interrupted initialization restore aggregate and details. |
| A-25 | D: native periodic JSONL sampler with blocked waiter, unchanged query/acquisition counters and no parameter. |
| A-26 | C: native integration characterizations pass for tested Bun/Node versions; no production adaptation made. |
| D-01 | Original incident ownership and causality remain unproven. |
| D-02 | Effect 4.0.6 source and actual adapters inspected, not assumed from V1. |
| D-03 | A synchronous native hang cannot be interrupted until control returns; not tested. |
| D-04 | Snapshot state/depth is approximate, not a transactional lock graph. |
| D-05 | D: actual comment and CTE classify as unknown; ROLLBACK TO illustrates approximate depth. |
| D-06 | H: private subprocess opt-in/disposal behavior; not proof of deployment configuration. |
| D-07 | Other clients, including workerd and migration/indexer paths, require separate assessment before cutover. |
| D-08 | Paths and timing may be sensitive; production privacy review remains outstanding. |

No bounded fault fixture at the existing native-adapter boundary was established for making rollback itself fail during deferred-COMMIT cleanup without adding an injection seam. Effect's `makeSqliteAcquirers` marks the connection poisoned when that cleanup fails and retries rollback on subsequent acquisition, but neither rollback failure nor subsequent poison recovery was forced here. That path remains source-inspected, not a poison-recovery certificate.

## Executed Checks

From `packages/core`, the private cleared-environment runner executed `bun --no-env-file run script/test.ts test/database-contention.test.ts test/database-diagnostics.test.ts test/hang-diagnostics.test.ts --randomize --seed=3201` with diagnostics on and off. On: 39 pass, 0 fail, 170 Bun assertions in 2.48s. Off: 33 pass, 6 skip, 0 fail, 118 Bun assertions in 2.43s. The Node child's `node:assert` assertions are additional to those Bun counts. The same final two owner files with `--rerun-each 10` produced 310 pass/1,130 Bun assertions on and 260 pass/50 skip/670 Bun assertions off, in 4.52s and 4.30s respectively. These repetitions overlap the matrix, not independent suite totals.

The adjacent `database-drizzle.test.ts` owner passed 10 tests/19 assertions in 0.108s; it uses upstream `@effect/sql-sqlite-bun`, not the shared OpenCode adapter, and is not equivalent evidence for that adapter. The focused `session-projector.test.ts` promotion case passed 1 test/2 assertions, with 30 filtered, in 0.570s using the in-memory OpenCode database graph and explicit test-harness network refusal. That focused case does not certify the entire projection suite. Bun and official Core typechecks, focused oxlint and Prettier checks passed. Command receipts, environment, logs and the initial fixture-only null-prototype assertion failure are preserved privately; no retry or production fix was used to make that failure pass.

## Parent Integration

The parent inspected every changed test hunk, the complete Node fixture, all 43
crosswalk rows and the retained writer receipts, then ran the final source bytes
through a separately constructed private environment. Eight complete owners
covered contention, diagnostics, the hang sampler, Drizzle, compatibility,
migrations, Session projection and Bus publication. With seed `3202`, diagnostics
enabled passed 243 tests/1,932 Bun assertions; disabled passed 237 tests/1,880
assertions with six opt-in skips. Both had zero failures. These runs overlap one
another and the writer selections; they are not 480 distinct cases. Joined Node
assertions are additional to Bun's counts.

The separate official Core typecheck passed. Root `bun run check` passed 35/35
tasks, 29 cached, in 11.052s; main lint reported 2,211 warnings and zero errors,
and the CLI catalog remained current at 191 operations. Expected failing-migration
diagnostics occurred inside passing negative tests, not as runner failures.
The parent verified all six intended paths, including the unchanged plan, and
387 mixed public/client/storage/metadata paths against actual HEAD bytes. All 91
migration modules, public APIs, generated outputs and selected dependency metadata
remain unchanged. No production implementation needed alteration.

The private on/off matrix, repeated owners and adjacent tests are bounded, not
disjoint suite totals. Existing B02 and F022 reviews remain closed; no fresh
independent F032 review was performed. Final cached inspection and local commit
proof remain parent-owned. F027 model leases/accounting/provider restrictions
remain permanently retired; F037-F039 are missing. The known F024 Session
deletion before idle-message Bus commit-hook FK/failedSettlement/drain veto remains
unfixed. Broader Core/Server/Client/CLI failures, App E2E13 and null benchmarks
remain non-green. No platform, cutover, incident-causality or production-repair
conclusion follows.
