# Personal plugins for OpenCode v2.6.7

See the [fork guide](../docs/FORK-GUIDE.md) for a TUI and Rune command comparison and migration limits.

## Built-in goal editing

Use `/goal edit <objective>` to replace an active goal's objective without
changing its ID or resetting its round budget. The edit is sent as a steer
and takes effect on delivery, not immediately. Cancelling a pending edit
leaves the objective unchanged. Pausing, clearing, or replacing a goal cancels
its pending edits. `/goal pause` keeps edits already delivered. Resume a paused
goal before editing it. Wait for the start or resume to be delivered, even
when steering. Interrupting the session also cancels pending edits.

On restart, the plugin reconciles recorded edits before pausing the goal.
It keeps delivered replacements and tries to cancel edits still in the inbox.
Admission and recording are separate writes, so check `/goal` before resuming
after a crash. Unlike an edit, `/goal resume` starts a fresh budget at round 1.

The built-in reviewer gets two attempts to return one JSON verdict of at most
8,192 characters. If both replies are invalid, the goal pauses and reports
the last validation error without displaying the rejected reply. Both attempts
and their provider retries share a ten-minute budget. If it expires and the
review is still current, the goal pauses rather than assuming success.

The reviewer cannot run tools. It is instructed to cite current evidence for
completion. If a log cuts off before the result or later edits invalidate a
check, include a fresh result that covers the gap. A passing check from an
earlier revision alone is not enough.

## Pending steer undo

In the Solid TUI, click a pending steer and press `Ctrl+U` (default) to
withdraw that specific prompt and append it to the draft without stopping
the session. `/undo` targets the latest prompt instead. Delivery can race
withdrawal, so check the transcript before resending. This is built in and
does not require the Queue plugin.

## Opt-in plugins

Opt in by merging only the entries you want into each file's `plugins` array.
Replace `/path/to/opencode` with the absolute checkout path on the machine
running that component. Remove an entry to opt out.

## TUI: `cli.json`

Use package directories. The TUI resolves each package's `./tui` export.
Queue and Tool Inspector use the host's `solid-js` runtime. Tool Inspector
also needs TSX loading and `@opencode/plugin/tui`. Run them through the TUI,
not as standalone Node scripts.

```json
{
  "plugins": [
    { "package": "/path/to/opencode/personal-plugins/bookmarks", "options": { "namespace": "local" } },
    { "package": "/path/to/opencode/personal-plugins/model-catalog", "options": { "namespace": "local" } },
    "/path/to/opencode/personal-plugins/queue",
    "/path/to/opencode/personal-plugins/retry-now",
    "/path/to/opencode/personal-plugins/attachment-context",
    "/path/to/opencode/personal-plugins/server-version",
    "/path/to/opencode/personal-plugins/tool-inspector",
    "/path/to/opencode/personal-plugins/transcript-search",
    "/path/to/opencode/personal-plugins/subagent-search",
    "/path/to/opencode/personal-plugins/shellgrep",
    "/path/to/opencode/personal-plugins/image-tokens",
    "/path/to/opencode/personal-plugins/dcp"
  ]
}
```

- Bookmarks and model catalog require `options.namespace`. Choose a stable name unique to each server matching `^[a-z0-9][a-z0-9_-]{0,63}$`. Both plugins can share it.
- Queue manages pending inbox items. Server version and tool inspector are TUI commands, not server plugins.
- In **Inspect loaded tool call**, choose **Reveal both** to see a request and response together. To skip the side picker, replace the Tool Inspector entry above with `{ "package": "/path/to/opencode/personal-plugins/tool-inspector", "options": { "expandBoth": true } }`. Selecting a call then reveals both sides immediately, which can expose secrets. The call list shows no payloads.
- `/server-version` checks the built-in `experimental.buildInfo.get` RPC against the responding server PID. Builds without Git metadata and servers without the RPC show `unavailable`. The revision identifies build-time HEAD, not uncommitted changes or the current project.
- `/retry-now` shortens the current session's active model retry delay without resubmitting a prompt. It requires the server's built-in `retry-now` RPC, not a separate server plugin.
- `/attachment-context` requires the server's built-in `experimental.attachmentContext` RPC. Select a numbered attachment to exclude it from future model context or restore it. Numbers count only loaded user messages and the attachments within each, starting at 1. The dialog shows no file contents. This does not delete the original attachment, undo prior transmissions, change existing summaries, or automatically retry a prompt.
- Transcript and subagent searches cover recent sessions; shellgrep scans bounded shell output in the current session. Results can be partial.
- `/subagent-search` opens the recent child picker. Use `/subagent-search <title or ID>` to narrow candidates before the shared 64-lookup display check. The query matches a case-insensitive substring. Each result's ancestry is rechecked before display and again before opening. Changed or unverifiable paths are omitted.
- `/transcript-search` rechecks matching sessions before displaying excerpts and again before opening a selection. Archived, reverted or unavailable sessions are omitted. Results are not continuously refreshed.
- Image tokens estimates usage from pixel dimensions for supported models, not actual billed usage.

## Server: `opencode.json`

Use directories. DCP exports `./server`; the other entries resolve to `index.js`.

```json
{
  "plugins": [
    {
      "package": "/path/to/opencode/personal-plugins/tool-customization",
      "options": {
        "agents": {
          "plan": { "hide": ["bash"], "descriptions": { "read": "Inspect a file" } }
        }
      }
    },
    "/path/to/opencode/personal-plugins/hang-diagnostics",
    "/path/to/opencode/personal-plugins/quota-retry",
    "/path/to/opencode/personal-plugins/dcp"
  ]
}
```

- Tool customization needs `options.agents` keyed by exact agent IDs to have any effect. Omit `allow` to keep all tools or use `allow: []` to keep none. `hide` wins. Rules change request-local tool definitions, not permissions.
- Hang diagnostics stays off unless the server starts with `OPENCODE_HANG_DIAGNOSTICS=1`. It writes diagnostics under the system temporary directory.
- Quota retry extends an already enabled HTTP 429 retry when the JSON error type is `usage_limit_reached`. It uses the longest valid reset from `resets_in_seconds` and exhausted Codex primary or secondary buckets, adds one second (capped at 2,147,483,647 ms), and preserves longer delays. This fork supplies `quotaResetSeconds` without exposing raw headers. Hosts without that hint use only the JSON reset. The plugin never enables a declined retry. Use `/retry-now` to release a pending delay early.
- Enable DCP in **both files**. It only displays existing snapshots for sessions in the current location; it neither prunes nor measures live usage. The Linux server reads files up to 8 MiB from `$XDG_DATA_HOME/opencode/storage/plugin/dcp/<sessionID>.json` (`XDG_DATA_HOME` defaults to `~/.local/share`).

Do not register `managed-workqueue`, `queue/solid.fixture.js` or `*.test.js`. They are fixtures and tests, not plugin entry points.

### Retry and attachment RPCs

Use the matching fork server for both commands. The server decides whether
a retry is still active. If an attachment is unavailable or its identity
has changed, reopen `/attachment-context` to refresh the selection before
trying again. Neither command automatically repeats a failed write.

### Troubleshooting quota retries

The JSON error type is required even if a bucket supplies the reset time.
For example, a 30-second exhausted bucket and a 5-second body reset give a
31-second minimum delay. An existing 90-second delay stays at 90 seconds.
If the provider marks the error nonretryable or another plugin vetoes the
retry, the hook sees the same `retry: false` decision in both cases. It
does not override either decision. Exhausted retry schedules bypass the hook.

## Offline verification

From `personal-plugins`, run `node --test */*.test.js */*.test.mjs` for the isolated
plugin and fixture suites. Use Node with TypeScript stripping (verified on
Node 26) in this checkout. The quota suite passes synthetic HTTP headers
through Core's reset helper and invokes the plugin hook without calling a
provider. To check the two configuration examples above against local plugin
entrypoints, run `node --test plugin-config.test.mjs` from
`personal-tools/fork-guide`. These checks do not exercise host loading,
rendering or server RPC integration. The separate
[database checks](../personal-tools/db-preflight/README.md) use synthetic
fixtures when run with `node --test` from `personal-tools/db-preflight`.
The native Bun round-trip spec requires workspace dependencies and is not
part of that Node run.

For a second runtime check on Linux, run this subset from `personal-plugins`:

```sh
bun test --config=/dev/null --no-install ./attachment-context/*.test.js ./bookmarks/*.test.js \
  ./dcp/projection.test.js ./dcp/reader.test.js ./dcp/tui.test.js ./dcp/integration.test.js \
  ./image-tokens/*.test.js ./managed-workqueue/*.test.js \
  ./model-catalog/*.test.js ./quota-retry/*.test.* ./retry-now/*.test.js \
  ./server-version/*.test.js ./shellgrep/*.test.js ./subagent-search/*.test.js \
  ./tool-customization/*.test.js ./tool-inspector/*.test.js ./transcript-search/*.test.js
```

Use the full Node run above for coverage. Bun 1.5.0 lacks the `node:module`
`registerHooks` export used by the mocked DCP reader in `dcp/server.test.js`
and the queue fixture. The DCP integration fixture exercises the actual reader
and server handler with synthetic snapshots, not a live RPC transport.
The subset also leaves the hang diagnostics fixtures to Node for their
mocking APIs. These are fixture dependencies,
not requirements for loading the plugins.
