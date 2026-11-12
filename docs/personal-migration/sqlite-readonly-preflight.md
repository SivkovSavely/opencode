# Native SQLite Read-Only Preflight

Status: **verified for the documented supported native baseline after parent
integration**. Final independent PASS3 returned PASS with no actionable findings;
the review budget is closed at 3/3. This is the full available native F026
implementation, not another B01 foundation acceptance. Synthetic Linux evidence
does not authorize a historical conversion, production cutover or platform-wide
certification.

## Baseline And Scope

The implementation checkout is
`/home/savochek/ExternalProjects/opencode-v2.2.5`, branch `personal-v2.2.5`.
The selected release is 2.2.5 at
`9bbb8ce18c80f099e0e448775f59d965ead40a21`, plus accepted personal baselines through
F023, actual SHA `30f58ffbcbdacc49b8805a0222af53ebfb957321`. The common Git directory
is `/home/savochek/ExternalProjects/opencode/.git`; that does not authorize work
in another checkout. The authority is the complete 108-line
`specs/F026-sqlite-readonly-preflight.md` from the 2026-11-04 kickoff, with 8
contracts, 24 acceptance scenarios and 8 diagnostic boundaries.

This is a **selective known-shape refusal guard**, not a universal SQLite
validator, V1/V2 converter, journal repairer or integrity/data audit. It derives
its checks from this checkout's `migration.gen.ts`, migration implementations,
`schema.gen.ts` and native schema owners, not the V1 successor's table lists or
the kickoff's historical V2-dev topology. No V1 checkout or real historical
database was used. F024/F025 durable records are not implemented here. Future
native lifecycle changes need corresponding guard and historical-fixture review.

Accepted B01, F034 and F001-F023 behavior remains the baseline. F023 PASS1 is
closed at 1/3, including its explicit bounded unchanged-caller tracing limits.
Earlier known non-greens, E2E13 and entry before/after0/3/null remain NOTGREEN;
this work does not neutralize them. F027 remains permanently retired, and missing
F037-F039 definitions are not invented.

## Open And Failure Order

`DatabaseCompatibility.preflight(filename, readonlyLayer)` skips `:memory:` and
genuinely absent paths. Metadata lookup failures, including an unsearchable
parent directory, refuse with the pathname instead of being mistaken for a new
file. An existing file is opened with native read-only, no-create, WAL-disabled
options. The probe owns its connection scope and executes one explicit `BEGIN`.
Table names, workspace columns including hidden/generated columns, all foreign
keys and the selected journal are read in that same transaction. Only read SQL,
`COMMIT` on success and `ROLLBACK` on failure run in the probe.

Inspection uses the installed Effect client's `withoutTransforms()` view on that
same connection. Caller result-name transformations cannot rename metadata keys
such as `on_delete`/`on_update`, and remain active on the admitted caller client.

The Bun and Node `sqliteLayer` providers run this policy before their writable
constructor and before WAL setup. Their internal `rawLayer` is not exported.
The higher-level `Database.layer` retains its separate preflight before existing
owner-permission handling. Consequently an existing file opened through
`Database.layer` receives two individually coherent probes: one before chmod and
one immediately before the provider's writable open. This deliberately preserves
both boundaries without an unsafe bypass flag. It is not a single transaction
spanning permission changes, migration and unrelated processes.

On inspection/read failure, rollback and probe-scope close failures do not replace
the primary cause. The pathname wrapper retains that original cause. A close
failure after successful inspection still refuses admission. Scoped native
finalizers release real connections even when an additional test-layer finalizer
fails. Ordinary writable PRAGMAs, checkpointing, initialization and native
migrations happen only after admission. The preflight never seeds or advances a
journal, executes migration SQL, repairs a table or checkpoints rejected history.

Read-only SQLite may use its normal shared-memory/read-mark machinery. The byte
regressions certify the main file and `-wal`, not byte identity of transient
`-shm` state or filesystem access times. An unrelated writer can still change a
file between probe and writable open; there is no filesystem fencing or clustered
ownership claim.

## Native Shape Rules

- A nonempty application database needs the native Session lineage and a
  supported journal. Unrelated nonempty databases refuse before initialization.
- Native `migration(id TEXT, time_completed INTEGER)` rows are authoritative
  when nonempty. Otherwise supported Drizzle names or SQL timestamp-to-known-ID
  prefixes supply the same fallback used by native migration admission. Unknown,
  empty or malformed entries, unsupported formats and missing earlier active
  migration IDs refuse. Existing retired native July V2 IDs remain recognized.
- The selected table lifecycle follows initial legacy tables, account/workspace
  creation, events, `session_entry` replacement, permission drop/recreation,
  directory/input/context/credential stages, the native Session split, inbox and
  worktree, blob/pending removal/schedule/part/job, transcript, queue, execution,
  child recovery and provenance records already present in this release.
  Required-table omissions identify the table and completed stage; premature
  known tables and completed non-legacy removals are also checked. Legacy V1
  tables may legitimately survive native upgrades and are not required in a
  current fresh bootstrap.
- Workspace shapes follow config, expanded fields, name rebuild, `time_used`,
  domain replacement and nullable binding. Known columns, declared TEXT/INTEGER
  types, nullability, primary key and generated/hidden status are checked. A
  missing pre-rebuild `name` is intentionally allowed because the native name
  migration explicitly supplies it; extra pre-rebuild fields are not discarded.
- `session_message.session_id` has exactly one single-column Session FK, to
  `session.id` before the split and `session_v2.id` afterward, with DELETE CASCADE
  and UPDATE NO ACTION. Missing, reversed, composite, redirected or differently
  acting FKs refuse with actual FK metadata.
- Present native project children (`session`, `session_v2`, `permission`,
  pre-domain `workspace`, `project_directory`, `worktree`) require their matching
  `project_id -> project(id)` CASCADE/NO ACTION FK. Unknown project children and
  all workspace child FKs refuse; native workspace identity is not an FK parent.
  FK discovery includes underscore-prefixed extension tables. Unrelated extension
  tables without these unsafe known relationships remain allowed. This policy
  also runs before admitting an underscore-only database as empty, even when
  native parent tables and migration journals do not yet exist.
- The retained predecessor's V1-only-message-history refusal and F034's
  non-TEXT durable-event refusal remain in force. No decoding, dropping or
  conversion is attempted. Passing these checks does not certify every index,
  trigger, column, payload, constraint, row or migration hash.

## Operating Boundary

On refusal, stop. Retain original main/WAL bytes and checksums plus their origin;
do not open the source writable merely to inspect it, edit journal completion,
delete WAL, run a checkpoint, or guess conversion SQL. An authorized historical
rehearsal needs an independently captured coherent copy and independent schema,
row-count and content comparisons before any later data-preservation policy can
be accepted. This task has no such real-history or production authority.

Existing native migrations can intentionally reset old projections or workspace
state. This change neither edits nor approves that preexisting policy for real
data. Admission is not production migration permission. Workerd/injected-client
paths have no local pathname/read-only-open boundary and retain their native
transaction behavior; they are regression-tested, not claimed as Bun/Node file
preflight certification.

## Synthetic Validation

Writer evidence is under `/tmp/opencode/f026-work`. `commands.jsonl` is append-only
and records actual canonical cwd, argv, explicit private environment, start/end,
PID and exits. Combined stdout/stderr logs retain failures without suppression.
Core's package runner additionally isolates each run's HOME/XDG/temp state under
that private tree. Fixtures, native bundles, copied WAL pairs and synthetic
credential/import inputs never use installed or production profiles.

`test/database-compatibility.test.ts` owns the policy. The historical fixture
builds real native migration prefixes with the separate fixture-only driver,
not a reimplementation of the checker. Only disposable history construction
disables crash-durability fsyncs; admitted upgrades and WAL-refusal writers retain
native tuning. This is not crash-recovery certification. All 75 active prefixes are probed without
byte/journal changes. Eight selected older stages run ordinary migrations and
reopen with sentinel/count/FK checks; a retained predecessor additionally upgrades
on actual Bun and Node while preserving canonical messages. Named and mapped
timestamp legacy journals admit read-only, then migrate normally.

The 29-case mismatch matrix runs on Bun and in a bundle executed by actual
Node, including two refusals of every copied, committed-WAL fixture after the
target's last connection closes. Bun also exercises the higher-level file gate.
Shared runtime-neutral test helpers drive a real concurrent schema/journal commit
and original-error identity across failed rollback and close on both providers.
There are no global mocks or production fault-injection seams. Native database,
migration, contention, diagnostics, bundling, workerd, F034 import, queue migration
and execution owners supply additional regression coverage.

The recorded baseline used Bun 1.4.4 and actual Node 26.13.0 on Linux. Bun's
reported Node-compatibility version is not the Node evidence. POSIX permission
coverage requires a non-root Unix user; its Windows/root exclusion does not
claim equivalent permission semantics. Final commands and counts are in
`IMPLEMENTATION-REPORT.md`, with corrections in `pass1-IMPLEMENTATION-REPORT.md`
and `pass2-IMPLEMENTATION-REPORT.md`. Parent verification and actual local-commit
integrity are recorded separately in `PARENT-FINAL-INTEGRATION.md`. No entire-
repository, Windows, other-Node-version, real-history, conversion or cutover
certificate follows.

## PASS1 Corrections

The first independent review used 1/3 passes and found two issues, not a clean
verdict. Both findings have owning correction evidence; the final clean review
is recorded separately below. All original writer artifacts and the reviewed
source snapshot are preserved under `/tmp/opencode/f026-work/pass1-original`.

FK policy comparisons now fold ASCII `A-Z` only, matching the native SQLite
identifier behavior rather than JavaScript Unicode case folding. Referenced
table/column names and known child-policy comparisons use that equivalence;
original pragma metadata remains unchanged for diagnostics. Upper/mixed-case
`WORKSPACE` and `PROJECT` references can no longer bypass refusal. Supported mixed
Session references admit, while a distinct Kelvin-sign identifier remains an
unrelated identifier rather than being folded into `workspace`. Native foreign
key enforcement and `NOCASE` checks establish those synthetic fixture semantics.

Nine owning regressions share the real Bun/actual-Node providers. They cover
read-only and direct writable admission twice, main/WAL byte preservation after
refusal and close, intact dangerous extension rows, valid mixed/non-ASCII
references, and transformed direct-client admission. The transformed caller still
returns camel-case names before and after an explicit raw query; invalid history
still refuses without main/WAL changes. Initial reds showed unsafe admission and
false refusal on the reviewed code. A Node raw-row prototype assertion and a
test-only Exit union typing error were authoring mistakes, not product reds.
Exact commands, counts and all nonzero attempts are retained in the PASS1 report
and append-only command journal. No migration or generator was changed.

## PASS2 Correction

The second independent review found that underscore-only/no-journal databases
returned as empty before the existing FK check. The same check now runs in that
branch; other error ordering, ASCII equivalence and raw metadata remain unchanged.
Six regressions exercise Bun and actual Node, including project/workspace mixed
case, all three read-only/direct-provider/high-level paths, repeated refusal,
unchanged main/WAL bytes and POSIX modes, intact extension rows, and no native
bootstrap. Unrelated extension-only files still bootstrap, as do empty/new/memory.

These copied-WAL fixtures contain no native parents or journal. Only fixture
construction disables FK enforcement to store a row before its parent exists;
this proves known-shape refusal, not relational integrity or real-history safety.
The reviewed code admitted all unsafe paths before the fix. Heavy PASS2 validation
is serial and recorded under `/tmp/opencode/f026-work/pass2-*`; prior artifacts
are preserved. At that checkpoint two reviews had returned findings. The PASS2
reviewer incompletely read reports because of output truncation; that historical
review is not described as a full-report review.

## Parent Acceptance

The final independent PASS3 inspected all ten scoped paths, all four NEW files,
the full authority/crosswalk, relevant native open/migration callers, regression
assertions and the supplied reports. It found no actionable issues or incomplete
inspection scope. It was read-only and did not rerun validation. The review budget
is closed at 3/3, not extended by another pass.

Fresh parent checks after the last production correction ran serially in private
environments. Root `bun run check` passed 35/35 tasks (29 cached); the twelve native
owners passed 264 tests with zero failures/skips and 2,159 assertions. Separate
Core official types, warning-denying lint across all eight TS files and formatting
passed. Root SDK documentation reported zero problems and the CLI catalog remained
current at 187 operations; main lint's 2,211 warnings are not a warning-free or
whole-command aggregate claim. Earlier writer repetitions are retained evidence,
not additional parent executions.

Parent verified every actual cached path, including the four NEW files, then
changed only the ledger and this guide for acceptance. All eight source/test files
remain byte-identical to the reviewed and runtime-validated snapshot. Final
canonical verification, actual commit body/trailer/path/hash/HEAD-blob checks and
the clean checkout proof are retained in the parent integration record. All 13
generated artifacts, 46 dependency/lock metadata files and 78 native migration/
schema files remain HEAD-identical before this commit. Known broader failures,
E2E13 and entry0/3/null remain disclosed; no neutrality claim follows.

## Contract Crosswalk

"Executed/native-adapted" means synthetic runtime proof for this release's own
semantics, not historical V1 schema parity. "Source-only", "refused" and
"unavailable" are explicit evidence boundaries, not executed acceptance.

| ID   | Disposition                               | Native implementation and evidence                                                                                                                                                                            |
| ---- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-01 | Executed/native-adapted                   | Shared probe, both provider pre-RW gates and higher-level pre-permission gate; direct opens, copied-WAL last-close, new/memory and filesystem-failure tests.                                                  |
| C-02 | Executed                                  | Explicit read transaction surrounds schema, xinfo, FK and journal reads. Shared Bun/actual-Node race commits schema and journal from a second real connection between reads.                                  |
| C-03 | Executed/native-adapted                   | Native stage/workspace/Session/project FK/journal policy; 29-case matrix, PASS1 metadata fixes and PASS2 underscore-only pre-bootstrap FK refusal on Bun/actual Node, with path/reason and byte preservation. |
| C-04 | Executed/native-adapted                   | Current IDs, retained native predecessor IDs, named Drizzle and known active timestamp-prefix fallback; unknown/malformed/hole refusal without inserts.                                                       |
| C-05 | Executed                                  | Pristine/current/memory, 75 prefixes, eight ordinary pending upgrades, both-runtime retained-predecessor upgrade, missing pre-name compatibility and legacy-journal upgrades.                                 |
| C-06 | Executed                                  | Shared provider-backed fault layers preserve exact original error identity despite rollback/close failure; successful-read close failure refuses; corrupt/unopenable paths retain bytes and path diagnostics. |
| C-07 | Executed                                  | Real Bun and actual Node provider paths, committed/copied WAL, last-close, reopen, concurrent schema/journal and failed-cleanup contracts.                                                                    |
| C-08 | Executed/native-adapted plus source trace | Current released migration/schema owners and 75-prefix admission proof; no V1 stage list or historical-dev implementation copied.                                                                             |

## Acceptance Crosswalk

| ID   | Disposition                               | Evidence or exact limit                                                                                                                                                                                                         |
| ---- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | Executed                                  | Wrong Session FK refuses in direct providers and higher-level Bun path; main/WAL bytes match at refused close.                                                                                                                  |
| A-02 | Executed                                  | Both-runtime shared race: second writer atomically creates workspace and records its native stage after schema read; old snapshot succeeds, next valid epoch succeeds, later unknown epoch refuses.                             |
| A-03 | Executed                                  | Bun read-only/direct-provider/high-level refusal, including PASS2 parentless extension-only files; no bootstrap/chmod, unchanged main/WAL at last-close/reopen.                                                                 |
| A-04 | Executed                                  | Actual Node condition/runtime, matrix reopen and native predecessor upgrade; PASS2 extension-only fixtures also refuse read-only/direct/high-level before bootstrap/chmod.                                                      |
| A-05 | Executed                                  | New/zero-byte/current initialization and reopen; PASS2 unrelated underscore-only bootstrap preserves rows, with explicit high-level empty/new/memory on Bun and actual Node.                                                    |
| A-06 | Executed/native-adapted                   | 75 native prefixes, eight selected ordinary upgrades, legacy journal formats and retained predecessor upgrades on Bun/Node; no claim for every real historical database.                                                        |
| A-07 | Executed                                  | Missing completed event/current execution/split tables identify the exact native table and stage; prefix-hole and ahead/removed-table cases also refuse.                                                                        |
| A-08 | Executed/native-adapted                   | Known SQL timestamp prefixes and named Drizzle entries preserve file bytes before ordinary native journal seeding/migration.                                                                                                    |
| A-09 | Executed                                  | Unknown timestamp refuses on both providers; no fabricated native journal.                                                                                                                                                      |
| A-10 | Executed                                  | Missing, reversed, composite, wrong-target, DELETE and UPDATE-action Session FK mismatches include original FK metadata. PASS1 supports valid mixed-case references without Unicode over-folding or result-name false refusals. |
| A-11 | Executed                                  | Unexpected regular/generated fields before name/domain/binding rebuilds refuse rather than being discarded.                                                                                                                     |
| A-12 | Executed                                  | Completed name/domain fields, affinity and nullability mismatches refuse.                                                                                                                                                       |
| A-13 | Executed                                  | Unknown/missing/redirected/oriented project or workspace FK refusal; ASCII-equivalent metadata and PASS2 parentless/journal-free underscore-only cases preserve extension rows/main/WAL and POSIX modes on both runtimes.       |
| A-14 | Executed                                  | Same real-provider helper on Bun/Node verifies primary error object identity after synthetic rollback and additional close-finalizer failures.                                                                                  |
| A-15 | Executed                                  | Bun/Node directory and corrupt-file opening/inspection failures include the path without WAL initialization; non-root POSIX inaccessible-parent regression adds metadata-failure proof.                                         |
| A-16 | Executed                                  | Both runtime matrices use committed uncheckpointed WAL; target copies have no held writer and retain exact main/WAL bytes after last-close and reopen.                                                                          |
| A-17 | Executed plus source trace                | Read-SQL trace has no WAL/checkpoint tuning; readonly/no-create/disableWAL options and raw provider branches are source-traced; byte regressions cover native close side effects.                                               |
| A-18 | Executed                                  | Both runtimes reopen refused copied-WAL graphs and still refuse unchanged; no repair path exists.                                                                                                                               |
| A-19 | Executed/native-adapted plus source trace | Released-native add/remove/rebuild table lifecycle, Session split, workspace domain and retained predecessor behavior, not old V1 names.                                                                                        |
| A-20 | Unavailable/not authorized                | No copied real historical database was supplied or opened. Synthetic schema/count/message/FK/byte evidence is not a substitute for this separate real-history rehearsal.                                                        |
| A-21 | Refused operational action                | No V2 writer, probe or migration was run against a production V1 store, installed service/profile or real user history. No production-path overlap was authorized.                                                              |
| A-22 | Executed                                  | Memory skips even acquiring a deliberately forbidden probe layer, and both native providers preserve their ordinary memory paths.                                                                                               |
| A-23 | Executed                                  | Successful prefix probes admit a fresh exclusive transaction; shared cleanup contracts close failed real connections before a new exclusive transaction on both runtimes.                                                       |
| A-24 | Executed/refused                          | Unknown native/legacy history, unrelated graphs and F034 non-TEXT payloads stop without conversion or byte changes; separately validated conversion remains required.                                                           |

## Diagnostic Crosswalk

| ID   | Disposition                                                 | Boundary and evidence                                                                                                                                                                                                                  |
| ---- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01 | Native-adapted/source-only scope                            | Selected table/workspace/FK/journal shapes only. No universal schema, index/trigger/payload or whole-file integrity validation is claimed.                                                                                             |
| D-02 | Source-traced and executed/native-adapted                   | Released 2.2.5 `database.ts`, `sqlite.bun.ts`, `sqlite.node.ts`, `#sqlite` conditions, `migration.ts`, registry and bootstrap; historical-dev topology is not the target.                                                              |
| D-03 | Executed                                                    | Main/WAL byte comparisons on actual Bun/Node at rejection, last-close and repeated reopen, plus native transaction/error contracts.                                                                                                    |
| D-04 | Executed operational isolation                              | Canonical active checkout checks, private runner environment and disposable `/tmp/opencode` fixtures; no installed/live config, account, provider or database is accessed.                                                             |
| D-05 | Source-only policy boundary                                 | Existing native destructive migrations are unchanged. Synthetic ordinary upgrades are tested; admission is not authorization for destructive real-data migration.                                                                      |
| D-06 | Source-traced plus generated comparison                     | Native migration/bootstrap manifests remain byte-identical to actual HEAD. Prefix recognition is not a cross-version journal-hash or data-compatibility certificate.                                                                   |
| D-07 | Executed for synthetic fixtures; real retention unavailable | Synthetic main/WAL byte comparisons and fixture provenance are retained in test evidence; code SHA-256/canonical manifests and raw commands are retained. Disposable DBs are cleaned, and no real source-store capture was authorized. |
| D-08 | Source-only limitation                                      | Each probe is coherent, but unrelated existing writers and the gap before writable open are not fenced. No cross-process isolation or exactly-once guarantee is added.                                                                 |
