import { For, Show, createEffect, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useClient } from "../context/client"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { createQueueDialog } from "../queue/dialog"
import { queuePreview } from "../queue/controller"

export function DialogQueue(props: { sessionID: string; manage?: boolean }) {
  const queue = useClient().queue
  const dialog = useDialog()
  const keymap = Keymap.use()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const model = createQueueDialog(queue, props.sessionID)
  const snapshot = () => queue.data.snapshots[props.sessionID]
  let scroll: ScrollBoxRenderable | undefined
  dialog.setSize("xlarge")
  dialog.setCentered(true)
  void queue.refresh(props.sessionID).catch(() => undefined)
  if (props.manage)
    onCleanup(
      keymap.intercept(
        "key",
        ({ event, consume }) => {
          if (model.key(event)) consume()
        },
        { priority: 200 },
      ),
    )
  createEffect(() => {
    model.rows()
    const current = model.current()
    if (current) scroll?.scrollChildIntoView(`queue-entry-${current.id}`)
  })
  return (
    <box
      onMouseUp={(event) => {
        if (!props.manage || !model.confirmation()) return
        model.cancelConfirmation()
        event.stopPropagation()
      }}
    >
      <DialogLayout header={<DialogHeader title={props.manage ? "Queue manager" : "Queue information"} />}>
        <text fg={theme.text.base}>
          {snapshot()?.paused ? "Paused" : "Running"}
          {snapshot()?.blocked ? " / Blocked" : ""} | {queue.pending(props.sessionID, "queue").length} queued
        </text>
        <text fg={theme.text.muted}>Pause affects queued delivery only; steering stays active.</text>
        <Show when={model.busy()}>
          <text fg={theme.text.feedback.info.base}>
            {queue.data.busy[props.sessionID] ? "Updating queue..." : "Refreshing queue..."}
          </text>
        </Show>
        <scrollbox
          ref={(value) => {
            scroll = value
          }}
          height={Math.max(2, Math.min(18, dimensions().height - 13))}
        >
          <For each={["steer", "queue"] as const}>
            {(delivery) => (
              <box>
                <text fg={theme.text.base}>{delivery === "steer" ? "Steering" : "Queued"}</text>
                <For each={model.rows().filter((row) => row.delivery === delivery)}>
                  {(row) => (
                    <box
                      id={`queue-entry-${row.id}`}
                      onMouseUp={() => {
                        if (props.manage) model.select(row.id)
                      }}
                    >
                      <text fg={theme.text.base}>
                        <span style={{ fg: theme.text.formfield.selected }}>
                          {props.manage && model.current()?.id === row.id ? "> " : "  "}
                        </span>
                        {queuePreview(row.payload)}
                      </text>
                      <text fg={theme.text.muted}>
                        {row.payload.kind} | {row.state}
                        {row.effect === "uncertain" || row.effect === "unconfirmed" ? ` / effect ${row.effect}` : ""}
                        {row.state !== "pending" ? " (read-only)" : ""} | {row.payload.agent} |{" "}
                        {row.payload.model.providerID}/{row.payload.model.id} /{" "}
                        {row.payload.model.variant === "default"
                          ? "Default"
                          : row.payload.model.variant === ""
                            ? "Invalid empty variant"
                            : (row.payload.model.variant ?? "Agent default (uncaptured)")}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            )}
          </For>
        </scrollbox>
        <Show when={queue.data.errors[props.sessionID]}>
          {(error) => <text fg={theme.text.feedback.error.base}>{error()}</text>}
        </Show>
        <Show
          when={model.confirmation()}
          fallback={
            <text fg={theme.text.muted}>
              {props.manage
                ? "Up/Down select | Shift-Up/Down move | S convert | P pause/resume\nDelete remove | C clear queued | Esc close"
                : "Read-only. Use /queues to manage. Esc close."}
            </text>
          }
        >
          {(confirm) => (
            <text fg={theme.text.feedback.warning.base}>
              Delete: {confirm().preview}\nY confirms; every other key cancels.
            </text>
          )}
        </Show>
      </DialogLayout>
    </box>
  )
}

export function DialogQueueClear(props: { preview: string; confirm: () => void; cancel: () => void }) {
  const keymap = Keymap.use()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  onCleanup(
    keymap.intercept(
      "key",
      ({ event, consume }) => {
        consume()
        dialog.clear()
        if (
          event.name.toLowerCase() === "y" &&
          !event.ctrl &&
          !event.meta &&
          !event.super &&
          !event.option &&
          !event.hyper
        )
          props.confirm()
        else props.cancel()
      },
      { priority: 200 },
    ),
  )
  return (
    <DialogLayout header={<DialogHeader title="Clear reviewed queue entries?" onClose={props.cancel} />}>
      <box onMouseUp={props.cancel}>
        <text fg={theme.text.base}>{props.preview}</text>
        <text fg={theme.text.muted}>Y confirms; any other key cancels. New arrivals and steering are retained.</text>
      </box>
    </DialogLayout>
  )
}
