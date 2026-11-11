# F018 Configurable Enter/Newline

Status: **verified for the documented supported baseline after parent integration**.
Independent PASS1 found no actionable findings after complete scope inspection;
review stops after this clean pass,1/3 used. This operating crosswalk retains the
explicit limits below, not universal hardware certification. Historical B07
remains in [PORT-STATUS.md](PORT-STATUS.md).

Authority: the complete106-line kickoff `specs/F018-enter-newline.md`, revision1,
9E/20A/6D and no numbered O requirements. Implementation checkout:
`/home/savochek/ExternalProjects/opencode-v2.2.5`, branch `personal-v2.2.5`, base
HEAD `0edd72c2526dc3c5d46ee41a72cd8b42568d5e94` (accepted F016). The released
v2.2.5 baseline is `9bbb8ce18c80f099e0e448775f59d965ead40a21`, not `dev` or the
specification's older v2.2.0 comparison. No other checkout was used or modified.

## Native Ownership

V2 has one production composer/editor used by drafts and sessions, not the two
legacy V1 prompt-input implementations. General offers actual **Top tabs** and
**Side tabs** interface modes. The native adaptation exercises both modes, reactive
on/off transitions, draft-to-session promotion, narrow/wide viewports and reload;
it does not recreate retired V1 components.

B07 already owns `settings.v3.general.enterNewline`, false-by-default recovery,
retention of stored true, the localized General switch and reactive composer
wiring. The only new production change is an early Enter guard in
`packages/app/src/composer/editor/editor.tsx`: either `isComposing` or
`keyCode === 229` leaves the event to the browser before controller/suggestion
handling. A confirming IME Enter can otherwise submit or select a suggestion
after the browser clears `isComposing`. No composition text is inserted by this
guard, and native Ctrl/Alt/Meta, repeat, queue and shell policies are unchanged.

No second settings store, keyboard policy, queue runner, cache, global cwd,
selection owner, dependency, database or public API is introduced. F016 child
unavailable isolation/root Default/root-owned navigation, F015 captured execution,
and F007/F006 durable admission remain authoritative. F027 stays retired.

## Evidence Owners

All browser evidence uses the real production bundle and isolated synthetic
fixtures, not a live service or provider. References below name the strongest
owning keepers rather than duplicate suites:

| Key | Owner / observation                                                                                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | `e2e/regression/composer.spec.ts`: two `Enter/newline preference uses undoable literal line breaks` cases; empty/caret-middle/multiline/newline undo, native repeated newline, repeated submit before/after one exact submission.                                                                                                                |
| C2  | Same keeper: two `Enter/newline composition keeps the final text without submitting` cases; Chromium CDP candidate updates, both configured mappings, disagreeing composition signals, committed final text exactly once, then ordinary submit.                                                                                                  |
| C3  | Same keeper: `composition confirmation does not accept an active composer suggestion`; a confirming229 event cannot accept a mention, ordinary Enter still can, followed by exact stable-token submission. Existing mention-selection cases also ran.                                                                                            |
| C4  | Same keeper: two `Enter/newline leaves a claimed key to the file plugin` cases; actual built-in file-plugin keybinding wins, focused file filter/no draft change/no request, then configured submit.                                                                                                                                             |
| C5  | Same keeper: two `Enter/newline shell editing submits one exact multiline command` cases; caret newline, no premature request, exact native shell body/session path and held-submit suppression.                                                                                                                                                 |
| S1  | `e2e/regression/settings.spec.ts`: `Enter/newline preference defaults off and persists both switch states across reload`.                                                                                                                                                                                                                        |
| S2  | Same keeper: `Enter/newline changes reactively across native draft, session and narrow layouts without server config writes`; Top/Side toggles, no-field default, both mappings without reload, narrow draft promotion, reload, same-session exact requests, return to Top/default; no config write.                                             |
| Q1  | `e2e/regression/session-queue.spec.ts`: two `Enter/newline preserves exact queue-command admission and native modifier delivery` cases; recognized `/queue hello`, literal newline before admission, exact native scope/body/unique IDs/receipts, Ctrl/Alt/Meta with and without Shift, accessible Send and unchanged Ctrl+Enter alternate hint. |
| U1  | Existing `src/settings/model.test.ts`: stored false/true decode/encode round trips, empty-document false and malformed-field fallback; executed in complete App unit suite.                                                                                                                                                                      |
| P1  | Source audit: `settings/model.tsx`, `settings/general/general.tsx`, `runtime/i18n/en.ts`, `composer/composer.tsx`, `composer/editor/editor.tsx`, `composer/editor/interaction.ts` and `shell/commands/command.tsx`; no new locale, server preference or hint policy.                                                                             |

## Essential Contracts

`Executed` means the stated synthetic/native boundary ran, not universal hardware
certification. `Native adaptation` replaces obsolete V1 component names only.

| ID   | Disposition                 | Exact evidence / boundary                                                                                                                                                                                   |
| ---- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E-01 | Executed                    | C1 false plus S2 no-field start: Enter submits once, Shift+Enter inserts literal newline. U1 defaults false.                                                                                                |
| E-02 | Executed                    | C1 true and S2 enabled states: Enter inserts newline, Shift+Enter submits once.                                                                                                                             |
| E-03 | Executed + source           | S1/S2 cover General switch and browser reload in both native interface modes; U1 storage round trip. P1 retains existing localized title/description and English fallback; not a translation certification. |
| E-04 | Native adaptation, executed | S2 Top/Side, draft/session and narrow/wide transitions share the production composer; no old dual input is revived.                                                                                         |
| E-05 | Executed                    | C1 both submit mappings ignore repeated keydown before and after an exact first submission; C5 repeats in shell too.                                                                                        |
| E-06 | Executed                    | Q1 both mappings use the existing recognized queue path and exact native request/receipt identities; newline sends nothing.                                                                                 |
| E-07 | Executed                    | C1 empty and caret-middle literal LF, undo and normal editing; C5 multiline shell; no draft clearing on newline.                                                                                            |
| E-08 | Executed synthetic boundary | C2/C3 expose the prior bug and protect both composition signals before submit or suggestion acceptance. D-01 hardware limit remains explicit.                                                               |
| E-09 | Executed                    | Q1 preserves Ctrl/Meta alternate queue, Alt ordinary steer, and no new Ctrl/Alt/Meta+Shift submit in either setting; no platform shortcut expansion.                                                        |

## Acceptance Scenarios

| ID   | Disposition                 | Evidence                                                                                                                                                                                                       |
| ---- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | Executed                    | C1 false and S2 absent-field final default submission: one exact request.                                                                                                                                      |
| A-02 | Executed                    | C1 false empty/caret/repeated Shift+Enter; S2 no-field draft remains unsent.                                                                                                                                   |
| A-03 | Executed                    | C1 true and S2 true in Top/Side/session/narrow states.                                                                                                                                                         |
| A-04 | Executed                    | C1 true and S2 promotion/session submits with Shift+Enter, once per action.                                                                                                                                    |
| A-05 | Executed                    | C1 both submit-key repeat flags preserve a new draft and request count; C5 shell.                                                                                                                              |
| A-06 | Executed                    | C1 real repeated keydowns produce exact consecutive LF without requests in both modes.                                                                                                                         |
| A-07 | Native adaptation, executed | S2 reactive General switch in native Top tabs replaces the obsolete legacy settings layout.                                                                                                                    |
| A-08 | Native adaptation, executed | S2 reactive General switch in native Side tabs uses the same preference without reload.                                                                                                                        |
| A-09 | Executed                    | S1 both switch values persist; S2 reload retains enabled mapping and Side tabs.                                                                                                                                |
| A-10 | Executed                    | U1 empty-document defaults and S1/S2 absent-field browser fixture.                                                                                                                                             |
| A-11 | Executed                    | S2 Top to Side to Top preserves the setting; viewport and draft/session transitions also preserve it.                                                                                                          |
| A-12 | Executed                    | Q1 literal `/queue hello` plus configured submit admits payload `hello`, unique native ID/session receipt, both modes.                                                                                         |
| A-13 | Executed                    | Q1 configured newline leaves `/queue hello\nworld` unsent before exact multiline queue submission.                                                                                                             |
| A-14 | Executed                    | C1 multiline caret insertion/undo/repeat and S2 accumulated draft: no premature send/clear.                                                                                                                    |
| A-15 | Executed                    | C1 empty newline is undoable, with zero prompt requests.                                                                                                                                                       |
| A-16 | Executed synthetic boundary | C2 both configured submit events with `isComposing=true,keyCode=13` or `false,229` retain candidate text/no request; C3 no mention acceptance.                                                                 |
| A-17 | Executed synthetic boundary | C2 both newline mappings preserve the browser's candidate, commit exact `prefix \u65e5\u672c\u8a9e` (Unicode-escaped Japanese sample) without duplicates, then submit it once. Not physical IME certification. |
| A-18 | Executed                    | Q1 Ctrl/Alt/Meta and +Shift combinations retain native delivery and exact request text/counts, with matching hints.                                                                                            |
| A-19 | Executed                    | U1 stored-true schema round trip and C1 true seeded `settings.v3` draft use Enter=newline; no incompatible storage-key migration is needed.                                                                    |
| A-20 | Executed                    | U1 no-field false, S2 absent-field draft and S1 defaults retain Enter=submit.                                                                                                                                  |

## Diagnostics

| ID   | Disposition                                   | Evidence / explicit limit                                                                                                                                                                                                                                                                                                                                    |
| ---- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D-01 | Synthetic executed; physical unsupported here | C2 uses Chromium's actual composition candidate/update/input/end path via CDP plus injected signal combinations; C3 uses dispatched composition events. Japanese sample text is not a physical Japanese IME, and no physical Chinese/Korean IME was available. No hardware pass is claimed and the legacy pre-composition newline ordering is not preserved. |
| D-02 | Delivered-event contract only                 | S1/S2 exercise a narrow390x844 viewport and the same actual Enter events. No physical mobile keyboard or guaranteed virtual Shift+Enter distinction is certified; click Send remains native.                                                                                                                                                                 |
| D-03 | Executed + source audit                       | Q1 checks accessible Send and Ctrl alternate hint in both modes. P1 confirms primary button/tooltip says localized Send/Stop, not a fixed Enter legend; alternate hint remains Mod+Enter and is not swapped. General description explicitly says swap Enter/Shift+Enter. No stale primary shortcut legend or new dynamic hint needs inventing.               |
| D-04 | Executed                                      | C5 both settings: one exact multiline native shell command, no prompt request, newline/held submit preserve draft.                                                                                                                                                                                                                                           |
| D-05 | Executed native precedence                    | C4 actual file-plugin keybinding intercepts first; C3 plus existing mention keepers preserve ordinary suggestion precedence but reject IME confirmation. No synthetic plugin listener or production seam.                                                                                                                                                    |
| D-06 | Executed + source                             | S1/S2 browser persistence/reload and zero config writes; U1/P1 existing browser settings store. No server-global preference or cross-device sync added.                                                                                                                                                                                                      |

## Validation And Limits

The genuine pre-fix composition run failed3/3: both text-composition cases cleared
the editor by submitting, and the suggestion case accepted a mention. One guard
made the same3/3 pass. Two later matrix authoring failures expected the wrong
native queue ID prefix and omitted native scope fields; these were fixture
expectation errors, corrected only in tests, not product regressions.

Final selected matrix: **130/130** (13 cases repeated10 times, fully parallel,
two actual workers, retries0). Its5550-file before/after asset manifest is exactly
`d300a28a3da89bb628c9df493f2066fed63fea8eadbd03e53f01532405ad13ed`.
The benchmark rebuilt before this final handoff window. Earlier130/130 windows
used the separately preserved `d3029f4f...` manifest; the first preceded the final
Top/Side extension. The cross-build byte differences are source maps, not a claim
that one identical build spanned the rebuild. Each repeat window was immutable.

Complete App tests pass: **1087 unit / 3215 assertions / 136 files** and
**305 browser / 2372 assertions / 54 files**. Separate `bun typecheck` and
`bun run typecheck:tsc` pass. Meaningful warnings/expected fixture diagnostics
were not suppressed. E2E typechecking remains **13 diagnostics outside the added
cases**, including preexisting expressions/imports in the edited keeper files.

The complete three-keeper run is **157pass/3fail**, not green. Two existing model
switch assertions see an additional native Default variant; the slash-command
ordering expectation lacks `/restart-server` and `/shutdown-server`. No pre-F018
neutrality claim was established for these results, and no closed F016 behavior
or unrelated test was weakened to force green.

The prescribed entry benchmark was run before production edits and after:
**both0/3, metrics null**. The Home trigger is missing and two cases fail the
stable-timeline predicate. No benchmark repair, timings or performance-neutrality
claim is made. Root canonical validation and independent reviews were not run by
this writer. All prior broader NOT GREENs remain; no Windows/physical IME/device,
real-provider, OS restart, distributed/exactly-once, cutover or F020/F023/F031
certification follows.

Raw append-only commands, logs, red screenshots, repeated immutable asset lists,
full report and path/hash/canonical/generated/cleanup manifests:
`/tmp/opencode/f018-work`. The writer's six-path unstaged handoff and pending-review
status are historical; parent integration is recorded below.

## Parent Integration

The parent independently ran root `bun run check`:35/35 tasks,33 cached, with
SDK documentation zero problems and the187-operation CLI catalog current. The
complete App command passed1087 unit/3215 assertions/136 files plus305 browser/
2372 assertions/54 files. A fresh production build passed157 selected keeper cases
on two actual workers with retries0. Exactly the three disclosed model-switch/
slash-list failures were excluded; the complete160-case run is not claimed green.
Warnings and expected fixture diagnostics remained visible.

Independent reviewer `ses_e37c7b651ffeBiU0jbADLH9LnV` inspected every changed path,
the full9E/20A/6D authority/crosswalk and native callers/fixtures, then verified
checkout, exact scope, hashes, canonical containment, generated stability and
whitespace. PASS1 returned PASS without actionable findings. No later review is
needed or requested. Its static review inspected supplied runtime evidence, not
fresh execution by the reviewer.

The parent inspected all six actual staged contents, including the complete new
crosswalk; verified the implementation and test bytes against the tested handoff;
and confirmed empty owned-process/listener probes. Only these two acceptance
documents changed afterward. Actual local commit identity, final hashes and
postcommit status are recorded in
`/tmp/opencode/f018-work/PARENT-FINAL-INTEGRATION.md`. All physical IME/device,
known NOT GREEN, benchmark and broader operational limits above remain unchanged.
