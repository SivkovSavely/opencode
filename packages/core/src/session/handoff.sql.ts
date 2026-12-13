import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"
import type { SessionHandoff } from "./handoff.js"

// Request IDs remain reserved even if their source session is removed.
export const HandoffRequest = sqliteTable("session_handoff_request", {
  request_id: text().primaryKey(),
  session_id: text().$type<SessionSchema.ID>().notNull(),
  submission: text().notNull(),
  receipt: text({ mode: "json" }).$type<SessionHandoff.Receipt>().notNull(),
})

export const HandoffAction = sqliteTable(
  "session_handoff_action",
  {
    queue_id: text().primaryKey(),
    user_id: text().notNull().unique(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    directory: text().notNull(),
    execution_id: text().notNull(),
    generation: text({ mode: "json" }).$type<{
      owner: string
      fence: number
      evidence: string
      reconciliation?: {
        mode: NonNullable<SessionHandoff.RecoveryRequest["mode"]>
        requestID: string
        recoveryRevision: string
        afterSeq: number
        resources: {
          sessionID: string
          assistantMessageID: string
          callID: string
          tool: string
          inputDigest: string
        }[]
      }
    }>(),
    finished: integer({ mode: "boolean" }).notNull().default(false),
    evidence: text().notNull(),
    baseline: text({ mode: "json" }).$type<SessionHandoff.Selection>().notNull(),
    identity: text({ mode: "json" }).$type<SessionHandoff.Identity>().notNull(),
    pending: text({ mode: "json" }).$type<{ requestID: string; afterAssistantMessageID: string }>(),
    boundaries: text({ mode: "json" }).$type<SessionHandoff.Boundary[]>().notNull(),
    user_seq: integer().notNull(),
  },
  (table) => [index("session_handoff_session_idx").on(table.session_id, table.user_seq)],
)

// A child session can host multiple prompts. Only this invocation belongs to the action.
export const HandoffMember = sqliteTable(
  "session_handoff_member",
  {
    prompt_id: text().$type<SessionMessage.ID>().primaryKey(),
    queue_id: text().notNull(),
    child_id: text().$type<SessionSchema.ID>().notNull(),
    parent_id: text().$type<SessionSchema.ID>().notNull(),
    assistant_id: text().$type<SessionMessage.ID>().notNull(),
    call_id: text().notNull(),
    invocation: text(),
    mode: text().$type<"foreground" | "background">().notNull(),
    notification_id: text().$type<SessionMessage.ID>().notNull(),
    classification: text().$type<"in_action" | "later_input">(),
  },
  (table) => [
    index("session_handoff_member_child_idx").on(table.child_id),
    index("session_handoff_member_queue_idx").on(table.queue_id),
  ],
)
