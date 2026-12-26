export * as RetryNowPlugin from "./retry-now.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Rpc } from "@opencode/schema/rpc"
import { Effect, Schema } from "effect"
import { SessionExecution } from "../session/execution.js"
import { SessionSchema } from "../session/schema.js"
import { SessionStore } from "../session/store.js"

const Definition = Rpc.define({
  id: "retry-now",
  methods: {
    release: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ sessionID: SessionSchema.ID, attempt: Schema.Int, at: Schema.Int }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ accepted: Schema.Boolean })),
    },
  },
})

export const Plugin = define({
  id: Definition.id,
  effect: Effect.fn(function* (ctx) {
    const sessions = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    yield* ctx.rpc
      .register(Definition, {
        release: ({ sessionID, attempt, at }) =>
          Effect.gen(function* () {
            const session = yield* sessions.get(sessionID)
            if (!session) return { accepted: false }
            if (session.location.directory !== ctx.location.directory) return { accepted: false }
            if (session.location.workspaceID !== ctx.location.workspaceID) return { accepted: false }
            return { accepted: yield* execution.retryNow(sessionID, { attempt, at }) }
          }),
      })
      .pipe(Effect.orDie)
  }),
})
