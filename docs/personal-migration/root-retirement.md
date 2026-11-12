# Permanent Root Retirement

F024's documented native retirement and managed-policy baseline is accepted after
parent integration for released V2.2.5 plus accepted personal changes. This is not
full acceptance of the later-owned integrations below. The independent review
budget is exhausted (3/3), with no clean
verdict. Final Pass 3 inspected all 57 tracked changed hunks, all 17 then-new
files and native callers, and reported three P2 findings. The corrections below
have not been independently re-reviewed. Pass 1 was incomplete: selected hunks and
core policies were inspected, but four new migrations and three new retirement
test files were not read in that review. Pass 2 read all 17 new files and the full
authority, but not all 57 tracked tests/generated hunks or all native callers.
This document is not a production
migration authorization or a claim that the broader suites pass.

## Parent Integration

The final parent Core selection passed 869 tests, with 12 skips and no failures,
5,560 assertions across 21 files (`--randomize --seed 2418`). It includes the
final dispatch/CAS corrections and the two projection-deletion observations below.
Passing those observations records their native failure behavior; it does not
repair or certify safe drain during concurrent projection deletion. The parent
canonical `bun run check` passed all 35 tasks. Earlier unchanged authenticated
Server, Protocol and Client retirement/alias selections passed 12, 10 and four
tests respectively. This is not a whole-package green claim.

The parent inspected the complete source delta and all 18 new files in the final
80-path scope, including the test-only second-connection fixture. All 11 generated
outputs remained stable after the final runtime changes, and three hidden codegen
manifests matched actual HEAD. Full commands, unsuppressed logs, final cached
inspection and local commit proof are retained under
`/tmp/opencode/f024-work/PARENT-FINAL-INTEGRATION.md`. No fourth independent review
was performed; the final corrections are parent-tested, not independently re-reviewed.

## Pass 3 Corrections

Every compaction provider dispatch now reads committed retirement independently
of cached background lifecycle admission. This includes missing-headings nudges,
background retry and both native mechanisms after asynchronous preparation.
Foreground ownership/checkpoints and unowned background retry bounds remain
native. Detached title generation checks before preparation and immediately before
each dispatch, including fallback; canonical retirement ends the background
`generate: Effect<void>` operation without retry or fallback. No model lease,
accounting or parallel coordinator is introduced.

A retirement committed after terminal classification can revoke the owned fence
before the terminal CAS. Exact same-owner/id cancelled fence+1 revocation now
aborts the entire native Bus transaction, including the stale event/projection,
then reconciles retirement outside that transaction. A successor owner and an
unrelated projector SQL defect still produce failed settlement and block safe
drain. There is no successful stale terminal event or claim reconstruction.

The final parent integration probe also deletes the Session projection after
remote retirement and terminal classification, cascading the execution row.
In that narrower window, native Bus projection attempts to insert an idle
`session_message` and fails its foreign key BEFORE the terminal commit/CAS hook.
The durable barrier/membership survive and later admission remains retired, but
settlementFailures remains 1 and safe drain stays blocked. The same deletion
without retirement fails likewise. The writer did not change production or
suppress this independent SQL failure: widening the failed-CAS condition would
not reach or resolve it. `/tmp/opencode/f024-work/PASS3-FINAL-REPORT.md` records
the exact ordering evidence and this remaining limitation, not a claimed fix.

Four owning dispatch races and the terminal race genuinely failed before their
production corrections. Disposable file SQLite and a second native connection
commit retirement at controlled preparation/stream/pre-transaction gates.
Nine focused cases passed ten randomized repetitions at seed 2415 (90 passes).
The 18-file Core run passed 825 tests, 11 skipped, with 5,337 assertions, including
native runner title behavior and earlier admission/managed-policy corrections.
The new title retirement races exercise the actual Location title service directly;
they do not claim a separate detached-runner retirement interleaving test.
Safe commands, intermediate fixture/type errors, complete manifests and remaining
limits are indexed in `/tmp/opencode/f024-work/PASS3-REPORT.md`. The writer ran no
root canonical check or fourth review. Already admitted effects cannot be undone.

## Pass 2 Correction

Compaction retirement now outranks both asynchronous receipt-reuse paths: exact-ID
lookup and other-ID pending-compaction lookup recheck committed retirement before
returning the old receipt. The Session compact facade rechecks before advisory
wake, matching the prompt boundary. Ordinary nonretired coalescing/conflicts and
read-only receipt inspection remain native; no new item or wake follows a barrier
that wins at these controlled boundaries. No already admitted effect is rolled back.

All ten owning native cases genuinely failed before the production correction,
then passed. Eight cover both lookup paths through Inbox and Session handles on
roots/children using real SQLite results, Deferred gates and a second connection's
committed barrier. Two cover the admission-to-wake handoff at the facade guard.
Nonretired exact/pending controls precede each lookup race. The seven-file adjacent
Core run passed 262 tests; 20 randomized repetitions
at seed 2413 passed all 200 race cases. Core Bun and separate official typechecks
passed. Safe logs, failures, exact scope and generated stability are indexed in
`/tmp/opencode/f024-work/PASS2-REPORT.md`. No root canonical check or review was
performed by this writer; parent post-correction validation/acceptance remain pending.

## Pass 1 Corrections

Both verified P2 findings have owning red-green evidence. Child creation now
rechecks durable retirement after a projection defect: a barrier committed by a
second native SQLite connection during project resolution yields typed
`RuntimeDrainingError`, with no child row/event. Without a barrier, unrelated SQL
defects retain their original identity; native concurrent identity adoption remains.
Managed registry authority now uses the installed native NPM parser's exact-version
classification before installation/evaluation. Even exactly allowlisted unversioned,
range, wildcard, tag, alias, URL and Git targets are refused. Exact release,
prerelease/build and scoped package versions and canonical local URLs remain valid.
The 14-file Core run passed 496 tests (11 skipped); all four new focused cases
passed 20 randomized repetitions at seed 2411. Safe command logs and exact delta
manifests are indexed in `/tmp/opencode/f024-work/PASS1-REPORT.md`. The parent later
ran canonical validation and incomplete review 2; this history does not certify
the subsequent Pass 2 correction above.

## Operator Contract

Authenticated `POST /api/experimental/session/:sessionID/retire` permanently closes
a true root and its current descendants. The SDK operation is
`client.experimental.session.retire`. Its response wraps
`{rootSessionID, sessionIDs, commandStatus}` in `data`. Membership is sorted.
The SDK unwraps `data`; the new method has no deprecated stable SDK alias.
`RootRetirementError` distinguishes `not_found`, `not_root`, and `unavailable`.
These typed operation refusals use HTTP 409; ordinary database failures are not
misreported as them. Admission refusals are HTTP 409 `RuntimeDrainingError` with
`reason: "retired"` and the first blocking `rootID`.

There is no unretire. Stop, Archive, Delete, queue controls, and server drain are
not aliases for retirement. If a request is interrupted or its response is lost,
retry retirement. Do not resume or replace work on the assumption that the first
request failed before commit. The endpoint has no Location middleware dependency,
so retries work after the visible Session projection is deleted.

The SQL-only IMMEDIATE transaction reserves tombstones, per-root membership, and
one terminal execution-fence revocation. Only afterward does SessionExecution
release exact preparation gates, discard retry wakes and pending starts, and
schedule existing coordinator, queue, child, and job cancellation. It takes no
runtime lifecycle-drain lock and joins no cleanup inside SQL or the HTTP handler.
An uncooperative finalizer can remain owned after the response. Already admitted
provider, tool, plugin, and process effects cannot be rolled back.

## Native Adaptation

The ancestry union is `session_v2.parent_id` plus retained `session_child`
execution-child links, including children prepared before execution. It does not
invent the old fork's `runtime_execution.parent_session_id` column. Both graph
walks use deduplicating recursive UNION. Durable retirement membership has no
projection foreign key. Overlapping roots retain independent membership, and the
first committed tombstone determines admission's blocking root. Historical edges
deleted before first retirement cannot be recovered.

SQLite guards protect child insertion/reparenting, execution claims/reactivation,
input insertion and stale reconstruction. Native inbox, immutable operation
receipts, recovery CAS, queue materialization, runner checkpoints/retries,
Session.generate, Session shells, template interpolation and shell-tool launch
also check committed state at their owning asynchronous boundaries. Retirement
outranks retry reconciliation: pending and delivered receipts remain readable but
do not authorize another admission, delivery, dispatch or wake.

Expected retirement settlement recognizes only its own terminal revocation
(same execution/owner, exactly one fence increment, cancelled inactive record),
or projection deletion behind the durable barrier. It does not publish stale
success, rewrite the terminal barrier, or poison safe-drain settlement tracking.
Foreign/successor ownership still takes the native lost-fence failure path.

## Status And Coverage

- `draining`: the existing local Session coordinator still owns a member,
  including interruption cleanup and settlement.
- `drained`: the root was freshly enrolled by native creation under the trusted
  managed profile with EMPTY external-plugin authority, and durable evidence still
  proves no input, history, execution or descendant mutation has occurred.
- `unknown`: every other case, including historical roots, missing or invalidated
  evidence, untracked work, failed cleanup and proof lost across processes.

The only currently supported `drained` path is the execution-free, zero-command
case. This is not a F025 tracked-command confirmation implementation. Native
execution/input/history/ancestry triggers and direct untracked-execution boundaries
irreversibly invalidate coverage. Negative evidence survives projection deletion
and database reopen; later creation or a successful execution cannot restore it.
Existing roots are not automatically enrolled by the migration. Retirement retries
read current local ownership and durable evidence, never time-based promotion.
No model leases, provider restrictions, distributed stopped proof or external-effect
exactly-once guarantee are introduced. F027 is permanently retired.

## Managed Profile

Only server startup `OPENCODE_MANAGED_PROFILE=1` opts in. The startup snapshot of
`OPENCODE_MANAGED_PLUGIN_ALLOWLIST` must be a JSON array of exact strings. Missing,
malformed, non-array or mixed-type values permit no external server plugin. A
nonempty allowlist, even if no plugin eventually loads, makes coverage ineligible.
Registry targets must specify an exact package version, not a tag, range, wildcard,
alias, Git or tarball URL; release, prerelease and build versions match exactly.
Native source discovery resolves project-relative
configured paths; local targets match their realpath's absolute file URL, not a
relative path or query-string variant. The common native module loader gates both
configured and discovered external server code before evaluation. Known
`opencode-pty` identities and package manifests are refused even if allowlisted.

Built-ins do not go through the external module gate. TUI plugins are owned by
the TUI configuration/loader, not granted server authority by this policy. Approved
JS/TS plugins and dependencies retain server privileges; this is neither a sandbox
nor an integrity measurement. Pin and protect files/settings before startup.
Changing environment variables does not hot-unload initialized plugins.

Managed Session shells and command-template shell expansion are rejected. The
shell tool explicitly refuses host fallback until the actual F025 tracked launcher
is integrated. Unmanaged shell/plugin behavior remains native. No generic MCP,
WorkQueue, Task, signing or isolation integration is claimed here.

## Requirement Crosswalk

Owning evidence uses `packages/core/test/` unless qualified. SR =
`session-retirement.test.ts`; EX = `session-execution.test.ts`; IN =
`session-owned.test.ts`; MP = `managed-profile.test.ts`; SH =
`session-shell.test.ts`; TS = `tool-shell.test.ts`; CC =
`config/command.test.ts`; HTTP = `packages/server/test/session-retirement.test.ts`.
"Native" identifies the implemented V2 contract, not full-feature acceptance.
"Deferred" means a specific later-owned integration, not an invented passing row.
`session-create.test.ts` additionally owns the second-connection creation race and
unrelated SQL defect-identity control. MP owns mutable-specifier rejection both at
policy admission and before the native module loader's installation boundary.

| Contract | Native adaptation / evidence / limit                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| R-01     | True projected/execution root validation; typed errors; SR, EX unavailable, HTTP.                                                      |
| R-02     | Union membership and terminal CAS barrier in one IMMEDIATE transaction; real triggers; SR rollback/graphs/raw writes.                  |
| R-03     | No projection FK, stable repeat, reopen; SR two-connection deletion/reopen.                                                            |
| R-04     | Per-root overlapping membership and commit-order blocking root; SR.                                                                    |
| R-05     | Typed pre-reconciliation admission, queue/recovery/notification guards; IN, SR, EX, HTTP.                                              |
| R-06     | Committed ownership at worker permit/checkpoint/retry/launch; EX remote permit, SR second runtime, generation/shell owner tests.       |
| R-07     | Existing coordinator/queue/child/job cancellation after barrier; EX blocked cleanup/retry/notification gates. F025 commands deferred.  |
| R-08     | No cleanup joins or lifecycle-lock admission; EX uncooperative finalizer, thin HTTP endpoint.                                          |
| R-09     | Local draining, durable zero-work drained, otherwise unknown; EX coverage/status, SR durable invalidation. F025 confirmation deferred. |
| R-10     | Authenticated request abort after native commit, then retry and blocked admissions; HTTP.                                              |
| M-01     | Exact startup opt-in; MP; unmanaged owner regressions retained.                                                                        |
| M-02     | Fail-closed JSON, exact versions/canonical file URLs, common configured/discovered loader; MP.                                         |
| M-03     | Unsafe identity and renamed manifest gate before module evaluation; MP.                                                                |
| M-04     | Captured startup policy; MP repeat loads; privileges/hot-unload limitations above.                                                     |
| M-05     | SH/TS/CC fail closed; conditional tracked shell support belongs to F025, no fallback.                                                  |
| M-06     | Fresh-only empty-authority enrollment; irreversible SQLite/direct-boundary invalidation; SR/EX.                                        |

## Acceptance Crosswalk

| ID   | Disposition and evidence                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| A-01 | Native: root and sorted members; SR, HTTP.                                                                                                       |
| A-02 | Native: projected never-executed child; SR.                                                                                                      |
| A-03 | Native: retained session_child-only ancestry; SR.                                                                                                |
| A-04 | Native: UNION deduplication; SR.                                                                                                                 |
| A-05 | Native: both child graphs reject typed not_root; SR, HTTP projected child.                                                                       |
| A-06 | Native: unknown ID typed not_found; SR, HTTP.                                                                                                    |
| A-07 | Native: durable-only noop runtime typed unavailable, no barrier; EX.                                                                             |
| A-08 | Native: stable membership and one fence update; SR, EX.                                                                                          |
| A-09 | Native: projection-independent membership; SR.                                                                                                   |
| A-10 | Native: actual SQLite reopen remains blocked; SR.                                                                                                |
| A-11 | Native: actual insertion trigger; SR.                                                                                                            |
| A-12 | Native: actual projected/execution reparent guard; SR.                                                                                           |
| A-13 | Native: initial claim INSERT SELECT and CAS guards; SR, execution-owner tests.                                                                   |
| A-14 | Native: reconstruction/roots filters and triggers; SR.                                                                                           |
| A-15 | Native: typed rejection before pending/delivered retry reconciliation; SR, IN, HTTP.                                                             |
| A-16 | Native: recovery authorization and runtime entry guards; EX remote permit and retirement admission tests.                                        |
| A-17 | Native: retired notification admission rejected, not acknowledged; EX preparation/notification gate.                                             |
| A-18 | Native: exact retry wake invalidated, no next step; EX.                                                                                          |
| A-19 | Native: remote commit while recovery waits for real two-worker permit; EX.                                                                       |
| A-20 | Native: notification preparation wait released into typed rejection; EX. Foreground/background Task-specific joins remain F030.                  |
| A-21 | Native: blocked uncooperative finalizer does not delay retirement, stays locally draining; EX.                                                   |
| A-22 | Native: authenticated HTTP abort after actual durable commit, retry remains retired; HTTP.                                                       |
| A-23 | Native: unrelated root remains admissible; SR, EX.                                                                                               |
| A-24 | Native: independent overlapping mappings survive deletion; SR.                                                                                   |
| A-25 | Native: separate SQLite/runtime connections observe committed fences; SR; EX remote worker boundary.                                             |
| A-26 | Explicit limit: no rollback of already admitted external effects; blocked-boundary tests do not claim rollback.                                  |
| A-27 | Native: history/input invalidates eligibility, historical roots unknown; SR, EX.                                                                 |
| A-28 | Native: local ownership includes blocked cleanup; EX draining assertion.                                                                         |
| A-29 | Native narrow adaptation: only eligible execution-free zero-command root drained; EX. Actual tracked-command confirmation deferred F025.         |
| A-30 | Conservative unknown after activity; no F025 cleanup-failure confirmation yet. Deferred F025 command lifecycle scenario.                         |
| A-31 | Existing execution destroys positive coverage; persisted negative evidence after reopen; SR. No distributed cleanup proof.                       |
| A-32 | Native: repeat status changes draining to unknown after local cleanup without reopening admission; EX.                                           |
| A-33 | Native: absent/nonexact managed flag unrestricted; MP and ordinary SH/TS regressions.                                                            |
| A-34 | Native: invalid/missing allowlist denies; MP configured/discovered loader.                                                                       |
| A-35 | Native: exact approved local server source loads; MP. Package identity comparison tested without registry access.                                |
| A-36 | Native: exact version mismatch denied; MP.                                                                                                       |
| A-37 | Native: relative configured source resolved by native scanner, canonical URL required; MP.                                                       |
| A-38 | Native: identity and renamed manifest refusal before evaluation; MP.                                                                             |
| A-39 | Native: built-ins bypass external loader; TUI remains separate. No TUI runtime edits or containment claim.                                       |
| A-40 | Native: captured policy retains its decisions for later loads; MP. No hot-unload promise.                                                        |
| A-41 | Deferred F025: no tracked launcher in F024; shell tool explicitly refuses host fallback, TS.                                                     |
| A-42 | Native fail-closed adaptation: managed shell refuses even without ownership; TS. F025 ownership capability validation later.                     |
| A-43 | Native: managed Session shell/template expansion rejected; SH, CC.                                                                               |
| A-44 | Native: no migration enrollment; created boundary checks history/claims/ancestry and persistent negative evidence; SR.                           |
| A-45 | Native: fresh trusted managed AND empty-authority enrollment; SR, EX, MP nonempty ineligibility.                                                 |
| A-46 | Native: input/history/claim/child/reparent/untracked effects permanently invalidate; SR including delete/reopen; generate/shell boundary guards. |
| A-47 | PERMANENTLY RETIRED with F027. No managed-execution/model lease port.                                                                            |
| A-48 | PERMANENTLY RETIRED with F027. HTTP barrier/ownership evidence is tested without resurrecting model accounting.                                  |
| A-49 | PERMANENTLY RETIRED with F027. No crash-era model lease reconciliation.                                                                          |
| A-50 | Deferred F028/F031: generic MCP/WorkQueue authority and isolation policy, not implemented or certified here.                                     |
| A-51 | Deferred F028: durable uncertain WorkQueue operations; no real WorkQueue exercised.                                                              |
| A-52 | Deferred F030: foreground Task capabilities/permission intersection. Native lineage barrier remains implemented.                                 |
| A-53 | Deferred F030: background Task/joined-child admission policy. No independent coordinator introduced.                                             |
| A-54 | Deferred F030: same-runner compress integration. No detached provider or accounting port.                                                        |
| A-55 | Deferred F029: signed partial historical evidence. F024 tombstones persist without signature-derived cleanup proof.                              |
| A-56 | Native barrier/cancellation split and local draining; EX/SR. Independent F025/F030 command/child confirmation remains deferred; no F027 leases.  |

## Diagnostic Crosswalk

| ID   | Disposition                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| D-01 | Latest nonjoining response/status semantics, not the superseded wait-for-legacy-leases contract.                                     |
| D-02 | Explicit endpoint only; ordinary lifecycle controls remain separate.                                                                 |
| D-03 | No workspace-reuse safety claim; external effects can outlive response.                                                              |
| D-04 | Native generated DDL, shared incremental/bootstrap guards, F026 stage fixtures; disposable SQLite only.                              |
| D-05 | Membership covers retained native ancestry, not deleted historical edges.                                                            |
| D-06 | Approved plugin identities confer privileged code authority, not sandboxing.                                                         |
| D-07 | PTY deny rule is narrow and bypassable by other trusted privileged code.                                                             |
| D-08 | Remote/lost cleanup proof stays unknown; no distributed stopped certification.                                                       |
| D-09 | Transactional child/reparent/claim/import/input guards and two native connections; owning regressions, not live migration rehearsal. |
| D-10 | SQL-only barrier; EX blocked finalizer proves no join under transaction/lifecycle drain lock.                                        |
| D-11 | No parent-process exit promoted to descendant cleanup proof; F025 remains owner of command confirmation.                             |
| D-12 | Native V2 HTTP typed errors/auth/abort covered. Legacy V1 route is not transplanted or claimed on released V2.2.5.                   |

The November addendum's F027 model leases/accounting/provider restrictions are
permanently retired, not outstanding F024 implementation work. F028-F031 remain
separate owned integrations as identified above. Validation commands, raw failures,
current manifests and phase reports are retained privately under
`/tmp/opencode/f024-work/phase2-*`; the initial credential-bearing generator log
is explicitly excluded from all shareable evidence selections.
