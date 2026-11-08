export * as SessionQueuePrepared from "./queue-prepared.js"

import { Schema } from "effect"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionQueue } from "@opencode/schema/session-queue"
import { optional } from "@opencode/schema/schema"

// Prepared attachment bytes and hook output survive conversion cycles. Admission identity
// remains the original submission, not this delayed, configuration-dependent result.
export const Info = Schema.Struct({
  kind: Schema.Literals(["prompt", "command", "shell", "compact"]),
  selection: SessionQueue.Selection,
  item: SessionInbox.Item,
  command: Schema.String.pipe(optional),
  tasks: Schema.Array(SessionQueue.Subtask).pipe(optional),
})
export interface Info extends Schema.Schema.Type<typeof Info> {}
