export * as SkillTool from "./skill.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Skill } from "../../skill.js"
import { Permission } from "../../permission.js"
import { ManagedSkill } from "../../skill/managed.js"
import { ManagedTool } from "../managed.js"

export const name = "skill"

const guidance =
  "For the optional reason, explain why this skill applies in one short, task-specific sentence. Avoid generic praise."

export const Input = Schema.Struct({
  id: Skill.ID.annotate({ description: "The ID of an available skill or a skill explicitly referenced by the user" }),
  reason: Schema.optionalKey(Schema.String).annotate({ description: guidance }),
})

export const Output = Schema.Struct({
  directory: Schema.String,
  content: Schema.String,
})
export const description = [
  "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description.",
  "",
  "The skill ID must match an available skill or a skill explicitly referenced by the user.",
  guidance,
].join("\n")

export const toModelOutput = Skill.toModelOutput

const unableToLoad = (name: string, error?: unknown) =>
  new ToolFailure({ message: `Unable to load skill ${name}`, error })

export const Plugin = {
  id: "opencode.tool.skill",
  effect: Effect.fn("SkillTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const skills = yield* Skill.Service
    const permission = yield* Permission.Service
    const managed = yield* ManagedSkill.context
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              if (managed.enabled) {
                if (!(yield* managed.list()).some((skill) => skill.name === input.id))
                  return yield* unableToLoad(input.id)
                yield* permission.assert({
                  action: name,
                  resources: [input.id],
                  save: [input.id],
                  ...Permission.invocation(context),
                })
                const skill = yield* managed.read(input.id)
                if (!skill) return yield* unableToLoad(input.id)
                const directory = `managed:${skill.name}`
                const content = [`<skill_content name="${skill.name}">`, skill.content, "</skill_content>"].join("\n")
                return {
                  output: { directory, content },
                  content,
                  metadata: { name: skill.name, directory },
                }
              }
              const skill = yield* skills
                .resolve(input.id)
                .pipe(Effect.mapError((error) => unableToLoad(input.id, error)))
              if (!skill) return yield* unableToLoad(input.id)
              return yield* Effect.gen(function* () {
                yield* permission.assert({
                  action: name,
                  ...(yield* skills.approval(skill.id)),
                  ...Permission.invocation(context),
                })
                const { directory, output: content } = yield* Skill.prepare(
                  fs,
                  { ...skill, content: yield* skills.instructions(skill.id) },
                  yield* skills.files(skill.id),
                )
                return {
                  output: { directory, content },
                  content,
                  metadata: { name: skill.name, directory },
                }
              }).pipe(Effect.mapError((error) => unableToLoad(input.id, error)))
            }).pipe(Effect.mapError((error) => unableToLoad(input.id, error))),
        })
        ManagedTool.register(editor.get(name))
      })
      .pipe(Effect.orDie)
  }),
}
