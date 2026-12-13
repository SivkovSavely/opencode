import { TuiEvent } from "@opencode/schema/tui-event"
import { Cause, Effect, Option } from "effect"
import { Bus } from "../bus.js"

const label = (value: string) =>
  typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) && !/^(sk-|ghp_|github_pat_)/i.test(value)
    ? value
    : "[redacted]"

// Never inspect the thrown value: import rejections and schema errors can contain arbitrary plugin data.
export const skipped = Effect.fn("Plugin.skipped")(function* (
  stage: "discovery" | "import" | "registration",
  source: string,
  name?: string,
) {
  const fields = { stage, source: label(source), id: name === undefined ? undefined : label(name) }
  yield* Effect.logWarning("Optional plugin contribution skipped", fields)
  const bus = yield* Effect.serviceOption(Bus.Service)
  if (Option.isNone(bus)) return
  yield* bus.value
    .publish(TuiEvent.ToastShow, {
      title: "Optional plugin contribution skipped",
      message: `${stage}: ${fields.source}${fields.id ? ` (${fields.id})` : ""}`,
      variant: "warning",
      duration: 10_000,
    })
    .pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.logWarning("Plugin warning delivery failed"),
      ),
    )
})
