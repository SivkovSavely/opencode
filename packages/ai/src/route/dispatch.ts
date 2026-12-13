import { Context, Effect, Option, Schema } from "effect"
import { AIError, InvalidRequestError } from "../schema/errors.js"
import { Json } from "../utils/json.js"
import { isRecord } from "../utils/record.js"

/** Core supplies the approved wire mapping only around one enrolled model call. */
export interface DispatchSelection {
  readonly api: "responses" | "chat-completions"
  readonly model: string
  readonly url: string
  readonly webSocketUrl?: string
  readonly effort: string | null
  /** Recheck authority before each validated send, including retries. Not an acknowledgement. */
  readonly beforeSend?: Effect.Effect<void, AIError>
}

export const CurrentDispatch = Context.Reference<DispatchSelection | undefined>("@opencode/AI/CurrentDispatch", {
  defaultValue: () => undefined,
})

export const refused = () => new AIError({ reason: new InvalidRequestError({ message: "Unverified model dispatch" }) })

const decode = Schema.decodeUnknownOption(Json)

export function validateSend(selection: DispatchSelection, text: string, frame: boolean) {
  const body = Option.getOrUndefined(decode(text))
  if (!isRecord(body) || body.model !== selection.model || body.type !== (frame ? "response.create" : undefined))
    return Effect.fail(refused())
  if (["reasoningEffort", "reasoningMode", "reasoning_mode", "thinking", "enable_thinking"].some((key) => key in body))
    return Effect.fail(refused())
  const effort = selection.effort ?? undefined
  if (selection.api === "responses") {
    const reasoning = body.reasoning === undefined ? {} : body.reasoning
    if (
      !isRecord(reasoning) ||
      reasoning.effort !== effort ||
      "reasoning_effort" in body ||
      Object.keys(reasoning).some((key) => key !== "effort" && key !== "summary") ||
      (frame && ("stream" in body || "background" in body))
    )
      return Effect.fail(refused())
  } else if (frame || body.reasoning_effort !== effort || "reasoning" in body) return Effect.fail(refused())
  return selection.beforeSend ?? Effect.void
}
