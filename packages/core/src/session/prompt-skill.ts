export * as PromptSkill from "./prompt-skill.js"

import type { SkillAttachment } from "@opencode/schema/prompt"
import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { FSUtil } from "@opencode/util/fs-util"
import { Cause, Effect, Exit } from "effect"
import { Agent } from "../agent.js"
import { Permission } from "../permission.js"
import { Skill } from "../skill.js"

export const prepare: (
  request: { session: Session.Info; messageID: SessionMessage.ID; agent?: Agent.ID },
  attachments: readonly PromptInput.SkillAttachment[],
) => Effect.Effect<SkillAttachment[], never, Skill.Service | Permission.Service | FSUtil.Service | Agent.Service> =
  Effect.fn("PromptSkill.prepare")(function* (request, attachments) {
    const skills = yield* Skill.Service
    const permission = yield* Permission.Service
    const fs = yield* FSUtil.Service
    const agents = yield* Agent.Service
    const agent = request.agent ?? request.session.agent ?? (yield* agents.select()).id
    // Only the first mention carries text. The inbox commits that result with the source message.
    const seen = new Map<Skill.ID, Pick<SkillAttachment, "id" | "name">>()
    return yield* Effect.forEach(attachments, ({ id, mention }) =>
      Effect.gen(function* () {
        const span = mention ? { mention } : {}
        const previous = seen.get(id)
        if (previous) return { ...previous, ...span }
        const resolved = yield* Effect.exit(skills.resolve(id))
        const skill = Exit.isSuccess(resolved) ? resolved.value : undefined
        const ref = skill ? { id: skill.id, name: skill.name } : { id, name: Skill.Name.make(id) }
        const duplicate = seen.get(ref.id)
        seen.set(id, ref)
        if (duplicate) return { ...duplicate, ...span }
        seen.set(ref.id, ref)
        const result = yield* Effect.exit(
          Effect.gen(function* () {
            if (Exit.isFailure(resolved)) return yield* Effect.failCause(resolved.cause)
            if (!skill) return `Skill ${id} not found.`
            const approval = yield* skills.approval(skill.id)
            yield* permission.assert({
              sessionID: request.session.id,
              agent,
              action: "skill",
              source: { type: "tool", messageID: request.messageID, id: `skill:${request.messageID}:${skill.id}` },
              ...approval,
            })
            // The registry can reload while the permission dialog is open.
            if ((yield* skills.get(skill.id)) !== skill) return `Skill ${id} changed before loading.`
            const content = yield* skills.instructions(skill.id)
            if (!content.trim()) return `Skill ${id} has malformed instructions.`
            const files = yield* skills.files(skill.id)
            return (yield* Skill.prepare(fs, { ...skill, content }, files)).output
          }),
        )
        if (Exit.isSuccess(result)) return { ...ref, ...span, text: result.value }
        const error = Cause.squash(result.cause)
        const reason =
          error instanceof Permission.CorrectedError
            ? `declined: ${error.feedback}`
            : error instanceof Permission.DeclinedError
              ? "declined"
              : error instanceof Permission.BlockedError
                ? "denied"
                : Cause.hasInterruptsOnly(result.cause)
                  ? "interrupted"
                  : error instanceof Skill.LoadError
                    ? "could not be loaded"
                    : undefined
        if (!reason) return yield* Effect.failCause(result.cause).pipe(Effect.orDie)
        return { ...ref, ...span, text: `Skill ${id}: ${reason}.` }
      }),
    )
  })
