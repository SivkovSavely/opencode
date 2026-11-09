import { createRuntimeLifecycle } from "@opencode/client/solid"
import type { OpenCodeClient } from "@opencode/client"
import type { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { onMount } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"

export function DialogRuntimeLifecycle(props: {
  api: OpenCodeClient
  target: string
  action: RuntimeLifecycle.Action
}) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const controller = createRuntimeLifecycle(props.api.experimental.runtime, props.action)
  onMount(() => {
    void controller.load()
  })
  const confirm = () => {
    void controller.confirm()
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Confirm server action", group: "Dialog", run: confirm },
      { bind: "escape", title: "Cancel", group: "Dialog", run: () => dialog.clear() },
    ],
  }))
  const message = () => {
    if (controller.state.phase === "accepted")
      return `Effective action: ${controller.state.status?.action}. Waiting for safe checkpoints, not completed. The first accepted action is unchanged.`
    if (controller.state.phase === "pending") return "Sending request; waiting for acknowledgment. Do not submit again."
    if (controller.state.phase === "uncertain")
      return "Acknowledgment missing or invalid. The server may already be draining; check status before trying again."
    if (controller.state.phase === "rejected")
      return "Server rejected the request. This request did not accept a lifecycle action."
    if (controller.state.phase === "failed") return "Could not read status. No lifecycle request was sent."
    if (controller.state.phase === "unavailable") return "This server does not support the requested lifecycle action."
    if (controller.state.phase === "loading") return "Checking runtime capability..."
    return "Press Enter to confirm, Escape to cancel without changing the server."
  }
  return (
    <DialogLayout
      header={
        <DialogHeader title={props.action === "restart" ? "Restart server when safe" : "Shut down server when safe"} />
      }
      footer={{
        actions: {
          primary: [
            {
              title: controller.state.phase === "ready" || controller.state.phase === "loading" ? "cancel" : "close",
              key: "esc",
              onTrigger: () => dialog.clear(),
            },
            { title: "confirm", key: "enter", onTrigger: confirm },
          ],
        },
      }}
    >
      <box flexDirection="column" gap={1}>
        <text fg={theme.text.base} wrapMode="word">
          {props.target}
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          Current work finishes at a safe checkpoint; remaining intent parks. Held tools, questions or streams can delay
          this indefinitely. This is not app exit.
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          {props.action === "restart"
            ? "A configured supervisor must launch the replacement. Reconnection is separate."
            : "The listener closes after safe drain. No replacement is requested."}
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          {message()}
        </text>
      </box>
    </DialogLayout>
  )
}
