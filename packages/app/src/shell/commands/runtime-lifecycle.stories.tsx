import { OpenCode } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { createSignal } from "solid-js"
import { RuntimeLifecycleDialog } from "./runtime-lifecycle"

export default { title: "App/Runtime Lifecycle", id: "app-runtime-lifecycle" }

export const Confirmation = {
  args: { action: "restart" },
  render: (args: { action: string }) => {
    const dialog = useDialog()
    const [selected, setSelected] = createSignal("a")
    return (
      <div class="flex flex-col gap-3">
        <p>Selected server: {selected()}</p>
        <Button onClick={() => setSelected("b")}>Select server B</Button>
        <Button
          onClick={() => {
            const target = selected()
            const api = OpenCode.make({ baseUrl: `http://f010-${target}.invalid` })
            void dialog.show(() => (
              <RuntimeLifecycleDialog
                api={api}
                target={`Server ${target.toUpperCase()} (http://f010-${target}.invalid)`}
                action={args.action === "shutdown" ? "shutdown" : "restart"}
              />
            ))
          }}
        >
          Open confirmation
        </Button>
      </div>
    )
  },
}
