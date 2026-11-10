# F015 Native Worktree Discovery and Execution

Status: verified for the documented supported baseline after parent integration. All three independent reviews are exhausted. Final PASS3 corrections are tested and parent-accepted, NOT independently re-reviewed. No fourth review or clean final verdict is claimed. Source-only and platform limits below remain explicit.
Implementation checkout: `/home/savochek/ExternalProjects/opencode-v2.2.5`,
`personal-v2.2.5`, released v2.2.5, starting HEAD
`1c3260a560c3e30b0cde1759f06e77d8fbe14519` (accepted F014).
Authority: F015 revision 1, all 252 lines, in the frozen migration kickoff archive.
The authority's historical v2.2.0 comparison is not evidence about this checkout.

Parent inspected all31 actual cached paths, including every new file. Fresh final
private validation passed root35/35 (27cached,11.071s,SDK documentation0problems,
catalog187), Core137/0/620 across4 files, Server9/0/115 across2 files, randomized
App201/0/714 across5 files with seed150034/three repeats, and a fresh production
build plus the complete new-session keeper56/0 (one actual worker, maximum2,
retries0). Actual commands/cwd/exits and unsuppressed diagnostics are retained in
`/tmp/opencode/f015-work/commands.executed.log` and `logs/parent-*-final.log`.
All31 canonical targets/index bytes and13 unchanged generated artifacts were checked.
The local `Behavior-Spec: F015` commit is prepared; its exact SHA belongs in the next
ledger update without amendment. Parent acceptance does not relabel source-backed
matrix entries, retained failures or null benchmark metrics as execution evidence.

## Operating Decisions

- **O-01 / D-02:** a current linked directory remains the default when no choice is saved. Explicit Local/Main resolves to the project's stored canonical primary. A confirmed vanished alternate becomes visibly Local, resolving to primary. This deliberately removes the old ambiguous ambient-main fallback. A directory disappearing after selection is checked with the destination's native file-list API before session creation; failure never retargets to primary.
- **O-02 / D-05:** retain native strategy checkout and awaited project start-command completion. Then `createWorktree` awaits destination Location bootstrap (`data.location.syncInfo`) before creating a Session. This is stronger and potentially slower than V1's asynchronous startup script. There is no new timeout or background start runner. Failed start commands return failure even though the server has already recorded an owned checkout. The native inventory exposes that residual for deliberate reconciliation; an error without an acknowledged directory is not permission to guess a path, remove it, or reuse it as ready.
- **O-03 / D-01:** Git NUL porcelain preserves POSIX quotes, newlines and trailing spaces, and explicitly excludes prunable records. Accessible registered directories and discovered Git trees are canonically merged. Distinct basenames remain distinct paths. Git enumeration and ordinary Project resolution never newly assign destructive Git ownership. Previously stored explicit strategy ownership is retained; this is not a provenance migration of old rows.
- **O-04 / D-04:** Stop is exposed in the real pending-session composer. Abort suppresses late prompt/command/shell dispatch. An acknowledged new checkout which fails bootstrap or completes after cancellation is removed only through its native ownership-checking API, with `force: false`. Cleanup failure reports its exact residual path. Existing selected trees and historical Sessions are never deleted. An acknowledged preparation retained across a later cancellation window is available for deliberate same-context retry, not treated as permission for destructive cleanup. Abrupt process loss or an unacknowledged server outcome can leave residue.
- **O-05 / D-08:** Linux disposable Git, real native services/tools, controlled fake provider and isolated production-built Chromium fixtures are the executed boundary. F023 reusable harness/process audit remains separate. No production service, credential, provider account, live browser, installed binary or cutover was used.

## Native Ownership

Core `Git.worktree.list` uses `--porcelain -z`; `Worktree.refresh`, not `list`,
performs discovery. `WorktreeDirectory.canonical` checks directory readability.
Refresh retains valid registered entries, canonicalizes aliases, preserves explicit
managed strategies, and discovers external trees as unowned roots. Removal still
requires recorded strategy ownership. Discovery does not reset files or branches.

App discovery is on demand, with one in-flight request per API object and key
`[scope, currentDirectory, projectID, primaryRoot, knownSandboxes]`. Both the dialog
and controller join on open. Every later open revalidates. No periodic polling was
added. Resource results carry their original context and are read only after a
non-suspending ready/refreshing guard and a matching identity check. Empty success
is authoritative; failures keep only a valid same-context result or that context's
known project inventory. An unrelated context never inherits another result.

The composer captures the start closure before attachment hydration. It snapshots
draft identity, SDK/API, scope, primary, selected destination, branch and MCP intent;
the submission owns prompt/context and agent/model/variant snapshots. Existing
per-state submission ownership prevents duplicate preparation without a global
lock across drafts. Prepared directory/Session acknowledgments are destination-keyed.
Changing destination invalidates local reuse without deleting old resources.
F007 submission receipts, draft restore, newer-edit transfer and navigation guards
remain authoritative. There is no second execution coordinator or process cwd switch.

Session-specific Server middleware already routes through persisted Session Location
and native Instance selection. Conflicting query/header directories cannot replace
it. Child Task reuse additionally checks project, parent, directory and workspace
before switching agent/model or dispatching. A nonexistent Task ID continues native
explicit not-found behavior (D-06), rather than V1's possible fresh-child fallback.

## Executed Evidence

Names below are exact test names or unambiguous owning suite names. `E` means an
executed assertion, `N` an intentional native adaptation, `S` a source-backed path
not separately fault-injected here. Mixed labels do not turn source evidence into
a passing runtime assertion. All execution is Linux synthetic evidence only.

| Key | Owning Evidence |
| --- | --- |
| GIT | Core `discovers literal unusual paths without granting external deletion authority`; genuine pre-fix red, then green |
| UNION | Core `F015 refresh unions registered directories with canonical external trees of identical basename`; real alias, detached trees, non-directory, registered-only path, POSIX unreadability |
| REFRESH | Core `refresh finds and prunes an externally managed git worktree`, `refresh ignores stale git worktree registrations`, `only refresh scans and prunes; list reads saved inventory` |
| HTTP | Server `refresh discovers both clones while list alone never discovers external worktrees`; also refuses native file-list access after tree removal |
| REMOVE | Server `F015 resolving an external tree does not authorize removal even within its project` |
| OPEN | Built App `F015 reopening the production picker discovers external changes without an event or reload`; real first integration failure exposed stale controller validation, corrected and green |
| CACHE | App discovery tests `coalesces only the same client/context and revalidates on every later open`, `empty is authoritative and a failed refresh retains only the same context's valid inventory`, and `discovery identity includes scope, current directory, project root and sandbox state` |
| RECOVER | Built App `the workspace selector recovers after inventory removal and submits to Local` |
| CAPTURE | App `F015 captures destination before attachment hydration can change the visible context`; relative file payload stays in captured directory |
| LOCK | App `F015 preparation locks one draft without blocking another destination` |
| READY | App `F015 waits for destination bootstrap after the checkout response`; Core `runs the project setup script with worktree paths` |
| STARTFAIL | Core `F015 a failed start command leaves an owned discoverable checkout, not a successful ready result` |
| CANCEL | Built App `F015 Stop prevents late preparation dispatch and removes only its acknowledged new worktree` |
| CLEANUP | App `F015 acknowledged creation handles bootstrap without deleting an existing selection`, and corresponding `cleanup` case; native client request asserts exact owned path and non-force removal |
| RETRY | Built App `retains the draft and reuses the created workspace after session creation fails`; composer `restores and retries an unacknowledged admission`, `does not restore a prompt already acknowledged by the durable inbox` |
| EDITS | Built App `a pending worktree session shows immediately, keeps its draft, and hands off to the created session`, failure/follow-up table, `restores the draft after closing and revisiting a pending session that fails` |
| COMMAND | Built App `executes a selected slash command after creating its worktree`; App composer `captures commands before creating a session in a new worktree`, structured-mention and selection cases |
| TOOLS | Server `F015 persisted worktree routes interleaved HTTP prompts and real relative tools`; PASS1 corrected the conflicting query to native `location[directory]`, alongside the conflicting header |
| CHILD | Core `rejects unrelated children and switches agents on continuation`, extended through actual Task tool execution with directory and workspace mismatch, unchanged agent and empty inbox, plus eligible reuse |
| CURRENT | Built App `F015 a pending metadata context keeps the selected checkout through submission`; pre-fix visible Main fallback reproduced, then actual linked-directory Session create passes with inventory held |
| LATE | Built App `F015 a late drilled-project inventory cannot replace the current rendered picker`; an old project's held response returns after drilling back into the current project |
| ACKREUSE | Built App `F015 acknowledged preparation reuses the Session only for the unchanged destination`; real production adapter, two refused queue admissions reuse one acknowledged Session, changed destination creates another; held read-only branch response reproduces and prevents false destination invalidation |
| ACKSTOP | Built App `F015 Stop after prompt acknowledgement interrupts only the admitted Session without replay`; actual successful prompt response, native Data acknowledgment and active-composer Stop, exact Session ID and one prompt request |
| SERVER | Built App `F015 pending preparation stays on its original server after the draft switches server`; held checkout on A, ordinary picker switch/remount to B, actual A Session/queue admission, B draft preserved; pre-fix late promotion takeover reproduced |
| TERMINAL | Core `F015 preserves terminal CR and LF without substituting stripped sibling paths`; genuine red/green, actual detached Git trees and ordinary stripped-name siblings with different sentinels |
| ACKFENCE | Built App `F015 a late ordinary Session acknowledgement cannot be reused by another destination`; actual A availability/create acknowledgement and B availability are held to reproduce foreign cache reuse, then distinct destination Sessions and exact prompt routing pass |
| STALEORDINARY | Built App `F015 stale ordinary prompt completion preserves the remounted draft`, corresponding `command` and `shell` cases; actual A/B provider remount, newer B text/image preserved, only original A request dispatched; command failure cannot restore old input over B |
| FOLLOWUP | Built App `F015 ordinary preparation transfers newer same-context text without resending it`; original prompt alone dispatched, newer follow-up remains unsent and visible |
| SELECTION | Built App table `F015 promotion preserves a newer explicit selection (prompt/high)`, `prompt/default`, `prompt/unset`, `command/high`, `shell/high`, `queue/high`; captured build/Alpha creation and original operation stay separate from promoted plan/Beta and the next prompt, including agent-specific model memory |
| STOPCURRENT | Built App `F015 Stop cancels only the current preparation after a foreign late acknowledgement`; held A/B availability and late A acknowledgement, exact zero foreign interrupts, B cancellation/no creation or dispatch, original A unaffected; genuine red/green |
| SWEEP | Core `F015 sweep never promotes a surviving linked checkout (unowned)` and `(git)`, plus existing `moves the canonical directory to a surviving clone instead of archiving`; real Git fixtures, SQL idle timestamps, exact canonical and active-project assertions |
| RESIDUAL | App `F015 acknowledged creation handles cleanup without deleting an existing selection`; shared error message includes actual residual directory and preserves both causes, exact non-force owned cleanup request unchanged |

TOOLS uses two real detached Git trees with the same relative filenames and distinct
sentinels, interleaved native HTTP prompt admission with both foreign native
`location[directory]` query and `x-opencode-directory` header directories,
native SessionExecution and a controlled TestLLM. Actual read,
write, edit, glob, grep and shell run through the model's native tool registry.
Patch runs concurrently through the same native Tool service and persisted Instance
selection: native model policy advertises patch instead of write/edit for GPT models,
not all three together. The test does not change that policy or fabricate tool
returns. It asserts the mutated/read files, shell cwd and markers, primary unchanged,
finished persisted messages with actual execution paths and persisted locations.
V2 has no standalone V1 assistant.path field; persisted tool paths/cwd are the
native self-contained execution evidence.

### Intake Lifetime Audit

`new-session/route.tsx` keys the draft subtree by server plus directory, then by
connection. `ServerProvider` additionally keys by server controller. Ordinary A/B
server and directory changes therefore remount the adapter, not mutate its SDK.
`runtime/server/runtime.tsx` retains each Data controller with `api: () => sdk.api`
bound to that controller's SDK. MCP preparation and toggle similarly retain their
provider's SDK and accept the captured destination directory. Their getters cannot
switch to an unrelated ordinary server. SERVER executes that lifecycle through the
production adapter/providers and controlled HTTP authority, rather than supplying
a replacement capture closure. A managed endpoint rebuild within one SDK is a
different F020 transport concern and is not certified here.

Disposed Solid memos retain their old values. SERVER exposed that the old adapter's
`stillCurrent` check could consequently promote the draft after its A/B remount.
Promotion now also checks the live tab's server and directory. Already-promoted
pending Sessions retain the native pending-tab ownership path. CURRENT separately
exposed a reachable in-place sandbox metadata identity change: Solid 1.9.17 sets
the resource to `refreshing` while retaining its old `latest`. Selection validation
now requires a matching current-source inventory; a pending/failed new context
keeps the explicit choice until actual destination availability is checked. LATE
characterizes the real rendered old-response lifecycle; no extra poller was added.

ACKREUSE also exposed a third reachable defect during two-worker repetition: a
read-only branch label could arrive after submission capture and wrongly change
the destination key, preventing promotion of an already-admitted Session. Holding
that response made the failure deterministic before correction. The screen now
passes the draft's explicit base-branch choice, not its asynchronously resolved
display label, into preparation. Actual branch choice still invalidates reuse;
late read-only metadata does not. The deterministic case and final full/repeated
keepers pass after this correction.

After ordinary creation/promotion, the visible Stop belongs to the active Session
adapter, with its own bound server and Session ID (`session/composer/adapter.ts`).
ACKSTOP proves this actual post-ack route and no replay. The old draft adapter's
signal-after-ack fallback remains source-backed, not separately fault-injected;
an ordinary post-ack user cannot reach that disposed draft's Stop control. CANCEL
owns the reachable pre-ack preparation control. No claim of exactly-once external
execution or managed reconnect follows from either test.

### Independent PASS1 Corrections

Independent review `ses_e3ab81e3cffeHFVMIUEB8vnIs0` used the first of at most three
reviews and requested changes. At that historical checkpoint all29 intended paths
were unchanged and further review/parent validation were pending. Later passes and
the final parent acceptance above supersede that checkpoint without erasing its evidence.

ACKFENCE reproduced ordinary, non-queued preparation A acknowledging while B waited:
the shared cache could supply A's Session ID to B. Preparation now captures one
destination-keyed object before awaits. Every reuse and acknowledgement mutates
that operation-local object, never a newer destination's cache pointer. Existing
same-destination acknowledged retries remain covered by ACKREUSE; no global lock
or serialization across independent drafts was introduced.

STALEORDINARY reproduced clearing/restoring the live B composer even though A's
promotion was correctly skipped. Promotion now returns its actual ownership
outcome. Ordinary prompt, command and shell cleanup, submitted callbacks and failure
restoration honor it while the original captured A dispatch still proceeds. Newer
same-context input is transferred without being dispatched again (FOLLOWUP).
Unchanged sent context/comments may be cleared; newer values are retained. The
rendered tests assert exact B text/image, draft route/directory and model control;
not every cursor/comment mutation is separately browser fault-injected.

TERMINAL reproduced NUL paths later being trimmed by a newline-output helper.
Only NUL-field resolution now bypasses that trim; line-delimited Git parsing is
unchanged. Real LF/CR-ending detached paths remain exact, and stripped siblings
cannot be substituted. Windows skips only these OS-forbidden filename cases.

TOOLS previously used legacy bare `directory`, which native request parsing ignores;
that old fixture did not prove native query precedence. PASS1 uses the actual
`location[directory]` parser input plus a conflicting header. Persisted Session
Location still wins through real native tools, file mutations and persisted state.

### Independent PASS2 Correction

Review `ses_e3a667296ffeZBeB05AZWuFX7q` used review2/3 and requested preservation
of newer selection intent during ordinary promotion. It reported full-scope review
but hit its step limit before final hash/canonical and follow-up ownership checks;
parent independently reverified all29 pre-correction hashes/checkout/index afterward.
At that checkpoint one independent review remained. PASS3 below exhausted it;
no clean final verdict is claimed.

SELECTION reproduced Alpha replacing a newer plan/Beta/high choice after held real
availability. Preparation now snapshots explicit agent and raw draft model/variant
state before hydration. Promotion uses newer selection only when that explicit
state changed; otherwise the captured request handoff stays unchanged. A read-only
`agent.selected` accessor distinguishes explicit intent from catalog/default fallback
resolution. This is the sole new source path, taking the manifest from29 to30.
No global model/agent setter behavior changed. Existing native handoff elision of
creation's committed selection remains responsible for first-command configured
override precedence; that no-edit branch is source-backed, not a new real-provider
command-override certification.

The table exercises prompt real/default/unset variants, command, shell and deferred
queue through production controls/providers and exact original create/operation plus
next-prompt metadata. Explicit default remains null internally, while unset stays
undefined and resolves the configured agent variant. Returning to build restores
Alpha and returning to plan restores Beta/high. Already-promoted preparing UI has no
editable selection controls; pre-preparation captured-versus-latest state follows the
same handoff, but a separate held-attachment/preparing selection race is source-only.
Stale-context ownership guards from PASS1 remain in place.

### Final PASS3 Corrections

Reviewer `ses_e3a2aec46ffeg7w5EPvuPKm513` returned NEEDS CHANGES. All3/3 passes
are exhausted. The following final corrections are tested, NOT independently
re-reviewed; no fourth review or clean final verdict is claimed.

STOPCURRENT reproduced B's Stop interrupting A after A acknowledged late. The
adapter now installs an interruption closure for each captured operation before
attachment hydration. Late admission assignments remain inside their operation;
Stop addresses only the latest captured operation and captured API. Each original
operation retains its AbortSignal/post-ack interruption path. Existing ACKSTOP
still asserts the valid admitted Session is interrupted once, without replay.

SWEEP reproduced unowned discovery being mistaken for replacement primary authority.
Deletion strategy no longer decides Git checkout identity. A candidate must have
native repository metadata for that exact checkout with equal Git/common directory;
linked or unresolved metadata cannot replace Main. Surviving inaccessible metadata
is conservative: keep the Project active and retain its stored canonical path.
Valid independent clone replacement and legacy-owned linked nonpromotion pass.
Non-Git candidate behavior is unchanged; existing markerless/Mercurial project
tests pass, but no new real Mercurial clone-failover or transient-ACL injection is
claimed. The one added owning source path is `packages/core/test/project.test.ts`.

RESIDUAL puts the path into the shared error message, retaining cause and the
directory property. The missing-location caller displays `error.message`, so it
now naturally includes the path; its rendering is source-backed, not a new browser
case. New-session localized error formatting and non-force owned removal remain
unchanged. No public API/schema/dependency/database migration changed.

## W Crosswalk

| Contract | Status and Owner |
| --- | --- |
| W-01 | E GIT, TERMINAL, UNION, HTTP, SWEEP; native strategy/storage reuse and independent primary identity |
| W-02 | E GIT, UNION, REFRESH; active linked remains in native enumeration; primary excluded by App paths |
| W-03 | E UNION, TERMINAL; canonical path deduplication, exact filename bytes, not labels |
| W-04 | E OPEN, CACHE; refresh then list, no polling |
| W-05 | E CACHE, CURRENT, LATE; pending metadata identity and late rendered responses |
| W-06 | E CACHE same-context retention/fallback; S rendered failure combinations |
| W-07 | E RECOVER and `F015 an unsaved linked-context draft defaults to that checkout, not the primary`; N explicit primary fallback |
| W-08 | E CAPTURE, LOCK, COMMAND, SERVER, ACKFENCE, STALEORDINARY, SELECTION captured request versus later composer choice; N keyed ordinary server/directory provider lifetime |
| W-09 | E READY and pending keeper; N native checkout/start then Location bootstrap |
| W-10 | E READY, STARTFAIL; N stronger awaited start script |
| W-11 | E CANCEL, CLEANUP, RESIDUAL, STOPCURRENT; N no speculative cleanup of unacknowledged outcomes |
| W-12 | E RETRY, ACKREUSE, ACKFENCE; same-key acknowledged Session reuse and operation-local changed-key fencing |
| W-13 | E CAPTURE, COMMAND, TOOLS, STALEORDINARY shell and SERVER queue capture |
| W-14 | E EDITS, ACKSTOP, STOPCURRENT, SERVER, STALEORDINARY, FOLLOWUP, SELECTION and existing F007 acknowledgement tests; N active adapter owns post-ack Stop; S old disposed draft fallback |
| W-15 | E TOOLS; S persisted workspace adapter routing, not universal remote containment |
| W-16 | E TOOLS with actual effects, not selection metadata |
| W-17 | E CHILD parent/directory/workspace/eligible-reuse paths; N explicit nonexistent-ID rejection |
| W-18 | E TOOLS interleaved real native Sessions; E LOCK independent drafts; F023 remains separate |

## A Crosswalk

| Scenario | Status and Concrete Evidence |
| --- | --- |
| A-01 | E GIT, TERMINAL, HTTP, OPEN |
| A-02 | E UNION |
| A-03 | E UNION alias plus Git discovery |
| A-04 | E UNION real symlink canonicalization on Linux |
| A-05 | E built picker keeper; S backend list intentionally includes primary, App alternate filtering excludes it |
| A-06 | E existing linked-context F017 keeper; native Git enumeration retains linked directory |
| A-07 | E GIT and UNION detached worktrees |
| A-08 | E REFRESH missing/prunable, UNION non-directory |
| A-09 | E UNION POSIX unreadability when non-root; not a Windows ACL proof |
| A-10 | E UNION two real `same` basenames |
| A-11 | E built keeper `the worktree picker shortcut is disabled for non-Git projects`; S discovery source Git guard |
| A-12 | E OPEN |
| A-13 | E CACHE concurrent Promise identity and request count |
| A-14 | E CACHE client/scope separation, LATE rendered old-project response, SERVER ordinary server remount; N SDK stays per-server |
| A-15 | E CURRENT actual linked destination while changed sandbox identity inventory is pending, LATE drilled project response |
| A-16 | E CACHE empty success and later failure retaining empty |
| A-17 | E CACHE first failure returns undefined; S caller's current-context known-array fallback |
| A-18 | E CACHE successful result retained after refresh failure |
| A-19 | E `F015 an unsaved linked-context draft defaults to that checkout, not the primary`, actual create destination asserted |
| A-20 | E linked-context F017 keeper selects stored primary and asserts create directory |
| A-21 | E pending keeper and COMMAND |
| A-22 | E RECOVER; N primary/Local fallback is explicit |
| A-23 | E LOCK duplicate same-state send starts only once |
| A-24 | E LOCK and TOOLS independent destinations |
| A-25 | E CAPTURE attachment wait, SELECTION original request versus newer selection, EDITS navigation, SERVER queue and STALEORDINARY prompt/command/shell A dispatch after picker switch to B; N stable per-server Data/MCP lifetime |
| A-26 | E pending keeper observes no Session create/prompt while worktree response held; E native Git create tests checkout marker |
| A-27 | E READY held bootstrap |
| A-28 | E CLEANUP and worktree-failure keeper; no primary fallback dispatch |
| A-29 | N stronger native start-command waiting; E READY and STARTFAIL |
| A-30 | E CANCEL and STOPCURRENT cancellation of B without interrupting A |
| A-31 | S only create branch calls create/cleanup; existing selections have no removal path |
| A-32 | E CLEANUP and RESIDUAL bootstrap/cleanup rejection, exact residual directory in shared message and preserved causes; S missing-location rendering of that message |
| A-33 | E RETRY and ACKREUSE unchanged destination; N promoted-session retry uses existing Session |
| A-34 | E ACKREUSE changed destination and ACKFENCE late ordinary acknowledgement create distinct Sessions; SERVER/STALEORDINARY remount cannot promote, clear or restore over the new draft; old resources not deleted |
| A-35 | E pending keeper, F017 primary selection and TOOLS persisted destination |
| A-36 | E prompt/COMMAND and STALEORDINARY actual captured command/shell requests; E TOOLS real shell execution |
| A-37 | E CAPTURE relative file and existing composer structured mentions/images/queue payload cases |
| A-38 | E EDITS, FOLLOWUP, STALEORDINARY newer text/image and SELECTION newer agent/model/variant preservation |
| A-39 | E EDITS close/revisit, SERVER queue and STALEORDINARY normal completion/failure preserve current server/directory, route and newer text/image |
| A-40 | E ACKSTOP real acknowledgement then exact admitted-Session interruption with one prompt, STOPCURRENT foreign late acknowledgement cannot retarget B Stop; N active provider owns visible Stop; S disposed draft signal fallback |
| A-41 | E TOOLS native foreign `location[directory]` query and header, actual tool paths and persisted messages; old bare-query fixture not claimed as native-query proof |
| A-42 | S native persisted Location/Instance middleware; internal workspace remains adapter-specific; not claimed as public remote workspace support |
| A-43 | E TOOLS real read/edit/write |
| A-44 | E TOOLS real shell cwd and per-tree marker |
| A-45 | E TOOLS real glob/grep plus concurrent native patch |
| A-46 | E CHILD foreign-parent rejection |
| A-47 | E CHILD directory and workspace mismatches before admission/switch |
| A-48 | E CHILD matching reuse/switch remains functional |
| A-49 | E HTTP list-only versus refresh and OPEN production picker |
| A-50 | E TOOLS private HOME/XDG, real services and actual effects; not a real-provider or F023 certification |

## D Crosswalk

| Diagnostic | Resolution / Limit |
| --- | --- |
| D-01 | E GIT and TERMINAL fix NUL path parsing and terminal CR/LF identity; POSIX-only unusual filenames explicitly skipped on Windows |
| D-02 | N O-01 primary fallback; E RECOVER |
| D-03 | E HTTP native file-list refuses removed directory; S production pre-create availability gate |
| D-04 | E CANCEL/CLEANUP handled windows; N preserve ambiguous outcomes, no crash-zero-residue promise |
| D-05 | E STARTFAIL; N retain native awaited script and recorded residual ownership |
| D-06 | N native not-found Task ID remains explicit failure; found foreign child rejection is separately E CHILD |
| D-07 | E Linux symlink and POSIX unusual names, existing browser Windows path-string cases; S Windows filesystem case/ACL and multi-workspace proxy routes, not certified |
| D-08 | N selected owning tests executed, not all historical V1 harness guarantees; F023 remains open/separate |

## Validation Limits

Final PASS3 evidence: full built keeper56/0; Stop/late-ack/current-Stop cases repeated
three times9/0, two workers/retries0; focused App201/0/714, five files, seed150034 x3;
Core137/0/620 across Project/worktree/Git/Task owners; focused sweep/clone repeats9/0/24,
seed150034 x3. Separate App/Core Bun and official types pass. Server source/tests
are byte-unchanged, retaining historical9/0/115 and prior types, not new runs.
Prettier check passes all29 intended code/test paths; focused lint200warnings/0errors.
E2E types remain13 diagnostics outside changed keeper/harness, not a neutral baseline.
All three defects failed genuine owning assertions before their fixes. One new
fixture used an unbranded legacy strategy literal; Core typecheck caught it, then
the proper native constructor and final owning/type checks passed. No unrelated
suite/benchmark rerun, root check, reviewer, staging/commit or next feature by writer.

The PASS2 and earlier results below are historical relative to these corrections.

Focused Core, Server and App suites, production-built new-session keeper and both
Bun/official affected-package typechecks are recorded in the implementation report.
Root canonical and independent review belong to the parent, not this writer.
PASS2 final-source evidence: full built keeper55/0; new six-case selection matrix
repeated three times18/0, two workers/retries0; five focused App files201/0/714,
seed150034/three repeats; separate App Bun/official types pass. Core/Server code and
tests are byte-unchanged from PASS1, so parent106/0/512 and9/0/115 evidence is retained,
not presented as a new run. Prettier checks28 code/test paths; focused lint196warnings/
0errors. E2E typecheck remains13 errors outside changed keeper/harness after fixing
one new missing fixture argument. Initial hidden-agent/wrong accessible-name attempts
were fixture failures; the subsequent visible Alpha-for-Beta failure was a genuine
pre-fix red. The first green's wire-shape assertion was corrected to native metadata,
not relabeled as a product defect. No new valid benchmark or broad-suite claim.

The following PASS1 results are historical, preceding independent PASS2:
PASS1 correction evidence: full built keeper49/0; thirteen F015 risk cases repeated
three times39/0, two workers/retries0; randomized focused App195/0/708, seed150034;
Core106/0/512 and Server9/0/115; separate App/Core/Server Bun and official types pass.
Prettier checks all27 intended code/test paths. Focused lint178warnings/0errors;
E2E typecheck still reports13 errors outside changed keeper/harness, not a neutral
pre-F015 baseline. Early Core typecheck found an optional repository fixture value;
an explicit fixture prerequisite guard corrected it before final tests/types.
Two earlier full keeper attempts were48/1 because the shell fixture tried adding
images while still in shell mode; final fixture uses native empty-Backspace exit.
An initial wrong-route fixture run hit external240000ms tool timeout and left one
known owned static server; its exact verified PID was terminated, not an unfamiliar
listener. Exact classifications and final cleanup proof accompany the PASS1 report.

The following intake results are historical, preceding independent PASS1:
Parent intake root validation passed 35/35 (27 cached, 12.872s, 2192 warnings,
zero errors, catalog 187), Core 105/0/504 and Server 9/0/115 before the three intake
corrections. That is not final post-correction canonical evidence. Fresh writer
post-correction evidence: built keeper 44/44; F015 built repeats 24/24 with two
workers/retries zero; randomized focused App units 195/0/708 across four files;
Core 105/0/504 and Server 9/0/115; separate App/Core/Server Bun and official types.
Prettier was run only on the 27 intended code/test paths and its check passes.
No Protocol/HttpApi/schema/catalog/dependency/DB migration changed, so code generation
is unnecessary; immutable-HEAD and current generated hashes are supplied separately.

Entry benchmark history remains 0/3 baseline and 0/3 comparison with no valid metrics.
A fresh F015 diagnostic again produces 0/3 and null metrics (missing Home trigger and
timeline-stability predicate). It is not a neutral pre-F015 baseline or performance
evidence. Separate fresh e2e typecheck diagnostics occur outside new-session.spec.ts;
they are retained without relabeling them as a proven inherited baseline.
The intake attempt to append file filters to `test:unit` still ran its `./src`
tree: 3442 pass / 2 fail / 10326 assertions with three repeats and seed 150034.
Both failures were `draft store media refs > a media:<hash> ref is saved with its
bytes, restored, and submitted as bytes after the server sweeps it` on repeats
two and three (empty media loads versus one expected load). This new diagnostic
is not a neutral pre-F015 baseline and was not fixed or weakened here. The actual
four-file focused command subsequently passed 195/0. Built repetition uses native
fully-parallel scheduling, not a nonexistent Playwright random-seed flag; Bun
focused test order is explicitly randomized with recorded seed 150034.
An additional built repetition initially returned 23 pass / 1 fail in ACKREUSE;
the held branch-response reproduction failed before the explicit-choice correction
and passed afterward. Final post-correction keeper is 44/0, repeated risk cases
24/0, focused randomized units 195/0/708 and whole App units 1083/0/3210. An initial
post-branch focused invocation used malformed seed/repeat flags and ran 65/0 with
an automatically chosen seed; the separately logged corrected command supplies
the explicit seed and all three repeats. Neither result replaces an earlier red.

Known historical non-green results remain unchanged: F014 expanded Core 275 pass /
1 fail / 1290 assertions (`LocationServiceMap isolates provider state by location`,
expected tool list omits F013 `mcp_enable`; no pre-PASS1 neutral runtime comparison);
whole Core 7546 pass / 32 skip / 11 fail including occupied 8080 GitLab OAuth;
whole Server 123 pass / 1 skip / 2 fail plus cleanup ESRCH, no pre-F012 neutral
baseline; Client 304/1 runtime group; composer 34/1 lifecycle; App e2e 13 audited;
palette 16/5 Search sessions versus Search transcripts; old cache 93/27 warm-only
and denied deletion. This batch neither fixes nor hides these unrelated results.

F027 remains permanently retired. No model leases, provider restrictions, managed
ownership accounting or resurrection prerequisites are introduced. Linux fake
authority is not real-provider, OS-restart, cutover, exactly-once, F020 reconnect or
F031 containment proof. F037-F039 remain genuinely unavailable, not implemented.
