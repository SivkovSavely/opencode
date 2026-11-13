export * as CompressTool from "./compress.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Permission } from "../../permission.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionMessage } from "../../session/message.js"
import { SessionStore } from "../../session/store.js"
import { ManagedTool } from "../managed.js"

export const Input = Schema.Record(Schema.String, Schema.Never)
export const Plugin = {
  id: "opencode.tool.compress",
  effect: Effect.fn("CompressTool.Plugin")(function* (ctx: Context) {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const permission = yield* Permission.Service
    const inbox = yield* SessionInbox.Service
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "compress",
          description:
            "Request native context compression after this tool step finishes. Accepts only {}. Original history is retained.",
          options: { codemode: false },
          input: Input,
          output: Schema.Struct({ id: SessionMessage.ID }),
          execute: (_, context) =>
            SessionInbox.admitTrackedCompaction(db, bus, store, permission, {
              sessionID: context.sessionID,
              messageID: context.messageID,
              callID: context.id,
              agent: context.agent,
            }).pipe(
              Effect.provideService(SessionInbox.Service, inbox),
              Effect.mapError((error) => new ToolFailure({ message: error.message, error })),
              Effect.map((output) => ({
                output,
                content: "Native compression enqueued; continue after the current step.",
                metadata: output,
              })),
            ),
        })
        ManagedTool.register(editor.get("compress"))
      })
      .pipe(Effect.orDie)
  }),
}
