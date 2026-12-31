# Rune desktop panels

See the [fork guide](../docs/FORK-GUIDE.md) for corresponding TUI commands and migration limits.

Use a desktop host supporting plugin contract `1.22`. Choose one loading method:

- **One launch:** Start Rune with `--plugin-dir /absolute/path/to/rune-plugins` for all panels, or point it at one child directory. This skips trust prompts, so use only reviewed code.
- **Persistent:** Copy each wanted directory directly into `~/.config/opencode/plugins/` (or `$OPENCODE_CONFIG_DIR/plugins/` when set). Keep `plugin.toml` and `init.js` together, e.g. `plugins/inbox/plugin.toml`. Restart Rune and review any trust prompts.

Open a session, select a panel from the launcher, then refresh it. Attachment Context, Retry Now, Server Version and DCP Context request `server-rpc`; the others declare no privileged capabilities.

**Trust boundary:** An empty capability list does not prevent a plugin from
reading connected-server data with GET or HEAD, or saving data in its own
local directory. Only enable plugins you trust. Reading server information
does not require granting `network` or `server-write`.

| Panel | What it does |
| --- | --- |
| Attachment Context | Exclude or restore individual files from the latest 20 user messages. Requires the built-in `experimental.attachmentContext` RPC. Refresh can fetch file data but displays only labels. Changes affect future requests, not history, existing summaries or prior transmissions. |
| Bookmarks | Saves root sessions locally in `bookmarks.json` and reopens them across projects on the same server. |
| Pending Inbox | Shows pending items oldest first, with shortened previews. Read-only. |
| Server Version | Select **Refresh** to read the server version and process ID. The panel shows the embedded build revision only when the fork RPC reports the same PID. Otherwise it shows `unavailable`. |
| Shellgrep | Search output from up to 10 running shells in the current session, up to 64 KiB each and 50 matches total. Results may contain sensitive text. This panel never runs or cancels commands. |
| Subagent Search | Search recent descendants by title or session ID on the current server. The panel rechecks ancestry before display and again before opening a child. Results can be partial. If verification fails when opening, search again to refresh the list. |
| Transcript Search | Enter a literal phrase to search user and assistant text on the current server. Scans up to 20 recent nonarchived root sessions and 30 messages per session, skipping reverted sessions. Results open the session, not the exact message. Excerpts may contain sensitive text. |
| Tool Inspector | Loads the latest 20 messages with payloads hidden. **Reveal both** shows one call's request and response. Hide either side independently or use **Hide both**. Inputs, results and errors may contain secrets. |
| Retry Now | Releases an active retry delay without resubmitting the prompt. Requires the server's built-in `retry-now` RPC, not a separate plugin. |
| DCP Context | Shows saved DCP statistics and last reported token usage. It neither prunes context nor measures live usage. |

**Before sharing your screen:** Inbox previews may disclose prompt text. Revealed tool data can stay visible after rearranging panels. Use **Clear snapshot** before switching panels.

## DCP server setup

In addition to loading `rune-plugins/dcp` in Rune, append the absolute server-side directory `/path/to/opencode/personal-plugins/dcp` to `plugins` in the server's `opencode.json`. Restart the server and refresh the panel. The `dcp` RPC reads existing snapshots for the current location; enabling it does not create them. See [server configuration](../personal-plugins/README.md) for storage details.

Server plugins load asynchronously. If the RPC is unavailable immediately
after startup, refresh again once the plugin has loaded. An unavailable RPC
does not mean the session has no saved snapshot.
