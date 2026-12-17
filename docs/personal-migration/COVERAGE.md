# Coverage audit

## Accepted scope through T35

**2026-12-13, `46e9c5a073`.** Read the [task rows](BACKLOG.md#tasks) and linked feature evidence by revision. T00-T02, T04-T16 and T18-T35 have focused dispositions, not a combined pass. Preserve recorded failures, unrun cases and limits on independent review. T36 evidence belongs in BACKLOG.

| Accepted work | Evidence boundary |
| --- | --- |
| [Guide](#fork-guide) and [prompt controls](#t01-f036) (T00-T01) | Preview interaction is not prompt admission, execution or persistence proof. |
| [Storage](features/storage.md) (T02, T27, T29-T30) | Logical import, search readiness, retained history and snapshot budgets. T03 defers optional physical tooling and benchmarks, not loss detection. |
| [Operations](features/operations.md) (T04, T19, T31) | Dedicated issue and inherited authority, recurring delivery and Stop, confirmed interpreter display. Display is not shell execution. |
| [Execution](features/execution.md) (T07-T15) | Diagnostics, ordinary recovery, startup, control and watches, enrolled handoff, pause and Linux wait evidence. No T17 destructive settlement or detached probe qualification. |
| [Web](features/web.md) (T20-T26, T28, T32) | Placement, draft ownership, paste, tabs, composer, model preferences, reading and path copy. See also [F046](features/models.md#f046). [F019](features/F017-F023.md#f019) mock selector cases do not prove F015 Git execution or F053 promotion. |
| [Models and extensions](features/models.md) (T05-T06, T16, T18, T33-T35) | Discovery and Task selection, Skill reason, idle reload, saved context and Codex commands. Native F048 transport and packaged Linux captures used synthetic endpoints; neither these nor F047 fixtures prove entitlement or real spending. |

## Historical pre-replay inventory (2026-12-12)

Static inventory at `f205d01fd4`, not a test run. The [registry](features/README.md) maps each implemented feature to case IDs, existing test paths (relative to `packages/`) and historical evidence. See [trial results](rebases/v2.2.5-to-v2.4.3.md) before treating a gap as missing code. Some tests **exist but lack a permitted final run**. Inspect and run existing owners first when authorized. Add only missing behavioral discriminators, in focused test commits on the source before replay where feasible. Preserve red/green evidence per [policy](POLICY.md#behavioral-test-standard). Nothing here permits restart, relaunch, live access or broad recovery runs.

## P0: resolve or explicitly carry before replay

| Contract | Weak or missing evidence | Next proof at the owning boundary |
| --- | --- | --- |
| F026, F034, F035, F001/F002/F006: history survives upgrade | One-shot 101-ID evidence, earlier 100-ID reopen, synthesized target lineage and some synthetic data. Generated bootstrap does not run old bodies. Converted-history file fixture failed before its assertion. | Extend `core/test/database-compatibility.test.ts` only where needed. Compare fresh, genuine prior fork and stock disposable lineages, including already-converted and interrupted journals. Verify exact migration identities, sentinel history, searchable parts, bookmarks, queue receipts and schedule dispatch without duplication. Check refusal before writes by bytes, sidecars and modes; prove second-open idempotency **only if authorized**. Exercise file and injected paths separately. |
| F006-F009: admission, first-wins and execution | `server/test/queue.test.ts` and native F007 manager case do not by themselves prove provider delivery. Mock ACKs cannot prove commit; F008 capture fixtures changed. | Gate acknowledgement after durable admission; lose response, retry same ID with altered payload through real client, including after delivery. Verify original content/mode, one visible delivery, foreign identity refusal and stale revisions. Distinguish Inbox from strict queue; observe captured work at synthetic provider, not an internal request object. No inference of exactly-once external effects. |
| F009, F010, F024: Stop, Resume, ownership and drain | Last Resume fix has focused proof only. Pre-start recovery and terminal projection deletion/failed settlement remain risks. A busy flag is not an owner. | Retain `core/test/session-queue-runtime.test.ts` pre/post-claim Resume gates. Interleave Stop, exact notice, empty advisory wake, explicit Resume and owner replacement. Assert authorized work actually runs once, stopped work stays parked and stale completion cannot clear a successor. Exercise failed settlement: unknown must veto drain. Recheck pre-start owner recovery separately. |
| F009, F030: background child delivery and cancellation | Deletion receipt tests are not startup replay. Orphan recovery failure and crash-to-wake window lack final proof. | Use `core/test/session-child-recovery.test.ts`, `core/test/subagent-idle-e2e.test.ts` and execution owners. Gate deletion vs completion and cancellation vs promotion; assert one eligible parent notification, no stale or cancelled revival, no unrelated backlog. With explicit authority separately interrupt between receipt commit and wake, recover and inspect parent history and child job ownership. |
| F010, F020, F033: lifecycle | CLI restart and Web reconnect selections restricted. In-process drain and Linux daemon smoke cannot certify supervised replacement or process death. | At native admission verify scope, refusal of new work, parked deadlines and readiness. Separately, when authorized, use `cli/test/runtime-lifecycle.test.ts` and real reconnect/daemon fixtures: verify old/new instance identity, lineage, no stale controls, preserved output and one reconnect. Do not substitute a page refresh for process turnover. |

## P1: high-risk seams before accepting a new base

| Contract | Existing limit and next proof |
| --- | --- |
| F015-F017, F019, F021, F031: placement | Mock destination lists and isolated Git discovery cannot establish execution isolation. Reuse `app/e2e/fullstack/worktree.spec.ts` with its private runner and `server/test/session-instances.test.ts`. Race a project reorder, server switch and late create/Stop. Observe exact file destination, revision and cleanup; prove discovery grants no delete/remote authority and managed profiles cannot see other workspaces. |
| F011/F012: retry | Offline budgets and mock controls are narrower than deadline ownership. Use `core/test/session-runner-retry.test.ts` for policy, `server/test/session-retry.test.ts` and native execution for manual vs automatic release at the same deadline, stale attempt, Stop and drain. Assert provider call count, durable remaining delay and no duplicate prompt. Separate timer-only recovery from interrupted provider work. |
| F035 with F006/F009: recurring delivery | Mock Web and `tui/test/schedules-in-memory.test.tsx` do not prove a real recurring occurrence. Exercise `server/test/schedule-http.test.ts`, `core/test/schedule.test.ts` and native `app/e2e/utils/schedule-backend.ts` cases. Check opt-in, edit/cancel vs due, repeated occurrence identity, queue consumption, nonempty paged history and narrow TUI. Keep native automation independent. Check fixture cleanup and explicitly gate process cases. |
| F001-F008, F012, F020/F021, F035: API to UI | Generated drift and mocks miss namespace, authorization, serialization and version skew. F021 unmatched pair deserves manual route audit. Drive authenticated real Server via generated Promise/Effect clients and CLI for affected routes, including denied workspace and absent experimental capability. Trace actual UI action through persisted result and back to the rendered selection, including native Inbox fallback. |
| F013/F014, F024-F025, F028-F031: authority | Pool fixture fix unconfirmed; synthetic gateway and Linux-only command tests do not establish deployment isolation. Verify revocation during discovery, no cross-scope reuse, signed fence refusal, uncertain-operation reconciliation and cleanup veto with isolated authorities. Keep occupied OAuth port failures separate from auth defects. |

## P2: harden as boundaries change

- F003-F005, F016, F018: preserve actual navigation, clock, composition and draft outcomes. Selector migrations and simulated IME are not proof on physical IMEs, touch devices or all browsers. Budget representative device evidence separately.
- F022/F032: fixture SQL surgery in `core/test/database-compatibility.test.ts` is setup for malformed history, not the oracle. Keep refusal and no-mutation assertions; do not promote private SQL formatting or exact scheduler yields to contracts. Exercise real contention and failed rollback, not only synthetic diagnostic counts.
- F023/F033: require supported artifact smoke and daemon capability/fallback per deployment platform before deployment. CI packaging, portable linking and non-Linux process cleanup remain distinct from local compilation.

## T01 F036

Accepted 2026-12-13 at `7a8226e184`. The following results belong to T01, not the earlier literal-only replay or a later integrated run.

[Implementation](features/README.md#f036) over `2d4d93995c`, focused acceptance complete. Use the [F036 requirement IDs and frozen handoff](features/operations.md#f036) under [Q1](BACKLOG.md#owner-decisions). The table maps requirements to implementation and representative tests, not passes. Keep the original 68 rows (C01-12, A01-44, D01-12) and their historical Partial/Remaining split in that crosswalk. Neither suite totals nor the earlier literal checks accept those rows.

| F036 IDs | Candidate paths under `packages/` and checks |
| --- | --- |
| R01-R06 | `app/src/composer/` editor, suggestions, history and submission; `tui/src/component/prompt/` and `prompt/history.tsx` under `tui/src/`. Check selected ranges vs literals, rebased spans, preserved content and completion vs send in `suggestions/machine.test.ts`, `submit.test.ts` and `tui/test/prompt-queue.test.tsx`. |
| R07-R10 | `schema/test/prompt-selection.test.ts`, `core/src/session/selection.ts`, `core/src/config/plugin/command.ts` and `core/test/{config,plugin}/command*.test.ts`: omission vs Default, invalid effort before effects, command/agent precedence and child isolation. |
| R11-R16 | `core/src/session/runner/{llm,step}.ts`, `core/test/session-queue-runtime.test.ts`, Web `providers/models/selection.tsx` and Composer `submit.test.ts`: compare live A, saved B and admitted C through a tool, promotion before stream and idle; match edit revisions to receipts. |
| R17-R20 | `core/src/session/{queue-selection,queue-materializer,queue-runtime,inbox}.ts`, `core/test/session-queue*.test.ts` and both clients' queue submissions: saved vs authored capture, admit-only, conversion, withdrawal and surviving placement. |
| R21-R23 | `core/src/session/{session,inbox,execution,projector}.ts` and `core/test/session-{prompt,queue-runtime}.test.ts`: first admission through retry and promotion, stale selection recheck without repeating hooks, owner and settlement boundaries. |
| R24 | 105 passed including coordinator. The sweep exposed a leaked mutex reference at padding 27; native acquire-use-release fixed it (ten repetitions). `core/test/effect/keyed-mutex.test.ts` sweeps interrupted acquisition including padding 21/budget 32; `core/test/bus.test.ts` checks SQL rollback, throwing committed transition and subsequent bookkeeping. |
| R25-R28 | `core/src/session/{prompt-skill,prompt,managed-input}.ts` and `core/test/session-prompt.test.ts`: permission before read, deduplicated Skill outcomes on retry and replay, managed rejection. |
| R29-R33 | `tui/src/{context/local.tsx,model-preference.ts,app.tsx}` and `tui/test/{context/local-selection.test.tsx,startup-prompt.test.tsx,model-preference.test.ts}`: startup vs hydration, server/project/session scope, stale writes, merge and graceful save. |

**Reported runs.** Generated contract checks and `api:check` passed. Passing selections: 669 Core runner tests, 26 queue (including in-process reopen), 55 command, 33 TUI, 216 Composer and 37 model. Built Chromium with synthetic fixtures passed F036 selectors, guide, queue and literal controls across ten repetitions (`app/e2e/regression/{session-queue,composer}.spec.ts`).

**R34 boundary.** `server/test/session-selection.test.ts` passed 10/10 with Promise and Effect clients, the native handler, a compiled synthetic provider and a held tool. This tests live inheritance through the tool and its expiry at idle, with a separate transient handoff using actual Web Composer submission, rendered TUI Enter and API on one native backend. All four IDs matched durable users; compiled requests gave live high, live high, saved Default and saved low. Saved low remained unchanged. Combined scheduled delivery, withdrawal and reconnect in standalone clients remain T36 checks. No exhaustive scenario, hardware IME or forced-crash proof; reopen is not process death.

**Non-green checks.** With matched physical dependencies, pre-T00 (`1d478210aa`), accepted T00 (`2d4d93995c`) and candidate shared 72 App TS2883 diagnostics and 226 E2E diagnostics (inherited). Core package declarations remain non-green, separate from that comparison.

**Review and compatibility.** Database compatibility passed 123 cases. After B10, the first remaining review found seven issues in converted and reused admissions, promotion, command fallback, partial Web edits, unsupported client commands and early TUI saves. Regression tests reproduced each before correction. The last review confirmed those fixes and found configured command inheritance during a tool and saved Default on the TUI queue shortcut. Both reproduced and were corrected (43 command and seven TUI tests passed), without further independent review. Budget exhausted.

## Fork guide

[F060 A01-A05](features/README.md#f060): T00 (2026-12-12, `2d4d93995c`) covered the original catalogue and production route, including the isolated queue demo. Those results do not cover every later entry or preview. Compare `app/src/fork/catalogue.ts` in both directions with the registry, not just the assertions in `catalogue.test.ts`. Keep startup, route entry and preview activation distinct. Check that interaction, reset and navigation preserve unrelated state without capability probes or demo requests.

## Choose the actual harness

Ordinary [App Playwright](../../.opencode/skills/app-e2e-tests/SKILL.md) uses `app/e2e/utils/mock-server.ts`; [component stories](../../.opencode/skills/component-tests/SKILL.md) isolate UI. Neither proves backend parity. Inspect individual cases: `app/e2e/regression/global-transcript-search.spec.ts` and `session-queue.spec.ts` explicitly start disposable native fixtures for selected scenarios, not every test. [Full-stack worktree runner](../../packages/app/e2e/fullstack/run.ts) owns a different environment. Check subprocesses and scope before selecting even a single file. Apply [unit](../../.opencode/skills/unit-tests/SKILL.md) and [TUI](../../.opencode/skills/tui-tests/SKILL.md) isolation and clock guidance. Record exact harness, built asset revision, selection, skipped variants and what the result cannot establish.

## V2.5.1: priority gaps revisited

**Historical replay, 2026-12-12, before T00.** References to current cases and outstanding proof below are relative to that replay.

Selected evidence at `C` in the [rebase journal](rebases/v2.4.3-to-v2.5.1.md). The earlier priorities are a baseline, not a list of missing implementations. Tests below used isolated fixtures; overlapping selections are not a full-suite result.

| Priority | What passed | Limits and next checks |
| --- | --- | --- |
| P0 history (F001/F002/F006, F026/F032/F034) | Ten populated copies, including genuine fork (101 IDs) and stock (75) databases, preserved durable records across two opens at exactly 111 IDs. Preflight refused a stock conversion that lost schedules without changing database or sidecar bytes or modes, even with committed WAL. Reopened imports reached authenticated media reads and offline provider requests. | Intermediate stock schemas were fixtures. Interrupted backfill and rollback failure were tested, not process death during migration or deployed workerd. |
| P0 admission and ownership (F006-F010, F024/F030) | Authenticated queue receipts and revision checks, Web lost-response recovery, TUI capture through Core to a synthetic model, Stop/Resume races, drain vetoes and a single recoverer after owner death. | Keep Inbox first-wins distinct from strict payload conflicts. Web manager admission alone proves neither model delivery nor exactly-once external effects. Child acknowledgement snapshots are not process kills. |
| P0 lifecycle, P1 retry and routing (F010-F012, F020/F021) | Mounted Web reconnect after private server replacement, authenticated Retry now, timer/Stop precedence, parked deadlines and CLI streaming. | Separate fixture replacement from supervised CLI turnover; check version skew and denied routes independently. |
| P1 placement and authority (F013-F017, F019, F024/F025, F028-F031) | Shared project changes across two clients, Server placement, pooled access and revocation, signed pruning, managed tasks and Linux command isolation. | Combine late creation, destination changes and Stop with actual file placement and cleanup. Synthetic authorities do not certify deployment. |
| P1 recurrence (F035) | Web and TUI edited one native schedule. An upgrade variant of `schedule-restart.test.ts` verified one queue-linked delivery and retained history after deletion. Four dispatch interruptions distinguished delivered from uncertain work. | TUI pagination used seeded history, not 21 actual deliveries. |
| P2 presentation and operations | Chromium and Lab covered selected navigation, tool, clock and composition cases. Git patch budgets passed with diagnostics on and off, alongside Linux capture checks. | Physical IME/touch, other platforms and installed daemon behavior remain separate. |

**Reader input:** At `af8d2a301b` the Web selection had 548 passes and one failure. In `timeline-history.spec.ts` the picker scroll offset was 2170 (expected below 1000) before the held page was released. The virtualizer reapplied a jump after a wheel gesture. The strengthened case failed on the old behavior and passed after `388dd3fe7a`, including settlement. At C the Web selection passed 549/549.

**Red/green:** Before the fixes, `subagent-idle-e2e.test.ts` exposed a stranded prompt, improper wakes of reverted or archived parents, lost incoming reports at completed children and unauthorized delivery of older parent backlog. `session-execution.test.ts` exposed a blocked preparation waiter for an excluded child. Both files passed at `C`, including pre-ACK, superseded-prompt, backlog and eligible-child controls. Earlier tests failed on isolated faults in import metadata, delivery links, counts and history retention, then passed without those faults.

**[Historical 25 Core failures](rebases/v2.2.5-to-v2.4.3.md):** Current cases passed for the eight earlier repairs or expectation updates, four recovery/worker-loss cases, eleven GitLab OAuth cases on private callbacks and pooled sign-in/out with matching registration metadata. The shell-oracle hook timeout did not recur (719 cases after 83 predecessors); its cause remains unknown. This does not reproduce the original changing-tree run.
