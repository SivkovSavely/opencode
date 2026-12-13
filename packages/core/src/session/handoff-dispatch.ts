export * as HandoffDispatch from "./handoff-dispatch.js"

import { AIError, InvalidRequestError } from "@opencode/ai/effect"
import type { DispatchSelection } from "@opencode/ai/internal"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { Model } from "../model.js"
import { ModelResolver } from "../model-resolver.js"
import { StepFailedError } from "./error.js"
import { SessionHandoff } from "./handoff.js"
import type { SessionRunner } from "./runner/index.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"

export const failure = (error: SessionHandoff.Error) =>
  new StepFailedError({ error: { type: `handoff.${error.code}`, message: error.message } })

const refused = () => new AIError({ reason: new InvalidRequestError({ message: "Unverified model dispatch" }) })

export const validator = Effect.gen(function* () {
  const models = yield* Model.Service
  const resolver = yield* ModelResolver.Service
  return Effect.fnUntraced(function* (target: SessionHandoff.Selection) {
    const info = (yield* models.available()).find(
      (model) => model.providerID === target.providerID && model.id === target.modelID,
    )
    if (!info) return false
    return yield* resolver.resolveModel(info, Model.VariantID.make(target.variant)).pipe(
      Effect.map((resolved) => wire(target, resolved) !== undefined),
      Effect.orElseSucceed(() => false),
    )
  })
})

// Freeze the catalog-to-wire mapping before request hooks, never from their output.
function wire(target: SessionHandoff.Selection, resolved: SessionRunnerModel.Resolved): DispatchSelection | undefined {
  const { model, ref } = resolved
  const api = model.api.name
  const base = model.api.baseURL?.replace(/\/+$/, "")
  const url = `${base}/${api === "responses" ? "responses" : "chat/completions"}`
  const native = model.options?.native
  const effort = native && "reasoningEffort" in native ? native.reasoningEffort : undefined
  return (api === "responses" || api === "chat-completions") &&
    base &&
    (resolved.transport !== "websocket" || api === "responses") &&
    ref.providerID === target.providerID &&
    ref.id === target.modelID &&
    (ref.variant ?? "default") === target.variant &&
    (typeof effort === "string" || (effort === undefined && target.variant === "default"))
    ? {
        api,
        url,
        model: model.id,
        effort: effort ?? null,
        webSocketUrl:
          api === "responses" && resolved.transport === "websocket" ? url.replace(/^http/, "ws") : undefined,
      }
    : undefined
}

export function make(
  database: Database.Interface,
  sessionID: SessionSchema.ID,
  control: SessionRunner.Control,
  assistantMessageID: string,
  resolved: SessionRunnerModel.Resolved,
  prepared: boolean,
) {
  const selection = wire(control.selection, resolved)
  const mark = (dispatch: SessionHandoff.Dispatch["dispatch"]) =>
    SessionHandoff.markDispatch(sessionID, { ...control, assistantMessageID, dispatch }).pipe(
      Effect.provideService(Database.Service, database),
      Effect.mapError(refused),
    )
  let sent = false
  const beforeSend = mark("started_or_unknown").pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        sent = true
      }),
    ),
  )
  return {
    prepared: () => prepared,
    prepare: selection
      ? (prepared ? Effect.succeed(undefined) : mark("prepared")).pipe(
          Effect.map(() => {
            prepared = true
            return { ...selection, beforeSend }
          }),
        )
      : Effect.fail(refused()),
    complete: Effect.suspend(() => (sent ? mark("completed") : Effect.void)),
  }
}
