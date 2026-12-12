import { createRuntimeLifecycle } from "@opencode/client/solid"
import type { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { onMount } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerApi } from "@/runtime/server/api"

export function RuntimeLifecycleDialog(props: {
  runtime: ServerApi["experimental"]["runtime"]
  action: RuntimeLifecycle.Action
  target: string
  url: string
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const controller = createRuntimeLifecycle(props.runtime, props.action)
  const ready = () => controller.state.phase === "ready"

  const status = () => {
    const phase = controller.state.phase
    const action = controller.state.status?.action

    return phase === "accepted"
      ? language.t(action ? `runtime.accepted.${action}` : "runtime.state.uncertain")
      : language.t(`runtime.state.${phase}`)
  }

  onMount(() => void controller.load())

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitleGroup
          title={language.t(`runtime.${props.action}`)}
          description={
            <div class="flex flex-col gap-2">
              <p>
                <bdi>{props.target}</bdi> (<bdi dir="ltr">{props.url}</bdi>)
              </p>
              <p>{language.t(`runtime.explain.${props.action}`)}</p>
            </div>
          }
        />
      </DialogHeader>
      <p class="shrink-0 px-4 leading-(--line-height-base)" role="status">
        {status()}
      </p>
      <DialogFooter>
        <Button type="button" variant="ghost" autofocus onClick={() => dialog.close()}>
          {language.t(ready() || controller.state.phase === "loading" ? "common.cancel" : "common.close")}
        </Button>
        <Button type="button" variant="danger" disabled={!ready()} onClick={() => void controller.confirm()}>
          {language.t(`runtime.${props.action}`)}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
