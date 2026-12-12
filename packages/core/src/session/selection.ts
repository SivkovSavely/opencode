export * as SessionSelection from "./selection.js"

import type { PromptInput } from "@opencode/schema/prompt-input"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Model } from "../model.js"
import { SelectionError } from "./error.js"
import type { SessionMessage } from "./message.js"
import { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"

export const same = (
  a?: Pick<SessionSchema.Info, "agent" | "model">,
  b?: Pick<SessionSchema.Info, "agent" | "model">,
) =>
  a?.agent === b?.agent &&
  a?.model?.providerID === b?.model?.providerID &&
  a?.model?.id === b?.model?.id &&
  a?.model?.variant === b?.model?.variant

export const capture: (
  session: SessionSchema.Info,
  input?: PromptInput.Selection,
  live?: SessionMessage.Selection,
) => Effect.Effect<
  SessionMessage.Selection | undefined,
  SelectionError,
  Agent.Service | Model.Service | SessionRunnerModel.Service
> = Effect.fn("SessionSelection.capture")(function* (session, input, live) {
  const agents = yield* Agent.Service
  const models = yield* Model.Service
  const runner = yield* SessionRunnerModel.Service
  const agent = yield* agents.select(live?.agent ?? session.agent)
  const base = live?.model ?? session.model
  const model = input?.model ?? base
  const selected = yield* runner.select({ ...session, agent: agent.id, model }, models.available).pipe(
    Effect.catchTag("SessionRunnerModel.ModelNotSelectedError", (error) =>
      !model && input?.variant === undefined
        ? Effect.undefined
        : Effect.fail(new SelectionError({ message: error.message })),
    ),
    Effect.mapError((error) => new SelectionError({ message: error.message })),
  )
  if (!selected) return
  const explicit = input?.variant === undefined ? input?.model?.variant : input.variant
  const inherited =
    base?.providerID === selected.info.providerID && base.id === selected.info.id ? base.variant : undefined
  const configured = agent.info?.model
  const preferred =
    !live && configured?.providerID === selected.info.providerID && configured.id === selected.info.id
      ? configured.variant
      : undefined
  const saved = model ? (selected.variant ?? inherited) : undefined
  const variant = explicit === undefined ? (saved ?? preferred ?? selected.variant) : explicit
  const cleared = session.parentID !== undefined && saved === "" && variant === ""
  const valid = cleared || variant === "default" || selected.info.variants.some((item) => item.id === variant)
  if (variant != null && !valid && (explicit !== undefined || (saved === undefined && preferred !== undefined)))
    return yield* new SelectionError({ message: `Unknown model variant: ${variant}` })
  return {
    agent: agent.id,
    model: Model.Ref.make({
      providerID: selected.info.providerID,
      id: selected.info.id,
      ...(variant != null && (valid || selected.info.variants.length === 0) ? { variant } : {}),
    }),
  }
})
