# F016 Deep Subagent Navigation

## Status And Scope

**Verified for the documented supported baseline after parent integration. All3/3 reviews exhausted; final corrections tested and parent-accepted, NOT independently re-reviewed. No fourth review or clean final verdict.**
Implementation checkout: `/home/savochek/ExternalProjects/opencode-v2.2.5`, branch
`personal-v2.2.5`, implementation base `76d3e1287785c533fec93086a6330c47f9babd3e`.
This is the released v2.2.5 line, not a dev upgrade. F015 was committed at that
exact SHA (`feat(core): isolate worktree discovery and captured execution`,
`Behavior-Spec: F015`); its three reviews are exhausted, final corrections tested
but not independently re-reviewed. F016 does not reopen that accepted baseline.

Authority: the full 165-line kickoff `specs/F016-deep-subagent-navigation.md`,
including November 2 A-31 through A-35 and D-09. This document covers all
12 statements, 35 acceptance rows and nine diagnostics. There are no numbered O
rows in that authority. The dispositions below are evidence classifications,
not universal platform certification.

## Parent Integration - 2026-11-11

Fresh post-correction parent validation passed in the active checkout:

- Root `bun run check`:35/35 tasks,33 cached,4.016s; SDK documentation253 declarations/929 members/280 parameters/21 files/11 guide blocks/zero problems; CLI catalog187.
- App owning submit/selection/root-resolver/variant tests:52/0,169 assertions,4 files.
- Complete Session UI suite:347/0,947 assertions,30 files.
- Fresh production-built browser selection:90/90,two workers,retries0. Includes all56 navigation cases, all18 global-transcript cases and16 command-palette cases. The five documented obsolete titlebar-control cases are explicitly excluded, not declared green.
- Read-only cleanup: no private4386 listener, owned static/browser candidates or native transcript-backend candidates.

Parent inspected every actual cached path, including all three new files, before
preparing the authorized local commit with `Behavior-Spec: F016`. All31 source
hashes and canonical targets were checked after runtime validation;13 generated
outputs remain HEAD-identical. Only these two acceptance documents changed after
the runtime checks. Exact commands and unsuppressed logs use `parent-*-final` under
`/tmp/opencode/f016-work`; the final cached documents and Git/index are rechecked
before commit. All benchmark/E2E/platform limits below remain. This is parent
integration acceptance, not a fourth independent review or universal certification.

## FINAL PASS3 Corrections

Final reviewer `ses_e38d7b718ffee293cR4u1MZg8s` completed all 24 prior paths, the
1392-line keeper, native tab strip, full authority crosswalk and end invariants,
and returned **NEEDS CHANGES**. Parent accepted all three concrete defects.
All three review slots are exhausted. The corrections below have genuine owning
red/green evidence, not another independent review. Parent's earlier root35/35,
App52, Session UI347 and keeper44 checks predate these corrections and remain
historical; the fresh post-correction integration evidence is recorded above.

| Finding                                                  | Verified cause and smallest native correction                                                                                                                                                                                                                                      | Executed boundary                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Working child rejected input interrupts running work     | Submission conflated unavailable selection with blank Stop intent. A typed `unavailable` read result now returns without interrupting; the existing blank-working Stop and captured preparation paths are unchanged.                                                               | The real Send action after a catalog change preserves text, image attachment and running state with no prompt or interrupt. Explicit Default recovery sends the exact child/model/default and retained attachment. Blank Enter and explicit Stop still interrupt that exact child.                                                 |
| Search ingress leaves child-owned duplicate tabs         | Session and transcript search, both Home and session command palettes, opened the exact child as a tab before ancestry resolved. Their shared native opening boundary now resolves complete ancestry before adding/selecting only the root and remembering the actual child route. | Six cases cover three visible ingress families with no conversation tabs or an existing root; exact order/focus/route/title, transcript message/part hash/state, reload and mobile count are asserted. Missing/cycle ancestry fails closed; three held resolutions cannot retarget a later local/server owner.                     |
| Removed root variant displays high while sending Default | Raw selected-variant label fallback was global although only children need an unavailable historical label. That fallback is now child-scoped; roots display native resolved Default.                                                                                              | The three existing working-root prompt/server-command/client-command cases first use the corrected Default oracle and a native recorded-state readiness event. All three genuinely fail before the label fix; exact request, draft, working and interrupt assertions remain intact. Child unavailable-label/recovery still passes. |

Search resolution is read-only until native navigation: eagerly publishing fetched
destinations could rebind the still-active composer and lose a transcript target.
The valid legacy-IME shared keeper exposed this integration regression; removing
that eager publication restores the exact target without an editor/timeline
workaround. The native select, transcript target callback and dialog-close order
is retained. Route, native controller, dialog lifetime and newer-selection guards
apply before opening. No tab-store redesign, cache, runner or production test
seam was introduced.

Scope is 31 paths: all 24 PASS2 paths retained, five changed, 19 byte-identical,
plus six actual search-source owners and one shared transcript-search fixture
keeper. That fixture now supplies a real exact-lookup session/message for its
existing successful-open contract; no outcome was weakened. All original,
PASS1, PASS2 and parent artifacts remain. `pass3-*` contains the final evidence,
including fixture mistakes and the genuine shared-search integration failure.

## PASS2 Child-Scope Correction (Historical)

Reviewer `ses_e391926c1ffe2mTq23kVev1ipC` returned **NEEDS CHANGES**:
"[P2] Keep unavailable-variant rejection child-scoped" at
`packages/app/src/composer/submit.ts:559`. PASS2 completed its full scope, native
tab-strip caller trace and final invariants. Parent independently checked all 23
PASS1 hashes, 13 generated outputs and the empty index afterward. Completion of
that review is not a clean verdict; two reviews are used and one FINAL remains.

The verified defect was an unconditional submission guard: a root retained a
historical `high` selection after the connected model removed that variant, while
native `variant.current()` correctly normalized it to Default. Root editors stay
editable by design. The new guard nevertheless rejected prompt and command
admission; for an already-working root, the ordinary failed-read branch also
interrupted it. Client commands rejected without dispatch as well.

The smallest correction exposes the already-native optional `parentID` through
the internal `ComposerSession.current()` type and applies unavailable-variant
rejection only to an active child session. Native root normalization and all
existing explicit Default/unset semantics remain unchanged; child read-only,
submission blocking and intentional picker recovery remain strict. No new helper,
test seam, provider fallback or public surface was added. PASS1's four corrections
and the shared synthetic fixture are unchanged.

Three mounted production-App cases cover a working root's ordinary prompt,
server command and client command. Before the fix all three genuinely failed:
no dispatch, with unwanted interrupts for the first two. The existing child
removed-variant/recovery case passed both before and after. The corrected four
cases pass, asserting exact request identity/model/Default, dispatch kind, cleared
draft, retained working Stop state and zero interrupts rather than only a toast.
The full final keeper is 44/44. Four risk groups run ten times each in shuffled
driver order (seed1602, not a Playwright seed): 40/40, at most two workers/retries0.
All use the same production build: 5550 asset hashes are identical before/after.

Scope is now 24 paths: four prior paths changed (keeper, submission and these two
operating documents), one existing internal adapter type added to the manifest,
19 PASS1 paths byte-identical. The original and PASS1 evidence is preserved under
`/tmp/opencode/f016-work`; `pass2-*` records the current correction, including
non-product invocation/temporary-driver failures separately from genuine reds.
The correction is tested, not independently re-reviewed or parent-accepted.

## PASS1 Correction Checkpoint (Historical)

Reviewer `ses_e39a1f66cffe6Jyue1AdmsmeD3` returned **NEEDS CHANGES** after
inspecting all 22 original paths and the authority. PASS1 exhausted its step
budget before finishing native `tab-strip.tsx:281-652` and its final canonical/
hash recheck: it was incomplete, not a clean full-review certificate. Parent
subsequently verified all 22 hashes and the empty index. The exclusive writer
read that remaining native caller range and corrected the four concrete findings;
these corrections are owning-tested, not independently re-reviewed or accepted.

| Finding                                                | Native correction and executed evidence                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1: acknowledged override lost to older history        | A child keeps its explicit saved selection after model/agent acknowledgement. `/btw` need not admit a user message, so acknowledgement cannot authorize restoring older user history. Two keeper cases drive native `session.model.selected` events, explicit high/Default transitions, then both `/review` and ordinary prompts. Root reconciliation precedence is unchanged. |
| P2: session reference creates child and root tabs      | The native Markdown session-reference opening boundary resolves the complete root before adding/selecting a tab, retaining the actual child route. Two keeper cases prove new/existing-root behavior, exact order/focus, Home return, reload persistence and mobile count. No tab-strip merge subsystem was added.                                                             |
| P3: pending navigation outlives its owner              | Task and session-reference navigation capture the native route/controller and mounted lifetime, check ownership before cache/tab writes, and check again after the final awaited sync/root fetch. Four keeper cases hold exact fetch or native `session.created` sync, then switch route or server with copied IDs. A late result cannot retarget the new owner.               |
| P4: retained resource borrows another server's lineage | The titlebar result carries and compares the actual route and native controller as well as lineage. Two keeper cases copy C -> P -> R IDs across servers, hold B's absent root, and release it as 404/500 without creating a B ghost-root tab.                                                                                                                                 |

The shared synthetic server fixture now supports an omitted list entry while
preserving exact lookup. This adds only `e2e/utils/mock-server.ts` to the original
22-path scope. Native event versions and complete creation payloads are typed;
the final evidence below supersedes earlier fixture-shape attempts, which remain
in append-only logs. The combined native-event red proof reached seven genuine
failures and one passing existing route guard before the outer deadline; the two
remaining reference cases were separately run to genuine failures. Its identified
private static server was terminated and cleanup verified. No unfamiliar process
or installed/live service was touched.

## Native Operation

- Native `rootSession` walks all parents, rejects cycles and mismatched fetched identities. Titlebar resolution fetches missing ancestors, guards asynchronous resource reads and keys ownership to route/controller/lineage rather than incidental title/model changes. Incomplete lineage creates neither a guessed root tab nor a partial breadcrumb.
- The root owns the tab; its remembered route and the rendered heading remain the actual descendant. Session references, Home/session command palettes, Session search and transcript search resolve the complete root before creating a tab. Transcript message/part targets and navigation state remain exact. Existing tabs, exact ancestor buttons, narrow headers, keyboard navigation and logical/RTL layout remain native.
- A child uses its saved per-session override, otherwise its latest relevant user selection history, otherwise its recorded agent/model. An acknowledgement retains explicit child intent even when no new user history is admitted. Hidden/missing agents, disconnected/missing models and removed real variants are unavailable, not permission to select `build`, recent or the first model.
- The native child composer stays visible. Its localized status and accessible read-only editor explain unavailability; existing agent/model/variant pickers provide intentional recovery. Submission rejects unavailable child selections without clearing retained text/attachments or cancelling running work, including client-side commands. Blank-working Stop and explicit Stop remain intentional interrupts. Removed variants on roots display and submit native Default for prompts and both command paths, without interrupting an already-working root.
- Child no-real-variant state is represented through native null/default selection semantics. Both prompt metadata and slash-command selection commits reconstruct `variant: "default"`. Real variants remain real. Child variant changes never write global remembered model variants; roots keep native configured/recent/default precedence.
- Task identity uses raw key presence: `metadata.sessionId`, then native `metadata.sessionID`, then `input.task_id` only when neither metadata key exists. Invalid explicit identity never guesses. Known foreign/self/archived candidates reject. Legacy title fallback is opt-in and exact, direct-child, agent-constrained and unarchived; production callers do not enable it.
- An unobserved syntactically valid Task ID is only a candidate. The App navigation callback fetches it exactly and checks returned ID, current parent, archived state and full mounted navigation ownership before touching tabs/routes; ownership is rechecked after sync. Cached candidates undergo the same checks without a redundant blocking fetch. Primary, modified and auxiliary activations use that callback. Task links intentionally use validated same-tab navigation when the App owns navigation; raw request/response details remain independent.

No public Protocol, HttpApi, database, dependency, generated client, runner,
cache, scheduler or cwd authority was added. Client runtime boundaries are
unchanged. No V1 component was copied. F027 remains permanently retired; this
feature adds no leases, ownership accounting or provider restriction and has
no F024/F030 prerequisite. F037-F039 definitions remain absent, not invented.

## Evidence Key

All commands use `/tmp/opencode/f016-work/run`, `env -i`, private HOME/XDG/TMP/
config and synthetic loopback fixtures only. Browser binaries are read-only
installed binaries, with fresh private contexts; no live or installed service,
user window/profile, credential, real provider or production database is used.

| Key | Executed boundary                                                                                                                                                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | PASS3 production-built keeper: 56/56 normally and 56/56 fully parallel, maximum two workers/retries0; 42 F016 cases and 14 original cases. Earlier 31/41/44 checkpoints remain historical.                                                                                                           |
| E2  | PASS3 six risk groups x10: 160/160 plus shared legacy-IME x10=10/10, two workers/retries0. Driver order seed1603, not a Playwright seed. All use the same 5550-file build, identical before/after hashes.                                                                                            |
| E3  | PASS3 App owning submit, selection, root resolver and variant suites: 520/520 (52 distinct cases x10), actual Bun randomize/seed1603. F015 captured-preparation/Stop cases remain unchanged.                                                                                                         |
| E4  | Unchanged Session UI complete suite 347/347 and exact Task helper x10=100/100 retained from prior checkpoints, not falsely described as rerun in PASS3.                                                                                                                                              |
| E5  | PASS3 complete App `bun run test`: 1087/1087 unit and 305/305 browser cases. Exact totals and unsuppressed diagnostics remain in the PASS3 report/raw log.                                                                                                                                           |
| E6  | PASS3 separate App Bun and official typechecks pass. Unchanged Session UI checks remain historical. E2E has the same13 outside-keeper diagnostics after correcting one new native fixture-shape error; not green.                                                                                    |
| E7  | PASS3 before/after Home search-controller edit benchmark each0/3, metrics null: missing Home action/timeline readiness. The before attempt follows earlier composer/search edits; no valid performance comparison or neutrality claim.                                                               |
| E8  | Final shared search selection34/34: full global transcript keeper plus16 command-palette cases. Five observed obsolete titlebar-search-control failures are explicitly excluded; the full39 run was33pass/6fail before the shared fixture/integration corrections. No full shared-suite green claim. |

## Statement Crosswalk

| ID   | Disposition                  | Concrete evidence / adaptation                                                                                                                                                                                                                              |
| ---- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-01 | EXECUTED                     | E1 deep full ancestor path, missing/cycle fail-closed; E3 wrong fetched ancestor identity. Native lazy ancestor fetch retained.                                                                                                                             |
| S-02 | EXECUTED                     | E1 direct deep link, native references and search ingress reuse/create only the complete root; empty-tab/existing-root cases retain order/focus/mobile count and descendant route through Home/reload.                                                      |
| S-03 | EXECUTED                     | E1 exact root/earlier-parent navigation and child title; narrow/RTL keyboard case retained.                                                                                                                                                                 |
| S-04 | EXECUTED                     | E1 exact explore submission and unavailable-agent explicit recovery; no root agent fallback.                                                                                                                                                                |
| S-05 | EXECUTED                     | E1 exact child model, missing-model read-only/recovery and sibling isolation.                                                                                                                                                                               |
| S-06 | EXECUTED                     | E1 unset/default/high table and local variant reload/isolation; E3 native root variant precedence.                                                                                                                                                          |
| S-07 | EXECUTED                     | E1 prompt metadata and command model-commit bodies contain exact default sentinel.                                                                                                                                                                          |
| S-08 | EXECUTED                     | E1 latest default/high history wins older recorded variant for command then prompt; E3 selection boundary.                                                                                                                                                  |
| S-09 | EXECUTED + native adaptation | E1 explicit variant persists reload and root/sibling navigation; P1 explicit high/Default survive native acknowledgement. Agent/model persistence uses the same existing session-keyed write owner; no separate full permutation browser matrix is claimed. |
| S-10 | EXECUTED                     | E1 two real production command/prompt history cases target exact child; E3 client command unavailable guard.                                                                                                                                                |
| S-11 | EXECUTED                     | E1 unavailable selection cannot dispatch or interrupt working child; retained text/image survive until intentional recovery sends the exact selection. Explicit Stop remains functional.                                                                    |
| S-12 | EXECUTED                     | E1 three directly opened deep-child prompt cases are editable and submit to the grandchild.                                                                                                                                                                 |

## Acceptance Crosswalk

| ID   | Disposition                             | Evidence                                                                                                                                                                                                                                                                                                   |
| ---- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | EXECUTED                                | E1 native Task-card child open retains parent/root tab.                                                                                                                                                                                                                                                    |
| A-02 | EXECUTED                                | E1 full ancestor path root-to-parent, including deeper existing fixture.                                                                                                                                                                                                                                   |
| A-03 | EXECUTED                                | E1 direct nested link resolves root tab.                                                                                                                                                                                                                                                                   |
| A-04 | EXECUTED                                | E1 root ancestor click and variant-isolation navigation target exact root.                                                                                                                                                                                                                                 |
| A-05 | EXECUTED                                | E1 earlier subagent ancestor button targets exact ID.                                                                                                                                                                                                                                                      |
| A-06 | EXECUTED                                | E1 missing/cycle direct routes and search resolutions create no partial tab/trail; cancelled ancestry cannot retarget a newer owner. E3 wrong fetched identity rejects.                                                                                                                                    |
| A-07 | EXECUTED                                | E1 exact explore prompt metadata.                                                                                                                                                                                                                                                                          |
| A-08 | EXECUTED                                | E1 removed agent warning/read-only, intentional build recovery only.                                                                                                                                                                                                                                       |
| A-09 | EXECUTED                                | E1 child-model exact request metadata.                                                                                                                                                                                                                                                                     |
| A-10 | EXECUTED                                | E1 removed model read-only/recovery; a removed child variant during running work retains text/image with no dispatch or unintended interrupt until explicit Default recovery.                                                                                                                              |
| A-11 | EXECUTED                                | E1 high UI and outgoing prompt; latest-high command/prompt history.                                                                                                                                                                                                                                        |
| A-12 | EXECUTED                                | E1 default UI table.                                                                                                                                                                                                                                                                                       |
| A-13 | EXECUTED                                | E1 default prompt metadata sentinel.                                                                                                                                                                                                                                                                       |
| A-14 | EXECUTED                                | E1 explore configured high vs child unset/default; outgoing default.                                                                                                                                                                                                                                       |
| A-15 | EXECUTED + native adaptation            | E1 child high never changes root/sibling Default; E3 native preferred/configured/default resolution. Child selected null prevents global preferred fallback.                                                                                                                                               |
| A-16 | EXECUTED                                | E1 default command commits exact default model before command dispatch; P1 acknowledgement then command/prompt transitions retain explicit Default/high.                                                                                                                                                   |
| A-17 | EXECUTED                                | E1 explicit high survives reload, leaves root and sibling Default.                                                                                                                                                                                                                                         |
| A-18 | EXECUTED                                | E1 subsequent explicit Default prompt contains sentinel.                                                                                                                                                                                                                                                   |
| A-19 | EXECUTED                                | E1 newest default history supersedes recorded high, command then prompt Default.                                                                                                                                                                                                                           |
| A-20 | EXECUTED                                | E1 newest high history supersedes recorded Default, command then prompt high.                                                                                                                                                                                                                              |
| A-21 | Native adaptation + EXECUTED            | Root model/configured/recent precedence retained; E5 native model/configuration tests. PASS2 working-root prompt/server-command/client-command cases assert exact model/identity and no unwanted interruption. No real-provider account test.                                                              |
| A-22 | EXECUTED                                | E3 native configured-agent/default/preferred precedence; E1 all three working-root paths now display and send Default for removed historical high. The corrected display oracle has genuine PASS3 red/green evidence; child unavailable label/recovery stays strict.                                       |
| A-23 | EXECUTED                                | E1 child/sibling/root/reload isolation case.                                                                                                                                                                                                                                                               |
| A-24 | EXECUTED                                | E1 deep-child editor editable and usable immediately after native readiness.                                                                                                                                                                                                                               |
| A-25 | EXECUTED                                | E1 exact grandchild/child IDs in captured production prompt calls.                                                                                                                                                                                                                                         |
| A-26 | EXECUTED                                | E1 exact child ID in production command call and selection commit.                                                                                                                                                                                                                                         |
| A-27 | EXECUTED                                | E1 original omitted-child-list keeper resolves exact fetch and opens child.                                                                                                                                                                                                                                |
| A-28 | EXECUTED                                | E1 direct routes, Markdown references and four native search-opening contexts create/reuse only the root, including initially zero tabs, existing-root order/focus, reload and mobile count. Transcript target/state stays exact.                                                                          |
| A-29 | EXECUTED + source-only lineage mutation | E1 native parent rename updates ancestor label without changing child route/title or one tab; P4 copied lineage never borrows another controller's root. Resource keys actual parent chain; parent reassignment has no public native operation and remains source-inspected, not falsely claimed executed. |
| A-30 | Native adaptation + EXECUTED            | E1 real native App/provider/composer/Task UI; no obsolete V1 components, second state machine or copied UI. Platform limits below apply.                                                                                                                                                                   |
| A-31 | EXECUTED                                | E1 sessionId wins old task_id via keyboard; E4 sessionId/sessionID exact table.                                                                                                                                                                                                                            |
| A-32 | EXECUTED                                | E1 explicit empty metadata yields no link; E4 explicit undefined, empty, syntax-invalid rows reject without fallback.                                                                                                                                                                                      |
| A-33 | EXECUTED                                | E4 known foreign parent rejects; E1 unknown foreign candidate rejects after exact fetch.                                                                                                                                                                                                                   |
| A-34 | EXECUTED owning helper                  | E4 opt-in exact direct/unarchived/title/agent table; production default remains no fallback.                                                                                                                                                                                                               |
| A-35 | EXECUTED                                | E4 self/foreign-parent/archived rows; E1 downstream wrong-parent activation rejects for primary, modified and auxiliary activation.                                                                                                                                                                        |

## Diagnostics And Decisions

| ID   | Disposition                        | Decision / limit                                                                                                                                                                                                                                                                              |
| ---- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01 | EXECUTED + native adaptation       | Titlebar and search resolve exact missing ancestors; search reads without eagerly rebinding active composer data. E1 deep/omitted-list, missing/cycle/cancelled searches and E8 exact transcript target; E3 resolver.                                                                         |
| D-02 | EXECUTED                           | Missing ancestor preserves actual child's heading/composer but exposes no false ancestor path or guessed root tab. E1 missing/cycle fixtures.                                                                                                                                                 |
| D-03 | EXECUTED + native adaptation       | Renamed/missing/hidden exact agent stays unavailable until explicit agent selection. Missing-agent recovery executed; hidden uses the same native visibility filter, source-inspected.                                                                                                        |
| D-04 | EXECUTED + native adaptation       | Missing model read-only/recovery executed; disconnected provider uses native connected-catalog check. Real provider removal is unverified.                                                                                                                                                    |
| D-05 | EXECUTED                           | Child removed variant remains visibly unavailable and cannot cancel running work through Send; text/image persist, intentional Default recovery and both Stop paths execute. Roots display/send native Default on all three working paths. E1/E2.                                             |
| D-06 | EXECUTED + native adaptation       | Explicit session-local state wins restored history even after native acknowledgement without a new user message (P1); latest relevant user history wins recorded child state absent override. Local variant reload and newest-history table execute. No live multi-client race certification. |
| D-07 | EXECUTED + native adaptation       | Use native parentID/root resolver/tab route identity; deep native fixtures execute semantic ancestry. No V1 browser-data import is added.                                                                                                                                                     |
| D-08 | Source-only cross-feature boundary | F009 recovery/child IDs and F015 captured destination/parent/location/project safeguards are retained. E3 includes existing F015 adapter cases. No recovery process restart, OS restart or distributed execution is claimed.                                                                  |
| D-09 | EXECUTED                           | Unknown valid task_id passes only as candidate; exact returned ID/current-parent/archived/full route-controller-lifetime checks run before route/tab writes and after final sync. E1 three activation modes, P3 held route/server switches and E4 helper cases.                               |

## Verification Limits

The benchmark prerequisite was attempted before and after the initial/PASS1
changes and before/after PASS3's Home search-controller edit under the allowed
synthetic workflow. PASS3's before attempt follows its earlier composer/search
edits. All fail before metrics at Home action/timeline readiness, remaining0/3/null.
No valid performance comparison is available. The benchmark was not weakened or
expanded into an unrelated harness project; no neutrality claim follows.

The full shared search run observed five command-palette failures at the obsolete
titlebar Search sessions control and one legacy-IME failure. The legacy case first
needed a real exact-lookup fixture, then exposed and caught the eager-publication
integration bug. It now passes with the full transcript keeper and repeats. The
other five are not silently relabeled green: the final34-case selection explicitly
excludes them, and no neutral or full shared-suite baseline is claimed.

Focused lint/format/whitespace outcomes, genuine reds versus fixture mistakes,
13 unchanged generated outputs, complete changed-path SHA256/canonical targets,
exact commands/exits and final Git/index/process evidence are retained under
`/tmp/opencode/f016-work` in `pass3-IMPLEMENTATION-REPORT.md` and the `pass3-*`
manifests. Original22/PASS1 23/PASS2 24-path reports and parent checkpoints remain
unchanged history. All3/3 reviews are exhausted. FINAL PASS3 corrections are tested
and parent-accepted, NOT independently re-reviewed; no fourth review or clean verdict.
Existing out-of-scope diagnostic baselines remain in `PORT-STATUS.md`; focused
greens do not erase them. Linux synthetic fixtures are not Windows, physical
device, real-provider, restart, migration cutover, distributed, exactly-once or
F020/F023/F031 certification. Parent completed the fresh validation and actual
cached inspection above and continues remaining available features after the local
commit. The exclusive writer stopped without staging, committing, delegating,
operating live services or starting F018.
