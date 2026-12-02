import { type Component, type JSX, For, Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { Dialog } from "@opencode-ai/ui/dialog"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import { diagnostics } from "@/diagnostics/collector"
import { clearDiagnostics, downloadDiagnostics, readDiagnosticsHistory } from "@/diagnostics/history"
import type { DiagnosticsHistory } from "@/diagnostics/storage"

type Operation = "refresh" | "export" | "clear"

export function SettingsDiagnostics(props: {
  v2?: boolean
  row: Component<{ title: string; description: JSX.Element; children: JSX.Element }>
  toggle: Component<{ checked: boolean; onChange: (value: boolean) => void; hideLabel: boolean; children: JSX.Element }>
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const Action = props.v2 ? ButtonV2 : Button
  const [state, setState] = createStore({
    operation: undefined as Operation | undefined,
    history: "loading" as "loading" | "available" | "empty" | "unavailable",
    details: undefined as DiagnosticsHistory | undefined,
    error: undefined as "export" | "clear" | undefined,
  })
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const run = async (operation: Operation) => {
    if (disposed || state.operation) return
    setState({ operation, error: undefined })
    try {
      if (operation === "export") return await downloadDiagnostics()
      if (operation === "clear") {
        await clearDiagnostics()
        if (!disposed) setState({ history: "empty", details: undefined })
        return
      }
      const details = await readDiagnosticsHistory()
      if (!disposed) setState({ history: details.runs.length ? "available" : "empty", details })
    } catch {
      if (disposed) return
      if (operation === "refresh") setState("history", "unavailable")
      if (operation !== "refresh") setState("error", operation)
    } finally {
      if (!disposed) setState("operation", undefined)
    }
  }

  onMount(() => void run("refresh"))

  const confirmClear = () => {
    if (state.operation) return
    void dialog.push(() => (
      <Dialog
        title={language.t("settings.diagnostics.clear.title")}
        description={language.t("settings.diagnostics.clear.description")}
      >
        <div class="flex flex-wrap justify-end gap-2">
          <Button autofocus onClick={dialog.close}>
            {language.t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              dialog.close()
              void run("clear")
            }}
          >
            {language.t("settings.diagnostics.clear.action")}
          </Button>
        </div>
      </Dialog>
    ))
  }

  return (
    <>
      <props.row
        title={language.t("settings.diagnostics.collection.title")}
        description={language.t("settings.diagnostics.collection.description")}
      >
        <props.toggle checked={diagnostics.enabled()} onChange={diagnostics.setEnabled} hideLabel>
          {language.t("settings.diagnostics.collection.title")}
        </props.toggle>
      </props.row>
      <props.row
        title={language.t("settings.diagnostics.status.title")}
        description={
          <span role="status">
            {language.t(`settings.diagnostics.status.${diagnostics.status()}`)}
            <Show when={!diagnostics.preferenceSaved()}>
              <span class="block">{language.t("settings.diagnostics.collection.notSaved")}</span>
            </Show>
          </span>
        }
        children={null}
      />
      <props.row
        title={language.t("settings.diagnostics.history.title")}
        description={
          <span role="status">
            {language.t(`settings.diagnostics.history.${state.operation === "refresh" ? "loading" : state.history}`)}
            <Show when={state.details}>
              {(details) => (
                <span class="block">
                  {language.t("settings.diagnostics.history.usage", { size: (details().bytes / 1024).toFixed(1) })}
                </span>
              )}
            </Show>
            <Show when={state.error}>
              {(error) => <span class="block">{language.t(`settings.diagnostics.error.${error()}`)}</span>}
            </Show>
          </span>
        }
      >
        <div class="flex flex-wrap justify-end gap-2">
          <Action size="small" disabled={!!state.operation} onClick={() => void run("refresh")}>
            {language.t("settings.diagnostics.refresh")}
          </Action>
          <Action size="small" disabled={!!state.operation} onClick={() => void run("export")}>
            {language.t("settings.diagnostics.export")}
          </Action>
          <Action size="small" disabled={!!state.operation} onClick={confirmClear}>
            {language.t("settings.diagnostics.clear.action")}
          </Action>
        </div>
      </props.row>
      <Show when={state.details?.runs.length}>
        <props.row
          title={language.t("settings.diagnostics.runs")}
          description={
            <ul class="space-y-1">
              <For each={state.details?.runs.slice(0, 5)}>
                {(run) => (
                  <li>
                    <span class="block">
                      {language.t("settings.diagnostics.run", {
                        run: run.runId.slice(0, 8),
                        time: new Date(run.startedAt ?? run.lastRecordAt).toLocaleString(language.intl()),
                      })}
                    </span>
                    <Show when={run.lastHeartbeatAt}>
                      {(at) => (
                        <span class="block">
                          {language.t("settings.diagnostics.heartbeat", {
                            time: new Date(at()).toLocaleString(language.intl()),
                          })}
                        </span>
                      )}
                    </Show>
                    <Show when={run.suspectedCount > 0}>
                      <span class="block">{language.t("settings.diagnostics.suspected")}</span>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          }
          children={null}
        />
      </Show>
    </>
  )
}
