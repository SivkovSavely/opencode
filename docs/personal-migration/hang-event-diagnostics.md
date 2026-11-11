# F022 Native Hang Diagnostics

Status: **verified for the documented supported native baseline after parent
integration and a clean FINALPASS3**. All **3/3** independent review slots are
closed; no fourth review. F032 remains a partial complementary contribution.
Implementation checkout:
`/home/savochek/ExternalProjects/opencode-v2.2.5`, based on accepted F020
`faebd2e9466f10f95ba3af2daefb7c6ca9eb5dbd`. Actual local commit identity and final
integrity proof are recorded in `/tmp/opencode/f022-work/PARENT-FINAL-INTEGRATION.md`.

The authority is the complete F022 revision-1 specification, including its
November 2 F032 addendum. Its original V2.2.0 comparison is historical: this
adaptation targets released **v2.2.5**, `9bbb8ce18c80f099e0e448775f59d965ead40a21`.
The accepted B03 Git guard and B02 SQLite handoff protection remain in place.
F009/F010/F011 still own execution correctness; this feature observes it.

## Operation

Set `OPENCODE_HANG_DIAGNOSTICS=1` in the environment of a server process before
starting it. Only the exact value `1` enables instrumentation; changing an
already-running process's environment is not a supported toggle. Without it,
counters return before measuring time or bytes and no diagnostic file/timer is
created. The Git safety guard remains active without the flag.

Native `ServerProcess.start` and `ServerFetch.make` acquire the process-local
sink before constructing the application graph. The ordinary startup logger
reports the file, or warns that the sink is unavailable. This does not create
another daemon, profiler, telemetry service, API endpoint, or database.

The directory is `Global.Path.log/hang-diagnostics`, normally under the native
OpenCode data/log directory. A file is named
`hang-diagnostics-<start-ms>-<pid>-<uuid>.jsonl`. Each process identity is local,
not a durable fleet index. Files are created with mode `0600` and their directory
with `0700` where the platform supports those modes. Existing directory modes
are not rewritten. This does not replace OS access control or redaction.

Each line has schema version `1`, process identity, PID and wall time. Startup
includes uptime, application version, platform, architecture, runtime, file
location, limits and retention policy. The sampler emits approximately once a
second and records expected/actual uptime, nonnegative scheduling lag,
`process.memoryUsage()`, events, subscribers, active diffs and database evidence.
The timer is `unref()`'ed. Multiple native scopes share it; the last scope
clears it and writes a shutdown sample after application cleanup. Abrupt process
death need not write shutdown. A delayed sample measures scheduling delay, not
the identity of its cause.

## Reading Evidence

`events.publications` counts native `Bus.notify` publications once, including
internal types. Only public events actually accepted by the current
`EventFeed` enter SSE transport accounting. A publication is not necessarily a
wire event, and a public event with no interested subscribers is not encoded.

`encodes`, `encodedChars`, and `encodedBytes` count actual JSON-frame rendering.
The native feed encodes **once** and shares that frame with interested queues;
it does not reserialize for every subscriber. `offers`/`offeredBytes` and
`drains`/`drainedBytes` count the separate fan-out. The initial
`server.connected` frame is measured per connection, without inventing a Bus
publication. Heartbeat comments are not JSON event encodes. Characters are JS
UTF-16 code units; bytes are UTF-8 frame bytes, including SSE framing.

For example, one published update with two subscribers has one logical
publication, one shared encode, two successful offers and eventually two
drains. Drain means handoff from the server stream, **not** TCP acknowledgment,
browser consumption, rendering, or durable completion. `Queue.sizeUnsafe`
reports actual queue backlog, but a stream may take a batch before handing its
members onward. Size markers at 256 KiB, 1 MiB, 4 MiB and 16 MiB identify type,
transport and lengths, never the event body. Large size alone is not a defect.

Subscriber records include connection time, transport, offer/drain counts and
lengths, current backlog and historical maximum. Thresholds are 16, 64, 256,
1024 and 4096; a new historical high crosses each threshold once. Scope close,
overflow and encoding failure close the diagnostic record once. The active
global `/api/event` endpoint has no Location subscription context; this port
does not invent directory/workspace filters. The recorder can label a callback
backlog `estimated`, but there is no active legacy callback-SSE bridge to port.

Subscriber registration runs inside the native protected acquisition that also
installs its disconnect finalizer. Cancellation at an automatic Effect scheduler
yield cannot leave a diagnostic-only active subscriber behind; actual queue
waits and stream consumption remain interruptible.

In-memory limits are 4096 tracked subscribers, 256 subscriber details per
sample, 128 event-type buckets (127 distinct types plus `[other]`), 256 pending
marker rows and 256 KiB per serialized row. Aggregate active/untracked and
omitted-detail/marker counts remain available. Identifying strings are capped
at 256 characters. Full-diff terminal summaries displace per-file/batch detail
when that detail fills the marker buffer. Other evidence may still be dropped;
an oversized row becomes `row.omitted`. This is not complete event history.

## Safe Diffs

The accepted native guard remains unconditional. It omits a full patch when
either blob side is **over 2 MiB** or additions plus deletions are **over 20,000**.
Equality is allowed; bytes, not JS string length, determine the size guard.
Git's existing raw/numstat metadata remains authoritative. Guarded paths do not
enter the expensive full-patch command. File identity, status and counts survive.

The additive public field is
`experimental.patchSkipped: ["size", "churn"]`, containing the applicable
nonempty subset. A missing field does not retroactively classify a legacy empty
patch. Binary files and ordinary output-budget truncation are distinct cases.
The schema remains optional for stored and external consumers; generated
Protocol OpenAPI, Promise client types and CLI catalog were regenerated natively.

Inline Session Review, the V2 file preview, TUI Diff Viewer and ACP permission /
completed-tool previews explicitly say that a patch was omitted and the file is
changed. Counts and status are preserved, including expandable zero-count
binary entries. These paths do not reconstruct an empty safety patch, fetch
large replacement contents, offer a nonexistent "Render anyway" patch, or call
the file unchanged. Snapshot/revert restoration still uses snapshot contents,
not the omitted patch. CLI JSON consumers receive the explicit schema field.
The built-in GUI ReviewPanel also treats an explicit safety skip as terminal
for lazy patch loading, on initial selection, another file selection and summary
version refresh. An unmarked legacy empty patch still takes the existing detail
load path. A skip does not authorize another whole-session patch calculation.

When enabled, `diff.start`, `diff.batch`, `diff.file` and `diff.end` share an
operation ID. They report input/output bytes, durations, skip reasons/counts,
largest input/patch and slowest observation. Native Git produces grouped patch
batches, so per-file duration is honestly labeled **`batch-shared`**, not an
independently timed file operation. `slow: true` means at least 100 ms of shared
batch time. Terminal outcome is `completed`, `failed` or `aborted`; counts on a
failed operation describe observed completed batches, not a promised full result.
Ignored/untracked snapshot selection and the existing total patch-output budget
are not size/churn skips.
Diff registration and its terminal summary use protected acquire/use/release;
only the registration/cleanup handoff is masked. Git work remains interruptible,
including cancellation at the first automatic yield after registration.

## Lifecycle Meaning

Markers correlate native runtime instance, owner lineage, execution ID, session
ID, fence, runtime phase/action and retry deadline/attempt where present.
Recovery request and authorization/admission are separate from execution
settlement. Retry wake acknowledgment is not completion. Retry parking and
retained deadline waits remain distinct from safe runtime drain and user Stop.

`execution.settled` is emitted only after the native terminal event publication
and its durable commit succeed. Stale fences and failed settlement have separate
rejected/failed markers, without a fabricated successful completion. Task
preparation, parent/child/prompt/message/call identities, verified child result,
Stop request and child settlement correlate with notification admission.
`notification.parent.settled` follows the parent's coordinator run, not merely
synthetic prompt admission. These markers do not change scheduling, admission,
ownership, retry, cancellation, drain, or notification correctness.

## SQLite Addendum

The F032 contribution is a bounded, process-local snapshot from the actual
shared Bun/Node SQLite adapter. No reusable equivalent snapshot existed here.
Instrumentation wraps native acquire/reserve/borrow boundaries and statement
execution only when enabled, preserving the accepted narrow handoff-yield
protection and interruptible waits. No new sampling SQL or semaphore acquisition
is used. A held owner can therefore be sampled while another fiber is blocked.

Borrower diagnostic registration and installation of its one exit finalizer are
protected together. The native borrow remains interruptible. Cleanup cancels a
record that never acquired the connection or releases its acquired record exactly
once, including cancellation at the automatic yield immediately after waiter or
owner registration. Cancelling a waiter does not clear another holder's owner
record. The accepted actual-permit handoff protection and transaction semantics
are unchanged; this corrects observational records, not a demonstrated permit loss.

At most 16 clients and 16 waiter details per client are retained, with aggregate
active/waiter and omitted counts. Evidence includes fiber ID, query versus
reservation mode, request age, acquisition/completion/query counts, progress age,
and a leading-keyword class. Owner age is measured from its acquisition request.
Transaction depth is explicitly approximate; comments/CTEs can yield `unknown`,
and rollback/savepoint spelling can make estimates inaccurate. No SQL statement,
table name, savepoint name or bound parameter enters the snapshot.

This implements F032 C-06/C-07/C-08's complementary evidence and reruns the
accepted permit regressions enabled/disabled. It is **not** completion of the
entire F032 matrix, proof of a historical hang's cause, a complete lock graph,
cross-process owner fencing, or a new Node/platform stress certificate.

## Retention And Privacy

Retention decision: separate append-only process files, **manual retention**.
There is no automatic rotation, age cleanup or arbitrarily-long-run disk cap.
An operator may arrange private OS-level retention after reviewing local needs;
do not delete another process's live file or protected historical artifacts.
Bounded memory/rows and periodic flushing are not a bound on lifetime file growth.
Synchronous append is intentionally small and simple, but disk pressure or hung
kernel I/O can add latency. Diagnostics cannot diagnose such I/O in real time
while the process itself cannot execute.

Filesystem creation/append failure disables only that sink and cannot suppress
ordinary application logging. A startup sink failure is warned without logging
the error body. A later write failure drops future diagnostic writes; it does
not promise automatic reopening or successful historical capture.

**Before sharing, review and redact the artifact.** Release checks exclude raw
SSE/tool payloads, argv, SQL/parameter bodies, credential values and authorization
headers, including injected synthetic secrets in real HTTP/browser paths.
Session/execution/parent/child IDs, owner lineage/fences, paths, filenames, event
types, versions, timing and process metadata can still identify private work.
Review every line, associated ordinary logs, screenshots, filenames and command
artifacts; use a reviewed copy rather than posting an untouched diagnostic file.
Redaction should preserve only the correlation needed for the investigation.

## Validation And Limits

The full 12 behavioral-contract / 36 acceptance / 11 diagnostic-decision
crosswalk, exact command environment/argv/exits and retained failures are in
`/tmp/opencode/f022-work/IMPLEMENTATION-REPORT.md` and `commands.jsonl`. Those
original artifacts are preserved. The updated full crosswalk and correction
evidence are in `pass1-IMPLEMENTATION-REPORT.md` and `pass1-commands.jsonl` in the
same private directory, with separate pass1-prefixed integrity manifests.
The current complete crosswalk, SQLite correction evidence and integrity records
use `pass2-IMPLEMENTATION-REPORT.md`, `pass2-commands.jsonl` and the `pass2-` prefix.
Parent PASS2 source hashes were verified before edits; earlier reports, manifests
and parent artifacts remain unchanged.
All tests use disposable profiles, databases, Git fixtures and owned local
servers/browser contexts. No installed service, real provider, MCP authority,
account, production database, protected workflow or user browser was used.

Writer evidence includes actual native HTTP fan-out and JSONL disposal,
production-built web reception of a multibyte huge event followed by a visible
session-title update, real SQLite held/wait/cancellation sampling, native Git
success/failure/abort, and real web/TUI/ACP omission presentation. New regressions
have genuine pre-fix red evidence for skip metadata, SSE accounting and rendered
omission notices. Typechecks include separate Bun and official compiler scripts;
generation is deterministic across ten actual native output files.

PASS1 reproduced two concrete findings before their production fixes. Real
Effect schedulers force cancellation at native subscriber/diff registration;
the owning tests now assert interrupted outcomes, active counts returning to
zero and paired disconnect/aborted summaries. The production-built App keeper
drives the real GUI ReviewPanel/model: size/churn skips make no detail or file
content request, including after summary refresh, while a legacy empty patch
still makes one context-3 request and renders its loaded addition. These two
review keepers pass twenty executions across ten repetitions with two
fresh-context workers/retries0.
Enabled/disabled Core and Server owners, randomized boundary repeats and
separate affected-package Bun/official type checks pass in the retained PASS1
evidence. Its `lint:changed HEAD` run reported four old assertion warnings; parent
intake replaced those casts with typed store initializers and verified zero
problems. Those typed initializers are preserved. The fresh PASS2 focused lint and
native `lint:changed HEAD` checks also report zero problems. E2E type checking
retains the same thirteen known diagnostics, not new errors in the keeper or
shared mock route.

PASS2 reproduced phantom waiters and stale owners by cancelling ordinary native
SQLite statements at both automatic registration yields before the production
fix. Both regressions now pass, preserve another reservation holder, leave no
negative/double-counted diagnostic state and permit a subsequent real query.
Normal SQL success, typed SQL failure and an already-blocked interruptible waiter
also pass. Fresh focused recorder/database-diagnostic/contention owners pass
32/0 enabled and29/3opt-in-skips disabled; all five database diagnostic cases pass
fifty executions with randomized order, ten repetitions and seed2204. Separate
Core Bun and official compiler scripts pass. Browser matrices were not rerun for
this SQLite-only correction; earlier parent checks remain separately identified.

Fresh parent post-fix checks passed: canonical root35/35 tasks (29 cached,
17.889s), Core173/0 enabled and170/3opt-in-skips disabled, Server19/1Hgskip
enabled and17/3skip disabled, separate official Core compilation, zero-problem
native `lint:changed HEAD`, scoped formatting and owned-process/listener cleanup.
All42 source hashes and canonical targets, ten actual generated outputs and the
empty index were verified before and after those runs. Earlier parent GUI7/0,
SessionUI347/0, fresh production ReviewPanel2/0, omission-story3/0, ACP6/0,
TUI106/0 and native-browser SSE282060-byte/next-visible-title evidence are retained,
not rerun after this SQLite-only correction. FINALPASS3 independently inspected
all42 paths, all eight new files, full authority/crosswalk and native lifetimes,
then reverified integrity and found no actionable defects. Parent inspected every
actual cached path; only these two acceptance documents changed afterward.

The production entry benchmark remains **0/3 with all metrics null** both before
and after, with unchanged predicates. The broader known Client/Server/CLI/Core,
browser, E2E-type and keeper non-greens remain disclosed in the report, not fixed,
excluded silently, or called neutral. Browser story checks are warm-cache only;
no protected cache was deleted. Recorder-only overhead is not disk-pressure,
provider-load or end-to-end performance evidence. Parent canonical PASS1 and PASS2
each passed35/35 tasks before the last correction; those historical executions do
not replace the fresh post-fix evidence above. Final local staging/commit and
post-commit identity, trailer, path/hash and clean-state verification remain
parent-owned and are recorded separately from runtime evidence.
There is no Windows/device/physical
IME, OS-crash, installed replacement, distributed/exactly-once, cutover, F023 or
F031 certificate. F027 remains retired and F037-F039 are not invented.
