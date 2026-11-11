# F020 Native Web Reconnect

Status: **verified for the documented supported native baseline after parent
integration**. Independent PASS1 found no actionable defects; stop after this
clean pass, 1/3 used. This is bounded native acceptance, not universal cutover.

Authority: full revision-1 `F020-web-protocol-reconnect.md` (14P/34A/9D), frozen
fork `75ca2a5cfd7e2e03f05d0540eed51c96c2275bf3`. Its historical v2.2.0 comparison
does not select the target. Target remains release v2.2.5
`9bbb8ce18c80f099e0e448775f59d965ead40a21`. Implementation checkout:
`/home/savochek/ExternalProjects/opencode-v2.2.5`, branch `personal-v2.2.5`, base
HEAD `07683badb322f3c4a0d9f7f8670a2c920fbb4c6a` (accepted F019 local commit).
F019 and earlier acceptance histories remain closed and unchanged.

## Disposition

D-01 is explicitly V2-only. No V1 compatibility client, protocol discriminator,
legacy health/project/location probes or legacy field converter is restored.
Native HTTP contracts and `server.connected` events remain authoritative.
F001 owns bookmarks; F007/F015 retain draft/preparation identity; F016/F018/F019
retain their accepted native owners. No API schema, generated client, migration,
runner, durable local input queue, provider lease or new state manager was added.

The native refresh scheduler now promotes held directories, limits refreshes to
two, yields between batches, pauses through disconnect/global reload, resumes
reactively and discards disposed queued work. The actual mounted Location owner
uses this scheduler rather than bypassing it. Directory completions carry the
native failure back to that owner, retaining typed missing-location handling.
Global/directory bootstrap failures expose a persistent translated retry action.
Cached content remains available while the failed read is retried. All composers
now reject submission while their own transport is disconnected, without making
the editor read-only or discarding its draft.

The embedded UI's already-reserved API branch now returns structured JSON 404
for bare `/api` and unknown descendants. Native authentication still runs before
this fallback. There is **no configured UI proxy in this release's native owner**:
`WebUi.handler` accepts only `assets` and `brotli`, and its caller supplies neither
a proxy option nor an upstream. A-26 therefore has no executable prerequisite;
adding a proxy feature just to test it would exceed this migration.

## Evidence Keys

### Parent integration

The parent inspected all 15 actual cached paths, including this entire new
crosswalk, and verified their canonical checkout containment and reviewed hashes.
The independent review inspected all F020 changes, the full authority/crosswalk
and relevant native callers; unchanged historical ledger sections were outside
its completed inspection. No tests were rerun by the read-only reviewer. Only the
two acceptance documents changed afterward; all 13 source/test paths retain
their reviewed bytes. All 13 generated artifacts are actual HEAD-identical.

Fresh parent commands ran serially through private `env-i` profiles. Exact cwd,
argv, exits and unsuppressed output are in `commands.executed.log` and the named
logs under `/tmp/opencode/f020-work/logs/`:

- Root `bun run check`: 35/35 tasks, 30 cached; SDK documentation zero problems,
  CLI catalog187 current (`parent-root-pass1.log`).
- App `bun run test`: 1094 unit/3233 assertions/136 files plus305 browser/2372
  assertions/54 files (`parent-app-pass1.log`).
- CLI `bun test --timeout 30000 test/web-ui.test.ts`: 3/0,103 assertions
  (`parent-cli-pass1.log`).
- Fresh production build, fully parallel multi-server/composer/new-session/Home/
  global-transcript selection: 152/0, two actual workers, retries0
  (`parent-browser-pass1.log`). Exactly four observed failed expectations were
  excluded: `a catalog refresh cannot replace an existing session's model`,
  `a managed composer label follows direct connections, not picker filtering or model identity`,
  `lists slash commands in their built-in order`, and
  `F015 promotion preserves a newer explicit selection (prompt/default)`.
  This is not full156 green or evidence of pre-F020 neutrality.

Parent cleanup found no private4389 listener or owned fixture/browser candidates.
No unfamiliar processes were killed or protected caches deleted. Final canonical
verification, actual local commit metadata and postcommit integrity are recorded
in `/tmp/opencode/f020-work/PARENT-FINAL-INTEGRATION.md`.

### Retained writer evidence

All log names below are under `/tmp/opencode/f020-work/logs/`. Exact cwd, argv,
timestamps and exit codes are in `commands.executed.log`. Tests used env-i,
private HOME/XDG/TMP/config/DB, loopback endpoints, synthetic credentials and a
controlled fake LLM. No installed service, real account/provider or user browser
was used. Browser tests used a production build, at most two workers and retries 0.

| Key | Executed Evidence                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R   | `native-repeat-complete.log`: all three new native cases repeated ten times, 30/0. Real OS child stop/join/restart, same private DB/profile/origin and same mounted browser document. Native active-session snapshot, missed history, model catalog, menu, composer, navigation and Stop converge. Test-owned document marker survives; no post-restart goto/reload. Attachments are under `e2e-repeat-complete`. |
| E   | Same run: controlled native provider bootstrap 503 retains timeline/draft, displays the specific error and Try again, then recovers the catalog in-page. The failing read alone is intercepted; HTTP/SSE/bootstrap and backend restart are real.                                                                                                                                                                  |
| A   | Same run: real prompt handler admits input, receipt and durable message are read before its response is aborted. Automatic retry reuses the same ID; one logical message and no pending inbox duplicate remain. A second real server's newer draft/model remain unchanged. Not an exactly-once provider guarantee.                                                                                                |
| Q   | `owning-repeat.log`: normalized dedupe, held promotion, two-wide/yielding batches, separate global stage, pause/resume, queued and active-stage disposal and native failure completion. Together with existing health/client/connection owners: 210/0, ten repeats, randomized seed 20201120.                                                                                                                     |
| G   | `global-error-red.log` then `global-error-green.log`: formerly swallowed native global read rejects and unrelated cached setting remains. Full final App units include this test.                                                                                                                                                                                                                                 |
| J   | `routing-red.log` (1/2) then `routing-green.log` (3/0): real authenticated native server plus embedded UI and custom route owner, JSON bare/nested 404, unauthorized 401, registered route, pairing and asset checks.                                                                                                                                                                                             |
| U   | `app-units.log`: 1094/0; `app-browser.log`: 305/0. Existing session-resolution, event isolation, credential rotation, transport health, stale endpoint and cleanup owners are included.                                                                                                                                                                                                                           |
| C   | `client-units.log`: 304/1. Relevant native SSE/shared-source, malformed event, old connection snapshot, active-session and cancellation cases pass; the unrelated API group enumeration expects no `runtime` group and fails.                                                                                                                                                                                     |
| K   | `keepers-full.log`: full multi-server/composer/new-session keepers, 107/4, not a green suite. `native-queue-existing.log`: three selected existing queue/modifier/native-manager cases pass.                                                                                                                                                                                                                      |
| T   | App, CLI and Server `bun typecheck` and separate `bun run typecheck:tsc` exit 0. `e2e-types.log` retains 13 diagnostics in old fixture/performance code, none in new F020 cases.                                                                                                                                                                                                                                  |

## P Crosswalk

Labels: **executed** means the named native test actually ran; **native-retired**
means the obsolete generation/compatibility operation is intentionally absent;
**source-only** means no executable certificate is claimed for that boundary.

| ID   | Disposition And Evidence                                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P-01 | native-retired: three-probe selection removed; direct typed native client. R asserts every observed native path starts `/api/`, not a fake detector.                                                                                       |
| P-02 | native-retired selection; executed native 401 health classification in Q. No fallback on transport, HTML or malformed JSON; native decoding remains an error (C), not another generation.                                                  |
| P-03 | native-retired discovery/backoff constants. Executed native bounded transport timeout/retry/cancellation and shared event source in Q/C; no discovery cache exists.                                                                        |
| P-04 | native-retired generation retention/transition signal. Executed native endpoint snapshot rotation and reconnect in Q/R without guessed transitions.                                                                                        |
| P-05 | native-retired legacy routing; executed native HTTP/SSE consistency in R/A/J. Unknown native requests fail rather than disappearing into V1.                                                                                               |
| P-06 | native-retired generation switch; adapted/executed same-generation global/current-directory/active-status recovery R/E, cache preservation G. No unrelated caches/settings reset.                                                          |
| P-07 | adapted/executed Q promotion and canonical keys, A old-server request/new-server draft isolation, U/C stale response/endpoint owners. Exhaustive arbitrary cross-directory races are source-only, not a new epoch mechanism.               |
| P-08 | executed Q; native mounted Location now uses queue. Separate global query fetching/reload gates directory scheduling; cleanup cancels scheduling, not already-issued HTTP work.                                                            |
| P-09 | executed R: actual server restart with unchanged V2, native state reconciliation beyond the socket marker. Stronger mixed-generation transition retired.                                                                                   |
| P-10 | executed J embedded route/auth. Configured UI proxy boundary source-only/unavailable, see A-26.                                                                                                                                            |
| P-11 | executed R unadmitted offline Enter retains exact draft and no new bubble; A durable response-loss retry with one logical item. Existing native receipts/inbox/IDs reused.                                                                 |
| P-12 | executed R/E production-built mounted page: timeline, model dialog, queue menu, tab title, status/Stop, editable preserved composer. No physical-device/fleet claim.                                                                       |
| P-13 | executed Q credential rotation/exact password/401 and C native cancellation/decoding. Native test credentials remain server-bound; unrelated-origin credential leakage is additionally source-inspected, not a network-wide certification. |
| P-14 | native-retired legacy projection; F001 bookmark contract unchanged and not re-audited.                                                                                                                                                     |

## A Crosswalk

| ID   | Disposition And Evidence                                                                                                                                               |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | native-retired V2 detection; R direct native API, no probes.                                                                                                           |
| A-02 | native-retired unknown-generation state; malformed native contracts reject, source-only exact malformed-location fixture.                                              |
| A-03 | native-retired hybrid selection; no V1 fallback.                                                                                                                       |
| A-04 | native-retired mixed-probe timeout classification; Q native timeout/cancellation executes.                                                                             |
| A-05 | adapted/executed Q: 401 is unauthorized, no retry or V1 classification.                                                                                                |
| A-06 | native-retired unknown selection; adapted/executed E native bootstrap 503 visible/retryable.                                                                           |
| A-07 | native-retired HTML protocol inference; native JSON decoding has no alternate protocol path, source-only exact HTML 200 fixture.                                       |
| A-08 | native-retired malformed legacy list and V1 selection.                                                                                                                 |
| A-09 | native-retired positive-generation selection; health never selects a protocol.                                                                                         |
| A-10 | adapted/executed Q finite native health deadline and supplied abort signal.                                                                                            |
| A-11 | native-retired discovery schedule; C native reconnect/backoff cases execute, not a claim of old 250ms/10s values.                                                      |
| A-12 | native-retired discovery sharing; adapted/executed C shared native source and Q canonical refresh coalescing.                                                          |
| A-13 | native-retired detection callbacks; adapted/executed Q disposed queue/event owners and C cancelled native listeners.                                                   |
| A-14 | native-retired V1 bootstrap; direct native paths only, R.                                                                                                              |
| A-15 | native-retired V1-to-V2 transition; adapted same-generation recovery R/E.                                                                                              |
| A-16 | native-retired V2-to-V1 transition and mixed routing.                                                                                                                  |
| A-17 | native-retired generation race; adapted/executed C older connection snapshot and Q endpoint rotation; no artificial protocol epoch.                                    |
| A-18 | executed R native global/directory/catalog/history/status refresh without page or protocol reset.                                                                      |
| A-19 | executed Q at most two simultaneous directory refreshes, batch slot held until both settle.                                                                            |
| A-20 | executed Q held/current priority precedes background work.                                                                                                             |
| A-21 | executed Q canonical normalized-key queued deduplication.                                                                                                              |
| A-22 | executed Q already-queued priority promotion without duplication.                                                                                                      |
| A-23 | executed Q separate global stage and pause/resume; native query/reload gate source-wired in sync owner.                                                                |
| A-24 | executed Q scheduled/active global-stage disposal leaves no timers or late restarted work.                                                                             |
| A-25 | executed J unknown `/api/unknown`, nested descendants and exact bare `/api` JSON 404 behind embedded assets.                                                           |
| A-26 | source-only/unavailable native prerequisite: no configured UI proxy exists. Reserved API branch is ahead of embedded SPA fallback; no upstream HTML path was invented. |
| A-27 | executed J unauthorized API 401, authenticated registered route, pairing/cookie and UI assets unchanged.                                                               |
| A-28 | native-retired mixed generations; adapted/executed A two real V2 server connections retain request/draft ownership independently.                                      |
| A-29 | executed R real SSE disconnect/OS child restart and native running-to-idle status convergence.                                                                         |
| A-30 | executed R no unadmitted offline bubble/draft loss; A response lost after actual durable admission retries one logical ID.                                             |
| A-31 | executed R same document, mounted session/timeline/composer/models/menu/tab navigation recover without hard refresh.                                                   |
| A-32 | native-retired V1 bookmark converter; F001 remains authoritative.                                                                                                      |
| A-33 | executed R all observed native API paths use `/api/`; no legacy probe or detector introduced.                                                                          |
| A-34 | executed E specific bootstrap error visible with Try again and retained content, then usable catalog/composer; G global failure no longer swallowed.                   |

## D Crosswalk

| ID   | Disposition And Evidence                                                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01 | native-retired explicitly authorized V1 support, no compatibility matrix added.                                                                                                     |
| D-02 | executed R, real backend OS process restart, same native DB/profile and stale mounted document.                                                                                     |
| D-03 | executed R missed offline timeline/title and fresh model hydrate; no top-tabs-only body. This is a regression certificate, not proof of every historical symptom's cause.           |
| D-04 | adapted/executed Q/C native transport, 401 and malformed stream errors never select another generation. Exact malformed-location/HTML cases source-only.                            |
| D-05 | executed A real native receipt/message precedes lost HTTP response, identical retry ID and one durable logical item, newer selected-server draft protected.                         |
| D-06 | executed Q event owner isolation/disposal and C shared-source/resubscription/cancellation; R real SSE replacement. No multiplying independent listeners added.                      |
| D-07 | executed Q pause/resume, held promotion, timer cleanup and rejection completion; E retry after error. Source wiring gates native global pending state without a second coordinator. |
| D-08 | executed J genuine native empty-404 red before minimal JSON fallback change; no broad SPA/authentication rewrite. UI proxy remains unavailable.                                     |
| D-09 | executed R native active status, rendered missed timeline and functional Stop checked independently from any protocol selection.                                                    |

## Validation Limits

Genuine reds preceded the fixes: queue held promotion/resume/disposal (4 pass,
3 fail), queue native completion (7/1), global failure propagation (0/1), embedded
API JSON fallback (1/2), and actual offline Send remaining enabled. Initial
fixture import/model-ID/Stream authoring failures and Happy DOM fake-clock realm
failures are separate in the raw logs. The first transient-bootstrap fixture's
single failing read could be consumed by another catalog reader; final evidence
holds the failing endpoint until the explicit retry action rather than claiming
that earlier fixture proved the complete owning path.

The full keeper result is 107 pass / 4 fail: catalog-refresh expected omitted
model variant, managed-provider expected no model switch, slash-command order
omitted the two runtime lifecycle commands, and existing F015 prompt/default
expected an omitted default variant. Expectations were not changed. The first
and last match historical variant failures; fresh pre-change neutrality was not
established for all four, so no universal non-regression claim follows.

CLI full units: 406 pass / 9 skip / 3 fail (boot-failure wording and two failed
service-registration waits). Server: 131 pass / 1 skip / 2 fail plus ESRCH cleanup
error (missing-location `/api/model` expectation and persistent-PTY handoff).
Client: 304/1 as above. These full suites remain NOT GREEN. Parent integration
above supersedes only the pending acceptance status, not these failures.

Entry benchmarks before and after are both 0/3 with null metrics: missing Home
trigger and stable-timeline predicates. No benchmark was weakened; no performance
claim is made. One initial 30-case repeat command was terminated by the shell's
120s tool deadline before a result; owned child probes were empty afterward and
the complete rerun passed 30/0 with a larger **tool** deadline, unchanged test
timeouts and retries 0. Production assets stayed immutable during final runs.

Older E2E13, F018157/3, media3442/2, Location275/1, Core occupied-8080 failures,
palette16/5, cache93/27 warm-only/denied-deletion and all other recorded non-greens
remain preserved, not reclassified. No protected cache was deleted. This work
does not certify Windows, physical IME/devices, distributed execution, external
effects exactly-once, cutover, F023/F031, or any retired F027 capability.
