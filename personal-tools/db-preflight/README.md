# Offline SQLite preflight for OpenCode v2.6.7

Use a **standalone, consistent offline snapshot** in a trusted directory. Never
point this tool or the v2 server at the live `opencode-fork` database. A copy
of the main file alone can be incomplete when SQLite uses WAL. Do not remove
sidecars to make a snapshot pass.

From this directory, using Node with built-in `node:sqlite` (verified on Node 26):

```sh
node index.mjs /absolute/path/to/offline-snapshot.db
```

The tool opens the snapshot read-only and immutable. Nothing else may change
the snapshot during inspection. It does not discover databases, run migrations,
repair data or intercept application startup.

| Exit | Meaning |
| --- | --- |
| 0 | Selected `session_v2` and `session_inbox` columns, primary keys and the inbox ownership reference matched. |
| 1 | Schema mismatch, including a known V1 fork table or a legacy `session` table without `session_v2`. |
| 2 | Refused input or read failure. Check for an absolute canonical path, a regular file with no other links, and no `-wal`, `-shm` or `-journal` siblings. |

The tool reports the offending table even when the sampled v2 schema matches.
It checks 40 exact V1 fork-only table names without loading Core.
Other retained legacy tables and similar names do not trigger this check.

**Exit 0 is not permission to start v2 against this file.** The forks share
migration IDs. This check does not verify the migration journal, all schema
objects, database integrity or whether existing records can be imported safely.

## Inventory legacy transcripts

Run `node inventory.mjs /absolute/path/to/offline-snapshot.db` under the same
offline restrictions. This separate command counts legacy sessions, messages
and parts, not v2 records. It prints aggregate JSON without IDs or payloads.
Exit 1 reports sessions with missing projects, orphan messages, orphan parts
or conflicting part/message session IDs. `missingParents` and `crossProjectParents`
are advisory counts only: V1 permits these links. A null parent denotes a root.
`cyclicSessions` counts sessions in parent cycles, including self-links, but
not descendants leading into a cycle. This count is advisory too. V2 requires
parents to exist before import, so no ordering can import a cycle unchanged
into an empty destination.
Exit 2 indicates refusal, including missing or unsupported tables. Exit 0
means only that these ownership checks passed. No data is imported or repaired.

## Check for conversion risks

Run `node conversion.mjs /absolute/path/to/offline-snapshot.db` on the same
offline snapshot. Run the ownership inventory separately: role-specific part
counts require matching message and session IDs.

`userFilePlaceholders` counts user file parts whose string URL does not start
with literal `data:`. Stock migration substitutes unavailable-attachment text
for these files. The check skips missing or non-string URLs and does not
validate or decode data URLs. This advisory alone leaves exit status 0.

Exit 1 reports malformed JSON, unknown message roles or unsupported assistant
parts. Ignored user text and subtask and compaction markers are advisory counts
of parts, not predictions of how many messages will disappear. Exit 0 allows
these advisories; exit 2 means the check was refused or failed. The report
contains counts only. It does not validate complete message schemas or perform
a conversion.

`subtaskCandidates` counts individual subtask markers. `omittedSubtaskUsers`
counts distinct users with those markers but no compaction, non-ignored text
(including synthetic text), file or agent. `pairedAssistantTaskMessages`
counts assistant messages containing a `task` tool whose user parent in the
same session has a subtask marker. Stock conversion can drop the entire reply,
including other text, even when it keeps the parent. These advisory counts do
not simulate summary consumption or change the exit status.

For each distinct user message with an owned compaction marker, the probe
selects the first parsed assistant in the same session with matching `parentID`
and `summary === true`. As in v2.6.7, it requires `message.time_created` and
orders by that column ascending, then `id.localeCompare`. Later retries do
not replace an earlier failure. The advisory counts are mutually exclusive:
`missingCompactionSummaries` (no match), `failedCompactionSummaries` (truthy
`error`), or `incompleteCompactionSummaries` (absent `time.completed` without
an error). Zero counts do not certify conversion.

## Synthetic text transfer

`text-transfer.mjs` exports `convert(input, directory)` for synthetic V1 root
conversations with settled plain-text messages. It returns a candidate V2
import payload in memory. It does not open a database or submit an import.
V1 can include change summaries even when no files changed. The converter
accepts a session summary with zero additions, deletions and files, and a
user summary with an empty `diffs` array. It rejects nonempty diffs and
unexpected summary fields rather than silently discarding them.
Assistant text parts may include an empty provider `metadata` object. The
converter omits that empty object. It rejects populated provider metadata,
including item IDs, rather than silently losing it or replaying provider state.
Unlike the aggregate diagnostics, the result contains transcript content.
Do not log it or treat it as a sanitized export.

The converter preserves the order of the V1 CLI export arrays. Do not re-sort
part IDs or equal-time messages with a locale comparator. SQLite's binary
ordering and locale ordering can disagree even for `prt_A` and `prt_a`.
Only completed `stop` replies are supported. A V1 command response without
a finish reason is not evidence of a normal model completion.
Negative zero is rejected for timestamps, costs and token counts because
JSON serialization changes it to ordinary zero. The optional assistant
`tokens.total` is checked for numeric validity but is not transferred or
used to calculate totals. V2 sums the individual usage counters instead.

Run the same projection and comparison fixtures here with either runtime:

```sh
node --test text-transfer.test.mjs verify-transfer.test.mjs
bun test --config=/dev/null --no-install ./text-transfer.test.mjs ./verify-transfer.test.mjs
```

Neither run exercises the server's protocol decoder or storage layer.

With workspace dependencies already present, run the synthetic native rehearsal
from `packages/core` on Linux in a clean environment:

```sh
env -i PATH="$PATH" HOME=/nonexistent bun --no-install run script/test.ts ../../personal-tools/db-preflight/native-roundtrip.spec.ts
```

The Core runner creates private home, configuration and temporary paths. The
spec checks those paths before loading the server fixture, resolves Effect
from Core and uses in-process routes with in-memory SQLite. It takes no input
database. A failure before test collection is not a successful rehearsal.

For a future round trip, use a disposable destination with an explicit location.
Compare the exported messages in order, including IDs, text and usage. Check
session ID, title, creation time, cost and token totals separately. The server
resolves the destination project and subpath, generates the slug and version,
and sets the update time at import. A duplicate ID conflict does not establish
that a previous import succeeded.
