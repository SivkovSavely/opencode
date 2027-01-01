# Using the personal v2.6.7 fork

The branch name `personal-next-v2.6.4` predates the rebase to v2.6.7.
Use a separate data directory. **Do not point this build at a live V1
database.** The startup guard recognizes known fork tables, not every
incompatible layout. The [offline tools](../personal-tools/db-preflight/README.md)
inspect standalone snapshots. They are not a production importer.

## Choose a client

For a searchable offline copy of the workflow table, run this from the checkout
root and open the resulting HTML file in a browser. No server is needed.

```sh
node personal-tools/fork-guide/index.mjs > fork-guide.html
```

The commands below are opt-in unless marked built-in. Follow the
[TUI and server setup](../personal-plugins/README.md) or the
[Rune desktop panel setup](../rune-plugins/README.md). A TUI plugin does
not load a Rune panel or enable the corresponding server plugin.

| Task | Solid TUI | Rune desktop | Scope |
| --- | --- | --- | --- |
| Check the connected server version | `/server-version` | Server Version | Shows version and PID, plus the embedded Git revision when the matching server reports it. |
| Browse models | `/model-catalog` | No panel | Browse models grouped by provider. |
| Organize providers | `/model-organize` | No panel | Reorder, collapse or expand providers in the catalog. |
| Estimate image tokens | `/image-tokens` | No panel | Enter pixel dimensions such as `1920x1080`. Estimates depend on the selected model and may be unavailable. |
| Save a root session | `/bookmark`, `/unbookmark`, `/bookmarks` | Bookmarks | Marks stay local to each client. Rune reopens roots across projects on the same server. Use a distinct TUI namespace per server. |
| Find a conversation | `/transcript-search` | Transcript Search | Rune searches literal user and assistant text in up to 20 recent unarchived roots on this server, 30 messages each. It skips reverted sessions and opens the session, not the matching line. |
| Find a child | `/subagent-search` | Subagent Search | Both clients scan up to 200 recent unarchived sessions on this server. They verify up to 32 nodes per path, including the child, and recheck the selected path before opening it. |
| Inspect pending input | `/queue` | Pending Inbox | Read-only. Rune shows shortened previews oldest first. Previews may expose prompt text. |
| Manage pending user prompts | `/queues` | No panel | Switch between queue and steer or request cancellation before delivery. Steering may wake the session. |
| Inspect a tool call | Command palette, **Inspect loaded tool call** | Tool Inspector | Rune loads the latest 20 messages. **Reveal both** can expose secrets in inputs, results and errors. Use **Clear snapshot** before switching panels. |
| Search shell output | `/shellgrep` | Shellgrep | Rune searches up to 10 running shells in this session, first 64 KiB each, 50 matches total. It never runs or cancels commands. |
| Shorten a retry delay | `/retry-now` | Retry Now | The built-in `retry-now` RPC releases an active delay without resubmitting the prompt. |
| Exclude or restore a sent file | `/attachment-context` | Attachment Context | Rune lists files from the latest 20 user messages. The built-in `experimental.attachmentContext` RPC affects future requests only, not history, prior transmissions or existing summaries. |
| Inspect compression | `/dcp` | DCP Context | Requires the DCP server plugin and saved snapshots. Rune shows saved statistics and last reported token usage, not live usage. Neither client prunes context here. |

## Control work without repeating it

- **Built-in:** In the Solid TUI, click a pending steer and press `Ctrl+U`
  to append it to the draft. Delivery may win the race. Check the transcript
  before resending, especially if the instruction could change external state.
- **Built-in:** `/goal edit <objective>` steers an active goal without resetting
  its budget. After a crash, inspect `/goal` before `/goal resume`. Resume
  starts a fresh budget. The reviewer evaluates visible evidence without tools;
  it does not independently run your checks.
- An interrupted tool may already have changed files or external services.
  Check its effects first. Managed startup exclusion is not per-session
  ownership fencing or an exactly-once execution guarantee.

## Models and allowances

Use `/model-catalog` and `/model-organize` for inspection and grouping.
They do not change the native picker. `/image-tokens` estimates usage from
manually entered dimensions. `/server-version` reports the connected
server's version and PID, not the current checkout's commit.

The built-in CLI separates inspection from credit consumption:

```sh
opencode provider openai usage --json
opencode provider openai reset list --json
opencode provider openai reset redeem --dry-run
```

Removing `--dry-run` enters the redemption flow and can spend a credit.
If the outcome is uncertain, keep the original account and redemption history
intact. Do not select another credit to retry the same operation.

## Why a subagent may be missing

The 200-session limit includes parents, not just children. Both clients allow
64 extra lookups for missing ancestors and another 64 to verify paths before
display. Siblings share ancestor lookups. For example, 200 children of one
root can yield only 63 verified results because the root also uses one lookup.

Use `/subagent-search last task` in the TUI or enter a child title or ID in
Rune to narrow candidates **before** verification. The bare TUI command
opens a picker that filters only the already verified list. Neither client
searches beyond the four recent pages or opens a child through a missing,
archived or cyclic parent chain.

## Migration inventory at V1 `0a90ee9921`

This compares behavior, not identical commits. Implemented means the named
behavior exists in this fork, not production certification. The 24 changes
below span `c17c80f99a` through `0a90ee9921` inclusive.

| V1 | Status | V2 counterpart or gap |
| --- | --- | --- |
| `c17c80f99a` | Implemented | Per-agent description edits in `tool-customization`, via the request context hook. |
| `21ce78bbbc` | Implemented | Explicit hiding overrides allowlisting in the same plugin. |
| `ba9d4bbda0` | Outstanding | Structured follow-up toggle and enforced schema reuse. |
| `6ad3322f05` | Partial | Manual `/image-tokens`; no interactive draft resizing. |
| `f246dfac6c` | Partial | Worktree removal exists; linked-session archival not established. |
| `937368c8bc` | Unverified | Inactive-session startup loading in Rune. |
| `6961c118c1` | Adapted | Bun and Node CLI builds embed Git HEAD for `experimental.buildInfo.get`. The stock `/api/info` response stays unchanged. |
| `b92b8f4d43` | Partial | Both inspectors offer **Reveal both**. Rune lets you collapse each side independently. Only the TUI supports opt-in `expandBoth` on selection. |
| `78105cd35c` | Implemented | Caller model and variant inheritance in `session-control.ts`. |
| `35179faaa2` | Partial | `65ea9d4fb1` adds cached single-line labels, not project avatars. |
| `fd52eb711d` | Implemented | `d738418319` adds conditional resume guidance for preserved child IDs. |
| `3b9f4de820` | Unverified | Local Markdown and pasted image preview parity. |
| `230761823a` | Unverified | Latest-message positioning on session switches. |
| `6182c7e228` | Partial | Argument forwarding exists; composer argument hints unverified. |
| `c51b46c9f2` | Partial | `3cde7d49eb` and `006fc3a7b0` steer and recover edits; admission and recording are separate writes. |
| `db90723168` | Unverified | Scrolling todo clearance around the goal panel. |
| `b3c3068176` | Implemented | `18a17b3bf9` and `e26683cb89` exclude and restore sent files through TUI and Rune controls. |
| `fe631f6724` | Partial | Two verdict attempts, no independent verifier final step. |
| `ea5a913a0f` | Unverified | Overlay icon contrast in Rune. |
| `64dcde38c3` | Unverified | Embedded image previews specifically in Read responses. |
| `2f62a866c0` | Implemented | `0ced1159ba` detects Git initialized in an open session. |
| `106a0f676f` | Partial | Fresh capture before completion; stale goals pause instead of automatically resuming. |
| `abe092c780` | Partial | Missing evidence checked; repeated-tree accounting differs. |
| `0a90ee9921` | Partial | `925555ba62`, `f2a59ad138`, `fc94cefb71` bound verdicts and time and require evidence in instructions, not independent investigation. |

### Earlier migration scope

| IDs | Status and remaining work |
| --- | --- |
| F001-F008 | Partial. Local bookmarks, bounded search, tool inspection, user clocks and inbox actions. Server synchronization, indexing, full clocks and durable queue controls remain. |
| F009-F012 | Partial. Managed startup exclusion, diagnostics, quota timing and manual retry. Per-claim ownership, drain and full automatic retry policy remain. |
| F013-F015 | Outstanding MCP activation, OAuth isolation and checkout enforcement beyond literal path discovery. |
| F016 | Partial. Bounded descendant navigation, not exhaustive discovery. |
| F017-F021 | Native workspace selector (F019); shared project overrides, keyboard behavior, draft recovery and CLI routing parity outstanding. |
| F022-F023 | Partial. Diagnostics and atomic helper exist; internal tracing and deployment rehearsal remain. |
| F024-F026 | Retirement and managed Linux commands outstanding. Database refusal checks are not an upgrade path. |
| F027, F037-F039 | Retired lease mechanism and reserved IDs, not port targets. |
| F028-F031 | Outstanding. Synthetic WorkQueue read only; no real dispatch authority, historical fences, managed Task recovery or dedicated workspace enforcement. |
| F032-F036 | Partial shell search, inventory and scheduler limits. SQLite contention, event import provenance, delivery accounting and inline controls remain. |
| F040-F043 | Local controls and one-shot watches only. Durable receipts, handoff, cooperative pause and wait evidence outstanding. |
| F044-F049 | Task selection, discovery, Codex commands and Skill reasons implemented. Catalog organizer separate from picker; priority transport and credit recovery need integrated verification. |
| F050-F051 | Partial reload guards and saved DCP reads. Atomic admission, rollback and live host verification remain. |
| F052-F057 | Partial labels and path copying. Tab groups, draft placement, sizing, attachment identity and scroll interaction parity unverified or outstanding. |
| F058-F060 | Partial history and snapshot limits and offline guide. Historical reads and authenticated Web guide parity remain. |

## Limits before switching from V1

For Linux x86-64, use the [headless build helper](../personal-tools/build-install/README.md)
with `--build-only` first. Compare the candidate's version suffix with the
first eight digits of the build checkout's HEAD. After a separately managed
restart, check the responding server's full revision with `/server-version`
or the Rune Server Version panel. Replacing the executable does not restart
an existing process. An unavailable revision does not confirm an upgrade.
The helper does not back up the old binary or migrate the database.

F034 converts only synthetic, settled plain-text root conversations. Native
import/export rehearsal is blocked by missing workspace dependencies. F026
refuses 40 known fork table names, but cannot prove a database is compatible.
Never point V2 at the live V1 database. See [offline checks](../personal-tools/db-preflight/README.md).

The managed WorkQueue fixture is not a gateway. Durable managed handoff,
cooperative pause, wait evidence and verified production data transfer are
still outstanding. Plugin fixtures do not establish end-to-end operation in
the server, TUI or Rune. Do not infer readiness from the presence of a command.
