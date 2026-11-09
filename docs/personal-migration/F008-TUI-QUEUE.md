# Full-Screen Terminal Queue

The full-screen terminal uses the experimental, server-owned F006 queue through
the generated Client. It has no terminal-local dispatcher or second queue database.

## Commands

- `/queue` and `/queue list` open read-only information. `/queues` opens management.
- Information and management require an existing Session. On Home, the command is
  retained and no empty Session is created.
- `/queue start`, `/queue stop`, and `/queue flush` use the owning Session's queue.
  Stop pauses automatic queued delivery, not running work or steering. Flush is a
  distinct server operation, not a permanent unpause.
- `/queue clear [indices...]` requires confirmation. Indices are one-based positions
  among pending queued entries, not every displayed row.
- Explicit prompt, command, shell, compact, prefix/suffix, and front-placement
  syntax comes from the shared `Schema.QueueCommand` grammar introduced by F007.
  Invalid syntax or unsupported attachments leave the input correctable.
- These commands are interpreted only in normal prompt mode after tracked paste
  expansion and synchronization with the actual editor buffer. Shell mode bypasses
  this parser.

## Manager

Steering appears before Queued. The count includes only pending queued entries.
Claimed and uncertain rows remain visible but immutable. Rows show bounded previews,
payload kind, captured agent and provider/model/variant. Attachment descriptors show
names or MIME, never their encoded bytes. Live `Default` is captured with the native
explicit `default` sentinel, not omission or an empty string. Named variants remain
unchanged. Older entries with an omitted variant are labelled
`Agent default (uncaptured)`; empty legacy values are labelled `Invalid empty variant`
and are not silently rewritten into valid Default intent.

- Up/Down selects with bounded navigation and keeps selection attached to an ID.
- Shift-Up/Down swaps adjacent pending entries within one delivery group. It cannot
  cross an immutable neighbor or change delivery. If the source revision changes
  during refresh, the move fails with a review-and-retry error rather than applying
  stale IDs to the newer order. The backend retains the original pending position
  slots, including gaps and negative front positions, around immutable rows.
  Equal numeric positions sort by UTF-8 byte ID order, matching native SQLite
  BINARY ordering rather than locale or UTF-16 ordering. If those slots cannot
  represent the requested order without moving an immutable barrier, the entire
  reorder is rejected with a visible error and leaves state and revision unchanged.
- S converts a pending entry between steering and queued delivery.
- P pauses/resumes, or requests unblock/resume when blocked. It does not interrupt.
- Delete/Backspace arms deletion of the original ID and displays its preview.
- C arms clear only if pending queued entries exist.
- While armed, only unmodified Y (including Shift+Y) confirms. Every other key
  cancels and is consumed. Enter is not consent, Escape does not also close, and
  P/Down cannot also execute their normal actions. Clicking any dialog body content
  or padding cancels and consumes consent; a row click does not also select it.
  Escape closes the dialog only when unarmed; header dismissal remains native.

Clear uses **reviewed-set semantics**: pending queued IDs are frozen before consent.
New arrivals, steering, claimed and uncertain work are retained. Deletions execute
sequentially with fresh authoritative revisions. A later conflict can leave earlier
deletions committed; the original failure is displayed and the queue is refreshed.
There is no destructive replay or native Inbox fallback.

## Capture And Recovery

Admission captures the full draft, mode, typed references, model/variant, context,
destination and route ownership before asynchronous preparation. Prompt context
includes the captured editor file/range/source. A command preserves its files and
typed references but deliberately does not include synthetic editor-selection text.
Shell and compact do not accept arbitrary attachments. Only an acknowledged queued
prompt can mark its still-current captured selection sent.

The prompt is not cleared and successful history is not written before a valid
acknowledgement. New text, attachments and destination edits survive late responses.
The native admission acknowledgement is an Entry receipt bound to the captured
Session and admission ID, not a Snapshot. Delivered or deleted receipts also
acknowledge the original admission without recreating pending work. Snapshot reads
reconcile membership separately; a failed read after a valid receipt leaves a
visible refresh error but does not reject acknowledged work or invite draft replay.
Home completion is fenced by route generation, not merely identical text. Identical
failed admission retries reuse an in-memory request ID and successfully prepared
Session; a changed destination or server origin invalidates that association.
Preparation failures retain destination controls.

Retry association is **ephemeral**, not a persistent client outbox. Closing or
restarting the terminal can lose it. Server receipts/tombstones remain durable for
known request IDs; reopening the manager reconciles authoritative work. Do not
blindly retype ambiguous work or infer exactly-once external effects. Sustained
events can require successive coalesced reads; there is no fixed global read-loop
budget and no periodic polling/dispatch scheduler.

Each API operation refreshes the owning Session's project/directory placement and
removes ambient startup routing headers. The current native public Session location
exposes directory placement; explicit workspace placement remains reserved by the
native location model and is not fabricated by this client. Cross-Session responses,
late responses from replaced transports, and stale server-origin mutations are
rejected. A server-origin change clears revision/ownership projections before reads
resume.

## Native Modes

Ordinary **full-screen** submissions retain native default steering, including its
existing native Inbox delivery shortcuts. Explicit `/queue` admission uses the strict
experimental queue. Strict-owned pending messages are never mutated via native
Inbox endpoints; authoritative membership determines their waiting decoration.

The **inline/direct-interactive** runtime is unchanged. Ordinary input arriving
during active ordinary work is durably admitted with native default queued delivery.
Its local handling of shell/skill/new/compact operations is not replaced. Closing
that terminal detaches from ordinary Session work, but can abort an active shell
operation and local admissions. Full-screen manager keys and editor-selection
acknowledgement are not claimed as inline-mode parity.

Linux renderer and disposable-backend test evidence is recorded in the F008
implementation report. It is not real-OS IME, Windows, every-terminal, or production
provider certification.
