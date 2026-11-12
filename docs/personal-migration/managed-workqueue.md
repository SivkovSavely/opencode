# Managed WorkQueue Gateway

## Current Scope

F028 is **accepted for the documented native synthetic baseline after parent
integration**, on accepted F025 commit
`75c29badd1c525e38a77ee2d064a7fb86e061b05`. Independent PASS1 found no actionable
findings after inspecting all 14 paths, including all eight new files, the full
authority and relevant native/SDK callers. The review loop is closed at **1/3**;
no further review was requested after the clean pass. This is not operational
enabling or a production-readiness certificate. A dedicated Location
producer registers only approved native direct tools when the trusted managed
startup policy is valid. Missing, invalid, nonmanaged or foreign-directory policy
offers no WorkQueue tools. Generic MCP, shell and global permission precedence
are unchanged.

The native approval proof also exposed a prerequisite event-encoding bug:
`Permission.request` explicitly emitted an absent `message` as `undefined`.
It now omits that field when absent, as required by the existing event schema.
This changes neither rule evaluation nor approval decisions. The native tests
wait for a real pending request, verify its canonical tool source and project,
then independently exercise approval and rejection before any command admission.

Authority: the pinned F028 specification, all 10 contracts, 28 acceptance rows and
10 diagnostics. The fixed catalog and read-only set were read through active Git
from V1 `e89cc42867c3eef2509233952dc19a6f2de92aed`, not its checkout. V1's SDK
implementation is not used as target protocol code.

## Implemented Boundary

`ManagedProfile` captures the raw `OPENCODE_MANAGED_WORK_QUEUE` launch value next
to its existing startup policy. `ManagedWorkQueue.loadPolicy` requires managed
mode and exact JSON keys `directory`, `project`, `tools`, `url`. The project is
`^[A-Z][A-Z0-9_]{0,63}$`; the URL must equal its canonical `URL.href`, use numeric
`127.0.0.1`, HTTP, a positive explicit nondefault port, `/mcp`, and exactly one
matching project query. Credentials, fragments, extra parameters and aliases
such as `localhost` are refused. Existing directories are canonicalized; a
matching symlink is allowed but another checkout is not. Policy tool names must
be a nonempty, duplicate-free explicit subset of the fixed 24-name catalog.

The adapter uses installed split MCP Client/Core **2.3.1**, not V1 SDK 1.29.0.
It explicitly selects the SDK's **legacy initialize era**, with no modern
`server/discover` probe or fallback. The synthetic runtime evidence negotiates
`2025-03-26`; other SDK-supported legacy revisions are not separately certified.
Modern `2026-07-28`, generic MCP, OAuth and general schema parity are not claimed.
Input/output definitions must compile as strict draft-07 schemas. References,
schema identities, header-mirroring declarations and project overrides are
rejected. The SDK's default `listTools()` auto-pagination is deliberately not
used: one SDK-validated `tools/list` request preserves `nextCursor` for rejection.

Discovery only initializes and lists. Known unapproved names are hidden; unknown
or duplicate catalog names, detached execution, pagination, missing approved
tools and invalid schemas reject the catalog. Invocation gets a fresh catalog,
compares its selected advertised definition when supplied, validates input with
the SDK's AJV provider, and checks project-scoped issue/dependency identities and
canonical checkout arguments before reaching a tools/call gate. Arguments are
snapshotted before asynchronous work; nested object overrides are checked too.
Eight fixed read-only hints are metadata, not grants.

`prepare` constructs a process-free handle synchronously. `startPaused` performs
metadata work and waits until the actual SDK `tools/call` custom fetch is held.
`authorize` checks a monotonic 40-second deadline and synchronously starts at
most one actual fetch, returning a positive receipt only when it did so.
`ManagedCommand.runPrepared` shares F025's acquire/use/release lifecycle with the
unchanged Linux entry point. It retains the process-free handle before metadata,
admits under immediate SQL with the original `ManagedCommand.Current` permit,
and rechecks the original fence, ancestry generation, retirement, native child
authority and local deny ceiling inside immediate authorization SQL. There is no
late Session-ID capability lookup or second runner/store. Every authorization
transaction failure, including a deferred-FK COMMIT failure after dispatch,
joins and settles outside SQL. Remote evidence uses the existing permanent JSON
column with `kind: workqueue`; no OS termination result is invented.

Each exact `wq_*` action still passes normal `Permission.assert`, with its native
tool message/call source. Separate local ceilings preserve current-agent,
inherited Session and delegating-parent denies despite native last-match merging.
The parent identity comes from the assistant message of a validated current
native subagent link, not the parent's later selected agent. This is native
server-owned provenance, not caller-provided metadata. Unsupported queue-style
or stale child authority fails closed. Read-only hints do not grant permission;
a generic `edit` deny is not a WorkQueue action deny.

The custom transport admits only initialize, initialized, tools/list and
tools/call POSTs to the exact URL. SDK standalone GET is answered locally with
405; remote cancellation notifications are locally suppressed. No GET, DELETE,
redirect following, credentials, arbitrary headers, OAuth, retry, reconnect or
replay reaches the server. Each real HTTP request has a **39-second** deadline;
SDK requests have **40 seconds**, with no progress extension. The **one MiB**
response limit is checked during byte reads before SDK JSON/SSE parsing.

Before dispatch, cancellation closes the gate and can abort metadata. Afterwards,
cancellation neither aborts the operation HTTP nor rejects its SDK-facing gate:
it joins the same raw HTTP plus SDK request through the bounded deadline. A valid
inline SDK success is confirmed; HTTP/protocol/schema/transport errors, isError,
oversize and deadline after dispatch are unknown (`cleanup: failed`). No remote
result is represented as an OS exit status. Pending/running/unknown rows block
safe drain. Unknown evidence survives file-database reopen without replay or
death-based remote repair; reconciliation remains external. Held replies keep
Stop/retirement ownership active until the same request joins. Even confirmed
command settlement does not restore irreversible root coverage.

Native structured output and metadata carry project, command identity,
confirmation, cleanup and sanitized error information. The existing output
service adds truncation metadata and retained output files. Settlement precedes
presentation: a real filesystem failure creating the truncation directory leaves
the remote command confirmed, even though the tool message reports an error.

## Contract Crosswalk

Evidence owners are `packages/core/test/managed-workqueue.test.ts` (actual SDK
protocol), `managed-workqueue-native.test.ts` (actual SessionExecution ->
SessionStep -> native registry/permission/managed gate), and
`managed-workqueue-durable.test.ts` (independent file-SQLite connections/reopen).
`managed-command.test.ts` also owns the common prepared-result boundary.
All gateways, models, agents, policies and storage in these proofs are synthetic
and private. A crosswalk row describes bounded implementation evidence, not
universal runtime or operational acceptance.

| ID   | Current evidence and remaining work                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------- |
| C-01 | Import-time raw snapshot; native absent/invalid/nonmanaged policy offers no tools or HTTP.                        |
| C-02 | Exact URL/project policy and redirect refusal; numeric loopback is still only operator trust.                     |
| C-03 | Canonical aliases and checkout bodies; native foreign Location/current-child rejection.                           |
| C-04 | Fixed 24-name catalog and explicit operator ceiling; unapproved names hidden, unknown catalog rejected.           |
| C-05 | Metadata-only discovery; fresh catalog, compiled input/output schemas and selected-definition comparison.         |
| C-06 | All 24 exact native actions allow/deny tested; both real subagent conflict directions plus allowed-child control. |
| C-07 | Original Current reaches real fetch through shared immediate admission/authorization; stale fence denied.         |
| C-08 | Predispatch metadata/gate cancellation; postdispatch Stop/retirement and held original reply join.                |
| C-09 | Valid inline completion versus durable uncertain HTTP/RPC/MCP/size/lost-reply outcomes, independent reopen.       |
| C-10 | Controlled 39/40-second deadlines; incremental JSON/SSE byte bounds, native truncation and presentation failure.  |

## Acceptance Crosswalk

| ID   | Current evidence and remaining work                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | Native absent policy: no advertised WorkQueue action and zero HTTP.                                                                                   |
| A-02 | Invalid JSON fails closed, including native producer startup.                                                                                         |
| A-03 | Unknown, duplicate and empty operator lists rejected.                                                                                                 |
| A-04 | Hostname localhost rejected.                                                                                                                          |
| A-05 | Extra/duplicate query rejected; redirects never followed.                                                                                             |
| A-06 | Project/query mismatch rejected before metadata.                                                                                                      |
| A-07 | Native foreign Location rejects even under matching project/policy labels.                                                                            |
| A-08 | Canonical discovery alias and canonical actual checkout body accepted.                                                                                |
| A-09 | Concurrent native Sessions produce distinct rows matching their own captured owner/execution/fence.                                                   |
| A-10 | Known unapproved names hidden; arbitrary catalog names reject discovery.                                                                              |
| A-11 | Fresh catalog rejects changed selected schema before tools/call.                                                                                      |
| A-12 | Real subagent parent deny/child allow and inherited allow/child-agent deny; no operation. Parent selection change cannot erase delegating-agent deny. |
| A-13 | Every one of the 24 native actions, including all mutations, succeeds under generic edit deny; exact named deny blocks it.                            |
| A-14 | Missing Current and stale original fence produce no operation or admitted command.                                                                    |
| A-15 | Retained metadata cancellation settles confirmed undispatched evidence.                                                                               |
| A-16 | Independent SQLite retirement-first authorization confirms no-op; no HTTP operation.                                                                  |
| A-17 | Independent dispatch-first retirement joins the same held response; no replacement request.                                                           |
| A-18 | Actual SDK success settles original native permit and permanent remote evidence.                                                                      |
| A-19 | Native 503 becomes unknown; independent file reopen retains it with exactly one tools/call.                                                           |
| A-20 | Truncated/lost original reply and dispatched HTTP deadline remain unknown; lost-reply evidence persists after reopen.                                 |
| A-21 | isError is exposed as failed cleanup/unknown, including native metadata and durable reopen.                                                           |
| A-22 | Incremental JSON and SSE exceed one MiB without EOF; adapter finishes uncertain before SDK parsing can await EOF.                                     |
| A-23 | Bounded buffered SSE success through the actual installed SDK.                                                                                        |
| A-24 | Actual SDK timeout closes held fetch; monotonic expired authorization refuses late dispatch even without timer callbacks.                             |
| A-25 | Native output truncation metadata/files; actual filesystem presentation failure leaves remote evidence confirmed.                                     |
| A-26 | Rebuilding native storage/command services retains unknown rows and sends no request; no remote death repair/replay exists.                           |
| A-27 | Native held reply keeps retirement draining/Stop active until joined; confirmed cleanup does not repair root coverage.                                |
| A-28 | Native Location producer/direct tools, normal permissions, original durable gate and split SDK restricted legacy transport.                           |

## Diagnostic Crosswalk

| ID   | Interpretation and current evidence                                                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01 | No cryptographic process identity; numeric loopback remains an explicit boundary risk.                                                                                       |
| D-02 | No remote idempotency/join/cancel API assumed; exactly one operation and no replay.                                                                                          |
| D-03 | Actual-fetch synchronous receipt plus SDK/monotonic terminal gates; native deferred-COMMIT failure joins outside SQL.                                                        |
| D-04 | All 24 exact actions exercised through native allow/deny, plus real child/parent ceiling conflicts; read-only grants nothing.                                                |
| D-05 | Auth/extra headers/project overrides rejected, transport credentials omitted, raw request/error bodies not logged. Operator-approved free-form text is not a secret scanner. |
| D-06 | Non-EOF incremental JSON/SSE byte-ceiling proofs precede SDK parsing; no unbounded raw buffering.                                                                            |
| D-07 | Real FileSystem.makeDirectory failure becomes a native tool presentation error; original remote settlement stays confirmed.                                                  |
| D-08 | Native nonmanaged producer advertises no WorkQueue actions and makes no HTTP request.                                                                                        |
| D-09 | Process death cannot prove remote termination. Unknown remains unresolved after reopen; external reconciliation required.                                                    |
| D-10 | Only private synthetic loopback port-zero servers, fake LLM/agents/policy and native SQLite; no real WorkQueue or production data.                                           |

## Parent Validation And Limits

Validation logs and exact command ledger are retained privately under
`/tmp/opencode/f028-work/parent-private`. The phase report indexes red/green
history, including initial fixture/implementation errors, current validation and
hashes. Parent strict-native validation passed **593 tests, 11 skips, zero
failures and 3,052 assertions across 17 Core owners**, seed 2807. After replacing
nested service yields with named bindings in one test, the four owning files
passed **146 tests, zero failures and 830 assertions**, seed 2808. The separate
official Core typecheck passed. Root canonical verification passed **35/35
tasks, 29 cached**; main lint reported 2,211 warnings and zero errors, not a
warning-free or aggregate warning-total result. Writer repetitions and adjacent
results remain separately attributed in the Phase 2 report.

The parent inspected every actual cached path, including all eight new files;
only the two acceptance documents changed after the clean review. Source and
canonical-path seals, 14 selected actual generated artifacts including three
hidden manifests, 46 dependency/lock files and all 81 historical migrations were
checked. `/tmp/opencode/f028-work/PARENT-FINAL-INTEGRATION.md` indexes this proof
and the authorized local commit. No public Protocol, dependency, database schema,
migration or generated client/catalog evolution was needed.

The private Phase 2 report and manifest enumerate exact current files/hashes,
commands, failures, repeats and cleanup. No production policy is installed by
this implementation. Operational enabling needs a separately approved trusted
launch policy and gateway; project config, .env, tool arguments and request
headers are never configuration sources. Restarted unknown operations are not
safe to retry merely because this process or the HTTP connection ended.

F027 leases/accounting/provider restrictions remain permanently retired. F029,
F030 and F031 remain later-owned. F024's known concurrent projection-deletion
terminal Bus FK/failed-settlement drain veto remains explicitly unfixed; do not
mask the SQL failure. Confirmed command cleanup does not repair irreversible
F024 root-coverage loss. Broader historical NOT GREEN, E2E 13 and null 0/3
benchmark evidence are unchanged. No neutrality, universal platform cleanup,
cutover, production enabling or external exactly-once certificate is claimed.
