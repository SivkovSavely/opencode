# Fork feature registry

Canonical entry point for requirements and current ownership. Read the [policy](../POLICY.md), then the entry, original cases and linked evidence before changing a feature. [Test gaps](../COVERAGE.md) and [plugin options](../PLUGINS.md) are work lists, not additional status ledgers.

## Snapshot and interpretation

**Current through T35 (2026-12-13, `46e9c5a073`).** The [task rows and owner decisions](../BACKLOG.md#tasks) record 34 accepted tasks: T00-T02, T04-T16 and T18-T35. T03 (optional physical maintenance and tooling) and T17 (destructive settlement) remain deferred. This is focused acceptance, not a single integrated run. See BACKLOG for T36.

Of 60 identities, 53 have surviving fork differences, [F060](#f060) is the guide itself, [F019](F017-F023.md#f019) and [F048](models.md#f048) are native equivalents, F027 is retired and F037-F039 remain reserved without definitions. Native placement controls are distinct from F015 checkout verification and F053 draft placement. Native priority serialization is distinct from F047 usage and reset commands.

### Historical baselines (2026-12-12, before T00)

**Accepted development baseline, not production certification:** `personal-v2.5.1` at `bd2e4d88f098f61ff7e95d7fd938af274ed0225a`, tree `fa9be60109da11e693e7aebc6b0d81ef872be15f`, over `v2.5.1` `d98c6c183c72d0f9aa66108721b2a27c04936df2`. The trial below is historical. All three migration passes consumed; **both** final corrections tested but not independently re-reviewed. [Accepted series](../POLICY.md#accepted-series) initially P0001-P0091 at `7f84276feda6cc11bd4eb1e54dca5813e06bf2b7`, queue `2d02457503714fdf5dcd63489c2f735918b29f942d81250adab4de471418b913`. Tooling review is separate and closed with final-pass limitations; private evidence `~/.local/state/opencode-migration/patchpilot.X13MvdwY/correction.NoJo1f8r/` including SHA256SUMS, pass logs and source/replay comparisons.

- **Production remains `personal-v1.18.29`.** The published V2.2.5 source ends at `fc5533d9e7cf4927a60419a15992272c95890d3b`. Entries labeled V2.2.5 refer to the bounded runs recorded in that series, at the linked batch or feature revision, not a simultaneous run on its tip.
- **Historical V2.4.3:** `personal-v2.4.3`, code checkpoint `f205d01fd4ac7db06f3def660ca0769ad4bf93e3`. By default all entries below inherit **verification: unverified as a whole on this checkpoint** (retired: not applicable; undefined: blocked). There is positive evidence for subsets, including interim runs. See the [trial journal](../rebases/v2.2.5-to-v2.4.3.md) for precise limits. Development candidate only; the final Resume fix was tested, not independently re-reviewed. All three trial passes are spent.
- **V2.5.1 development candidate:** `trial-v251-rebase`, implementation `C` = `e5d65201a00eba03f8f054f7f4f1c063991c12f9`. Verification resets at this baseline: only the named checks below and in the [migration journal](../rebases/v2.4.3-to-v2.5.1.md) are evidenced, not blanket feature acceptance. The journal maps the older landmarks to current commits. Three new review passes used; the final nested-report fix was tested but not independently re-reviewed. No promotion or deployment.
- **Implementation** is `complete` for the supported scope documented in the entry and its decision record, not proof of parity, absence of defects or certification. `partial` means only part exists; `missing` means absent; `blocked` identifies a prerequisite preventing progress; `superseded-by-native` retains the contract and tests without a custom implementation; `owner-retired` removes the obligation by explicit decision. Pre-T01 count: 33 bounded complete, one native (F019), one retired (F027), one partial (F036), three missing definitions (F037-F039). Unsupported scenarios and unresolved failures remain visible even for complete ports.
- **Ownership** names the current behavior provider, not the test author. Mixed combines native and custom behavior or multiple delivery mechanisms; use the cited commit and journal for boundaries. Descriptions of current mechanisms (e.g. locks, drivers or process handoffs) locate enforcement, not a requirement to keep that design. Paths such as `core/test/...` are relative to [packages](../../../packages/). Listed tests are representative owners, **not** a claim that every case has a keeper or passed. Commit IDs in entry headers are replay-side landmarks, not necessarily every contributing patch.

## Index

| History and queues | Execution and isolation | Workspace and operations |
| --- | --- | --- |
| [F001 Bookmarks](F001-F008.md#f001) | [F009 Execution and child recovery](F009-F016.md#f009) | [F017 Shared projects](F017-F023.md#f017) |
| [F002 Transcript search](F001-F008.md#f002) | [F010 Runtime lifecycle](F009-F016.md#f010) | [F018 Enter and newline](F017-F023.md#f018) |
| [F003 Prompt history](F001-F008.md#f003) | [F011 Automatic retry](F009-F016.md#f011) | [F019 Workspace selector](F017-F023.md#f019) |
| [F004 Raw tools](F001-F008.md#f004) | [F012 Manual retry](F009-F016.md#f012) | [F020 Reconnect](F017-F023.md#f020) |
| [F005 Clocks](F001-F008.md#f005) | [F013 MCP activation](F009-F016.md#f013) | [F021 API CLI and routing](F017-F023.md#f021) |
| [F006 Durable queue](F001-F008.md#f006) | [F014 OAuth isolation](F009-F016.md#f014) | [F022 Diagnostics](F017-F023.md#f022) |
| [F007 Web queue](F001-F008.md#f007) | [F015 Worktree isolation](F009-F016.md#f015) | [F023 Install and validation](F017-F023.md#f023) |
| [F008 TUI queue](F001-F008.md#f008) | [F016 Child navigation](F009-F016.md#f016) | |

| Managed operations and storage | Isolation and durability | Controls and reserved IDs |
| --- | --- | --- |
| [F024 Root retirement](F024-F030.md#f024) | [F031 Dedicated workspaces](F031-F035.md#f031) | [F036 Inline controls](#f036) |
| [F025 Linux commands](F024-F030.md#f025) | [F032 SQLite permits](F031-F035.md#f032) | [F037 Undefined](#f037) |
| [F026 DB preflight](F024-F030.md#f026) | [F033 Shell output](F031-F035.md#f033) | [F038 Undefined](#f038) |
| [F027 Retired leases](F024-F030.md#f027) | [F034 Event import](F031-F035.md#f034) | [F039 Undefined](#f039) |
| [F028 WorkQueue gateway](F024-F030.md#f028) | [F035 Recurring schedules](F031-F035.md#f035) | |
| [F029 Historical fences](F024-F030.md#f029) | | |
| [F030 Managed Tasks](F024-F030.md#f030) | | |

## Remaining parity

Apply the [approved Q1-Q13 decisions](../BACKLOG.md#owner-decisions) and the matching supplement below to the original cases. The supplements record later implementation and evidence limits. The **2026-12-12 inventory** identified 20 carryovers, 12 later deltas and an older F028/F031 discrepancy among 33 bounded ports, plus the F036 gap and 20 post-kickoff identities. Those were planning findings, not current gaps or test results.

| Supplement and earlier IDs | Additional IDs |
| --- | --- |
| [Operations](operations.md) F028 (joint F031), F033, F035, F036 | None |
| [Execution](execution.md) F009, F010, F022 | [F040 Independent control](execution.md#f040), [F041 Handoff](execution.md#f041), [F042 Pause](execution.md#f042), [F043 Wait evidence](execution.md#f043) |
| [Models and extensions](models.md) | [F044 Task selection](models.md#f044), [F045 Discovery](models.md#f045), [F046 Favorites](models.md#f046), [F047 Allowances](models.md#f047), [F048 Priority](models.md#f048), [F049 Skill reason](models.md#f049), [F050 Reload](models.md#f050), [F051 Saved context](models.md#f051) |
| [Web](web.md) F015, F017, F018, F020 | [F052 Tabs](web.md#f052), [F053 Draft placement](web.md#f053), [F054 Heights](web.md#f054), [F055 Path copy](web.md#f055), [F056 Attachment identity](web.md#f056), [F057 Reading intent](web.md#f057) |
| [Storage](storage.md) F002, F026, F034 | [F058 Bounded history](storage.md#f058), [F059 Snapshot cost](storage.md#f059) |

**Evidence boundary.** `/home/savochek/.local/state/opencode-migration/inventory-0c0c85823b.LzCClUWT/inventory-0c0c85823b.tar.gz` SHA-256 `8571266bf075e8d35250a69389018f8af502eecae95b5eb7a19375dca10127b2`. Adjacent `report/MANIFEST.sha256` matched archive and unpacked contents. At adoption `personal-v1.18.29` HEAD = cutoff `0c0c85823baa1785f7469513187a6cae1cc1f248` (165 custom commits, **zero** subsequent). Unlike the archive snapshot, worktree had 20 modified files across database/schema, queue, execution, HTTP, SDK, generated CLI and tests plus three untracked worker control/version/prompt ID migrations. Exclude all WIP. Next time check ancestry and audit committed changes since this pin only.

In `report/`, use `INVENTORY.md`, `authority/README.md`, `coverage/{feature-commits,feature-tests,references,test-locator}.csv` and `evidence/v1/` with each cited dossier. `coverage/acceptance.csv` maps 587 proposed probes to exact lines, not replacements for originals or automatic mandates. `features/F037.md`, `F038.md`, `F039.md` and `coverage/RECOVERY.md`: F037 was once next free, later allocation unknown. Reserve all three without blocking known work. F027 permanently retired; F024 A47-A49 stay retired.

## Authority and updates

Every defined entry incorporates **all** its original contracts, cases, diagnostic questions, non-goals and V1 source map by ID. Consult explicit owner decisions first, then the original definition and evidenced clarifications. Implementation and tests inform interpretation but cannot silently narrow intent.

1. Verified local source `/home/savochek/Downloads/OpenCode-V2-Migration-Kickoff-2026-11-04.tar.gz`, SHA-256 `a62745a12f378e77c0f8b33f1a714baebd8b2ccf5eaeb03c1109104b083b79ba`. Inside `OpenCode-V2-Migration-Kickoff-2026-11-04/` use `specs/Fnnn-*.md` (not pre-recovery history), `evidence/Fnnn-sources.json`, `ACCEPTANCE-CATALOG.csv` and `DIAGNOSTIC-CATALOG.csv`, filtered by ID. Catalog baselines are not V2 results. Check `commit-coverage.csv` and `source-delta-coverage.csv` for provenance. For V1 use the mapped Git objects at the named revision (kickoff reference `2931c950db2ac2c499ab10bf509239d1c6c69963`; later B21 reference `baf3cfccf0146a33ef100f3b28b9060c649d8869`), not today's branch tip. If unavailable, request the matching material rather than guessing.
2. Case numbers are feature-local. `F026/A02` is shorthand for original `F026` case `A-02`. Resolve by feature, family and number, retaining original spelling in evidence (including `AC-`, `DG-`, `WQ-`, `TQ-`, mixed hyphenation and diagnostic rows within acceptance catalogs). Do not allocate new identities to normalize punctuation.
3. Use linked feature guides and the detailed batch records in [PORT-STATUS](../PORT-STATUS.md), including limits and later fixes. Its early inventory predates later ports, e.g. F023. Check actual `Behavior-Spec` trailers, diffs, [plans](../../plans/) and journal: a cross-reference (notably F027) does not confer implementation or approval. Plans are not verdicts. Preserve conflicting evidence and escalate unresolved intent.

A second verified copy of the kickoff archive with the same digest is at `/home/savochek/.local/state/opencode-migration/reboots/reboot-20261106T133342Z.ppj1ymsw/original-kickoff.tar.gz`.

Update the relevant entry, not a parallel ledger: contract and case source, owner and implementation status, current code/commits, tests and uncovered risks, verification **revision, cases, result, limits and evidence**. On a new baseline reset verification before recording runs. Preserve older verdicts with their pins. Follow [change control](../POLICY.md#before-changing-anything).

## F060

**Production Web guide to fork features** · T00 complete. Owner-requested V2 addition, not a V1 port. App owns navigation and presentation; the registry remains the historical authority.

**Through T35:** The [catalogue](../../../packages/app/src/fork/catalogue.ts) groups 53 IDs into 43 entries: F001-F018, F020-F026, F028-F036, F040-F047 and F049-F059. The [guide](../../../packages/app/src/fork/features.tsx) includes queue, controls, tabs and resize previews. It describes build differences, not server capabilities. Neither native equivalent nor the guide itself gets a card.

**T00 evidence (2026-12-12, `2d4d93995c`):** 33 baseline references in 24 entries. Catalogue test, changed-file lint and four F060 production browser cases passed (Settings, palette, narrow keyboard navigation, queue isolation and authenticated `/opencode/` deployment via `e2e/base-path.config.ts` with `build --base=/opencode/`). Asset inspection confirmed separate lazy guide and preview chunks, still eligible for PWA precaching. Broader App and E2E typechecks reported unrelated diagnostics. Independent review passed on round two after lazy-copy, coverage, classification and prefixed-auth corrections.

- **A01 Navigation.** Lazy production `/fork/features` route from Settings > About, command palette and direct links to individual features. Respect the application base path and authentication on entry and refresh. Back returns to the previous context. Support narrow and wide layouts, keyboard operation and visible focus.
- **A02 Content.** Compare this build with upstream `v2.5.1` (`d98c6c1`). Cover every real surviving fork difference across surfaces, not just Web. For mixed features describe only the implemented residual. Exclude retired, wholly native, undefined and unfinished work. Explain the difference, why it matters, defaults, where and how to use it, examples, prerequisites and limitations. Do not infer availability on a connected server or probe it.
- **A03 Discovery.** Use stable typed feature IDs tied to this registry. Search compact entries and open details. Provide four independently filterable badge dimensions: change, implementation (including plugin classification), surface and area. Test combined filters, empty results, clearing and direct selection.
- **A04 Queue example.** Lazy-load the actual production queue UI on demand with synthetic in-memory items and local actions. Reset restores the fixture. No real session, provider, queue request, persistent write or other external effect. No Lab dependency or imitation UI.
- **A05 Proof.** Reconcile guide IDs and claims in both directions against actual upstream differences and production owners. Exercise A01-A04 in an isolated browser against built production assets. Check denial and authorized routing under a base path, refresh, Back, keyboard/mobile use, load boundaries, demo changes and reset. Observe requests and state before and after to prove isolation. See [coverage](../COVERAGE.md#fork-guide) and [placement](../PLUGINS.md#fork-guide).

## F036

**Inline prompt controls and persistent session model/variant selection** · T01 complete · mixed native and fork ownership

**T01 (2026-12-13, `7a8226e184`):** Implemented directly on V2.5.1 under [Q1](../BACKLOG.md#owner-decisions). Keep the [operations supplement](operations.md#f036), V1 landmarks (`064ad28654`, `2931c950db`, `020ddf651c`, `034efe896f`), frozen 68-row crosswalk and execution oracle. See [evidence and limits](../COVERAGE.md#t01-f036) and [placement](../PLUGINS.md).

Web Composer and the TUI prompt distinguish selected `@model:`, `@variant:` and `$` Skill references from literal text. The last selected model and variant win independently. `PromptInput.Selection` carries one-shot intent through Protocol, generated clients and Server; omission permits inheritance, `variant: null` requests Default. Core Session, Inbox, queue and runner own admission and execution. Only Web tracks a deliberate picker edit until matching confirmation; queued and admit-only work capture saved or explicit choices without spending it. TUI persists session choices in `model.json`. The F060 catalogue and isolated controls preview describe this distribution, not connected-server availability.

Original C-01 to C-12, A-01 to A-44, D-01 to D-12. Preserve literal lookalikes, offsets, attachments, drafts and history. Only deliberately selected controls have semantics. Distinguish absent, explicit Default and explicit override. Immediate steer inherits a verified live parent selection through tool continuations, not a busy flag. Queued work captures the persistent/default choice; one-shot choices override without changing it. Keep first admission on retry, validate before effects, check selected Skill permissions and deduplicate outcomes. Preserve session-local TUI choices across hydration, concurrent saves and failures. No F027 authority.

**Historical only: pre-T01 records as of 2026-12-12.** Open issues below refer to the archived experiment and replay, not the accepted port.

- **Historical baseline:** `f8ecf91c79`, `b38f9aad11` (ledger only). [B10](../PORT-STATUS.md) lines 1552-1556, `app/e2e/regression/composer.spec.ts`. V2.2.5 mock submission passed A-02, A-11, A-14 literal cases, supporting A-16/A-43 only. No typed-chip, execution, persistence or whole-feature acceptance.
- **Not in the replay:** unfinished V2.2.5 snapshot (37 modified, seven untracked) under `/home/savochek/.local/state/opencode-migration/`: `F036-recovery.d8pNc4.tar`, adjacent `F036-recovery.d8pNc4.tar.sha256` (SHA-256 `ecb18a266e70db698e5f82fd22c9133159a8d9ef476514979b1b7314c6f69779`), `F036-recovery.d8pNc4/HANDOFF.md`. See `history/authority/`, the archived `prompt-controls.md` crosswalk and `history/evidence/intent-final-{manifest,addendum}.json` there. Experimental admission, selection lifetime and prompt-intent work is unaccepted; command/WorkQueue precedence, races, Skill authorization, editors, persistence, client/schema failures and end-to-end proof remain open. Original B10 review transcript unavailable. Respect existing review limits in the handoff.
- The archive is a reference, not a patch series. Leave the V2.2.5 worktree untouched.

**V2.5.1 verification ([C](../rebases/v2.4.3-to-v2.5.1.md)):** Partial. Only the committed `composer.spec.ts` literal regression (`2c81c32b97`) was in scope. Mock Chromium passed unselected model and Skill lookalikes as literal text (A-02/A-11/A-14). No archive recovery, new control port, selection persistence or execution acceptance. F007/F008 capture checks do not close this feature.

## F037

Missing definition · blocked / not implemented. No authoritative name, V1 mapping, cases, tests or verification identified. See [ledger](../PORT-STATUS.md) line 1251: the recovered set ends at F036. Obtain authoritative specifications from the owner before assigning scope.

**V2.5.1 verification ([C](../rebases/v2.4.3-to-v2.5.1.md)):** Blocked, outside the replay. No definition, implementation or cases to verify. Not retired.

## F038

Missing definition · blocked / not implemented. Same source search and evidence gaps as [F037](#f037); requires its own authoritative definition.

**V2.5.1 verification ([C](../rebases/v2.4.3-to-v2.5.1.md)):** Blocked, outside the replay. No definition, implementation or cases to verify. Not retired.

## F039

Missing definition · blocked / not implemented. Same source search and evidence gaps as [F037](#f037); requires its own authoritative definition.

**V2.5.1 verification ([C](../rebases/v2.4.3-to-v2.5.1.md)):** Blocked, outside the replay. No definition, implementation or cases to verify. Not retired.
