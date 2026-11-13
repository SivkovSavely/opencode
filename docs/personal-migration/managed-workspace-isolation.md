# Managed Workspace Isolation: Native Baseline

F031 Tasks 1-8 against native V2, not a V1 route compatibility layer.
This is a documented bounded synthetic/native baseline, not an operational deployment.
No full-suite, security,
platform, production, cleanup or workspace-reuse certificate is asserted.

## Trust And Startup

`OPENCODE_MANAGED_PROFILE=1` and an explicitly supplied
`OPENCODE_MANAGED_WORKSPACE` enable dedicated HTTP scope. The workspace must
already be an absolute, existing, accessible canonical directory. An empty,
relative, missing, inaccessible or symlink-alias binding refuses module startup.
Omitting the binding does not provide HTTP isolation, even in managed-profile
mode. `ManagedWorkspace.Policy` is trusted dependency injection, not request or
project configuration. It is distinct from organization `ManagedPolicy`.

Capture precedes application project/plugin discovery. A trusted launcher must
also supply a clean startup environment and disable any runtime-level dotenv
autoload before importing application code (for Bun, `--no-env-file`). An
application cannot establish trust in environment values already changed by an
untrusted launcher or runtime before module evaluation.

Network `ServerProcess`, `ServerFetch`, and direct network router construction
require the ordinary native password in dedicated mode. Authentication is not
assignment identity, OS isolation or a plugin sandbox. `createEmbeddedRoutes`
is an explicit privileged in-process host interface and intentionally has no
network authentication; exposing it requires an authenticating host adapter.
The same HTTP gate still applies to its router. Operator plugins and explicit
SDK plugins remain privileged host code, never candidate-sandboxed code.

## Native HTTP Surface

Only these full method/path pairs are granted. Placeholders denote one native
resource identifier, not path prefixes. Native authentication and handler
validation still apply. Session list/cursors are deliberately denied.

```text
GET /api/info
GET /api/event
GET /api/command
POST /api/session
GET /api/session/active
GET /api/session/:sessionID
GET /api/session/:sessionID/message
GET /api/session/:sessionID/message/:messageID
GET /api/session/:sessionID/inbox
POST /api/session/:sessionID/prompt
POST /api/session/:sessionID/interrupt
POST /api/experimental/session/:sessionID/retire
GET /api/session/:sessionID/permission
GET /api/session/:sessionID/permission/:requestID
POST /api/session/:sessionID/permission/:requestID/reply
GET /api/session/:sessionID/form
GET /api/session/:sessionID/form/:formID
POST /api/session/:sessionID/form/:formID/reply
DELETE /api/session/:sessionID/form/:formID
GET /api/experimental/maintenance/identity
POST /api/experimental/maintenance/enroll
POST /api/experimental/maintenance/prune
```

Everything else returns 403, including OPTIONS/HEAD, global/config/provider
discovery, direct commands, shell, generation, move/import/recovery, PTYs,
workspace dispatch, pairing, static assets and OpenAPI. The gate precedes outer
CORS, including early boot/readiness, and native routing/Location dispatch.
Upgrades, ambiguous encodings, literal semicolons, conflicting duplicate scope
hints, workspace identities, and conflicting body placement are denied.
Request-time aliases may resolve exactly to the captured canonical workspace;
all accepted dispatch uses that one bound graph. Supplied Session IDs and
parents require persisted exact local placement, not identity inference from
the ID. Missing IDs cannot reconstruct a historical Session by adoption.

Sensitive raw JSON duplicates are checked within each object, including escaped
key spellings; independent fields in opaque metadata objects or array elements
are not duplicates. Native prompt/admit-only decoding and durable payloads remain
unchanged. Malformed JSON and same-object sensitive duplicates are refused before
dispatch.

Only the existing prune and root-retirement replay paths may use immutable native
placement evidence after a Session projection disappears. Exact-scope prune
receipts or enrolled root proofs must match the current logical database, bound
project, canonical directory and local workspace. Retirement membership alone is
not placement proof. A live foreign/remote projection always denies; old evidence
cannot override it. Other Session operations still require live bound placement.
The native maintenance key, authentication, prune transaction and captured cleanup
remain authoritative; replay neither reconstructs a Session nor repeats deletion
notifications. PASS1's JSON/replay repairs are retained byte-exact in PASS2.
Both initial independent reviews returned NEEDS CHANGES; their findings were
corrected with native red/green evidence. FINAL PASS3 completed with no actionable
findings, closing the review loop at 3/3. This is bounded read-only review, not
operational authorization or an independently rerun runtime certificate.

`GET /api/session/:sessionID` is not running-status evidence.
`GET /api/session/active` filters the process-global set using persisted exact
canonical local placement, omitting foreign, remote and missing entries without
loading their Locations. Raw `Event.Payload` is filtered before encoding, using
its full Location including `workspaceID`, not the lossy public projection.
Unscoped, foreign and remote payloads are dropped; native connection/heartbeat
frames remain. Startup recovery excludes unbound Session/child placements and
dedicated network boot does not run unsupported schedules. Location graph
construction itself rejects foreign or remote references.

## Capability Boundaries

Managed project/compatibility discovery is suppressed. Candidate-root and
canonical candidate aliases are excluded from explicit config sources too;
managed `{file:...}` substitutions are refused before file reads. Candidate
plugins, ordinary Skills and instruction scans cannot expand the tool surface.
Explicit external operator plugin loading retains the preexisting approved
privileged trust boundary. Generic configured MCP is refused, even disabled
entries, before registration/connection; the F028 gateway is separate.

The model tool surface is the F030 restricted subset plus the native approved
Skill invocation described below. Immediate prompts are checked before
hooks, and transformed prompts before materialization. Filesystem URIs, legacy
structured parts/subtasks and Skill attachments are refused. Inline/stored media
remain untrusted bytes; source metadata is not a file-reopen capability. Queue
admission, pending preparation and prepared child execution are checked before
their corresponding side effects. F030 Task text remains literal, without file
or agent-derived authority. A queue-store lazy import prevents its admission
owner from eagerly loading the managed execution/command graph; the F030 reject
check still runs before native queue writes.

## Operator Skills

`OPENCODE_MANAGED_SKILLS` is a startup-captured JSON map from exact safe names to
absolute canonical `SKILL.md` files. It is trusted operator configuration, never
project configuration. Entries inside the candidate or primary project authority
are excluded. The native Skill instructions list names/descriptions only; the
ordinary path-based Skill catalog remains empty in managed mode.

Use checks parent components, ownership and modes, then opens with
`O_NOFOLLOW|O_NONBLOCK`. The FD must identify a current-user regular file, one
link, safe modes and at most 128 KiB. Bounded exact reads reject mutation, invalid
UTF-8, NULs and mismatched name/description frontmatter. Root-owned sticky shared
temporary ancestors are allowed; unsafe writable ancestors are not. Unavailable
entries disappear quietly. A native exact `skill` permission receipt precedes
use-time revalidation; output contains only approved text and a stable
`managed:<name>` label, without host paths, base-directory or auxiliary listings.
This text is guidance, not permission to commit or expand executable capability.
Prompt Skill attachments remain refused. Explicit host plugins remain privileged.

## Durable Readonly Ceiling

`OPENCODE_MANAGED_READ_ONLY_AGENTS` is a startup JSON array replacing, not adding
to, the exact defaults `reviewer`, `verifier`, `verifier-openai-luna` and
`reviewer-openai-luna`. Prefix matches do not classify a Session.
The native `managed_read_only` table stores only immutable positive Session IDs,
without projection foreign keys, false/allow rows, role claims or ownership leases.
Creation identity/policies and the first classified managed tool/Task establish
the restricting fact; parent facts and independent edit-deny policies inherit it.
Task reservation keeps the derived edit denial as independent durable policy.
Reopen, agent changes and later name-list/policy relaxation cannot erase it.
New classifications obey the replacement list. Metadata cannot upgrade or remove
a fact; unknown historical creation roles are not reconstructed.

Within each independent authority, a declared edit-denial resource restricts only
when native ordered `Permission.evaluate("edit", denial.resource, authority)` still
denies it. A later matching allow in that same authority can prevent a new fact;
an allow from a different authority cannot override a denial. This is the frozen
S07 declared-resource adaptation, not blanket-only matching or a wildcard-language
coverage proof. Exact roles and already-recorded positive facts remain restricting.

## Private Linux And Git

The existing ManagedLinux lifecycle mounts readonly Sessions' candidates readonly;
writable builders retain candidate writes. Both protect a linked `.git` file and
mask a standalone `.git` directory. `OPENCODE_MANAGED_GIT` optionally supplies the
exact JSON `{ "directory": "<bound candidate>", "snapshot": "<independent Git data>" }`.
The snapshot is mounted readonly at `/git`, never live host Git authority.
`GIT_DIR=/git`, `GIT_WORK_TREE=/work`, disabled global/system configuration,
prompts and optional locks are explicit. Without a snapshot `/git` is empty and
readonly; there is no host-Git fallback.
Pre-existing nested `.git` markers are rejected, whether directory, file or
symlink. The workspace-only tree check runs during nonexecuting preparation and
again before start; adding nested metadata between them cannot admit user code.
The trusted toolchain tree check does not inherit this workspace-only policy.

Preparation is nonexecuting; validation repeats before each start. Snapshot files
must be independent, current-user owned, safe-mode regular single-link files;
all hardlinks, including readonly links, symlinks, specials, overlap/shared
metadata, hooks, alternates and non-allowlisted configuration are rejected.
The accepted format is deliberately narrow: SHA-1 objects/refs, inert core config,
restricted ref alphabet and bounded 128 MiB loose/pack objects, with checksums.
This is not a general repository migration/parser compatibility guarantee.
Snapshot generation, freshness and trusted drained replacement are external
operator duties, not inferred from path validation. Startup/operator mutation
trust remains necessary; this is not a hostile-host filesystem sandbox.

Compiler namespace/gate, captured permits, pidfd identity without numeric fallback,
raw wait/EOF evidence, bounded output/deadlines and joined cleanup are retained.
Private scratch is ephemeral. Unknown cleanup stays unresolved and blocks reuse;
no new host Git executor, lease, commit/push or release authority is introduced.

## Evidence Limits

Native tests exercise authenticated fetch, actual embedded routing, an owned
ephemeral early network listener, the native API operation inventory, persisted
Sessions, counted Location loads, the raw Bus feed encoder, Config discovery,
disabled MCP marker refusal and native Session/queue admission. Phase 2 adds actual
native Skill/plugin/permission receipts; persistent root/child facts and Task
ceilings; SessionExecution-to-shell and Task-to-shell chains; strict private
Bubblewrap/compiler/FD lifecycle owners; readonly/writable Git status, diff, log,
ancestry, masking, hash preservation, scratch and use-time replacement refusal.
Two private authenticated in-memory server graphs reject cross-slot credentials,
placement and Sessions. They are not two deployed assignment processes.
No real accounts, providers, production profiles or protected workflows are used.
Focused package typechecks are separate from the parent-owned root check.
Detailed command, environment, PID, exit and nonzero classifications are retained
in the private contribution report under `/tmp/opencode/f031-work`.

The F024 concurrent terminal-deletion FK/failed-settlement veto remains unchanged.
F027 model leases/accounting/provider restrictions remain permanently retired.
F030 private one-use credentials, original-call/fence/ancestry/depth-eight policy,
joined cleanup/background refusal, saved approvals and strict compression remain.
No repair, drained-state, cleanup-success or historical ownership proof is
manufactured. No protected historical workflow was inspected or operated.

## Complete 71-Row Partition

Each authority row appears once below: 16 contracts, 43 acceptance rows and 12
design questions. `P1` and `Executed` mean bounded native evidence, not a full
acceptance certificate. `Partial` retains unexecuted combinations or trust limits.
`Source` denotes implementation inspection without an independent native negative.
`Operational` means unavailable authority or external responsibility, not a
skipped test that passed.

| Row | Partition | Native disposition / remaining scope |
| --- | --- | --- |
| C-01 | P1 | Canonical startup capture and invalid-binding tests; startup environment/project retarget control. |
| C-02 | P1 + PASS1 | One canonical graph; native foreign/remote/missing Session and adoption controls; counted loads; immutable replay evidence remains exact-bound and operation-specific. |
| C-03 | P1 | Explicit native pairs; actual API-wide default-deny router exercise and early network CORS check. |
| C-04 | P1 | Provider/config/discovery and unlisted operations denied; no credential projection added. |
| C-05 | P1 | Raw full-placement payload filter before encoding; unscoped/foreign/remote encoder count controls. |
| C-06 | Partial | Managed config/project/ordinary Skill/plugin/MCP discovery restricted; explicit host plugins remain privileged, not sandboxed. |
| C-07 | Executed | F030 restricted tools plus proven native Skill provenance; native permission/Task/shell controls. |
| C-08 | Executed | Actual plugin graph, descriptor validation, exact permission and use-time mode replacement. |
| C-09 | P1 | Immediate, hook-transformed, queued, pending and prepared-child refusal; inline bytes remain data. |
| C-10 | Executed + PASS2 | Exact identities and positive facts retained; same-authority ordered declared-resource matching, independent denies and path-denial reopen/Task inheritance exercised. |
| C-11 | Executed + PASS2 | Strict readonly/writable mounts; native SessionExecution ordered allow/deny controls; nested metadata refused at preparation and start. |
| C-12 | Executed | Independent readonly snapshot and explicit Git environment; live metadata hashes unchanged. |
| C-13 | Partial | Native config/hooks/alternates/link/overlap/ref/object negatives; freshness and hostile operator mutation remain external. |
| C-14 | Executed | Existing private compiler/pidfd/raw-exit/EOF/joined-descendant owners rerun with strict capability required. |
| C-15 | Operational | Trusted launcher, DB/secrets/network/host-plugin boundary documented, not deployed. |
| C-16 | Executed | Parent plan and accepted ledger suffix exact; old 89 migrations preserved; two additive migrations and native generated storage only. |
| A-01 | P1 | Native startup binding plus authenticated fetch fixture. |
| A-02 | P1 | Empty/relative/missing/inaccessible/symlink/trailing-alias capture rejects; omitted binding explicitly does not isolate. |
| A-03 | P1 | Real symlink alias request reaches only canonical bound Location graph. |
| A-04 | P1 | Foreign directory header denied by native fetch. |
| A-05 | P1 | Conflicting duplicate location query denied by native fetch. |
| A-06 | Partial | All header/query hints checked in source; standalone foreign header and duplicate query tests; full combinatorial matrix not claimed. |
| A-07 | P1 | Query workspace identity and persisted remote Session controls denied without foreign graph. |
| A-08 | P1 | Persisted foreign/remote Session native requests denied. |
| A-09 | P1 | Bound Session without hints succeeds; no foreign loads. |
| A-10 | Partial | Native create/get/active and discovery exercised; PASS1 adds authenticated admit-only metadata and exact prune/retire replay, with ordinary controls. Not all side-effectful operations executed; no legacy route aliases. |
| A-11 | P1 | Every currently declared ungranted native API operation tested through actual router; unknown-route/default-method controls. |
| A-12 | P1 | Native credential/provider/config surface denied before handler. |
| A-13 | P1 | HEAD/OPTIONS denied, including real early network preflight before CORS. |
| A-14 | P1 | Native GET command discovery succeeds; direct execution route is in API-wide denied inventory. |
| A-15 | P1 | Native `/api/event` raw feed tested; no `/global/event` compatibility alias. |
| A-16 | Partial | Config source/alias native tests, actual candidate plugin marker and empty ordinary Skill catalog; exhaustive hostile plugin fixtures deferred. |
| A-17 | P1 | Native disabled generic MCP rejects without marker execution; existing ordinary MCP owner tests retained. |
| A-18 | Executed | Native provenance registers approved Skill executor; ordinary managed Skill catalog stays empty. |
| A-19 | Executed | Actual external Skill through native plugin/tool/instruction graph, not fake path-shaped Skill.Info. |
| A-20 | Partial | Descriptor/mode/component/alias/hardlink/candidate exclusion native negatives; wrong UID branch source-only, no ownership escalation fixture. |
| A-21 | Executed | Filename policy, malformed/mismatched frontmatter, size, UTF-8 and NUL refusal. |
| A-22 | Executed | Exact permission and denied receipt; use-time revalidation; stable label/body without host directory/files listing. |
| A-23 | P1 | Real private readable file refused before immediate read; read counter and no durable admission evidence. |
| A-24 | P1 | Native queue unsafe file denial with no receipt; existing pending payload revalidation before preparation. |
| A-25 | P1 | Unknown legacy parts/subtasks denied before codec stripping; prepared-child execution stops before publication. |
| A-26 | Partial | Existing F030 literal Task contract and native managed-task regressions preserved; no new Task parsing authority. |
| A-27 | Executed | All four default names asserted; native reviewer creation and shell mount proof. |
| A-28 | Executed | Reviewer-extra is writable in actual SessionExecution shell and negative classification. |
| A-29 | Executed | Exact replacement array, malformed refusal, removed-default new classification and retained old fact. |
| A-30 | Executed + PASS2 | Ordered deny/allow and still-effective path denies; independent authority intersection; positive path restriction/child ceiling survive reopen and relaxation; actual native mount controls. |
| A-31 | Executed | Actual namespace Git status/diff/log/merge-base against independent snapshot. |
| A-32 | Executed | Candidate readonly writes fail; snapshot/config/index and host metadata hashes remain exact. |
| A-33 | Executed | Writable builder edits candidate; Git add/commit/fetch/push and metadata writes fail. |
| A-34 | Partial | Exact canonical policy/config/ref/object validation and prestart replacement negative; wrong UID/special-node branches source-only. |
| A-35 | Partial | Native hooks/alternates/includes/filter/remote/link/overlap negatives; not an exhaustive Git extension matrix. |
| A-36 | Executed | Private linked pointer protected with/without snapshot; private common metadata inaccessible and hashes unchanged. |
| A-37 | Executed + PASS2 | Top-level standalone/linked protection retained; nested file/directory/symlink markers refused before prepare or at start, with no user marker and root/snapshot hashes preserved. |
| A-38 | Executed | Existing strict double-fork/delayed-descendant, supervisor/cancellation and joined ownership owners rerun; not a deployment reuse certificate. |
| A-39 | Executed | Readonly candidate permits private scratch; native shell chain retains positive root restriction after agent change. |
| A-40 | Partial | Native uncertainty/cleanup refusal owners rerun unchanged; actual host orchestration and reuse unavailable. |
| A-41 | Partial | Two actual private authenticated server graphs with separate in-memory DBs reject cross-slot access; deployed process/OS separation unavailable. |
| A-42 | Operational | No production Git executor, phase protocol or automatic commit/push/release is inferred. |
| A-43 | Operational | Protected historical replay/adoption is not authorized or performed. |
| D-01 | P1 | Missing workspace means no dedicated HTTP isolation; invalid supplied binding refuses. |
| D-02 | Operational | Shared endpoint/password is not assignment isolation; trusted launcher/network boundary required. |
| D-03 | P1 | Full raw Location used before public schema/serialization drops workspace identity. |
| D-04 | Partial | Central default deny covers native entrypoints and current inventory; future grants need explicit decisions and tests. |
| D-05 | Executed | FD/content revalidation after exact permission; invalid entry output sanitized to safe identity. |
| D-06 | Executed | Immutable positive native fact without projection FK plus independent inherited Task ceiling. |
| D-07 | Partial | Independent snapshot is implemented and executed; trusted drained regeneration/freshness remain external. |
| D-08 | Partial | Conservative config allowlist rejects includes/hooks/filter/remote helpers before execution; exhaustive malicious pack/helper matrix not claimed. |
| D-09 | Operational | Uncertain ownership remains unresolved; no host Git/rebase/Done operation authorized. |
| D-10 | Operational | External per-slot orchestrator, leases and release reconciliation are not implemented. |
| D-11 | Executed | Ordinary scan/attachment remains disabled; native approved summaries/receipts omit path/base-directory/auxiliary listing. |
| D-12 | Operational | Historical mapping requires separate original-ownership evidence and owner decision. |

## Parent Integration

The full candidate completed FINAL PASS3 with no actionable findings. The earlier
JSON/replay and ordered-policy/nested-Git findings have native red/green evidence.
Separate Phase 1, Phase 2, PASS1 and PASS2 evidence is preserved, including exact
source hashes/deltas, commands, constructed environments, PIDs, exits, log hashes
and every development nonzero classification. No fourth review is requested.

Fresh parent strict-native validation passed 793 cases with 11 pre-existing
PowerShell-availability skips and zero failures: 5,327 assertions across 26 files.
ManagedLinux was required, not skipped. Separate official Core and Server
typechecks passed. The canonical root check passed all 35 tasks, 29 cached, with
2,211 main-lint warnings and zero errors; the API catalog remains at 191 operations.
These are focused results, not full-suite, performance or warning-free proof.

The 89 historical migrations remain byte-identical to the starting HEAD; two
additive migrations and native Core generated storage are the only schema evolution.
Public Protocol/HttpApi, Client/catalog and dependency metadata remain unchanged.
Only this guide and the current ledger prepend changed after the clean review;
all 62 other contribution files and the parent plan retain reviewed bytes.
The Phase 1 early secondary-graph metadata-probe limitation, prior fetch timeout
and PASS1 ordinary-create cwd/Git metadata-probe limitation remain disclosed;
later corrected graphs/green tests do not erase those receipts.
Private fixtures were scoped and joined; evidence is retained, not blanket-cleaned.
Parent actual cached inspection and local commit proof remain separate integration
requirements. Earlier feature reviews stay closed; this baseline does not grant
production enabling, historical replay or any external Git/release authority.
