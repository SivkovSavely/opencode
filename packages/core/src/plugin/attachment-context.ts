export * as AttachmentContextPlugin from "./attachment-context.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Rpc } from "@opencode/schema/rpc"
import { Effect, Schema } from "effect"
import { KV } from "../kv.js"
import { attachmentIdentity } from "../session/attachment-context.js"
import { attachmentExclusions, setAttachmentExclusion } from "../session/attachment-exclusions.js"
import { SessionMessage } from "../session/message.js"
import { SessionSchema } from "../session/schema.js"
import { SessionStore } from "../session/store.js"

const Target = Schema.Struct({ sessionID: SessionSchema.ID, messageID: SessionMessage.ID })
const Attachment = Schema.Struct({ ordinal: Schema.Int, identity: Schema.String, excluded: Schema.Boolean })
const errors = { unavailable: Schema.toStandardSchemaV1(Schema.Null) }
const Definition = Rpc.define({
  id: "experimental.attachmentContext",
  methods: {
    list: {
      input: Schema.toStandardSchemaV1(Target),
      output: Schema.toStandardSchemaV1(Schema.Struct({ attachments: Schema.Array(Attachment) })),
      errors,
    },
    set: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...Target.fields, ...Attachment.fields })),
      output: Schema.toStandardSchemaV1(Attachment),
      errors: { ...errors, stale: Schema.toStandardSchemaV1(Schema.Null) },
    },
  },
  events: {},
})

export const Plugin = define({
  id: Definition.id,
  effect: Effect.fn(function* (ctx) {
    const sessions = yield* SessionStore.Service
    const kv = yield* KV.Service
    const filesFor = Effect.fnUntraced(function* ({ sessionID, messageID }: typeof Target.Type) {
      const session = yield* sessions.get(sessionID)
      if (!session || session.location.directory !== ctx.location.directory) return
      if (session.location.workspaceID !== ctx.location.workspaceID) return
      const row = yield* sessions.message(messageID)
      if (row?.sessionID !== sessionID || row.message.type !== "user") return
      return row.message.files ?? []
    })

    yield* ctx.rpc
      .register(Definition, {
        list: (input, call) =>
          Effect.gen(function* () {
            const files = yield* filesFor(input)
            if (!files) return yield* Effect.fail(call.error("unavailable", "Message unavailable", null))
            const excluded = yield* attachmentExclusions(input.sessionID, input.messageID).pipe(
              Effect.provideService(KV.Service, kv),
            )
            const attachments = files.map((file, ordinal) => {
              const identity = attachmentIdentity(input.messageID, ordinal, file)
              return { ordinal, identity, excluded: excluded.get(ordinal) === identity }
            })
            return { attachments }
          }),
        set: (input, call) =>
          Effect.gen(function* () {
            const files = yield* filesFor(input)
            if (!files) return yield* Effect.fail(call.error("unavailable", "Message unavailable", null))
            const { sessionID, messageID, ordinal, identity, excluded } = input
            const file = files[ordinal]
            if (!file || attachmentIdentity(messageID, ordinal, file) !== identity) {
              return yield* Effect.fail(call.error("stale", "Attachment unavailable or changed", null))
            }
            yield* setAttachmentExclusion(sessionID, messageID, ordinal, identity, excluded).pipe(
              Effect.provideService(KV.Service, kv),
            )
            return { ordinal, identity, excluded }
          }),
      })
      .pipe(Effect.orDie)
  }),
})
