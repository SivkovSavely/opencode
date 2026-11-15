# F035 Recurring Schedules

## Parent Integration

This is the documented bounded native synthetic baseline for Tasks 1-6, not a full-suite, production,
clustered-ownership, released-Serve, platform or real-provider certificate. All three independent review
rounds are exhausted; the last verdict remains NEEDS CHANGES. The final clock/selection corrections and
the separately reproduced automatic-refresh correction are owning-tested and parent-validated, NOT
independently re-reviewed. No fourth review or clean final verdict is claimed.

Final parent checks used the same sealed implementation bytes, serial cleared private environments,
and actual native graphs. Only this guide and the ledger acceptance prepend changed afterward.

| Final parent boundary                                                                  | Actual result                                                                       |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Complete 13-owner Core selection, seed350228                                           | 606 PASS / 1 FAIL / 4128 assertions                                                 |
| Same selection and seed, excluding only `authorized pre-start recovery parks on drain` | 606 PASS / 1 FILTERED / 0 FAIL / 4123 assertions                                    |
| Server / Client / TUI / Schema / Protocol owners                                       | 5 / 50 / 65 / 16 / 10 PASS, zero failures                                           |
| Disjoint qualified unit selection                                                      | 752 PASS / 1 FILTERED / 0 FAIL / 4787 assertions across29 files                     |
| All15 production-built F035 Web keepers                                                | 15 PASS, maximum2 workers, retries0                                                 |
| Separate official package typechecks                                                   | Schema, Core, Protocol, Client, App, TUI, Server, SDK and CLI pass                  |
| Canonical root `bun run check`                                                         | 35/35 successful, zero cached, 17.279s; main lint2209 warnings/0 errors; catalog194 |
| App E2E typecheck                                                                      | Exit2, the same13 outside-keeper diagnostics                                        |

The complete Core selection's unchanged recovery-probe failure remains NOT GREEN. The qualified
selection excludes exactly that named case, not an entire file. The complete Web owner remains31/5
with the five old titlebar-selector failures; the fifteen-keeper result is not a whole-owner green.
Historical recovery, Web29/6 and30/5, resource-only2/0, E2E13, null benchmarks and unknown terminal/cleanup
observations below remain separate evidence, not neutrality claims or repaired outcomes.

Current parent source/evidence readback: `/tmp/opencode/f035-parent.x95NH4/alert-parent-results.json`,
SHA256 `af4c0d60e6732427e3e22e6c4f26db5c2892add668ae7f144e5b8af225a5ef8b`.
It verifies all62 intended source paths,430 actual-HEAD/current audits,94 migrations,12 generated outputs,
194 operation identities and61641 indexed evidence payloads. The plan and the entire accepted F034
ledger suffix remain exact. The following candidate statuses and phase measurements are historical.

### Historical Candidate Status

Tasks 1-6 are implemented at the bounded native boundaries below, including production Web/TUI
management and the owned native serving-process restart proof. This is a candidate for parent final
validation and cached inspection, NOT full F035 acceptance, a clean-review claim or a production certificate.
All three independent rounds are EXHAUSTED; the last verdict is NEEDS CHANGES. The two final corrections
are tested but NOT independently re-reviewed: IMPLEMENTED-UNVERIFIED/PENDING parent validation and
cached inspection, with no clean PASS claim or fourth round. This writer invoked no reviewer. No F036,
root canonical check, staging or commit is included. Previous root35/mainlint2209/catalog194 results
are PRE-CORRECTION parent evidence, not rerun here.

## Native Adaptation

- Extend the released global Schedule registry and SQLite schema, not the V1 scheduler/router.
- Preserve native `in`, `at`, `every`, conditional `if`/`until`, seeding, permission checks and `ends` accounting.
- Add typed intervals and calendar rules; retain native timezone defaults for old formats. New interval/calendar inputs require a timezone.
- `schedule/time.ts` shares Effect Cron/DateTime calculation between native first/following and registry preview. It rejects shifted DST-gap candidates rather than rewriting cron search; repeated local times fire once. Month-day never clamps.
- Interval cadence uses positive safe-integer units and safe supported-date arithmetic. `immediate` affects only the initial slot, not edits to an existing grid.
- Add revision/anchor/policy fields and retained uniquely keyed occurrence storage. Old rows retain native counters and gain no delivery limit or fabricated delivery backfill. A null legacy anchor projects creation time until an explicit grid edit.
- `limit` and `deliveredCount` are distinct from `ends.times`, `remainingRuns`, `runCount` and check counters. Reducing a limit below accepted/uncertain/admission reservations is rejected; clearing the limit is explicit `null` on update.
- Ordinary and conditional/diagnostic prompts now share native serial queue admission, stable slot identity, guarded activity decisions, durable deferral and actual queue-associated user accounting. Conditional evaluation, authorization and selection stay outside the gate; native diagnostic text and check/stop counters remain independent. Native queue payloads carry approved selection and text, not the former inbox-only diagnostic metadata.
- Startup `latest`, `all` and `none` classify slots strictly before layer acquisition; the exact startup slot remains ordinary due work. Each bounded scan selects at most 32 schedules, ranks original-grid candidates round-robin across Sessions before filling a page, and persists its Schedule-ID cursor before preparation. Up to four Session groups progress independently, with each group's rows serialized. The actual normal `Schedule.run` now admits B beyond 32 due A schedules while one A preparation is held, without a second manual tick. A real file connection closes/reopens with original deferred IDs, updated same-grid text and persisted cursor continuation; this is not an OS crash or clustered execution proof. No guarantee is made for more than four permanently blocked Session groups or arbitrary uncooperative plugins.
- Real pause/resume transitions and grid edits discard deferred rows transactionally; no-op pause and already-done transitions do not. Same-grid edits retain deferrals. Resume uses strictly-next original cadence.
- Removal discards deferred work and retains accepted/uncertain audit without a projection cascade. Deleted-history access needs matching retained Session and bound Location evidence, not merely a caller-supplied Session ID.
- History now checks the live owning Session or retained binding independently of pagination. An empty or past-last page cannot bypass explicit Location scope; deleted history still needs exact bound evidence, including for an empty page.
- The existing Session coordinator owns a short keyed `withAdmission` gate, exposed by process-global SessionExecution. Actual run/wake lookup/start and final idle deletion/successor start use that gate. Execution/cleanup joins and started/settled hooks stay outside it; captured stops compare their exact generation under the gate before joining outside.
- Native QueueStore exposes prepared SQL admission: selected-path ManagedTask module loading, managed-input validation and canonical payload validation happen before the gate. Ordinary submit still flattens that preparation and retains its original strict identity behavior. Schedule calls the SQL callback under the coordinator gate and immediate transaction; it rejects any pre-existing queue receipt without trusted occurrence ownership, even an identical payload. Queue-change effects are collected only after commit and flushed after gate release, before advisory wake.
- Ordinary dispatch rechecks revision, root/archive/managed/retirement/placement, captured Session agent/model/permissions, runtime phase and lease owner/generation/unexpired deadline. Same-owner expiration/reacquisition changes the generation. Conservative committed foreign/recovery evidence is neither proven idle nor qualifying busy. The local gate does not observe another process's uncommitted map start and is not clustered execution ownership.
- Ordinary idle deferral keeps the original slot and reads updated same-grid input on retry. Native admission counters advance only with accepted work; the independent delivery limit reserves accepted/uncertain work. The SQL-only occurrence owner counts actual same-Session queue-associated user messages from both native association orders, once, and completes/discards deferrals on delivery-limit attainment. No provider success or metadata is delivery evidence.
- Bounded reconciliation scans retained accepted/uncertain rows, including orphan schedules. Safe pending entries wake their original payload; native liveness probes run outside SQL and keep a proven live claim accepted without replay. Missing, unknown/dead or ambiguous claims remain uncertain, and queue deletion discards absent qualifying delivery. Delivered facts are never downgraded. Owned-process death, orphan delivery/deletion and independent connection/owner controls are exercised below; no remote cleanup or cluster guarantee is inferred.
- Exact legacy deterministic inbox or materialized-message IDs with an unadvanced schedule are detected in writer SQL. The slot becomes uncertain and the schedule pauses without new queue work, invented selection, trusted association or delivery backfill. Both actual native legacy windows are reproduced; the missing-new-queue control remains.
- Writer admission refreshes current native counters and delivery reservations after preparation. A two-delivery control changes delivery state during selection, preserves native ends accounting, and completes limit 2. Lowering a limit to the already-delivered count completes and discards deferrals. This closes the inspected stale-counter trace without claiming a reproduced over-admission defect.
- Native delivery lookup EXPLAIN on 10,000 retained same-Session occurrences demonstrated a session-history search. Additive migration `20261114180048_schedule_delivery_lookup` introduces `(queue_id, session_id)` lookup; the identical compiled query uses that index afterward and returns the same actual associated user. This is structural query-plan evidence, not a timing/performance-neutrality certificate.
- Creation checks root/archive/retirement/managed/placement eligibility before preparation and again in the insert transaction. Explicit Location scopes are enforced; implicit-global operator scope is not recast as a tenant ACL. Managed-profile native conditional creation is refused.
- F031's dedicated scheduler remains disabled. No source/import metadata becomes execution authority.
- Outer settings/error/legacy-cursor writes now use immediate SQL with revision, native counters/cursor, runtime phase and lease generation/deadline fencing. Semantic tests reproduce and prevent stale settings failures writing through a newer edit or successor lease. Location closure remains available even when selected preparation fails; a real shutdown/error regression no longer adds retry state after disposal.

## Evidence

### Automatic Refresh Correction: Pending Parent Validation

Latest private evidence is `/tmp/opencode/f035-alert.P65W4Ybc`. This is the separately authorized
correction of an unexpected owning-test failure, NOT a fourth review. All3 independent reviews remain
EXHAUSTED, last NEEDS CHANGES; final corrections are NOT independently re-reviewed and parent final
validation/cached inspection/acceptance remain pending. The following sections retain their historical
revision-specific measurements and limitations unchanged.

The diagnostic-only bundle `/tmp/opencode/f035-diagnostic.MqUsbmDX` made no repository edits and
deterministically confirmed the mechanism: a real typed PATCH404 sets the shared manager's action
error; a later native invalidation starts metadata load, which cleared that error BEFORE its GET returned.
A read started earlier could instead overwrite the later action failure when the read itself failed.
The correction adds one local error-owner marker: automatic reads update metadata/readiness without
clearing or replacing an action-owned error. A successful read retry clears its own read failure, while
a new explicit mutation attempt or owner reset clears the previous action outcome. Captured API/scope/
generation/disposal/attempt guards, error classification and single-admission behavior remain intact.
No backend, event suppression, retry/debounce, new service/API/schema/DDL/dependency or TUI change.

The owning Client regression initially records43PASS/3 genuine semantic FAIL on exact frozen production
bytes. Controls cover both reload orders, held list response, later read failure, typed resource versus
authentication action errors, normal auth/unsupported/network read recovery, explicit attempt/reset
clearing and late owner/disposal responses. The new production Web keeper holds forwarding of the
ACTUAL native deletion event until its ACTUAL PATCH404 alert is visible, then releases that event with
the native list response held: the alert disappears on frozen code, and remains DURING/AFTER refresh
after the fix. Native creation invalidation is separately forwarded first. No static404 route, duplicate
manager, production seam, repeated mutation, altered old assertions or sleeps/retry/timeout inflation.

Final-byte Client50cases x10=500PASS/0FAIL/2570assert; complete TUI owners65/0/172assert. Client/App/TUI/
Server/SDK/CLI separate Bun and official types pass. Scoped lint retains one OLD warning/0errors;
Effect-pattern/format/OpenAPI-generated/catalog194/whitespace checks pass. ALL15F035 Web keepers x2=30/0,
including natural resource, clock/selection/confirmation, native interop, editor fences and the explicit
event ordering, max2workers/retries0. Complete Web owner31PASS/5old titlebar-selector FAIL on both source
iterations; E2E typing retains13 outside-file diagnostics/exit2. Wrapper0 is NOT target aggregation.
Earlier full29/6 resource-alert failure, pre-confirmation30/5, resource-only2/0, diagnosticEXIT0 mechanism
characterization, known fullCore recovery failure/qualified runs, null benchmarks and older unknown
terminal/cleanup observations are not erased or neutralized. No unchanged Core/Server suite or benchmark
rerun, full parity, whole-green or operational certificate is claimed.

Only six paths differ from the FINAL candidate: shared Client owner/test, existing Web keeper/native
event fixture and this current guide/ledger prepend. All62 prior bytes/modes were captured BEFORE edits;
the clock/selection/confirmation and R1/R2 fixes remain. All94migrations,46metadata,12generated/hidden
outputs and194identities stay byte-exact; all64crosswalk rows and the complete accepted ledger suffix
remain exact. Fresh evidence seals all61347prior final payloads plus19diagnostic payloads and parent
anchors. Same HEAD/branch, empty staged content, no review/delegate/rootcanonical/stage/commit/F036.

### Final Review3 Corrections: Pending Parent Validation

Latest exclusive0700 evidence is `/tmp/opencode/f035-final.jVA76mkS`, with0600 receipts/logs and exact
CURRENT round2 frozen bytes preserved before editing. Only the two final findings, their existing
owning tests/fixture and current acceptance documentation change; all earlier round1/round2 fixes,
public schemas/generated outputs/194 operations,94 migrations and46 metadata files remain exact.

1. Calendar local-time text must be the COMPLETE five-character ASCII `HH:MM` representation before
   conversion. Empty/missing/extra components, whitespace/coercion lookalikes and a final newline do
   not become a different time. Canonical Calendar still validates ranges/rules; legitimate00:00,
   09:30 and23:59 and interval/cron/preserve/weekday behavior remain. The Client semantic red observes
   thirteen malformed values reach creation before the fix; the complete real TUI save path reproduces
   `09:` mutating the native backend with the exact frozen parser hash. Corrected input keeps the
   visible draft/error, sends no mutation, then valid00:00 create and23:59 same-ID edit work.
2. Refreshed TUI rows reconcile the selected ID without disturbing an existing valid selection.
   Enter edits only an ACTUAL selected row; an empty list does nothing until explicit New. Deleted
   audit/history identity is retained separately from list selection. Actual local deletion and another
   client's native deletion/SSE both reproduce an implicit NEW editor while B remains before the fix.
   Corrected narrow renderer edits B, last-row Enter stays in the empty list, explicit New still works,
   and previously viewed deleted A's captured history remains readable. If A disappears while its
   delete confirmation is open, that obsolete confirmation is cancelled rather than retargeted to B.
   A native-SSE red reproduced retargeting on the initial selection correction, then the same keeper
   passed with cancellation. Save editor-generation fences, same-editor draft behavior and strict
   destructive-confirmation input consumption remain unchanged.

The first three-case TUI red contains TWO genuine selection failures plus a clock-fixture keyboard
error; it is not three certified product reds. A later corrected-key proof uses exact frozen parser
bytes and records the actual `09:` mutation. The intermediate green has two passing selection controls
but a clock-control fixture failure: lowercase key names were text, not native End/Backspace actions.
Only the new fixture was corrected to native keys; no sleeps, retries or timeout increases were added.

Final source: Client35 cases x10=350PASS/0FAIL/1220assert; complete TUI65/0/172assert; Server5/0/104assert.
Client/App/TUI/Server/SDK/CLI each pass separate Bun and official types. Scoped lint retains only one
unchanged runtime-keeper warning/zero errors; format, OpenAPI/catalog194 and whitespace pass. Complete
production-built Web owner after the confirmation-preservation control is29PASS/6FAIL: five old
titlebar-selector failures PLUS another-client resource-error presentation did not expose its alert.
The earlier pre-confirmation run was30/5. A separate final-byte resource-only diagnostic passes2/0;
it does NOT replace, resolve or establish neutrality for the full-run failure. No unrelated source or
assertion was changed to make that keeper green. Selected eight keepers x2=16/0 at max2workers/retries0
on final bytes. E2E13outside-file diagnostics remain exit2; wrapper0 is not child aggregation.
No unchanged Core suite or benchmarks rerun for this local Client/TUI correction. Parent recovery
failure/qualified runs, previous whole Web27/5, null benchmarks and old uncertain receipts stay honest.
Final corrections are NOT independently re-reviewed; exhausted3/3 and parent acceptance pending.

### Historical Review2 Corrections

Latest exclusive private evidence is `/tmp/opencode/f035-review2.Oy2QACGN`. Only the three verified
round2 findings and their owning tests/authorized preview generation change. All five round1 fixes
and their tests survive. Two rounds used, last verdict NEEDS CHANGES; no final review or acceptance claimed.

1. Timing-grid edits now reject a recalculated first due STRICTLY beyond the retained native end,
   using the existing creation diagnostic and the same immediate transaction. Rejection occurs before
   deferred discard/row mutation; originalID/cursor/payload/counters/history remain exact. Actual Core
   ordinary/if/until cases reproduce the pre-fix active-after-end edit, then prove atomic refusal,
   valid-before and equality-at-end controls. Actual native HTTP update covers all three modes too.
   Native until expiry notifications, delivered limit and independent admission counters are unchanged.
2. Pure PreviewInput adds optional `conditional` context, shared by canonical Protocol/Server and both
   generated clients. It selects the existing15-second conditional timing minimum ONLY for calculation,
   with no check execution/authorization/host access. Ordinary preview/create minimum remains60seconds.
   Default native until30seconds and15/30second conditional controls pass Core, actual HTTP through BOTH
   SDKs and shared manager preserving native when/anchor; ordinary15/30 and conditional14 reject.
   Native Protocol -> Client -> CLI generation ran twice, all12outputs/manifests byte-identical; all194
   identities and other operation shapes remain unchanged. No hand-edited generation, DDL or dependency.
3. Production-built Web selects daily02:30 America/New_York around simulated native server time
   2026-03-07T08:00Z. The ACTUAL private serving child calculates the calendar response: March9-13
   06:30Z, skipping the nonexistent spring-gap date. The visible five instants equal that exact HTTP
   response AND a direct native SDK calculation. No synthetic returned list/client DST algorithm.
   This missing-coverage characterization passed initially; no UI bug or artificial red is claimed.

Genuine semantic reds are retained for end edits and conditional minimum preview. One initial native
HTTP test matcher lacked an async wrapper, and one new Core test passed a bare SessionID instead of
the native list options; these are separately classified fixture/type failures, not product reds.
Final sealed-source Core607/0/4120assert across13files (seed350223), selected risk70/0/580assert with
990filtered over10repetitions, Client17cases x10=170/0/440assert, Server5/0/104assert, TUI65/0/172assert,
Schema16/0/114assert and Protocol10/0/17assert. Nine packages' separate Bun and official types pass;
Effect/format/storage/OpenAPI/catalog194/whitespace pass; one OLD runtime-keeper spacing warning remains.

Complete built Web owner27PASS/5old titlebar-selector FAIL; eight selected keepers x2=16/0 at max2
workers/retries0. E2E13outside-file diagnostics remain exit2. The Web wrapper0 does NOT aggregate its
failed child targets. Parent pre-correction Core602/1 versus qualified602/1filtered, all older full/
qualified runs, previous Web26/5, benchmarks0/3/null and unknown cleanup receipts are not erased or
called neutral. Parent root35/mainlint2209/catalog194 remains PRE-CORRECTION evidence. Status pending
parent validation and final independent round3/3, not a clean-review or operational certificate.

### Historical Review1 Corrections

Fresh private evidence is `/tmp/opencode/f035-review1.nhCS6B8F`, with a0700 exclusive directory and
0600 command receipts/logs. Frozen source and before bytes match the parent's full-candidate intake.
ONLY the five reviewed behaviors and owning tests change; public contracts/generation,94migrations,
46metadata files and194operation identities remain exact. Round1 NEEDS CHANGES is not a clean verdict.

1. Same-grid selector/deferral edits: the actual existing deferred occurrence now atomically becomes
   skipped when revised admission no longer permits deferral. ID/original time/creation identity remain;
   the conditional conflict update touches only unassociated DEFERRED rows, never accepted/uncertain/
   delivered. Actual coordinator tests cover disabling deferral, switching to busy, opposite state
   afterward/no original replay, plus still-valid idle deferral. Native limits/counters remain unchanged.
2. Editor identity: Web and fullscreen TUI separately fence the save receipt by EDITOR generation,
   not field-edit generation. After held post-save reload, choosing B invalidates A's late identity;
   actual subsequent HTTP updates target B, not A. Starting another new editor also increments that
   generation. Same-editor new text still keeps the create acknowledgment's ID/revision, preserving
   the existing pending-create keeper rather than suppressing every receipt after any text change.
3. Preview anchor: the shared Client passes the stored anchor on unchanged timing grids, including
   immediate-only interval edits and equivalent native unit durations. Changed grids omit that anchor.
   Exact generated request bodies and actual native server09:07/09:00 cadence controls produce09:15
   (immediate false AND true), while changed30minute cadence previews09:37. No client cron/clock engine.
4. Weekdays: blank/whitespace-only tokens are rejected BEFORE numeric conversion, including leading/
   trailing/double delimiters. Legitimate Sunday0 and whitespace around actual numbers remain valid;
   existing schema validation remains. Actual Web/TUI show the error, preserve the draft and make no
   backend mutation; six invalid-token controls and a Sunday control exercise the shared boundary.
5. Resource errors: generated typed Schedule/Session/Location-not-found errors remain resource errors,
   not missing-capability status. Another native client deletes the record; actual HTTP/SDK and both
   production managers show Schedule not found, retain capability and never automatically replay the
   mutation. Existing missing-route/old-contract/disabled/auth/network boundaries stay distinct.

Every finding has intended semantic red evidence; the editor fixture's initial syntax error is
separately retained as a fixture failure, not a product red. Final sealed-source results: Core603/0/
4077assert across13 complete owners, plus selected new cases30/0/150assert over10 repetitions;
Client15cases x10=150/0/400assert; Server5/0/63assert; TUI65/0/172assert. Separate Bun and official
checks pass all nine affected packages; scoped Effect/format/storage/OpenAPI/catalog/whitespace pass.
Only one old runtime-keeper spacing warning remains in this10-file lint scope; new diagnostics fixed.

COMPLETE built Web owner26PASS/5FAIL retains the old titlebar search failures. Six correction/owner
keepers pass12/0 at two workers/retries0, including both A/B surfaces, weekday validation, resource
errors, old-server ownership and pending-create edits. E2E13 outside-file diagnostics still exit2.
The Web wrapper exits0 WITHOUT aggregating these known failures; individual receipts remain decisive.
Parent fullCore599/1 versus qualified599/1filtered, previous Web22/5, null benchmark0/3 before/after,
F024 veto and all older failures/unknown cleanup receipts remain; writer greens do not prove neutrality.
No root check/reviewer/Git write was run. Status remains pending parent validation and next review.

### Automatic Restart Proof Strengthening

Latest evidence is `/tmp/opencode/f035-auto-restart.hn3KOeMp`. Only the serving-restart fixture,
owning test and two acceptance documents change from the previous sealed candidate; every other
implementation/generated/storage/dependency byte is retained. This is characterization/proof
strengthening, NOT a new production bug, semantic TDD red or runtime fix.

BOTH actual serving children now fork the real scoped `Schedule.run` loop. There is no manual tick
or second scheduler. A pre-registered native `schedule.changed` stream reads the committed original
slot0 and persisted cursor, then releases a Deferred only when its expected deferred/accepted status
is visible. First-child drain waits until the loop has durably deferred the original occurrence.
Replacement starts its native loop after real recovery/awaitIdle, waits for that SAME committed slot
to be accepted, then explicitly resumes the intentionally restart-paused native queue. Actual user
materialization and counter-once assertions remain. Complete logs identify both automatic boundaries,
readiness `scheduler: native-run`, unique token/PIDs and two actual SIGKILL exits/joins per proof.

Final-byte COMPLETE Server schedule+restart owners pass5/0/55 assertions; automatic restart repeats
pass5/0/70 assertions. Server Bun and official types, scoped lint0warnings/0errors, format and
whitespace pass. The sole new nonzero is a fixture import of a package not exposed to Server; the
child exited1 and was joined. It is not a product red; the fixture now uses its existing native DB
reader with no dependency change. Previous Core600/UI results were NOT rerun for this test-only slice.
All prior non-greens,27 failed targets, early dangling-process uncertainty and the non-aggregating Web
wrapper remain retained. Simulated wall time0/60000 and live readiness/sleep are unchanged; timeout,
retry and cleanup policy are not inflated. This is still not compiled/released CLI Serve or a Windows/
real-provider certificate. Parent owns full candidate validation/reviews0of3/root/commit.

### Final Phase3 Candidate

Fresh evidence is `/tmp/opencode/f035-final-ui.imuYqIGb`. The following closes the concrete remaining
engineering list from the prior UI handoff; prior sections remain historical evidence, not new claims.

- An owned loopback serving child builds the native `createRoutes` graph with real SessionExecution,
  QueueRuntime, projections, Schedule and file SQLite. Config global/system/project/Claude sources,
  model fetching and watchers are explicitly replaced/disabled; the LLM is synthetic. It drives an
  actual busy execution, persists an original idle-deferred slot/policy/cursor, then uses native drain
  and restart ownership. The parent verifies HTTP state, kills only the token/PID-verified child handle
  and joins its exit. A replacement serving PROCESS opens the SAME file, runs native recovery to idle,
  admits the SAME original slot and materializes exactly one qualifying queue-associated user/counter.
  Lease clock 0 -> 60000 is explicitly simulated; process termination and separate PIDs are real.
  This source-owned native serving entry now runs scoped native `Schedule.run` in both children,
  without manual ticks; it is NOT a compiled/released `opencode serve`, Windows or real-provider certificate.
- Minimal public ephemeral `schedule.changed` contains only Session identity and tells clients to
  refetch. Registry writes and dispatch notifications publish AFTER their transaction/gate has released;
  actual delivery also uses existing native queue/inbox invalidations. No Bus publication was inserted
  into SQL accounting. Both production managers stay open and automatically observe real native SSE
  changes in BOTH directions, without manual refresh, a client execution timer or a parallel registry.
- A create receipt now becomes the editor's stable ID/revision even if the user edits while its
  acknowledgment is held. New edits remain visible; a second save updates that SAME record rather than
  making a duplicate. A real server-tab switch while an old mutation's401 is pending closes/disposes
  the old owner; the new server's draft/error/loading state is not overwritten by old completion.
  The entry captures hydrated scalar Session placement before lazy imports. Late preview errors after
  draft edits and history errors after dialog disposal are also exercised in actual production UI.
- TUI prompt input is a native multiline textarea. A two-line prompt round-trips through the actual
  backend and Web edit unchanged. Advanced native timing/if/ends are visibly presented and retained by
  partial Web/TUI edits. Both managers page populated captured audit and retain access after deletion.
  Those21 audit rows are deliberately SYNTHETIC presentation fixtures, NOT runtime-delivery evidence.
- Actual Web widgets create daily, selected-weekday, month-day, last-day and five-field cron records,
  with explicit UTC and shared server preview. Existing interval, immediate/delayed, state, hidden
  deferral and distinct delivery-limit behavior remains covered at native/runtime and UI boundaries.
- All NEW scoped lint warnings are resolved. Five diagnostics remain in unchanged bookmark/runtime
  keeper/helper lines; these were not gratuitously reformatted. Scoped lint is not wholly warning-free.

Final-source complete owners: Core600/0 across13 files (seed350215); Server5/0 including real serving
restart, plus3 restart repeats; Schema event owners16/0; Protocol10/0; Client5cases repeated50/0;
TUI command-selection3cases repeated30/0 and native Dialog owners62/0. Separate Bun and official
types pass in Schema/Core/Protocol/Client/App/TUI/Server/SDK/CLI. Effect/simplification, format, native
storage, OpenAPI/catalog194 and whitespace checks pass. Protocol -> Client -> CLI generation ran
twice for the advisory event with identical12 outputs/manifests; all194 operation identities remain.

The COMPLETE production-built command-palette owner is22pass/5FAIL, the same five missing titlebar
Search sessions selectors, not a full-green or neutrality claim. The six new keepers pass12/0 across
two repetitions, max2workers/retries0, on final source. E2E typing retains13 outside-file diagnostics.
Unchanged prior before/after benchmarks remain0/3/null. Parent's PRE-UI full599/1 recovery failure and
qualified599/1filtered remain distinct; writer600/0 does not erase them. All fixture/generation/tooling
nonzeros, earlier incomplete receipts and bounded cleanup observations are classified in the handoff.

The finite engineering list is implemented/proven at these boundaries. Parent still owns canonical
root validation, independent reviews0of3, cached inspection and any commit. Operational limits are
unperformed Windows/released packaging/real-provider/deployment and foreign uncommitted ownership,
not ordinary implementation TODOs relabeled unavailable. F024 veto/F031 dedicated deny and disabled
scheduler/F027 retirement/E2E13/null benchmarks remain unchanged.

### Historical Production UI Slice

Fresh evidence is `/tmp/opencode/f035-ui.CFWWXZeE`. Production Web management is reachable from the
native Session command palette and `/schedules`; the full-screen TUI uses its native Session command.
Both render the shared management contract, typed timing/timezone/policy/limit fields, server preview,
revision-aware partial edits, pause/resume, strict confirmed deletion and paged captured audit. Native
conditions and stop fields are not flattened into the common form. No client scheduler is added.

The production-built keeper drives Web create, TUI edit/pause/history and strict-confirm cancellation,
Web delete, TUI create, then Web idle/defer editing against ONE actual native ServerProcess child and
SQLite database. Stable IDs and native payloads are asserted in both directions. The TUI is resized to
44 columns; the reverse Web edit runs at 390 pixels with English RTL. This is actual UI interoperability,
not the earlier two-SDK fixture. These children serve real native routes but are NOT yet a restart or
deferred materialization proof. Every verified server child is terminated by its owned handle and joined.

Semantic reds cover absent native entrypoints, mutation after unsupported capability, redirection to a
new server before UI disposal, malformed old preview contracts, and Ctrl+C escaping TUI destructive
confirmation. The controller now fences the proven API/placement generation before any mutation;
late success/error/finalizers and preview responses are guarded. TUI confirmation consumes unrelated
raw keys before global app-exit dispatch. Network/auth failures are distinct from unsupported capability.
Refresh is explicit and on reconnect/focus, not an execution timer. Cross-client push invalidation is
still unfinished, as are pending-edit acknowledgment races and the complete UI audit/advanced-field matrix.

Final owning evidence: Core thirteen complete files 600/0; Server schedule 4/0; shared client manager
five cases repeated ten times 50/0; complete TUI command-selection owner 3/0, repeated 30/0. New built
Web keepers pass four executions at two workers/retries zero, repeated after the serving-fixture type
correction. The COMPLETE command-palette owner is NOT green: 18 pass / 5 fail, all five waiting for
the existing titlebar Search sessions selector. Earlier F010 ledger evidence records the same selector
symptoms; this does not establish F035 neutrality. No unrelated assertion was changed.

Separate Client/App/TUI/Server Bun and official checks pass after correcting the new serving fixture's
generic environment inference. App E2E typing retains thirteen diagnostics outside this change after
correcting the new RTL DOM typing assertion. Scoped lint reports 45 warnings / zero errors, including
new spacing/type-assertion warnings; this is not a clean lint claim. Effect, storage, OpenAPI, catalog194,
format and whitespace checks are retained. Unchanged production entry benchmarks BEFORE and AFTER
both fail 0/3 with null metrics: missing Home trigger and original stable-timeline predicates. Their
default retries/predicates are untouched; no fabricated timings or performance-neutrality claim follows.

Phase3 remains INCOMPLETE: actual serving-process restart with original deferred slot/cursor/policy and
qualifying native user/counter once; automatic cross-client invalidation; pending-edit/route/disposal
keeper completion; multiline TUI prompt polish; advanced hidden-field/history paging presentation proof.
These are concrete engineering tasks for the SAME writer, not platform unavailability or an external blocker.
Parent's prior full599/1 recovery failure and qualified599/1filtered remain PRE-these-bytes evidence.

### Prior Phase 3 HTTP Slice

Fresh evidence is `/tmp/opencode/f035-phase3.9MYUKX4p`. Additive experimental operations are
`PATCH /api/experimental/schedule/:scheduleID` (`experimental.schedule.update`),
`POST /api/experimental/schedule/preview` (`experimental.schedule.preview`) and
`GET /api/experimental/schedule/:scheduleID/history` (`experimental.schedule.history`). All 191 prior
method/path/operation identities remain; the catalog now contains 194. Native Protocol -> Client -> CLI
generation passed twice with identical bytes, including hidden codegen manifests. Generated files were
not edited manually. An initial client generation failed because a decoded DateTime query field was
structurally recursive; the query now uses its canonical encoded numeric schema, converted once by the
handler. The failed generation and correction remain in complete raw receipts.

The later `sealed-*` attempt also retains a test-fixture failure: a new edit assertion expected native
creation-only `lastOutput` to persist in registry reads, although no native storage field exists for it.
The assertion now checks the stored condition, timing, stop constraint, counters and outcome instead;
the original creation-output assertion is unchanged. The sealer refused this unclassified failed run
before producing an index. The authoritative `verified-*` repeat then passed every target. All failed
owner/repeat/aggregate/seal receipts remain, not relabeled as a production fix or lost terminal.

Update is partial, preserves native conditions/stops and accepts an optional expected `revision` checked
inside Core's immediate transaction. A stale edit returns a typed invalid-request error instead of
overwriting a newer edit. History requires the existing native placement scope fields and compares them
with live/retained Core binding even on empty pages. Live targets still require schedules enabled;
deleted targets can expose only matching retained audit, not acquire execution authority or recreate a
schedule. The existing dedicated managed gateway grants no new schedule route.

The complete Server schedule owner passes four tests, repeated ten times (40 executions / 410 assertions).
Both generated SDKs operate on the SAME native handler and database: policy/limit clearing, native ends,
server DST preview, pause/delete and paged captured audit round-trip. The pagination fixture inserts
synthetic retained rows solely for HTTP presentation; it is not a new runtime-delivery proof or a claim
that Web/TUI components exist. Auth refusal, invalid zone, stale revision and foreign empty deleted
history are observed. Existing native conditional HTTP checks remain. Server options now forward the
existing Core Config global/system switches so private native serving fixtures explicitly disable
ambient sources; schedules, model fetch and watchers use explicit private/offline configuration.

Final runtime selection: 600 pass / 0 fail / 4,062 assertions across thirteen complete owners twice,
seed 350212. Schedule/store repeats: 1,180 pass / 4,980 assertions. Protocol: 10 pass / 17 assertions.
Schema/Core/Protocol/Server/Client/SDK/CLI each pass separate Bun and official types; scoped lint,
Effect, format, native storage, OpenAPI, catalog (194) and whitespace checks pass. No DDL changed.
The parent's PRE-this-slice full seed350211 result remains 599 pass / 1 fail / 4,070 assertions,
with the unchanged pre-start recovery probe expected 1/got 0; its qualified 599-pass/1-filtered run
and Core/Server official checks are separate evidence. Writer greens do not erase that failure or
establish full-suite neutrality. Parent's earlier full 557/1 and 408/1 and all prior limitations remain.

This prior API-only handoff is superseded by the production UI slice above. Its HTTP and generation
evidence remains unchanged; the remaining concrete Phase3 work is listed in the current section.

### Historical Phase 1 And 2 Evidence

Phase 1 private evidence: `/tmp/opencode/f035-phase1.Nij6XIML`. `HANDOFF.md`, command receipts, raw combined logs,
generated-byte comparisons, preservation comparisons and canonical mode/hash manifests accompany intake.

The final `validation-intake` series passes both `bun typecheck` and `bun run typecheck:tsc` separately
in Schema, Core, Protocol, Client and CLI. Core owners are `schedule.test.ts`, `tool-schedule.test.ts`,
`database-migration.test.ts` and `database-compatibility.test.ts`: 159 distinct tests, 1,745 assertions,
zero failures, repeated on identical final source bytes. Schedule's 47 cases also pass ten repetitions
(470 executions, 2,020 assertions). This is not the full Core suite.

Scoped oxlint, both Effect scans, format, whitespace, native storage check, OpenAPI check and catalog
check pass. Protocol -> Client -> CLI generation was repeated byte-identically; catalog remains 191
operations. New HTTP update/history/preview operations belong to Phase 3. All 92 prior migrations,
package metadata and lockfiles remain unchanged; the sole additive migration is
`20261114144445_recurring_schedule_foundation`.

Semantic reds were observed for shifted spring time, archived-target acceptance, typed timing rejection,
and same-grid deferral loss. Early DST/foundation combined logs have a runner file-offset defect;
terminal transcripts show the intended failures, but those two stored raw logs are not certified complete.
Later runs use one shared file descriptor. An initial validation-wrapper hash error lacks a dedicated
process receipt; it is explicitly classified in the handoff, not silently promoted to successful proof.

Phase 2 private evidence: `/tmp/opencode/f035-phase2.M4rYxfoH`. Its fresh runner constructs an allowlist
environment and shares one stdout/stderr descriptor. The native execution and queue-runtime graphs
explicitly replace Config sources, Models fetching and Watcher; synthetic SQLite/runner/LLM fixtures
are used. Pure coordinator and SQL-store owners do not resolve those Location services.

`owners-final` and `owners-repeat` each pass 409 tests across eight complete owners with 3,237 assertions
and seed 350202: schedule, schedule tool, migration, compatibility, coordinator, execution, queue store
and queue runtime. The 100 schedule/coordinator/queue cases also pass ten repetitions (1,000 executions,
3,960 assertions). This is not the full Core suite or proof of the unfinished scheduler runtime.
Core, Server, SDK and CLI each pass separate Bun and official typechecks; scoped nine-file lint,
four-source-file Effect scans, format, storage, OpenAPI, catalog (191) and whitespace checks pass.

New semantic reds are retained: an idle admission failed to block a competing wake; foreign empty
history succeeded; and queue submit ignored occurrence rollback/association refusal. Each has a
complete combined log and terminal receipt, followed by passing owning tests. The expected negative
migration diagnostic remains inside a passing test. No retry or timeout inflation was used.

No Phase 2 schema, DDL, public transport, package metadata or generated output changed. The 93 current
migration modules, including the generated Phase 1 increment, remain exact; the original 92 still match
HEAD. Phase 1's repeated Protocol -> Client -> CLI generation proof remains unchanged; this increment
requires no new generation. Prior evidence and parent intake files remain read-only.

The parent independently recorded a full eight-owner run on the preceding increment with seed 350203:
408 pass / 1 fail / 3,245 assertions. The sole failure was the unchanged
`authorized pre-start recovery parks on drain without another warning or provider probe`, probes expected
1 but received 0. A qualified negative-name-pattern run passed 408 tests / 1 filtered / 3,240 assertions.
The same symptom is historical F033 evidence, but this run does NOT establish F035 neutrality. That
fixture is not changed, skipped or weakened here; all parent logs remain read-only.

Continuation evidence: `/tmp/opencode/f035-runtime.fQgu52Db`. Ordinary Schedule dispatch now exercises
the actual coordinator gate, immediate QueueStore admission/occurrence/cursor callback and native
user-delivery projection/association hooks. The complete twelve owners include the earlier eight plus
projector, prompt, retirement and genuine managed-Task owners. Two seed-350204 runs passed 540 tests /
3,783 assertions each; schedule/store risk cases passed ten repetitions, 760 executions / 3,450 assertions.
Core/Server/SDK/CLI passed separate Bun and official checks; scoped lint, both Effect scans, storage,
OpenAPI, catalog (191) and whitespace checks passed. A formatter check failed after the initial write:
the retained second-pass diff is whitespace-only around a chained generic SQL call. Final-byte repeat
receipts, rather than this earlier run alone, govern the seal. No new public schema or DDL means no new
generation; exact previously repeated generated bytes and all 93 migration modules are compared again.

New semantic reds are retained for old inbox dispatch instead of atomic queue reservation, activity
change plus preparation error, missing deferred retry, actual user delivery accounting, and an advisory
wake incorrectly relabeling an already-committed admission. Initial missing OpenAIChat export and
missing fixture SessionExecution output were test-fixture errors, not semantic reds. Early Core type
failures, the eleven old-inbox owner assertions, formatter failures and every terminal receipt remain
classified, not erased. Ordinary inbox-specific assertions now inspect actual queue slots and native
materialization; the obsolete simulated non-atomic inbox/cursor crash test is replaced by a missing
accepted queue receipt that must remain uncertain without recreation. This is not proof of an OS crash
or of migration reconciliation for legacy inbox-only crash windows. That prior limitation is superseded only by the conservative legacy-window tests below, not by a conversion or replay guarantee.

Current continuation evidence: `/tmp/opencode/f035-completion.1x9kwnHR`. The native conditional branch
now shares the actual atomic dispatch path. Quiet deferred checks consume their original slot once;
native stop constraints complete skipped slots without consuming delivery/native run allowance. Both
legacy pending and materialized input windows refuse duplicate new admission. Startup graph-reopen
policies, bounded batches, live native queue claims, two deliveries during preparation, lowered limits,
before/after-commit cancellation, and a genuine reserved/projected managed-child refusal are exercised.
The latter uses real native capability fixtures; it does not isolate membership from the child guard.

The actual queue runtime/materializer also accepts a captured scheduled payload, changes defaults,
and reaches the synthetic LLM with the original model/variant. Both success and model failure retain
exactly one real user delivery and complete limit 1. The fixture now uses actual coordinator `awaitIdle`.
These are native graph tests, not OS-process crashes, external-provider calls or installed-service tests.

Final receipts and exact counts are listed in this continuation's sealed `HANDOFF.md`; do not infer a
complete Phase 2 acceptance from the prior owner counts. The parent's full seed-350203 failure and
qualified seed-350205 539-pass/1-filtered run remain distinct evidence. The parent's first ordinary audit
tool failed on the commands object shape before its corrected producer succeeded; this was tooling,
not a source defect. Original incomplete Phase 1 logs and missing wrapper receipt remain disclosed.
The original 92 and previously generated foundation migration remain byte-exact; only the new native
index increment is added. The upgrade fixture now selects the explicit foundation-ID prefix, not
`slice(0, -1)`. No public schema or HTTP change requires Protocol/Client regeneration this increment;
previous repeated generated bytes, metadata and catalog are checked again.

Current final-byte owner evidence is 558 pass / 0 fail / 3,857 assertions across twelve complete files,
twice with seed 350206. Schedule/store risk repetition is 910 executions / 0 fail / 3,950 assertions.
These counts were repeated on the final source after the fixture-only context typing correction;
the `verified-*` series, not the earlier failing typechecks, governs the handoff. The first outer 120-second command
deadline interrupted the initial validation batch/risk repeat, leaving two explicitly incomplete terminal
receipts. Owned-PID inspection found those recorded processes absent; no signal or broad cleanup was
used. A new full batch with a sufficient outer deadline is separate evidence, not a test timeout increase.
Core Bun and official types initially exposed fixture context typing (plus initial mock contract and
branded assertion errors); these failures are retained. Materializer proof first had an omitted synthetic
text-event ID and assumptions about user-message/request shapes; those are fixture mistakes, not reds.

Runtime-proof continuation: `/tmp/opencode/f035-runtime-proof.1UzZoa2E`. Semantic reds reproduced
global serial dispatch blocking independent Sessions and a saturated cursor, stale settings errors
overwriting newer revision/lease state, and selection failure adding retries after real Location shutdown.
Bounded Session grouping, pre-preparation cursor rotation, fenced outer writes and retaining the closure
predicate correct those cases. Actual scheduled gate-wait cancellation and admission-before-start controls
pass. Separate private file connections commit execution and lease evidence on both sides of admission.
Real file graph close/reopen retains original deferred IDs, edited same-grid text and cursor continuation.
An uncertain orphan establishes actual associated-user delivery after schedule deletion; later message
deletion never downgrades it. Native queue deletion discards without resurrection. Linux identity proof
is capability-gated; portable unknown-owner/no-replay coverage is unconditional. Windows is not executed.

The parent's latest full twelve-owner seed-350207 run is **557 pass / 1 fail / 3,865 assertions**: the
unchanged pre-start recovery probe expected 1/received 0. Qualified evidence is 557 pass / 1 filtered /
3,860 assertions; official Core types passed. Earlier full/qualified evidence remains distinct. The writer's
first continuation owners passed 572 twice and risk repeats passed 1,050, but Core types found six fixture
errors (closed layer dependencies, awaitIdle arguments, error channels and skip API). These are corrected,
not erased. An earlier owner exposed yielding the awaitIdle function rather than calling it. Final-byte
receipts in the fresh handoff govern current validation. No public schema or DDL changes this increment.

The `final-*` series passes twelve complete owners twice with seed 350208: **576 pass / 0 fail /
3,928 assertions** each. Schedule/store risk repeats pass 1,050 executions / 4,520 assertions; selected
actual-runtime lifecycle/materializer cases pass 60 executions / 300 assertions. Separate Bun and official
Core/Server/SDK/CLI checks, scoped lint/Effect/format/whitespace, storage, OpenAPI and catalog (191) pass.
This remains a bounded Phase 2 increment, not full Core/Phase 2 acceptance or neutrality against the
parent's retained 557-pass/1-fail full run. All 94 migration bytes and prior public generation stay exact.

## Contract Crosswalk

`Executed` means only the stated owning boundary was exercised. `Partial` is incomplete acceptance.
`Later` identifies unperformed work, not acceptance. Runtime `Executed` is bounded native evidence,
not a production or all-platform certificate. `Partial` names the unperformed integration boundary.
`Unavailable` explicitly identifies unperformed evidence.
There are exactly 12 C, 40 A and 12 D rows below. Owned OS crashes and native source-owned serving
restart are real; compiled/released Serve, Windows and real providers are not certified.

| ID   | Status   | Executed boundary and remaining obligation                                                                                                                                                                           |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-01 | Executed | Native registry/HTTP/SDKs and source-owned serving PROCESS restart on the same SQLite file retain policy/slot/cursor and one actual user delivery. Not compiled Serve.                                               |
| C-02 | Executed | Immediate/delayed slots, units, anchored arithmetic, bounded catch-up and native admission/reopen owners pass.                                                                                                       |
| C-03 | Executed | Daily/weekday/month-day/last-day, leap day, DST gap/repeat and native cron timing owners pass. Native old-format timezone defaults intentionally retained.                                                           |
| C-04 | Executed | Actual coordinator start/admission orders and busy-to-idle resampling, including selection failure, choose final activity. Idle without deferral skips once.                                                         |
| C-05 | Executed | Original deferred IDs and same-grid edits survive actual file close/reopen; only idle defers, and native awaitIdle drives subsequent admission.                                                                      |
| C-06 | Executed | Strict startup latest/all/none, exact startup boundary, retained remainder and real file cursor continuation tested; ambiguous owned-process receipts are not replayed.                                              |
| C-07 | Executed | Native slot/queue/cursor admission, forged-ID refusal, missing receipt, killed owner, in-transaction rollback and committed user/counter recovery tested.                                                            |
| C-08 | Executed | Actual phase/disposal/retirement, held settlement/successor, queue-operation/Job/SQL inversion and two live file-backed Schedule owners tested. No clustered ownership claim.                                        |
| C-09 | Executed | Actual materializer uses original model/variant after changed defaults; process replacement retains original ID and text. No real provider is called.                                                                |
| C-10 | Executed | Actual production managers, both-direction automatic native SSE interop, pending acknowledgment/server disposal, multiline/advanced/paged/deleted audit and typed timing widgets exercised.                          |
| C-11 | Executed | Two native user deliveries, skip/defer independence, reservations, limit edits, model failure and coupled user/counter OS-crash boundaries tested.                                                                   |
| C-12 | Executed | Native if/until authorization, seeded state, retry/expiry text and independent stops remain; real pending checks across shutdown/drain/retirement admit nothing.                                                     |
| A-01 | Executed | Upgrade/file reopen plus separate owned native serving-process replacement preserves registry and original deferred identity/cursor; subsequent native recovery/admission/materialization counts once.               |
| A-02 | Executed | Missing/archive/retirement/root and explicit scope barriers refuse durable creation; genuine membership is checked distinctly before the child guard.                                                                |
| A-03 | Executed | Typed units and shared interval calculation verify delayed anchor-plus-interval.                                                                                                                                     |
| A-04 | Executed | Immediate original slot is subject to the same real coordinator gate and competing-start controls.                                                                                                                   |
| A-05 | Executed | Delayed delivery and all-policy continuation preserve original slots; resume selects strictly-next original grid.                                                                                                    |
| A-06 | Executed | All four units, zero/unsafe amount and supported-date overflow refusal tested.                                                                                                                                       |
| A-07 | Executed | Daily calendar preview and shared creation calculation tested.                                                                                                                                                       |
| A-08 | Executed | Selected weekday preview returns only selected days.                                                                                                                                                                 |
| A-09 | Executed | Month-day 31 skips February rather than clamping.                                                                                                                                                                    |
| A-10 | Executed | Last-day rules cover non-leap February and leap February.                                                                                                                                                            |
| A-11 | Executed | Existing shifted spring 02:30 expectation corrected after intended red; nonexistent day skipped.                                                                                                                     |
| A-12 | Executed | Existing New York fall-back cases continue to select a single local occurrence.                                                                                                                                      |
| A-13 | Executed | Shared native engine validates five-field cron and computes preview/first/following; actual typed Web cron form requests server preview and persists the native record.                                              |
| A-14 | Executed | Always dispatch uses native serial admission without an idle/busy selector; conditional and ordinary owners retain queue backpressure.                                                                               |
| A-15 | Executed | Real execution settles while selection is held; final idle state records skipped original slot, with no admitted payload.                                                                                            |
| A-16 | Executed | Real busy execution plus idle-only/defer=false skips once; actual awaitIdle and another tick never replay the skipped slot.                                                                                          |
| A-17 | Executed | Start during selection defers original slot; actual file graph reopen accepts edited same-grid text once.                                                                                                            |
| A-18 | Executed | Busy-to-idle resampling wins whether selected preparation succeeds or throws; no queue receipt or failed-selection slot consumption.                                                                                 |
| A-19 | Executed | Actual start-before-admit/admit-before-start, held terminal settlement and coalesced successor preserve final activity until native awaitIdle.                                                                       |
| A-20 | Executed | Changing selector away from idle normalizes hidden deferral without overwriting action/native counters.                                                                                                              |
| A-21 | Executed | Latest discards strictly older missed slots; latest missed and exact startup remain separate candidates after fresh graph acquisition.                                                                               |
| A-22 | Executed | All preserves original-grid ordered remainder; Session-ranked page32/four groups reaches B during held A in actual run and persists file-reopen cursor.                                                              |
| A-23 | Executed | None records missed-slot discards, not exact-startup discard, and continues future anchored grid.                                                                                                                    |
| A-24 | Executed | Owned child is killed/joined after actual admission before advisory wake; replacement reuses original queue ID/text and materializes exactly one user. Missing/uncertain never recreated.                            |
| A-25 | Executed | Registered native projector barrier sees user+counter writes before commit; kill rolls both back. Separate committed-boundary kill/reopen retains exactly one without downgrade/replay.                              |
| A-26 | Executed | Two live Schedule services on independent file connections: unexpired owner excludes other admission; simulated expiry/takeover fences old held preparation. No cluster claim.                                       |
| A-27 | Executed | Actual shutdown/drain/retirement controls plus a real Location layer initializer exception before predicate capture test current-owner backoff versus newer revision/successor lease.                                |
| A-28 | Executed | Retirement during selection/check denies new work; native target deletion retains uncertain audit and never recreates schedule or queue.                                                                             |
| A-29 | Executed | Native pause/no-send/resume controls plus deferred transition/no-op/original-grid cases pass.                                                                                                                        |
| A-30 | Executed | Schedule removal discards deferrals but retains accepted/uncertain; later associated user establishes delivery, message deletion never downgrades it, queue deletion discards safely.                                |
| A-31 | Executed | Actual pause/remove/grid update while preparation held yields no old receipt; same-grid input survives file reopen and accepted payload remains immutable.                                                           |
| A-32 | Executed | Accepted/uncertain lower-limit refusal, explicit clearing, two actual deliveries, skip/defer independence, native stops and model-error accounting tested.                                                           |
| A-33 | Executed | Actual materializer uses original captured model/variant after defaults change; accepted occurrence and queue identity stay unchanged.                                                                               |
| A-34 | Executed | Genuine native Task capability fixture observes membership refusal before projected-child guard; managed conditional runtime refuses before host effect. No trigger weakening.                                       |
| A-35 | Executed | Actual Web create/TUI edit-pause and multiline TUI create/Web edit on one native backend; open managers automatically follow native SSE both directions, preserving IDs/policies.                                    |
| A-36 | Executed | Actual built Web daily02:30 America/New_York spring-gap preview displays EXACT native HTTP/SDK UTC instants March9-13 06:30Z; simulated private server clock, not a synthetic route list.                            |
| A-37 | Executed | Production Web/TUI page21 synthetic captured audit rows, uncertain/status/text/selection, and retain exact bound deleted-ID history. Presentation proof is distinct from runtime delivery.                           |
| A-38 | Executed | Native HTTP owner rejects invalid timing/zone, stale revision and conflicting trigger inputs without a new durable row; normal auth refusal is observed.                                                             |
| A-39 | Executed | Actual separate native serving-process restart keeps original deferred slot/policy/cursor; native drain/recovery/idle/QueueRuntime yields one associated user/counter. Clock advance is simulated, processes real.   |
| A-40 | Executed | Native conditional owners share dispatch with ordinary modes; pending real Code Mode checks across lifecycle changes retain native permissions, state and diagnostic semantics.                                      |
| D-01 | Executed | Native missing-selector adaptation uses actual coordinator/committed evidence; both scheduled orders, settlement/successor and Job/operations/SQL publication controls pass.                                         |
| D-02 | Executed | Native one-shot `in` remains distinct from recurring immediate interval.                                                                                                                                             |
| D-03 | Executed | Explicit latest/all/none replace native skip-only behavior; startup boundary and bounded original-grid continuation are tested, with separate file/OS recovery evidence.                                             |
| D-04 | Executed | Lease owner/generation/deadline plus SQL uniqueness fence two live file-backed services; joined owned OS process and committed foreign execution controls are conservative. No uncommitted-map/cluster claim.        |
| D-05 | Executed | Real associated user, not model success, counts once; native model-error, orphan delivery, rollback and committed OS-crash boundaries are exercised.                                                                 |
| D-06 | Executed | Real transitions/grid/delete and all terminal completion paths discard deferrals; no-op/done semantics and native limits remain independent.                                                                         |
| D-07 | Executed | One pure native timing engine, ordinary60s/conditional15s validation, native until30s and actual Web/server DST equality; no client timing engine or check authority from pure preview context.                      |
| D-08 | Executed | Session-ranked batch32/four-group budget, per-Session ordering, actual normal-run saturation and durable file cursor bound catch-up without a second scheduler.                                                      |
| D-09 | Executed | Selection happens at dispatch outside locks after state preflight; immutable accepted defaults and original process-recovery queue payload are proven at native boundaries.                                          |
| D-10 | Executed | Explicit unsupported/malformed contract guards, actual stale server mutation401, pending-create edits, disposed-history401, edited-preview401 and reconnect/native SSE refresh exercised without destructive replay. |
| D-11 | Executed | Root/scope/retirement and genuine native reservation lineage guards are exercised; distinct membership refusal precedes child guard. No imported metadata authority.                                                 |
| D-12 | Executed | Managed conditional creation and existing conditional runtime refuse before host effect; native permissions remain, F031 dedicated scheduler remains disabled. No installed-profile proof.                           |

## Handoff Boundary

### Non-Process Continuation

Fresh evidence is `/tmp/opencode/f035-nonprocess.TcsWg7qF`. A real normal-run saturation regression
failed before Session-ranked SQL selection and passes afterward. The 32-row bound, native four-group
budget, per-Session serialization, durable cursor and single scheduler remain. Real terminal Bus
settlement held with a Deferred remains busy through cleanup and a coalesced successor wake; an idle
deferred original slot is accepted only after actual `awaitIdle`. A native queue steer operation and a
native Job cancellation finalizer are held together; scheduled commit completes, and queue-change
publication re-enters both the admission gate and immediate SQL before releasing those owners.

Native Code Mode checks held in a real registered synthetic tool across Location shutdown, runtime
drain and retirement admit no work. A Location already closed before selected-path acquisition also
records no retry; this is not proof of an exception thrown during predicate acquisition. Actual
pause/delete/grid changes during preparation leave no new receipt. Native target removal retains
uncertain audit without queue or Schedule resurrection. Real accepted and uncertain queue reservations
reject a lower limit; clearing it preserves native ends counters and accepted text. Genuine managed
Task membership now has a distinct refusal before the projected-child guard, including conditional
creation; native triggers are unchanged. Runtime managed policy refuses a previously created
conditional before any host check. This diagnostic keeper does not claim a new managed escape was found.

Final-byte twelve-owner runs with seed 350209 each passed 589 tests / 3,974 assertions. Schedule/store
risk repeats passed 1,120 executions / 4,740 assertions; six actual-runtime keepers passed ten repeats
(60 / 220 assertions), and the genuine managed keeper passed ten repeats (10 / 60 assertions).
Separate Core/Server/SDK/CLI Bun and official types, scoped four-file lint, Effect scans, format,
storage, OpenAPI, catalog (191) and whitespace checks passed. No schema/API/DDL evolution occurred;
all 94 migrations and ten public generated files remain unchanged, so no new generation is required.
These writer receipts do not replace the parent's PRE-change full 557-pass/1-fail recovery result or
qualified 557-pass/1-filtered result, nor establish neutrality. Earlier writer 576-pass results remain
distinct. Intermediate failures are classified in the sealed handoff, including the intended normal-run
red, a DateTime assertion-shape mistake, an omitted native claim delivery selector, and the managed
diagnostic red. A receipt named `managed-runtime-red` actually passed as an existing guard control.

### Owned-Process Continuation

Fresh evidence is `/tmp/opencode/f035-process.PP2Icl5y`. The preceding non-process handoff's remaining
items are superseded by this slice, not silently treated as earlier proof. No production code changes
were needed: the new controls exercise the existing implementation.

An allowlisted private child runs the actual Schedule, QueueStore, Session/Inbox/projector and file
database. Its SessionExecution capability uses the native coordinator admission gate with a synthetic
idle runtime and an advisory-wake barrier; it does not execute a provider or replace the production
scheduler. Readiness has a unique token/PID, early-exit race, finite real-clock deadline and captured
stderr. Only the verified owned handle is killed, and its terminal exit is joined before reopening.
The child is killed after committed occurrence/queue/cursor but before advisory wake proceeds. A fresh
graph reopens the same file, reuses the original captured ID/text and materializes one native user.

The actual projector ordering was traced first. An additional registered SQL projector observes the
native inserted user and incremented counter inside the same transaction, then blocks. Killing that
child rolls both facts back; an already-committed queue association alone is not fabricated into user
delivery or replay permission. A separate child is killed after committed user/counter publication;
reopen retains exactly one without replay or downgrade. These are actual OS terminations, unlike the
earlier same-process file graph reopen. Scheduler lease takeover uses explicitly simulated time.

A child exposes its native Linux process identity with a genuinely claimed native queue receipt.
After owned kill and joined exit, native liveness proves dead; reconciliation retains uncertainty with
no advisory wake or external replay. That identity proof is capability-gated, while the portable unknown
owner control remains unconditional. Windows execution and isolated Serve restart are not performed.
Two simultaneously live Schedule services on separate connections also show unexpired exclusion and
expired takeover while the old selected preparation is held; the old generation cannot commit afterward.

Real Location layer invalidation then initializer failure occurs before lifecycle-predicate capture.
A still-live unchanged placement legitimately records backoff, whereas a newer revision or successor
lease prevents the failed old acquisition from overwriting current state. Real busy-to-idle execution
settlement while selection is held skips regardless of selection success/failure. Explicit idle-only
without deferral skips while busy and never replays after actual coordinator awaitIdle.

The finite Phase 2 runtime/code/proof list is ready for parent validation. Partial crosswalk rows now
name only Phase 3 operations or unperformed isolated-Serve integration, not an unnamed runtime matrix.
This is not F035 acceptance, a clean review, full Core-suite green, production safety, cluster ownership,
foreign uncommitted-map knowledge, remote cleanup or an all-platform/parity/performance certificate.
All 94 migrations, 46 metadata files and ten previously repeated public generated files stay exact.

The final seed-350210 series passes **600 tests / 0 failures / 4,062 assertions** across thirteen complete
owners, twice. Schedule/store risk repeats pass **1,180 / 0 / 4,980 assertions**; the process owner passes
ten repeats, **50 / 0 / 640 assertions**. Separate Core/Server/SDK/CLI Bun and official types, scoped
lint/Effect/format/whitespace, native storage, OpenAPI and catalog (191) checks pass. These final-byte
writer results do not replace the parent's retained full 557-pass/1-fail recovery result, establish
neutrality, or certify the entire Core suite. No existing recovery assertion or timeout was changed.

This slice adds controls rather than a production fix, so no new product red is claimed. Its first
five process runs failed on fixture errors: wrong temp-helper argument; spreading a Clock class and
losing prototype methods; incomplete Plugin/PluginHooks capabilities plus assuming killed Bun exitCode
is non-null; and native-only inbox promotion deliberately excluding a queue-owned input. The final
fixture uses the native materializer's explicit InboxDelivered event and registered SQL projector.
Every failure and joined child exit remains in the fresh raw logs/receipts, not relabeled as a product red.

Use optional queue-operations -> admission gate -> short immediate SQL ordering. Never hold it around
`queueRuntime.submit`, Bus aggregate locks, prompt hooks, preparation, wake, provider, runner or Job work.
The QueueStore callback is SQL-only; ordinary dispatch collects commit-only invalidation and flushes it
after the gate. It refuses forged existing IDs. Both dispatch branches now share those guarantees;
never use imported/source metadata as runtime authority.

Delivery-limit completion discards deferrals in the SQL-only accounting hook while native stop
constraints remain independent. Deferred dispatch reads updated input until acceptance and then keeps
the payload immutable. Phase 3 must expose these contracts without changing their runtime authority.

No parent review rounds were consumed. Parent owns integration, root `bun run check`, independent
reviews and any later authorized commit. F024 projection-delete/terminal-FK/failedSettlement veto,
historical broader non-greens, unknown terminals, E2E13/null benchmarks and lack of performance
neutrality/cutover evidence remain unchanged. F027 restrictions remain retired; F037-F039 are not blockers.
