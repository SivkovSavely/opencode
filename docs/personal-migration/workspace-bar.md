# F019 workspace selector operating crosswalk

Status: verified for the documented supported native baseline after parent
integration. Independent PASS1 completed all three paths and the full8W/16A/6D
authority/crosswalk with no actionable findings; review stops after1/3.
Authority: F019 revision 1, 8W/16A/6D; current target upstream v2.2.5
`9bbb8ce18c80f099e0e448775f59d965ead40a21`. The old channel-gate patch is
superseded by the native new-session location/worktree controls, not copied.
F015 owns discovery, preparation and execution isolation. Native default policy is
adopted: a saved draft retains its explicit destination, while a new draft follows
the configured local/new/last-used destination kind, not the V1 default verbatim.

Evidence labels: E = executed production-built Chromium keeper with synthetic
server, N = native adaptation, S = source or narrower owner evidence only. Test
names below refer to `packages/app/e2e/regression/new-session.spec.ts`. The
production build used `VITE_OPENCODE_TEST_FIXTURES=1` for the mock harness, not a
channel or workspace-feature flag. The fixture flag is not a production deployment
requirement. Native source is `new-session/workspace/controller.ts`,
`workspace/selector.tsx`, `location/dialog.tsx`, `workspaces/paths.ts`, and
`new-session/composer-adapter.ts` under `packages/app/src`.

## Behavioral contracts

| ID   | Evidence and disposition                                                                                                                                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W-01 | E/N: `worktree trigger opens...` operates the eligible Git selector in the built app.                                                                                                                           |
| W-02 | E: `worktree picker shortcut is disabled for non-Git projects` asserts the trigger is absent.                                                                                                                   |
| W-03 | E/N: `combined location picker...` selects Local, New and existing worktree.                                                                                                                                    |
| W-04 | E: that case and `worktree trigger opens...` assert the selected checkout and local branch.                                                                                                                     |
| W-05 | E/S: `created session retains...` checks the mock server's created record and a later prompt for the same ID after another draft selects B. Actual durable placement remains F015's server/core responsibility. |
| W-06 | E/S: `workspace selector recovers...` holds removal inventory, recovers, cycles and submits Local; cache details below.                                                                                         |
| W-07 | E: `reopening the production picker discovers external changes...` refreshes without an event or reload.                                                                                                        |
| W-08 | E/N: richer location dialog and branch control provide semantic choices; old visual identity is not required.                                                                                                   |

## Acceptance

| ID   | Evidence and disposition                                                                                                                                                         |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | E: built Git worktree trigger is operable.                                                                                                                                       |
| A-02 | E: non-Git test asserts no trigger.                                                                                                                                              |
| A-03 | E: recovery test submits with root location after choosing Local.                                                                                                                |
| A-04 | E: combined picker selects New and submits its selected base.                                                                                                                    |
| A-05 | E: worktree trigger test selects `quiet-river`.                                                                                                                                  |
| A-06 | E: the same test displays `quiet-river-branch`.                                                                                                                                  |
| A-07 | E: combined picker changes from selected existing to local and displays their respective branches.                                                                               |
| A-08 | E: combined picker asserts local `timeline-quotes`.                                                                                                                              |
| A-09 | E/S: recovery test selects removed, refreshes, cycles and selects newly added; see cache boundary below.                                                                         |
| A-10 | E: external discovery case adds a worktree then reopens the picker.                                                                                                              |
| A-11 | E/S: created-session case checks both create request and synthetic server record, then sends another prompt to the same session after B is selected. F015 owns real persistence. |
| A-12 | E/N: `workspace selector remembers destination kind...` checks reload and new drafts.                                                                                            |
| A-13 | E/S: build and controller have no channel gate; fixture flag qualification above applies.                                                                                        |
| A-14 | E/N: combined picker and worktree trigger exercise native replacement controls.                                                                                                  |
| A-15 | E/S: external-discovery picker case demonstrates UI behavior; external Git discovery guarantees are F015.                                                                        |
| A-16 | E: `saved worktree remains...` holds the first inventory, creates at the exact saved destination before release, then observes completion.                                       |

## Diagnostics

| ID   | Evidence and disposition                                                                                                                                                                                                                                                                                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01 | N/E: native richer remembered-destination policy is adopted and exercised; no emulation of V1 defaults.                                                                                                                                                                                                                                                                                                  |
| D-02 | E/S: `detached Git checkout...` exercises an empty current-branch fixture and usable selector; literal undefined branch remains source-only (`resolveNewSessionBranch` returns undefined and selector hides empty branch).                                                                                                                                                                               |
| D-03 | E/S: `pending preparation stays on its original server...` verifies original admission and then a new session create/prompt on the synthetic second server. `late drilled-project inventory...` checks project transition, and `late inventory from the old server...` releases an old list after selecting the other server and verifies its create location. No universal remote filesystem guarantee. |
| D-04 | E: combined picker and detached cases exercise selection at 390px in the same browser context. Not physical-device certification.                                                                                                                                                                                                                                                                        |
| D-05 | E/S: built fixture executes without a workspace/channel flag; controller visibility derives from Git/VCS state.                                                                                                                                                                                                                                                                                          |
| D-06 | N: discovery/isolation remain separately documented by [F015](worktree-isolation.md).                                                                                                                                                                                                                                                                                                                    |

## Cache and race boundaries

Recovery initially loads and selects the removed worktree, emits `worktree.updated`
while the server still lists it, observes a successful list response, then changes
the inventory and holds the next list during a second event. Native
`sync.tsx` handles that event with `worktrees.list`, whose `updated` callback uses
`withWorktreeInventory`; the latter derives both `worktrees` and `sandboxes` from
the same list. Existing `inventory.test.ts` exercises that transformation and
metadata updates. The browser test does not directly inspect Solid's internal store
or establish the exact instant both fields contain the old value; this is combined
network/source/owner-test evidence, not a direct cache snapshot. A late branch
response for an old selected worktree is released after returning to Local; visible
branch and subsequent create location remain Local. The drilled-project race is
separate from the synthetic server transition, which holds an old-server inventory
until after remount. A branch reply across a server remount is not independently
forced by these fixtures.

## Verification and limits

Eight risk cases ran five times each in one production build: 40/40, two workers,
no retries, with identical 5550-file pre/post asset manifests. The prior full
keeper was 56 pass, 1 fail: F015 prompt/default expected no variant but received
`variant: "default"`; no pre-change neutrality is claimed. App 1087 unit and 305
browser tests and both package source typechecks passed in the earlier F019 run.
E2E typechecking has 13 outside-keeper diagnostics. Commands, diagnostics,
manifests and fixture-error history are under `/tmp/opencode/f019-work`.

Fresh parent checks passed root35/35 tasks, owning44/0 with97 assertions across
four files, and the complete App1087 unit plus305 browser tests. A fresh
production-built new-session selection passed60/60 with two actual workers and
retries0, excluding only `F015 promotion preserves a newer explicit selection
(prompt/default)`. This is not a full61-case green or a pre-F019 neutrality claim.
The initial parent focused invocation accidentally forwarded Solid flags through
the package browser script and failed346/3 after passing1087 unit tests; the
corrected focused command and canonical App script passed without source edits.
That incorrect-command diagnostic is retained, not product-red evidence. Runtime
and test bytes did not change after validation/review; only acceptance documents
changed. Parent cached/commit integrity evidence is recorded in
`/tmp/opencode/f019-work/PARENT-FINAL-INTEGRATION.md`.

Earlier F018 157/3, App media 3442/2, Core Location 275/1 and full Core
7546/32skip/11, Server 123/1skip/2 plus cleanup ESRCH, Client 304/1, composer
34/1, palette 16/5 and cache 93/27 results remain NOT GREEN. Entry benchmarks
remain 0/3 with null metrics; no performance-neutrality claim follows. No Windows,
physical IME/device, real provider, OS restart, distributed execution, cutover,
F020, F023 or F031 certification is implied.
