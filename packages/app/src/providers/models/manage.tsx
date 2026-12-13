import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { createMemo, For, Show, type Component } from "solid-js"
import { createStore } from "solid-js/store"
import { useLocal } from "@/providers/models/selection"
import { useModels } from "@/providers/models/models"
import { useLanguage } from "@/runtime/i18n/language"
import { useDialog } from "@opencode/ui/context/dialog"
import { DialogConnectProvider } from "@/providers/connect/dialog"
import { decode64 } from "@/runtime/persistence/base64"
import { ProviderModelIcon } from "@/providers/models/provider-group"
import { createManageDrag } from "./manage-drag"
import { matchesModelSearch } from "./search"
import { createModelPaint, modelPaintKey } from "./paint"
import "@/settings/settings.css"
import "@/shell/search-list.css"
import "./manage.css"

type ModelItem = ReturnType<ReturnType<typeof useModels>["listed"]>[number]

const pair = (item: ModelItem) => ({ modelID: item.id, providerID: item.provider.id })

export const DialogManageModels: Component = () => {
  const local = useLocal()
  const language = useLanguage()
  const dialog = useDialog()
  const models = useModels()
  const [store, setStore] = createStore({ query: "", active: "" })
  let scroll!: HTMLDivElement
  let input!: HTMLInputElement
  const directory = () => decode64(local.slug())

  const handleConnectProvider = () => {
    void dialog.show(() => <DialogConnectProvider directory={directory()} />)
  }

  const groups = createMemo(() => {
    const items = models.ready() ? models.listed().toSorted((a, b) => a.name.localeCompare(b.name)) : []

    return Map.groupBy(items, (item) => item.provider.id)
  })

  const ids = createMemo(() => models.order([...groups().keys()]))
  const searching = createMemo(() => !matchesModelSearch(store.query, []))
  const expanded = (id: string) => searching() || !models.collapsed("manage", id)
  const drag = createManageDrag(() => (searching() ? [] : ids()), models.reorder)

  const results = createMemo(() => {
    const shown = new Map<string, ModelItem[]>()

    for (const id of ids()) {
      const items = groups().get(id)!

      const matches =
        !searching() || matchesModelSearch(store.query, [id, items[0].provider.name])
          ? items
          : items.filter((item) => matchesModelSearch(store.query, [item.name, item.id]))

      if (matches.length) shown.set(id, matches)
    }

    return shown
  })

  const rows = createMemo(() => [...results()].flatMap(([id, items]) => (expanded(id) ? items : [])))
  const active = createMemo(() => rows().find((item) => JSON.stringify(pair(item)) === store.active) ?? rows()[0])

  const search = (query: string) => {
    setStore({ query, active: "" })
    scroll.scrollTop = 0
  }

  const navigate = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.shiftKey) return
    const key = event.ctrlKey ? (event.key === "n" ? "ArrowDown" : event.key === "p" ? "ArrowUp" : "") : event.key
    const item = active()

    if (!item || (key !== "Enter" && key !== "ArrowUp" && key !== "ArrowDown")) return
    event.preventDefault()
    event.stopPropagation()

    if (key === "Enter") return models.setVisibility(pair(item), !models.visible(pair(item)))
    const items = rows()
    const next = (items.indexOf(item) + (key === "ArrowUp" ? -1 : 1) + items.length) % items.length
    setStore("active", JSON.stringify(pair(items[next])))
    scroll.querySelector("[data-active-model]")?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }

  const paint = createModelPaint({
    visible: models.visible,
    setVisibility: models.setVisibility,
  })

  function ModelRows(props: { items: ModelItem[] }) {
    return (
      <div class="manage-models-rows">
        <For each={props.items}>
          {(item) => {
            const key = pair(item)

            const favorite = () =>
              models.favorite.list().some((m) => m.providerID === key.providerID && m.modelID === key.modelID)

            return (
              <div
                class="search-list-row"
                data-active-model={active() === item ? "" : undefined}
                classList={{ "bg-v2-overlay-simple-overlay-hover": active() === item }}
              >
                <div
                  class="search-list-row-text self-stretch justify-center"
                  data-model-paint-key={modelPaintKey(key)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => models.setVisibility(key, !models.visible(key))}
                >
                  <bdi class="search-list-title">{item.name}</bdi>
                </div>
                <button
                  type="button"
                  class="grid size-6 shrink-0 place-items-center rounded"
                  aria-pressed={favorite()}
                  aria-label={language.t(
                    favorite() ? "dialog.model.manage.unfavorite" : "dialog.model.manage.favorite",
                    { model: item.name, provider: item.provider.name },
                  )}
                  onClick={() => models.favorite.toggle(key)}
                >
                  <Icon name={favorite() ? "star-filled" : "star"} size="small" />
                </button>
                <div class="search-list-trailing" data-model-paint-key={modelPaintKey(key)}>
                  <Switch
                    checked={models.visible(key)}
                    onChange={(checked) => models.setVisibility(key, checked)}
                    hideLabel
                  >
                    {item.name}
                  </Switch>
                </div>
              </div>
            )
          }}
        </For>
      </div>
    )
  }

  return (
    <Dialog size="large" variant="settings" class="settings-manage-models-dialog search-dialog">
      <DialogHeader hideClose={true} closeLabel={language.t("common.close")}>
        <DialogTitleGroup
          title={language.t("dialog.model.manage")}
          description={language.t("dialog.model.manage.description")}
        />
        <Button variant="neutral" size="small" icon="plus" class="-me-0.5" onClick={handleConnectProvider}>
          {language.t("command.provider.connect")}
        </Button>
      </DialogHeader>
      <DialogBody class="flex min-h-0 flex-1 flex-col">
        <div class="manage-models-search search-dialog-search">
          <TextInput
            type="search"
            appearance="base"
            class="!h-8 !w-full self-stretch"
            leadingIcon={<Icon name="magnifying-glass" />}
            ref={input}
            value={store.query}
            onInput={(event) => search(event.currentTarget.value)}
            onKeyDown={navigate}
            placeholder={language.t("common.search.placeholder")}
            spellcheck={false}
            autocorrect="off"
            autocomplete="off"
            autocapitalize="off"
            autofocus
            aria-label={language.t("dialog.model.search.placeholder")}
            showClearButton={!!store.query}
            clearIcon="close"
            clearLabel={language.t("common.clear")}
            onClearClick={() => {
              search("")
              input.focus()
            }}
          />
        </div>
        <div data-slot="manage-models-scroll" class="relative min-h-0 flex-1">
          <div
            ref={(element) => {
              scroll = element
              paint.ref(element)
              drag.ref(element)
            }}
            data-scrollable
            data-focus-scope
            class="settings-panel settings-models"
            data-model-paint={paint.painting() ? "painting" : ""}
          >
            <Show
              when={models.ready()}
              fallback={
                <div class="settings-models-status">
                  {language.t("common.loading")}
                  {language.t("common.loading.ellipsis")}
                </div>
              }
            >
              <Show
                when={results().size > 0}
                fallback={
                  <div class="settings-models-status">
                    <span>{language.t("dialog.model.empty")}</span>
                    <Show when={store.query}>
                      <span class="settings-models-status-filter">&quot;{store.query}&quot;</span>
                    </Show>
                  </div>
                }
              >
                <For each={[...results().keys()]}>
                  {(id) => {
                    const items = () => groups().get(id)!
                    const provider = () => items()[0].provider

                    return (
                      <section
                        class="provider-model-group"
                        data-provider={id}
                        data-component="provider-model-group"
                        data-expanded={expanded(id) ? "" : undefined}
                        classList={{ "opacity-60": drag.target() === id }}
                      >
                        <div class="provider-model-group-header">
                          <button
                            type="button"
                            class="grid size-7 shrink-0 touch-none cursor-grab place-items-center rounded disabled:opacity-40"
                            disabled={searching() || ids().length < 2}
                            aria-label={language.t("dialog.model.provider.reorder", { provider: provider().name })}
                            onKeyDown={(event) => drag.step(id, event)}
                            onPointerDown={(event) => drag.press(id, event)}
                            onPointerMove={drag.move}
                            onPointerUp={drag.release}
                            onLostPointerCapture={drag.lost}
                            onPointerCancel={drag.lost}
                          >
                            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
                              <path d="M5 3h2v2H5zm4 0h2v2H9zM5 7h2v2H5zm4 0h2v2H9zm-4 4h2v2H5zm4 0h2v2H9z" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            class="provider-model-group-trigger"
                            disabled={searching()}
                            aria-expanded={expanded(id)}
                            onClick={(event) => models.collapse("manage", event.shiftKey ? ids() : [id], expanded(id))}
                          >
                            <span class="provider-model-group-label">
                              <ProviderModelIcon provider={provider()} class="shrink-0" />
                              <bdi class="provider-model-group-title">{provider().name}</bdi>
                              <Icon
                                name="chevron-down"
                                classList={{ "provider-model-group-chevron": true, collapsed: !expanded(id) }}
                              />
                            </span>
                          </button>
                          <div class="shrink-0 me-3">
                            <Switch
                              hideLabel
                              checked={items().every((item) => models.visible(pair(item)))}
                              onChange={(checked) => models.setVisibility(items().map(pair), checked)}
                            >
                              {language.t("dialog.model.manage.provider.toggle", { provider: provider().name })}
                            </Switch>
                          </div>
                        </div>
                        <Show when={expanded(id)}>
                          <div class="provider-model-group-models">
                            <ModelRows items={results().get(id) ?? []} />
                          </div>
                        </Show>
                      </section>
                    )
                  }}
                </For>
              </Show>
            </Show>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}
