import { createResource, For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { useLanguage } from "@/runtime/i18n/language"
import { preference, recorder } from "./browser"
import { diagnostics } from "./storage"

export function Diagnostics() {
  const language = useLanguage()

  const [history, { refetch }] = createResource<Awaited<ReturnType<typeof diagnostics>>, string, "clear">(
    () => recorder.ready ? "started" : "idle",
    (_, info) => diagnostics(info.refetching === "clear" ? "clear" : "read"),
  )

  const recent = () => history.state === "ready" ? history.latest?.recent ?? [] : []

  return (
    <section class="flex flex-col gap-2">
      <label class="flex items-center justify-center gap-2">
        <input type="checkbox" checked={recorder.enabled} onChange={(e) => preference(e.currentTarget.checked)} />
        {language.t("diagnostics.record")}
      </label>
      <p>{language.t("diagnostics.local")}</p>
      <Show when={recorder.unsaved}><p role="alert">{language.t("diagnostics.unsaved")}</p></Show>
      <Show when={recorder.degraded || history.error}><p role="alert">{language.t("diagnostics.failed")}</p></Show>
      <div class="flex flex-wrap justify-center gap-2">
        <Button disabled={history.loading} onClick={() => refetch()}>{language.t("diagnostics.refresh")}</Button>
        <Button disabled={history.loading} onClick={() => {
          if (window.confirm(language.t("diagnostics.confirm"))) void refetch("clear")
        }}>{language.t("diagnostics.clear")}</Button>
      </div>
      <Show when={history.state === "ready"}>
        <ol data-scrollable class="max-h-48 overflow-y-auto text-start">
          <For each={recent()} fallback={<li>{language.t("diagnostics.empty")}</li>}>{(item) => (
            <li>
              {language.t("diagnostics.row", { time: new Date(item.at).toLocaleString(), run: item.run,
                event: language.t(`diagnostics.${item.kind}`), visibility: language.t(`diagnostics.${item.visibility}`), dropped: item.dropped })}
              <Show when={item.duration}>{(duration) => <p>{language.t("diagnostics.duration", { duration: duration() })}</p>}</Show>
              <Show when={item.metrics}>{(metrics) => <p>{language.t("diagnostics.metrics", metrics())}</p>}</Show>
            </li>
          )}</For>
        </ol>
      </Show>
    </section>
  )
}
