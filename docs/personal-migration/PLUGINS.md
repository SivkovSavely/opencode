# Native and plugin opportunities

## Current placement through T35

**2026-12-13, `46e9c5a073`.** Use the [registry supplements](features/README.md#remaining-parity) for the accepted boundaries. A built-in tool can expose an action without owning its authorization or durable effects.

- **Native:** F019 uses the existing workspace selector. F015 verifies checkout identity and F053 binds draft promotion. F048 keeps native priority serialization without a dependency patch. F047 adds CLI commands and Core `plugin/provider/codex-{usage,reset}.ts`, not a replacement transport.
- **Built-in and mixed:** F049 extends the built-in Skill tool. F044/F045 combine tools with host selection and launch checks. F051 uses the built-in Context panel (`gui-plugins/src/context/dcp.ts`) with scoped reads through `server/src/handlers/session-dcp.ts` and Core. The panel cannot grant access.
- **Host enforcement:** F040 tools call Core control and watch services. F041-F043 require dispatch, recovery, pause and wait checks at the execution owner. F050 validates idle replacement in `core/src/location-reload.ts`. Observers cannot enforce these decisions. T17 destructive settlement remains deferred.
- **Direct changes:** F036 uses native editor surfaces plus fork source, not a plugin-provided editor. F046 and F052-F057 extend App preferences, layout, drafts, rendering and input. F058/F059 stay with history and snapshot owners; T03 optional tooling is not a runtime dependency.

Apply the [decision order](POLICY.md#choose-the-least-costly-correct-implementation) again on every target. No new privileged SDK or extraction prerequisite.

## Fork guide

[F060](features/README.md#f060) targets standalone production Web. Reuse native navigation, About, palette and queue rendering. An external GUI cannot supply standalone Web; a built-in command alone does not provide direct routing, authentication and Back. Keep missing integration local to App rather than adding an SDK for one guide. Classify each documented feature by its actual enforcing owners, not by how the guide displays it.

## Check the actual host

**Historical triage (2026-12-12, `f205d01fd4`).** The options below are investigation leads, not accepted extractions. The F036 row and command contract were updated at T01 (2026-12-13, `7a8226e184`).

- Read [plugin guidance](../../packages/plugin/AGENTS.md), [built-in GUI guidance](../../packages/gui-plugins/AGENTS.md) and root loading rules. Inspect the package exports, [Promise](../../packages/plugin/src/promise/plugin.ts) and [Effect](../../packages/plugin/src/effect/plugin.ts) server contexts. They expose selected capabilities, not the entire client. For example Promise automation exposes create/list/delete, not ownership of the recurring dispatch loop. Server activation is asynchronous per Location. Handlers use loaded contributions now; clients track readiness and updates. A safety gate that must always run cannot depend on a late hook.
- [TUI context](../../packages/plugin/src/tui/context.ts) provides slots and a client. Check actual command registration, key conflicts, focus, selected server and session, teardown and late responses. A client action is not a trusted backend policy.
- [App root](../../packages/app/src/runtime/plugin/root.tsx) filters built-ins by platform. [PluginGuiLoader](../../packages/app/src/runtime/plugin/plugins.tsx) needs `platform.plugins`: desktop main supplies `./gui-experimental` bundles from **its own** server, not arbitrary remote servers. **Standalone Web runs built-ins only** here. Follow [renderer composition](../../packages/gui-plugins/src/renderer.ts) and [main composition](../../packages/gui-plugins/src/main.ts); do not require desktop IPC on Web. `gui/host`, `gui/builtin` and `gui/updater` are workspace infrastructure, not public escape hatches.
- Check [GUI context](../../packages/plugin/src/gui/context.ts) and [setup](../../packages/plugin/src/gui/plugin.ts). Keep renderer registration synchronous, heavy content lazy, resources scoped to the owning signal and late completions guarded. Test actual host activation, disabled state, disposal, reload and subscription cleanup with the native plugin graph, plus permission denial and supported platform behavior. Check for collisions and no impact when absent.

## Triage by responsibility

| Features | First option to investigate | Keep or prove before moving |
| --- | --- | --- |
| F019, F003, F018 | Keep native selector and Jump. Recheck native settings/key bindings before carrying editor deltas. | Exact paged navigation, server scope, composition and touch precedence, not just similar menus. No second selector or picker. |
| F001, F002, F004, F005, F016 | Built-in GUI commands or panels for search and inspection if context suffices. | Home collections, precise timeline reveal, raw per-call details, clocks and child routes may need typed selection/reveal or contribution points. Keep storage, indexing and required inline rendering with their owners until demonstrated. |
| F007, F008, F010, F012, F035 | Best small pilots: TUI command/dialog over public client, then built-in GUI commands for optional management views. Compare native Inbox, retry and automation first. | Verify actual client methods, receipt/revision access, confirmation, focus and captured target. Composer interception, shutdown authority and durable occurrence ownership are not ordinary command contributions. |
| F006, F009, F011, F024, F029 | Reuse native Inbox, execution, retry and permission primitives. | No demonstrated public atomic admission, settlement, prune or recovery boundary. Keep narrow host guards rather than coordinating by notifications. Native recovery is not proof of fencing. |
| F013-F015, F017, F020 | Compare native MCP pool, OAuth accounts, worktree provider and connection recovery. External provider contributions may fit independent discovery. | Session grant revocation, credential isolation, exact placement, shared order, stale responses and reconnect belong at the enforcing boundary. Validate provider reach; discovery alone is not parity. |
| F021, F023 | Prefer stock API tooling and release helpers if equivalent. Separate optional client tooling from host dispatch. | Generated coverage, unsupported transports, grants, package contents and atomic installation require concrete proof; a runtime plugin cannot replace packaging. |
| F022, F032 | External event subscriber for optional summaries; prefer native SQLite adapters. | Public events cannot demonstrate lock timing. Keep bounded, redacted sampling near the owner unless a reusable scoped diagnostic feed has a real consumer. |
| F025, F028, F030, F031, F033 | Inspect existing built-in tool registration, native tasks, compression and daemon. External tool adapters only for independently authorized operations. | Tool exposure is separable from process cleanup, non-bypassable gateway, workspace confinement, cancellation and output ownership. No raw database or privileged state handoff. |
| F026, F034 | Re-evaluate native compatibility and import support. | Read-only refusal must precede writable open and plugin startup. Keep lineage validation and replay atomic with storage. |
| [F036](features/README.md#f036) | Mixed. Extend native Web Composer and TUI prompt parts, pickers and TUI preference storage directly. Desktop injection misses standalone Web; suggestion commands cannot own typed ranges, literal restoration or edit receipts. | Core Session, Inbox, queue and runner own first admission, saved vs live selection and continuation. `prompt-skill.ts` checks permission before content access. Text hooks cannot recover deliberate selection; observers run too late to authorize reads or arbitrate admission. No model lease. |

F036 passes optional `CommandInvocation.selection` through both `plugin/src/{promise,effect}/command.ts` interfaces to the command path (`core/src/plugin/command.ts`, `core/src/config/plugin/command.ts`). It carries one invocation's model/variant intent, not permission or persistent state. Omission permits defaults; a null variant requests Default. This is not a new editor hook or plugin-owned admission mechanism. See [command and boundary tests](COVERAGE.md#t01-f036).

F027 is permanently retired; F037-F039 lack definitions. Do not design SDK surfaces for them. Treat all proposed gaps as questions until traced. For any proposed extension record the consumer, exact missing operation, capability scope, teardown, compatibility and tests with and without the consumer. Compare total upkeep with a direct patch; defer large extractions to separately reviewed work.

## V2.5.1 assessment

**Historical host findings (2026-12-12, before T00).** Later placements above supersede the proposed options, notably the built-in F051 panel.

At implementation pin **C** in the [rebase journal](rebases/v2.4.3-to-v2.5.1.md), the [existing classifications](#triage-by-responsibility) stand. A package listing does not establish activation in another host.

- **Server.** Plugins [activate asynchronously](../../packages/core/src/plugin/supervisor.ts) per Location. Handlers can await registered hooks, but never wait or retry for activation. Cold lists can be partial or empty; actions can return not-found. Clients refresh on updates; some [one-shot commands](../../packages/cli/src/services/plugin-startup.ts) poll briefly. The [Core loader](../../packages/core/src/plugin/module.ts) checks `plugin.use` against the actual install target alongside managed-profile and conflicting-queue restrictions.
- **CLI and TUI.** [Plugin add](../../packages/cli/src/commands/handlers/plugin/add.ts) routes packages with server or GUI parts to server configuration, TUI-only packages to TUI configuration. The [TUI](../../packages/tui/src/plugin/context.tsx) reconciles built-ins, local discovery and active server entries advertising a TUI part, with explicit configuration last. It resolves `./tui` locally; server inventory alone does not trigger installation.
- **GUI.** [Standalone Web](../../packages/app/src/runtime/plugin/root.tsx) has no `platform.plugins` bridge and runs platform-eligible built-ins only. [Desktop main](../../packages/desktop/src/main/plugin/host.ts) also fetches prebuilt CommonJS `./gui-experimental` bundles from its own server, not a selected remote server. Entries must be active, non-builtin and advertise GUI with a nonconflicting ID. Disabling a GUI gates setup, not top-level evaluation or server/TUI activation. It is not a sandbox.

**Evidence at C.** Catalog reads completed during blocked activation. Fixture tests covered entry routing, policy, TUI precedence, reload and cleanup. All 147 selected GUI host tests passed (21 SDK, 56 App, 70 Desktop), including stale updates and disposal. These used controlled bundles and simulated bridges, not a real package install or live Desktop IPC.

**Deferred.** Optional TUI commands and built-in GUI panels remain candidates. Keep required Web rendering, atomic admission and recovery, recurring dispatch, MCP grants, OAuth isolation and managed execution with their enforcing owners. Built-in tool registration does not expose those guarantees to external plugins. No extraction or SDK expansion is approved. F027 stays retired, F036 is implemented, and F037-F039 remain undefined.
