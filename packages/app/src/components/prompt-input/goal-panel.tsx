import { createEffect, For, Show, untrack } from "solid-js"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"
import { useLanguage } from "@/context/language"
import { goalRunning, goalState, refreshGoal, stopGoal } from "@/utils/goal"
import { sessionHref } from "@/utils/session-route"
import { showToast } from "@opencode-ai/ui/toast"

export function GoalPanel(props: { id?: string }) {
  const sdk = useSDK()
  const server = useServerSDK()
  const language = useLanguage()
  const goal = () => props.id ? goalState(sdk().scope, props.id) : undefined
  createEffect(() => {
    const id = props.id
    if (!id) return
    const source = sdk()
    untrack(() => void refreshGoal(source, id))
  })
  const failed = () => showToast({ title: language.t("common.requestFailed") })
  const stop = async () => {
    const sessionID = props.id
    if (!sessionID) return
    const source = sdk()
    stopGoal(source.scope, sessionID)
    await source.client.session.abort({ sessionID }).catch(failed)
    await refreshGoal(source, sessionID)
  }
  return (
    <Show when={goal()?.status !== "none" && goal()}>
      {(state) => (
        <section class="max-h-44 overflow-auto px-3 py-2 text-12-regular text-text-base break-words">
          <div class="flex items-center gap-2">
            <strong role="status">/goal {state().status}</strong>
            <Show when={goalRunning(state().status) && state().history.at(-1)?.verdict === "pending"}>
              <bdi>{state().history.at(-1)?.stage} · {state().history.at(-1)?.verdict}</bdi>
            </Show>
            <bdi class="flex-1 whitespace-pre-wrap" dir="auto">{state().objective}</bdi>
            <Show when={goalRunning(state().status)}>
              <button type="button" class="underline" onClick={stop}>{language.t("prompt.action.stop")}</button>
            </Show>
          </div>
          <Show when={state().reason}><p dir="auto">{state().reason}</p></Show>
          <Show when={state().history.length}>
            <details>
              <summary class="cursor-pointer">{language.t("schedule.history")}</summary>
              <For each={state().history}>{(row) => (
                <div class="flex flex-wrap gap-2 py-1">
                  <bdi dir="ltr">{[row.stage, row.model, row.variant, row.verdict, row.sessionID].join(" ")}</bdi>
                  <button type="button" class="underline" onClick={() => navigator.clipboard.writeText(row.sessionID).catch(failed)}>{language.t("ui.message.copy")} ID</button>
                  <a class="underline" href={sessionHref(ServerConnection.key(server().server), row.sessionID)}>{language.t("common.open")}</a>
                  <Show when={row.verdict === "invalid" && row.reason}>
                    <p dir="auto" class="basis-full whitespace-pre-wrap">{row.reason}</p>
                  </Show>
                  <Show when={row.finding}>
                    <blockquote dir="auto" class="basis-full whitespace-pre-wrap border-s-2 ps-2">{row.finding}</blockquote>
                  </Show>
                  <Show when={row.resolution}>
                    <p dir="auto" class="basis-full whitespace-pre-wrap">{row.resolution}</p>
                  </Show>
                </div>
              )}</For>
            </details>
          </Show>
        </section>
      )}
    </Show>
  )
}
