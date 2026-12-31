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
| Check the connected server version | `/server-version` | Server Version | Refresh to see the responding server's version and PID. Stock v2.6.7 does not report a separate commit revision. |
| Browse models | `/model-catalog` | No panel | Browse models grouped by provider. |
| Organize providers | `/model-organize` | No panel | Reorder, collapse or expand providers in the catalog. |
| Estimate image tokens | `/image-tokens` | No panel | Enter pixel dimensions such as `1920x1080`. Estimates depend on the selected model and may be unavailable. |
| Save a root session | `/bookmark`, `/unbookmark`, `/bookmarks` | Bookmarks | Marks stay local to each client. Rune reopens roots across projects on the same server. Use a distinct TUI namespace per server. |
| Find a conversation | `/transcript-search` | Transcript Search | Rune searches literal user and assistant text in up to 20 recent unarchived roots on this server, 30 messages each. It skips reverted sessions and opens the session, not the matching line. |
| Find a child | `/subagent-search` | Subagent Search | Rune searches by title or ID across up to 200 recent unarchived sessions on this server. It rechecks ancestry before opening a child. Results can be partial. |
| Inspect pending input | `/queue` | Pending Inbox | Read-only. Rune shows shortened previews oldest first. Previews may expose prompt text. |
| Manage pending user prompts | `/queues` | No panel | Switch between queue and steer or request cancellation before delivery. Steering may wake the session. |
| Inspect a tool call | Command palette, **Inspect loaded tool call** | Tool Inspector | Rune loads the latest 20 messages. **Reveal** can expose secrets in inputs, results and errors. Use **Clear snapshot** before switching panels. |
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

## Limits before switching from V1

The managed WorkQueue fixture is not a gateway. Durable managed handoff,
cooperative pause, wait evidence and verified production data transfer are
still outstanding. Plugin fixtures do not establish end-to-end operation in
the server, TUI or Rune. Do not infer readiness from the presence of a command.
