import { Button } from "@opencode/ui/button"
import { For } from "solid-js"
import { createStore } from "solid-js/store"
import { ComposerResizeHandle, createResizeGroup } from "@/composer/resize"
import { previewCopy } from "./preview-copy"

export default function ResizePreview() {
  const group = createResizeGroup()
  const [heights, setHeights] = createStore({ draft: 96, session: 96 })

  return (
    <div data-component="fork-resize-preview" data-focus-scope class="flex flex-col gap-3 text-sm">
      <p class="text-v2-text-text-muted">{previewCopy["fork.resize.instructions"]}</p>
      <div class="grid gap-3 sm:grid-cols-2">
        <For each={["draft", "session"] as const}>
          {(category) => {
            const height = () => group.preview(category) ?? heights[category]

            return (
              <div class="min-w-0">
                <div class="flex justify-between font-medium">
                  {previewCopy[`fork.resize.${category}`]}
                  <span class="tabular-nums text-v2-text-text-muted">{height()} px</span>
                </div>
                <div class="mt-3 flex h-[180px]" classList={{ "items-center": category === "draft", "items-end": category === "session" }}>
                  <div
                    class="relative w-full rounded-md border border-v2-border-border-base bg-v2-background-bg-base p-3"
                    style={{ height: `${height()}px` }}
                  >
                    <ComposerResizeHandle
                      label={previewCopy[`fork.resize.${category}Handle`]}
                      category={category}
                      group={group}
                      current={height()}
                      max={180}
                      onCommit={(value) => setHeights(category, value ?? 96)}
                    />
                    <p class="h-full overflow-auto">
                      {category === "draft" ? previewCopy["fork.preview.plan"] : previewCopy["fork.preview.test"]}
                    </p>
                  </div>
                </div>
              </div>
            )
          }}
        </For>
      </div>
      <Button variant="outline" class="self-start" onClick={() => setHeights({ draft: 96, session: 96 })}>
        {previewCopy["fork.preview.reset"]}
      </Button>
    </div>
  )
}
