import { OpenCode } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { RuntimeLifecycleDialog } from "./runtime-lifecycle-dialog"

export default { title: "App/Runtime Lifecycle", id: "app-runtime-lifecycle" }

export const Confirmation = {
  args: { action: "restart" },
  render: (args: { action: string }) => {
    const dialog = useDialog()
    const url = "http://f010-a.invalid"
    const runtime = OpenCode.make({ baseUrl: url }).experimental.runtime

    return (
      <Button
        onClick={() => {
          const action = args.action === "shutdown" ? "shutdown" : "restart"
          void dialog.show(() => (
            <RuntimeLifecycleDialog runtime={runtime} action={action} target="Server A" url={url} />
          ))
        }}
      >
        Open confirmation
      </Button>
    )
  },
}
