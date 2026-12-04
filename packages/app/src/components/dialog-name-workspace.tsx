import { Slug } from "@opencode-ai/core/util/slug"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { TextField } from "@opencode-ai/ui/text-field"
import { createSignal } from "solid-js"
import { useLanguage } from "@/context/language"
import { MAX_WORKSPACE_NAME_LENGTH, type WorkspaceName } from "@/utils/workspace-name"

export function DialogNameWorkspace(props: { current?: WorkspaceName; onConfirm: (value: WorkspaceName) => void }) {
  const language = useLanguage()
  const dialog = useDialog()
  const generated = props.current?.generated ?? Slug.create()
  const [input, setInput] = createSignal(props.current?.name ?? "")
  const normalized = () => (input().trim() ? Slug.normalize(input()) : generated)
  const error = () => {
    if (!normalized()) return language.t("workspace.new.name.invalid")
    if (normalized().length > MAX_WORKSPACE_NAME_LENGTH)
      return language.t("workspace.new.name.tooLong", { max: MAX_WORKSPACE_NAME_LENGTH })
  }

  return (
    <Dialog title={language.t("workspace.new")}>
      <form
        class="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (error()) return
          props.onConfirm({ name: normalized(), generated })
          dialog.close()
        }}
      >
        <TextField
          autofocus
          label={language.t("workspace.new.name.label")}
          placeholder={generated}
          description={
            input().trim() && !error() && normalized() !== input()
              ? language.t("workspace.new.name.preview", { name: normalized() })
              : language.t("workspace.new.name.hint")
          }
          value={input()}
          onChange={setInput}
          validationState={error() ? "invalid" : "valid"}
          error={error()}
          autoComplete="off"
          spellcheck={false}
          dir="auto"
        />
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="large" onClick={dialog.close}>
            {language.t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" size="large" disabled={!!error()}>
            {language.t("workspace.new.name.confirm")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
