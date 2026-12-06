# Transcript Search Contract

The global titlebar action and `transcript.search` command open
`DialogTranscriptSearch`. Each server searches its own persisted transcript
database; the Web UI can aggregate selected servers and keeps server identity on
each result.

## Search and indexing

Search candidates come from legacy message parts and the durable V2 message
projection. Hidden queue placeholders, synthetic/ignored content, reasoning,
internal tool metadata, and attachment payloads are excluded. Search is bounded
to the first 65,536 characters of each content category. The dialog shows when
the incremental index is incomplete and when a result category is truncated;
`complete` means the bounded indexed corpus has no additional page.
Assistant errors follow timeline visibility: superseded retry errors hidden by
the transcript are not returned as hits.

## Server execution limits

Search and historical facets run in disposable subprocesses on read-only
connections to the application's resolved database file. In-memory databases
return an explicit unavailable response. The server admits two readers (at
most one facet job), one index writer, and up to 12 queued jobs. Queueing expires
after 1.5 seconds and reads after 4.5 seconds, including child startup. Abort
and deadlines kill the child; the server keeps its slot until the process and
pipes close. Child output is capped at 8 MiB. Job diagnostics log the kind,
timings and outcome, not the query or transcript.

Backfill runs separately for up to 25 seconds per admission. Each index child
has a 1.5-second startup-inclusive deadline and a 400 ms watchdog on a separate
thread inside the child, so an application write waiting for SQLite cannot
prevent termination. Backfill budgets each batch by bytes and rows, normalizes
outside the writer lock, then validates and commits index changes with the
cursor. The first oversized row is still eligible. On failure the schedule
shrinks to one row and backs off before retrying from the last durable cursor.
A failed operation does not mark the index ready. Closing the dialog stops its
requests, not a shared indexing window already admitted by the server.

Literal queries of at least three Unicode characters are case-insensitive
substring searches. `/pattern/flags` uses a bounded regex subset: literals,
escapes, dots, character classes, and anchors; groups, alternation, quantifiers,
and backreferences are rejected. Regex needs a literal candidate run of at least
three characters so the server can narrow the corpus through SQLite trigram
indexes before evaluating the pattern. Invalid or unsupported patterns return a
visible validation error.

## Filters and facets

The server accepts project, role, category, tool status/name, model/provider,
agent, date, session-kind, archive, and sort filters. Date bounds are inclusive
Unix milliseconds. Tool statuses distinguish running, completed, error, and
explicitly interrupted calls; ordinary assistant errors are a separate content
category. Search facets are discovered from full historical persisted content,
independent of the query page, and include last-used timestamps. The dialog
unions those values with currently available project, model, agent, and tool options.
It fetches historical values only when opening a filter that uses them. Cached
values are shown while expired data refreshes, and a successful result is reused
per server for 30 seconds. Closing the panel or dialog cancels its refresh.
Options used within the last 30 days rank first, followed by configured options,
then older historical-only options. Ties use server-qualified labels and identity.
Historical reads start when a relevant filter opens. The server shares one
refresh among up to 24 active subscribers, aborts it when the last one leaves,
and caches successful results for 30 seconds; opening a filter later can pick
up new values without requiring an index rebuild.
Only one filter panel opens at a time; it scrolls independently of the query and
footer. The first Escape closes the panel and restores focus to its trigger.

## Pagination and navigation

Pages use stable keyset ordering by result timestamp or session title, then
message and document identity. The merge only emits another row when every
eligible server is exhausted or has a known head to compare. Retry preserves the
safe prefix and retries the failed cursor; stale cursors require Search again.
Excluding failed servers changes the scope and starts a fresh search.

Query, filter, scope, and sort changes cancel the previous generation. Stop
cancels active search and index requests without clearing already displayed rows.
While a valid query is active, the dialog polls readiness every three seconds
and schedules at most one shared backfill window every 30 seconds per server.
Status polling never restarts a search or refreshes facets. Results that included
a page from an incomplete index remain partial; once the index is ready,
Search again explicitly searches the newly indexed content.

Selecting a hit navigates to its server, project, session, and exact message or
part using a `#search:` hash. The timeline loads older history as needed, expands
collapsed tool groups, scrolls to the message/part, and briefly highlights it.
Legacy `#message-<userID>` links and the session-local Jump-to-message dialog
retain their existing behavior.

## Localization

All static copy uses typed translation keys. New copy currently uses the shared
English fallback for other locales, explicitly listed in the parity test, until
verified translations are available.
