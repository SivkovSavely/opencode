import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { TextInput } from "@opencode/ui/text-input"
import { uuid } from "@opencode/util/uuid"
import { createSignal } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { confirmWorkspaceName, workspaceSlug, type WorkspaceName } from "./name"

export function WorkspaceNameDialog(props: { current?: WorkspaceName; confirm: (value: WorkspaceName) => void }) {
  const language = useLanguage()
  const dialog = useDialog()
  const generated = props.current?.generated ?? `worktree-${uuid().slice(0, 8)}`
  const [input, setInput] = createSignal(props.current?.name ?? "")
  const slug = () => workspaceSlug(input(), generated)

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{language.t("workspace.new")}</DialogTitle>
      </DialogHeader>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const value = confirmWorkspaceName(input(), generated, props.current)

          if (!value || dialog.closing) return
          props.confirm(value)
          dialog.close()
        }}
      >
        <DialogBody class="flex flex-col gap-2">
          <TextInput
            autofocus
            aria-label={language.t("workspace.new.name")}
            placeholder={generated}
            value={input()}
            onInput={(event) => setInput(event.currentTarget.value)}
            invalid={!slug()}
            autocomplete="off"
            spellcheck={false}
            dir="auto"
          />
          <div aria-live="polite" class="break-all text-v2-text-text-muted">
            {slug() ? language.t("workspace.new.preview", { name: slug()! }) : language.t("workspace.new.invalid")}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => dialog.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button type="submit" variant="contrast" disabled={!slug()}>
            {language.t("workspace.new.confirm")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}
