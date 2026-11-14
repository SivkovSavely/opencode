import type { Type } from "../../src/database/event-source-v1.js"

const base = { sessionID: "ses_test", timestamp: 100 }
const msg = { ...base, messageID: "msg_test" }
const assistant = { ...base, assistantMessageID: "msg_assistant" }
const tool = { ...assistant, callID: "call_test" }
const model = { id: "model", providerID: "offline" }
const provider = { executed: false }
const tokens = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } }
const error = { type: "unknown", message: "failed" }
export const session = {
  id: "ses_test",
  slug: "fixture",
  projectID: "global",
  directory: "/synthetic",
  title: "Fixture",
  version: "fixture",
  time: { created: 1, updated: 100 },
}
export const message = {
  id: "msg_test",
  sessionID: "ses_test",
  role: "user",
  agent: "offline",
  model: { modelID: "model", providerID: "offline" },
  time: { created: 100 },
  origin: { type: "scheduled", scheduleID: "schedule", occurrenceID: "occurrence" },
}
export const part = { id: "prt_test", sessionID: "ses_test", messageID: "msg_test", type: "text", text: "text" }

export const payloads = {
  "session.created.1": { sessionID: "ses_test", info: session },
  "session.updated.1": { sessionID: "ses_test", info: { ...session, bookmarked: true }, updatedFields: ["bookmarked"] },
  "session.deleted.1": { sessionID: "ses_test", info: session },
  "message.updated.1": { sessionID: "ses_test", info: message },
  "message.removed.1": { sessionID: "ses_test", messageID: "msg_test" },
  "message.part.updated.1": { sessionID: "ses_test", part, time: 100 },
  "message.part.removed.1": { sessionID: "ses_test", messageID: "msg_test", partID: "prt_test" },
  "session.next.agent.switched.1": { ...msg, agent: "offline" },
  "session.next.model.switched.1": { ...msg, model },
  "session.next.moved.1": { ...base, location: { directory: "/synthetic" } },
  "session.next.prompted.1": { ...msg, prompt: { text: "hi" }, delivery: "queue" },
  "session.next.prompt.admitted.1": { ...msg, prompt: { text: "hi" }, delivery: "steer" },
  "session.next.context.updated.1": { ...msg, text: "context" },
  "session.next.synthetic.1": { ...msg, text: "synthetic" },
  "session.next.shell.started.1": { ...msg, callID: "shell_test", command: "synthetic, never executed" },
  "session.next.shell.ended.1": { ...base, callID: "shell_test", output: "output" },
  "session.next.step.started.1": { ...assistant, agent: "offline", model },
  "session.next.step.ended.2": { ...assistant, finish: "stop", cost: 0.01, tokens },
  "session.next.step.failed.2": { ...assistant, error },
  "session.next.text.started.1": { ...assistant, textID: "text" },
  "session.next.text.ended.1": { ...assistant, textID: "text", text: "done" },
  "session.next.tool.input.started.1": { ...tool, name: "synthetic" },
  "session.next.tool.input.ended.1": { ...tool, text: "{}" },
  "session.next.tool.called.1": { ...tool, tool: "synthetic", input: { nested: { retained: null } }, provider },
  "session.next.tool.progress.1": {
    ...tool,
    structured: { partial: true },
    content: [{ type: "text", text: "partial" }],
  },
  "session.next.tool.success.1": {
    ...tool,
    structured: {},
    content: [{ type: "file", uri: "data:text/plain;base64,", mime: "text/plain" }],
    result: null,
    provider,
  },
  "session.next.tool.failed.1": { ...tool, error, provider },
  "session.next.reasoning.started.1": {
    ...assistant,
    reasoningID: "reasoning",
    providerMetadata: { offline: { retained: null } },
  },
  "session.next.reasoning.ended.1": { ...assistant, reasoningID: "reasoning", text: "reason" },
  "session.next.retried.1": { ...base, attempt: 1, error: { message: "retry", isRetryable: true } },
  "session.next.compaction.started.1": { ...msg, reason: "manual" },
  "session.next.compaction.ended.1": { ...msg, reason: "manual", text: "summary", recent: "retained" },
  "session.next.revert.staged.1": { ...base, revert: { messageID: "msg_test" } },
  "session.next.revert.cleared.1": base,
  "session.next.revert.committed.1": msg,
} satisfies Record<Type, unknown>

export const sourceDDL = `CREATE TABLE event (id TEXT, aggregate_id TEXT, seq INTEGER, type TEXT, data TEXT);
  CREATE TABLE event_sequence(aggregate_id TEXT, seq INTEGER, owner_id TEXT);
  CREATE TABLE project(id TEXT, worktree TEXT DEFAULT '/synthetic', vcs TEXT, name TEXT, icon_url TEXT, icon_url_override TEXT, icon_color TEXT, time_created INTEGER DEFAULT 1, time_updated INTEGER DEFAULT 1, time_initialized INTEGER, sandboxes TEXT DEFAULT '[]', commands TEXT);
  CREATE TABLE session(id TEXT, project_id TEXT, parent_id TEXT, workspace_id TEXT, slug TEXT DEFAULT 'fixture', directory TEXT DEFAULT '/synthetic', path TEXT, title TEXT DEFAULT 'Fixture', version TEXT DEFAULT 'fixture', share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT, metadata TEXT, bookmarked INTEGER DEFAULT 0, cost REAL DEFAULT 0, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, tokens_reasoning INTEGER DEFAULT 0, tokens_cache_read INTEGER DEFAULT 0, tokens_cache_write INTEGER DEFAULT 0, revert TEXT, permission TEXT, agent TEXT, model TEXT, time_created INTEGER DEFAULT 1, time_updated INTEGER DEFAULT 1, time_compacting INTEGER, time_archived INTEGER);
  CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER DEFAULT 100, time_updated INTEGER DEFAULT 100, data TEXT DEFAULT '{"role":"user","agent":"offline","model":{"providerID":"offline","modelID":"model"},"time":{"created":100}}');
  CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER DEFAULT 100, time_updated INTEGER DEFAULT 100, data TEXT DEFAULT '{"type":"text","text":"text"}');
  CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT DEFAULT 'synthetic', seq INTEGER DEFAULT 0, time_created INTEGER DEFAULT 100, time_updated INTEGER DEFAULT 100, data TEXT DEFAULT '{"text":"synthetic","sessionID":"ses_test","time":{"created":100}}');
  CREATE TABLE session_input(id TEXT, session_id TEXT, prompt TEXT, delivery TEXT, admitted_seq INTEGER, promoted_seq INTEGER, time_created INTEGER);`
export const membershipSQL =
  "INSERT INTO project(id) VALUES ('global'); INSERT INTO session(id,project_id,parent_id) VALUES ('ses_test','global',NULL);"
