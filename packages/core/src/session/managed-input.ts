export * as ManagedInput from "./managed-input.js"

import { Effect, Option, Schema } from "effect"
import { MediaRef } from "@opencode/schema/prompt"
import { ManagedProfile } from "../managed-profile.js"
import { AttachmentError } from "./error.js"

const Input = Schema.Struct({
  selection: Schema.optional(Schema.Unknown),
  controls: Schema.optional(Schema.Unknown),
  variant: Schema.optional(Schema.Unknown),
  model: Schema.optional(Schema.Unknown),
  kind: Schema.optional(Schema.String),
  agents: Schema.optional(Schema.Array(Schema.Unknown)),
  files: Schema.optional(Schema.Array(Schema.Struct({ uri: Schema.String }))),
  skills: Schema.optional(Schema.Array(Schema.Unknown)),
  subtasks: Schema.optional(Schema.Unknown),
  subtask: Schema.optional(Schema.Unknown),
  parts: Schema.optional(Schema.Unknown),
})

/** Check original unknown fields before native codecs can discard unsupported authority. */
export const assert = Effect.fn("ManagedInput.assert")(function* (input: unknown) {
  const policy = yield* ManagedProfile.Policy
  if (!policy.enabled) return
  const value = Schema.decodeUnknownOption(Input)(input)
  if (
    Option.isSome(value) &&
    value.value.selection === undefined &&
    value.value.controls === undefined &&
    value.value.variant === undefined &&
    (value.value.model === undefined || value.value.kind !== undefined) &&
    !value.value.agents?.length &&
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
    message: "Managed prompts refuse filesystem, Skill, agent, subtask and selection controls",
  })
})
