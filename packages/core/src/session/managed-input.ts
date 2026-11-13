export * as ManagedInput from "./managed-input.js"

import { Effect, Option, Schema } from "effect"
import { MediaRef } from "@opencode/schema/prompt"
import { ManagedProfile } from "../managed-profile.js"
import { AttachmentError } from "./error.js"

const Input = Schema.Struct({
  files: Schema.optional(Schema.Array(Schema.Struct({ uri: Schema.String }))),
  skills: Schema.optional(Schema.Array(Schema.Unknown)),
  subtasks: Schema.optional(Schema.Unknown),
  subtask: Schema.optional(Schema.Unknown),
  parts: Schema.optional(Schema.Unknown),
})

/** Check original unknown fields before native codecs can discard unsupported authority. */
export const assert = Effect.fn("ManagedInput.assert")(function* (input: unknown) {
  if (!(yield* ManagedProfile.Policy).enabled) return
  const value = Schema.decodeUnknownOption(Input)(input)
  if (
    Option.isSome(value) &&
    value.value.parts === undefined &&
    value.value.subtask === undefined &&
    value.value.subtasks === undefined &&
    !value.value.skills?.length &&
    !value.value.files?.some(
      (file) => !file.uri.startsWith("data:") && Option.isNone(Schema.decodeUnknownOption(MediaRef)(file.uri)),
    )
  )
    return
  return yield* new AttachmentError({
    uri: "managed prompt",
    message: "Managed prompts refuse filesystem, Skill attachment and structured subtask authority",
  })
})
