import { Button } from "@opencode/ui/button"
import { createMemo, For } from "solid-js"
import { createStore } from "solid-js/store"
import { options, sampleRequest } from "./controls"
import { previewCopy } from "./preview-copy"

export default function ControlsPreview() {
  const initial = { model: false, variant: false, skill: false }
  const [selected, setSelected] = createStore({ ...initial })
  const request = createMemo(() => sampleRequest(selected))

  return (
    <fieldset class="min-w-0 space-y-3 rounded-md border border-v2-border-border-base p-3">
      <legend>{previewCopy["fork.controls.instructions"]}</legend>
      <div class="flex flex-wrap gap-3">
        <For each={options}>
          {(option) => (
            <label class="flex items-center gap-2">
              <input
                type="checkbox"
                checked={selected[option.type]}
                onChange={(event) => setSelected(option.type, event.currentTarget.checked)}
              />
              <code dir="ltr">{option.content}</code>
            </label>
          )}
        </For>
      </div>
      <output class="block" aria-live="polite">
        {previewCopy["fork.controls.text"]}
        <code dir="ltr" class="block whitespace-pre-wrap">
          {request().text}
        </code>
        {previewCopy["fork.controls.skill"]}
        <For each={request().skills} fallback={<span class="block">{previewCopy["fork.controls.none"]}</span>}>
          {(skill) => (
            <code dir="ltr" class="block">{`${skill.id} [${skill.mention?.start}, ${skill.mention?.end})`}</code>
          )}
        </For>
      </output>
      <Button variant="outline" onClick={() => setSelected(initial)}>
        {previewCopy["fork.preview.reset"]}
      </Button>
    </fieldset>
  )
}
