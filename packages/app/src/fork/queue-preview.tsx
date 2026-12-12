import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { useLanguage } from "@/runtime/i18n/language"
import type { SessionQueueView } from "@/session/composer/queue"
import { SessionQueuePanel } from "@/session/composer/queue-panel"
import { previewCopy } from "./preview-copy"

export default function QueuePreview() {
  const language = useLanguage()

  const fixture = () =>
    [previewCopy["fork.preview.plan"], previewCopy["fork.preview.test"], previewCopy["fork.preview.docs"]].map(
      (text: string, index) => ({ id: `sample-${index}`, text, quotes: 0, attachments: 0 }),
    )

  const [state, setState] = createStore<{ rows: ReturnType<typeof fixture>; editing?: string; text: string }>({
    rows: fixture(),
    text: "",
  })

  let input!: HTMLInputElement
  const cancel = () => setState({ editing: undefined, text: "" })

  const remove = (id: string) => {
    if (state.editing === id) cancel()
    setState("rows", (rows) => rows.filter((row) => row.id !== id))
  }

  const queue: SessionQueueView = {
    rows: () => state.rows,
    editing: () => state.editing,
    working: () => true,
    busy: () => false,
    steer: async (id) => remove(id),
    remove: async (id) => remove(id),
    undo: remove,
    reorder: async (ids) => {
      setState(
        "rows",
        ids.flatMap((id) => state.rows.filter((row) => row.id === id)),
      )
    },
    edit: (id) => {
      const row = state.rows.find((row) => row.id === id)

      if (!row) return false

      if (state.editing !== id) setState({ editing: id, text: row.text })
      input.focus()

      return true
    },
  }

  return (
    <div data-component="fork-queue-preview" data-focus-scope class="flex min-w-0 flex-col gap-3 text-sm">
      <p class="text-v2-text-text-muted">{previewCopy["fork.preview.instructions"]}</p>
      <div class="pb-3">
        <SessionQueuePanel queue={queue} />
      </div>
      <Show when={!state.rows.length}>
        <p role="status">{previewCopy["fork.preview.empty"]}</p>
      </Show>
      <Show when={state.editing}>
        <form
          class="flex flex-wrap justify-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const text = state.text.trim()

            if (!text) return
            setState("rows", (rows) => rows.map((row) => (row.id === state.editing ? { ...row, text } : row)))
            cancel()
          }}
        >
          <input
            ref={input}
            dir="auto"
            autocomplete="off"
            aria-label={previewCopy["fork.preview.edit"]}
            class="min-w-0 basis-full rounded-md border border-v2-border-border-base px-2 py-1 focus:border-v2-border-border-focus"
            value={state.text}
            onInput={(event) => setState("text", event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.isComposing) return
              event.stopPropagation()
              cancel()
            }}
          />
          <Button type="button" size="small" variant="ghost-faint" onClick={cancel}>
            {language.t("common.cancel")}
          </Button>
          <Button type="submit" size="small" disabled={!state.text.trim()}>
            {language.t("common.save")}
          </Button>
        </form>
      </Show>
      <Button
        data-action="fork-queue-reset"
        type="button"
        size="small"
        class="self-start"
        onClick={() => setState({ rows: fixture(), editing: undefined, text: "" })}
      >
        {previewCopy["fork.preview.reset"]}
      </Button>
    </div>
  )
}
