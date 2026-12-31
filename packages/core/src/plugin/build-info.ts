export * as BuildInfoPlugin from "./build-info.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Rpc } from "@opencode/schema/rpc"
import { Effect, Schema } from "effect"

declare const OPENCODE_COMMIT: unknown

const revision =
  typeof OPENCODE_COMMIT === "string" && /^[0-9a-f]{40}$/.test(OPENCODE_COMMIT) ? OPENCODE_COMMIT : "unavailable"

const Definition = Rpc.define({
  id: "experimental.buildInfo",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Struct({ revision: Schema.String, pid: Schema.Number })),
    },
  },
})

export const Plugin = define({
  id: Definition.id,
  effect: Effect.fn(function* (ctx) {
    yield* ctx.rpc
      .register(Definition, {
        get: () => Effect.succeed({ revision, pid: process.pid }),
      })
      .pipe(Effect.orDie)
  }),
})
