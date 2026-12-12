export * as SessionQueueSelection from "./queue-selection.js"

import type { Model } from "@opencode/schema/model"
import type { PromptInput } from "@opencode/schema/prompt-input"
import type { SessionQueue } from "@opencode/schema/session-queue"

export function authored(payload: SessionQueue.Payload, selection?: PromptInput.Selection): PromptInput.Selection {
  const legacy = payload.kind === "command" ? payload.selection : undefined
  const model = selection?.model ?? legacy?.model
  const variant =
    selection?.variant !== undefined
      ? selection.variant
      : (selection?.model?.variant ?? legacy?.variant ?? legacy?.model?.variant)
  return { model, variant }
}

export function resolve(
  saved: Model.Ref,
  choice: PromptInput.Selection,
  command?: Model.Ref,
  agent?: Model.Ref,
): Model.Ref {
  const model = choice.model ?? command ?? saved
  const base = { providerID: model.providerID, id: model.id }
  if (choice.variant === null) return base
  const matching = (ref?: Model.Ref) =>
    ref?.providerID === model.providerID && ref.id === model.id ? ref.variant : undefined
  const variant = choice.variant ?? choice.model?.variant ?? matching(command) ?? matching(agent) ?? matching(saved)
  return variant === undefined ? base : { ...base, variant }
}
