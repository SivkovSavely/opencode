import { Button } from "@opencode/ui/button"
import { createMemo, createSignal, For } from "solid-js"
import { moveEntry, type TabEntry } from "@/shell/tabs/groups"
import { ServerKey, tabKey } from "@/shell/tabs/schema"
import { createStripLayout } from "@/shell/titlebar/tab-strip-layout"
import type { StripRow } from "@/shell/titlebar/tab-strip-machine"
import { previewCopy } from "./preview-copy"

function sample(): TabEntry[] {
  const draft = (draftID: string) => ({
    type: "draft" as const,
    draftID,
    directory: "/example",
    server: ServerKey.make("example"),
  })

  return [
    draft("docs"),
    {
      type: "group",
      id: "search",
      name: previewCopy["fork.tabs.search"],
      color: "blue",
      collapsed: false,
      tabs: [draft("plan"), draft("test")],
    },
    { type: "group", id: "release", name: previewCopy["fork.tabs.release"], color: "green", collapsed: false, tabs: [] },
  ]
}

export default function TabsPreview() {
  let list!: HTMLDivElement
  let scroll!: HTMLDivElement
  const [entries, setEntries] = createSignal(sample())

  const labels = new Map([
    ["draft:docs", previewCopy["fork.preview.docs"]],
    ["draft:plan", previewCopy["fork.preview.plan"]],
    ["draft:test", previewCopy["fork.preview.test"]],
    ["search", previewCopy["fork.tabs.search"]],
    ["release", previewCopy["fork.tabs.release"]],
  ])

  const rows = createMemo(() => entries().flatMap<StripRow>((entry) => {
    if (entry.type !== "group") return [{ key: tabKey(entry) }]

    return [
      { key: entry.id, header: true, collapsed: entry.collapsed },
      ...(entry.collapsed ? [] : entry.tabs.map((tab) => ({ key: tabKey(tab), group: entry.id }))),
    ]
  }))

  const layout = createStripLayout({
    list: () => list,
    scroll: () => scroll,
    vertical: () => false,
    version: () => JSON.stringify(rows()),
    rows,
    commit: (move) => setEntries((items) => moveEntry(items, move)),
  })

  return (
    <div data-component="fork-tabs-preview" data-focus-scope class="flex min-w-0 flex-col gap-3 text-sm">
      <p class="text-v2-text-text-muted">{previewCopy["fork.tabs.instructions"]}</p>
      <div ref={scroll} class="overflow-x-auto">
        <div ref={list} class="relative flex w-max gap-1 select-none" onPointerDown={layout.press}>
          <For each={layout.rows().map((row) => row.key)}>
            {(key, index) => {
              const row = () => layout.rows()[index()]
              const group = () => row()?.header ? key : row()?.group

              return (
                <button
                  type="button"
                  data-strip-key={key}
                  data-strip-header={row()?.header || undefined}
                  data-strip-group={row()?.group}
                  aria-expanded={row()?.header ? !row()?.collapsed : undefined}
                  class="relative flex h-9 shrink-0 cursor-grab items-center justify-center rounded-md border-b-2 bg-v2-background-bg-base px-2 focus-visible:outline-offset-[-2px] data-strip-flying:z-10"
                  classList={{
                    "border-blue-500": group() === "search",
                    "border-green-500": group() === "release",
                    "border-transparent": !group(),
                    "font-medium": row()?.header,
                  }}
                  style={{ width: "var(--strip-width)" }}
                  onClick={(event) => {
                    if (!row()?.header) return event.currentTarget.focus()
                    setEntries((items) => items.map((item) =>
                      item.type === "group" && item.id === key ? { ...item, collapsed: !item.collapsed } : item,
                    ))
                  }}
                >
                  <span data-tab-measure class="truncate">{labels.get(key)}</span>
                </button>
              )
            }}
          </For>
        </div>
      </div>
      <Button variant="outline" class="self-start" onClick={() => setEntries(sample())}>
        {previewCopy["fork.preview.reset"]}
      </Button>
    </div>
  )
}
