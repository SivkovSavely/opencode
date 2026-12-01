import { Popover as Kobalte } from "@kobalte/core/popover"
import {
  Component,
  ComponentProps,
  createEffect,
  createMemo,
  createUniqueId,
  For,
  JSX,
  onCleanup,
  Show,
} from "solid-js"
import { createStore } from "solid-js/store"
import fuzzysort from "fuzzysort"
import { useLocal } from "@/context/local"
import { useModels } from "@/context/models"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useI18n } from "@opencode-ai/ui/context/i18n"
import { Button } from "@opencode-ai/ui/button"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import { Tag } from "@opencode-ai/ui/tag"
import { Dialog } from "@opencode-ai/ui/dialog"
import { TextField } from "@opencode-ai/ui/text-field"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { Icon } from "@opencode-ai/ui/v2/icon"
import { Tag as TagV2 } from "@opencode-ai/ui/v2/badge-v2"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { ModelTooltip } from "./model-tooltip"
import { useLanguage } from "@/context/language"
import { decode64 } from "@/utils/base64"
import { catalogModelID, catalogModelKey, groupModels } from "@/utils/model-catalog"
import { handleDocumentSearchKeydown } from "@/utils/search-keydown"
import { createMenuDismissController } from "@/utils/menu-dismiss-controller"
import { createEventListener } from "@solid-primitives/event-listener"
import { matchesModelSearch } from "./dialog-select-model-search"

const isFree = (provider: string, cost: { input: number } | undefined) =>
  provider === "opencode" && (!cost || cost.input === 0)

type ModelState = ReturnType<typeof useLocal>["model"]
type ModelItem = ReturnType<ModelState["list"]>[number]

const modelKey = (model: ModelItem) => `${model.provider.id}:${model.id}`
const modelIdentity = (model: ModelItem) => catalogModelID(catalogModelKey(model))
const rowKey = (groupID: string, model: ModelItem) => JSON.stringify([groupID, model.provider.id, model.id])
const manageKey = "action:manage"
const isComposing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229

function ModelGroupDisclosure(props: {
  name: string
  expanded: boolean
  controls: string
  disabled: boolean
  modern?: boolean
  onToggle: (shift: boolean) => void
}) {
  const language = useLanguage()
  const label = () =>
    language.t(props.expanded ? "dialog.model.group.collapse" : "dialog.model.group.expand", { provider: props.name })

  return (
    <button
      type="button"
      class={`flex h-full w-full min-w-0 items-center gap-2 rounded-sm text-start ${
        props.modern
          ? "focus-visible:bg-v2-overlay-simple-overlay-hover enabled:hover:bg-v2-overlay-simple-overlay-hover"
          : "focus-visible:bg-surface-raised-base-hover enabled:hover:bg-surface-raised-base-hover"
      }`}
      aria-expanded={props.expanded}
      aria-controls={props.controls}
      aria-label={label()}
      title={label()}
      disabled={props.disabled}
      on:keydown={(event) => {
        // Keep native button activation from also selecting a menu row.
        if (event.key === "Enter" || event.key === " ") event.stopPropagation()
      }}
      onClick={(event) => props.onToggle(event.shiftKey)}
    >
      <Icon name="chevron-down" size="small" class={`shrink-0 ${props.expanded ? "" : "-rotate-90 rtl:rotate-90"}`} />
      <bdi class="min-w-0 truncate">{props.name}</bdi>
    </button>
  )
}

const ModelList: Component<{
  provider?: string
  class?: string
  onSelect: () => void
  action?: JSX.Element
  model?: ModelState
}> = (props) => {
  const language = useLanguage()
  const i18n = useI18n()
  const selector = createModelSelectorController(props)
  const select = (item: ModelItem) => {
    selector.select(item)
    props.onSelect()
  }
  let searchRef: HTMLInputElement | HTMLTextAreaElement | undefined
  let scrollRef: HTMLDivElement | undefined
  const scrollActive = () =>
    scrollRef?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" })
  const search = (value: string) => {
    selector.setSearch(value)
    scrollRef?.scrollTo(0, 0)
    if (!value.trim()) queueMicrotask(scrollActive)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (isComposing(event)) {
      event.stopPropagation()
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      const item = selector.active()?.item
      if (item) select(item)
      return
    }
    if (event.altKey || event.metaKey) return
    const ctrl = event.ctrlKey && !event.shiftKey
    const delta =
      event.key === "ArrowDown" || (ctrl && event.key === "n")
        ? 1
        : event.key === "ArrowUp" || (ctrl && event.key === "p")
          ? -1
          : 0
    if (!delta) return
    event.preventDefault()
    selector.moveActive(delta)
    queueMicrotask(scrollActive)
  }
  createEffect(() => {
    if (selector.ready()) requestAnimationFrame(scrollActive)
  })

  return (
    <div data-component="list" class={`flex-1 px-3 min-h-0 ${props.class ?? ""}`}>
      <div data-slot="list-search-wrapper">
        <div
          data-slot="list-search"
          onPointerDown={(event) => {
            searchRef?.focus()
            event.stopPropagation()
          }}
        >
          <div data-slot="list-search-container">
            <Icon name="magnifying-glass" />
            <TextField
              ref={(element: HTMLInputElement | HTMLTextAreaElement) => (searchRef = element)}
              class="w-full"
              variant="ghost"
              autofocus
              value={selector.search()}
              placeholder={language.t("dialog.model.search.placeholder")}
              spellcheck={false}
              autocorrect="off"
              autocomplete="off"
              autocapitalize="off"
              onChange={search}
              onKeyDown={onKeyDown}
            />
          </div>
          <Show when={selector.search()}>
            <IconButton
              icon="circle-x"
              variant="ghost"
              aria-label={i18n.t("ui.list.clearFilter")}
              onClick={() => {
                search("")
                queueMicrotask(() => searchRef?.focus())
              }}
            />
          </Show>
        </div>
        {props.action}
      </div>
      <div ref={scrollRef} data-slot="list-scroll" class="min-h-0 flex-1 [scroll-padding-block-start:36px]">
        <Show
          when={selector.groupIDs().length}
          fallback={
            <div data-slot="list-empty-state">
              <div data-slot="list-message">
                {selector.ready() ? language.t("dialog.model.empty") : i18n.t("ui.list.loading")}
              </div>
            </div>
          }
        >
          <For each={selector.groupIDs()}>
            {(id) => {
              const rowsID = createUniqueId()
              return (
                <div data-slot="list-group" data-catalog-group={id}>
                  <div data-slot="list-header">
                    <ModelGroupDisclosure
                      name={selector.groupName(id)}
                      expanded={selector.expanded(id)}
                      controls={rowsID}
                      disabled={selector.searching()}
                      onToggle={(shift) => selector.toggle(id, shift)}
                    />
                  </div>
                  <div data-slot="list-items" id={rowsID}>
                    <Show when={selector.expanded(id)}>
                      <For each={selector.items(id)}>
                        {(item) => {
                          const key = rowKey(id, item)
                          const selected = () => selector.current() === modelIdentity(item)
                          return (
                            <Tooltip
                              class="w-full"
                              placement="right-start"
                              gutter={12}
                              openDelay={0}
                              value={
                                <ModelTooltip
                                  model={item}
                                  latest={item.latest}
                                  free={isFree(item.provider.id, item.cost)}
                                />
                              }
                            >
                              <button
                                type="button"
                                data-slot="list-item"
                                data-key={modelKey(item)}
                                data-active={selector.active()?.key === key}
                                data-selected={selected()}
                                onClick={() => select(item)}
                                onKeyDown={onKeyDown}
                                onFocus={() => selector.setActive(key)}
                                onMouseMove={(event) => {
                                  if (event.movementX || event.movementY) selector.setActive(key)
                                }}
                              >
                                <div class="w-full flex items-center gap-x-2 text-13-regular">
                                  <bdi class="min-w-0 truncate">{item.name}</bdi>
                                  <Show when={id === "favorites"}>
                                    <bdi class="shrink-0 max-w-[40%] truncate text-12-regular text-text-weak">
                                      {selector.favoriteProvider(item)}
                                    </bdi>
                                  </Show>
                                  <Show when={isFree(item.provider.id, item.cost)}>
                                    <Tag>{language.t("model.tag.free")}</Tag>
                                  </Show>
                                  <Show when={item.latest}>
                                    <Tag>{language.t("model.tag.latest")}</Tag>
                                  </Show>
                                </div>
                                <Show when={selected()}>
                                  <span data-slot="list-item-selected-icon">
                                    <Icon name="check" size="small" />
                                  </span>
                                </Show>
                              </button>
                            </Tooltip>
                          )
                        }}
                      </For>
                    </Show>
                  </div>
                </div>
              )
            }}
          </For>
        </Show>
      </div>
    </div>
  )
}

type ModelSelectorTriggerProps = Omit<ComponentProps<typeof Kobalte.Trigger>, "as" | "ref">
type ModelSelectorTrigger = (props: ModelSelectorTriggerProps) => JSX.Element
type Dismiss = "escape" | "outside" | "select" | "manage" | "provider"

export function ModelSelectorPopover(props: {
  provider?: string
  model?: ModelState
  trigger: ModelSelectorTrigger
  onClose?: (cause: "escape" | "select") => void
}) {
  const [store, setStore] = createStore<{
    open: boolean
    dismiss: Dismiss | null
  }>({
    open: false,
    dismiss: null,
  })
  const dialog = useDialog()
  const local = useLocal()
  const directory = () => decode64(local.slug())

  const close = (dismiss: Dismiss) => {
    setStore("dismiss", dismiss)
    setStore("open", false)
  }

  const handleManage = () => {
    close("manage")
    void import("./dialog-manage-models").then((x) => {
      dialog.show(() => <x.DialogManageModels />)
    })
  }

  const handleConnectProvider = () => {
    close("provider")
    void import("./dialog-connect-provider").then((x) => {
      void dialog.show(() => <x.DialogConnectProvider directory={directory} />)
    })
  }
  const language = useLanguage()

  return (
    <Kobalte
      open={store.open}
      onOpenChange={(next) => {
        if (next) setStore("dismiss", null)
        setStore("open", next)
      }}
      modal={false}
      placement="top-start"
      gutter={4}
    >
      <Kobalte.Trigger as={props.trigger} />
      <Kobalte.Portal>
        <Kobalte.Content
          class="w-72 h-80 flex flex-col p-2 rounded-md border border-border-base bg-surface-raised-stronger-non-alpha shadow-md z-50 outline-none overflow-hidden"
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
            if (!isComposing(event)) close("escape")
          }}
          onPointerDownOutside={() => close("outside")}
          onFocusOutside={() => close("outside")}
          onCloseAutoFocus={(event) => {
            const dismiss = store.dismiss
            if (dismiss === "outside") event.preventDefault()
            if (dismiss === "escape" || dismiss === "select") {
              event.preventDefault()
              props.onClose?.(dismiss)
            }
            setStore("dismiss", null)
          }}
        >
          <Kobalte.Title class="sr-only">{language.t("dialog.model.select.title")}</Kobalte.Title>
          <ModelList
            provider={props.provider}
            model={props.model}
            onSelect={() => close("select")}
            class="p-1"
            action={
              <div class="flex items-center gap-1">
                <Tooltip placement="top" value={language.t("command.provider.connect")}>
                  <IconButton
                    icon="plus-small"
                    variant="ghost"
                    iconSize="normal"
                    class="size-6"
                    aria-label={language.t("command.provider.connect")}
                    onClick={handleConnectProvider}
                  />
                </Tooltip>
                <Tooltip placement="top" value={language.t("dialog.model.manage")}>
                  <IconButton
                    icon="sliders"
                    variant="ghost"
                    iconSize="normal"
                    class="size-6"
                    aria-label={language.t("dialog.model.manage")}
                    onClick={handleManage}
                  />
                </Tooltip>
              </div>
            }
          />
        </Kobalte.Content>
      </Kobalte.Portal>
    </Kobalte>
  )
}

export function ModelSelectorPopoverV2(props: {
  provider?: string
  model?: ModelState
  trigger: ModelSelectorTrigger
  onClose?: () => void
}) {
  const dialog = useDialog()

  return (
    <ModelSelectorPopoverV2View
      trigger={props.trigger}
      provider={props.provider}
      model={props.model}
      onManage={() => {
        void import("./dialog-manage-models").then((module) => {
          void dialog.show(() => <module.DialogManageModelsV2 />)
        })
      }}
      onClose={() => props.onClose?.()}
    />
  )
}

function createModelSelectorController(input: { provider?: string; model?: ModelState }, modern = false) {
  const model = input.model ?? useLocal().model
  const models = useModels()
  const catalog = models.catalog
  const language = useLanguage()
  const [state, setState] = createStore({ search: "", active: "" })
  const query = createMemo(() => state.search.trim())
  const allModels = createMemo(() => {
    if (!models.ready()) return []
    return model
      .list()
      .filter(
        (item) => (!input.provider || item.provider.id === input.provider) && model.visible(catalogModelKey(item)),
      )
  })
  const groups = createMemo(() => {
    const items = allModels()
    const search = query()
    const order = catalog.order()
    const favorites = catalog.favorite.list()
    if (!search) return groupModels(items, order, favorites)
    const fuzzy = modern
      ? undefined
      : new Set(fuzzysort.go(search, items, { keys: ["provider.name", "name", "id"] }).map((match) => match.obj))
    return groupModels(
      items.filter(
        (item) =>
          matchesModelSearch(search, [item.name, item.id, item.provider.name, item.provider.id]) || fuzzy?.has(item),
      ),
      order,
      favorites,
    )
  })
  const groupIDs = createMemo(() => groups().map((group) => group.id))
  const byID = createMemo(() => new Map(groups().map((group) => [group.id, group])))
  const expanded = (id: string) => !!query() || !catalog.collapsed("selector", id)
  const current = createMemo(() => {
    const item = model.current()
    return item && modelIdentity(item)
  })
  const options = createMemo(() => {
    const rows: { key: string; item?: ModelItem }[] = groups().flatMap((group) =>
      expanded(group.id) ? group.items.map((item) => ({ key: rowKey(group.id, item), item })) : [],
    )
    if (modern) rows.push({ key: manageKey })
    return rows
  })
  const active = createMemo(() => {
    const rows = options()
    const selected = query() ? undefined : current()
    return (
      rows.find((row) => row.key === state.active) ??
      (selected ? rows.find((row) => row.item && modelIdentity(row.item) === selected) : undefined) ??
      rows[0]
    )
  })

  createEffect(() => {
    if (state.active && active()?.key !== state.active) setState("active", "")
  })

  return {
    ready: models.ready,
    current,
    groupIDs,
    groupName: (id: string) => byID().get(id)?.provider?.name ?? language.t("dialog.model.favorites"),
    favoriteProvider: (item: ModelItem) =>
      byID()
        .get("favorites")
        ?.items.some((other) => other.provider.id !== item.provider.id && other.provider.name === item.provider.name)
        ? item.provider.id
        : item.provider.name,
    items: (id: string) => byID().get(id)?.items,
    expanded,
    toggle: (id: string, shift: boolean) => {
      if (query()) return
      catalog.toggle("selector", id, shift ? groupIDs() : undefined)
    },
    select: (item: ModelItem) => model.set(catalogModelKey(item), { recent: true }),
    searching: () => !!query(),
    search: () => state.search,
    setSearch: (search: string) => setState({ search, active: "" }),
    active,
    setActive: (key: string) => setState("active", key),
    moveActive: (delta: number) => {
      const rows = options()
      if (!rows.length) return
      const index = rows.findIndex((row) => row.key === active()?.key)
      setState("active", rows[(index + delta + rows.length) % rows.length].key)
    },
  }
}

function ModelSelectorPopoverV2View(props: {
  trigger: ModelSelectorTrigger
  provider?: string
  model?: ModelState
  onManage: () => void
  onClose: () => void
}) {
  const language = useLanguage()
  const i18n = useI18n()
  const selector = createModelSelectorController(props, true)
  const [store, setStore] = createStore({ open: false })
  let searchRef: HTMLInputElement | undefined
  let contentRef: HTMLDivElement | undefined
  let viewport: HTMLDivElement | undefined
  const dismiss = createMenuDismissController(() => contentRef)

  const scrollActive = () =>
    contentRef?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" })
  const setOpen = (open: boolean) => {
    if (open) {
      dismiss.allowTriggerRestore()
      setStore("open", true)
      setTimeout(() =>
        requestAnimationFrame(() => {
          if (!store.open) return
          searchRef?.focus()
          scrollActive()
        }),
      )
      return
    }
    setStore("open", false)
    selector.setSearch("")
  }
  const selectModel = (item: ModelItem) => {
    dismiss.preventTriggerRestore()
    setOpen(false)
    dismiss.afterClose(() => {
      selector.select(item)
      props.onClose()
    })
  }
  const manage = () => {
    dismiss.preventTriggerRestore()
    setOpen(false)
    dismiss.afterClose(props.onManage)
  }
  const selectActive = () => {
    const row = selector.active()
    if (row?.item) selectModel(row.item)
    if (row?.key === manageKey) manage()
  }
  const setSearch = (value: string) => {
    selector.setSearch(value)
    viewport?.scrollTo(0, 0)
    if (!value.trim()) queueMicrotask(scrollActive)
  }
  const hoverOption = (key: string) => {
    selector.setActive(key)
    setTimeout(() => {
      if (store.open && !(document.activeElement instanceof HTMLButtonElement)) searchRef?.focus()
    })
  }

  createEffect(() => {
    if (!store.open) return
    createEventListener(
      document,
      "keydown",
      (event: KeyboardEvent) => {
        const content = contentRef
        if (!(event.target instanceof Node) || !content?.contains(event.target)) return
        if (isComposing(event)) {
          event.stopPropagation()
          return
        }
        if (event.key === "Tab") {
          // MenuV2 normally blocks Tab. Keep arrow navigation for rows and tab between native controls.
          const controls = Array.from(content.querySelectorAll<HTMLElement>("input, button:not(:disabled)"))
          if (!controls.length) return
          event.preventDefault()
          event.stopPropagation()
          const index = controls.findIndex((control) => control === event.target)
          const next = index < 0 ? 0 : (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
          controls[next].focus()
          return
        }
        if (event.key === "Escape") {
          event.preventDefault()
          event.stopPropagation()
          dismiss.preventTriggerRestore()
          setOpen(false)
          dismiss.afterClose(props.onClose)
          return
        }
        if (!event.altKey && !event.metaKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault()
          event.stopPropagation()
          searchRef?.focus({ preventScroll: true })
          selector.moveActive(event.key === "ArrowDown" ? 1 : -1)
          queueMicrotask(scrollActive)
          return
        }
        if (event.key === " " && event.target instanceof Element && event.target.closest("button")) return
        handleDocumentSearchKeydown(searchRef, event, selector.search(), setSearch)
      },
      true,
    )
  })

  return (
    <MenuV2 open={store.open} modal={false} placement="top-start" gutter={6} onOpenChange={setOpen}>
      <MenuV2.Trigger as={props.trigger} />
      <MenuV2.Portal>
        <MenuV2.Content
          ref={(element: HTMLDivElement) => (contentRef = element)}
          class="w-[284px] overflow-hidden rounded-md border-0 bg-v2-background-bg-layer-01 !p-0 shadow-[var(--v2-elevation-floating)] focus:outline-none"
          onPointerDownOutside={dismiss.preventTriggerRestore}
          onFocusOutside={dismiss.preventTriggerRestore}
          onCloseAutoFocus={dismiss.onCloseAutoFocus}
        >
          <div class="flex flex-col p-0.5">
            <div class="flex h-7 items-center gap-2 rounded-sm ps-3 pe-2.5 text-v2-icon-icon-muted">
              <Icon name="magnifying-glass" size="small" class="shrink-0" />
              <input
                ref={(el) => (searchRef = el)}
                value={selector.search()}
                placeholder={language.t("dialog.model.search.placeholder")}
                class="h-7 min-w-0 flex-1 border-0 bg-transparent text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-base outline-none placeholder:text-v2-text-text-faint"
                spellcheck={false}
                autocorrect="off"
                autocomplete="off"
                autocapitalize="off"
                onInput={(event) => setSearch(event.currentTarget.value)}
                on:keydown={(event) => {
                  if (event.key === "Tab") return
                  event.stopPropagation()
                  if (event.altKey || event.metaKey) return
                  if (event.key === "Enter") {
                    event.preventDefault()
                    selectActive()
                  }
                }}
              />
              <Show when={selector.search().trim()}>
                <button
                  type="button"
                  class="flex size-5 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                  onPointerDown={(event) => event.preventDefault()}
                  on:keydown={(event) => {
                    if (event.key === "Enter" || event.key === " ") event.stopPropagation()
                  }}
                  onClick={() => {
                    searchRef?.focus()
                    setSearch("")
                  }}
                  aria-label={language.t("common.clear")}
                >
                  <Icon name="close" size="small" />
                </button>
              </Show>
            </div>
          </div>
          <div class="h-px bg-v2-border-border-muted" />
          <ScrollView viewportRef={(element) => (viewport = element)} class="max-h-[220px] min-h-0">
            <div class="flex flex-col p-0.5 pt-0">
              <Show
                when={selector.groupIDs().length}
                fallback={
                  <div class="flex h-12 items-center px-3 text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-faint">
                    {selector.ready() ? language.t("dialog.model.empty") : i18n.t("ui.list.loading")}
                  </div>
                }
              >
                <For each={selector.groupIDs()}>
                  {(id) => {
                    const rowsID = createUniqueId()
                    return (
                      <MenuV2.Group data-catalog-group={id}>
                        <MenuV2.GroupLabel class="sticky top-0 z-10 bg-v2-background-bg-layer-01">
                          <ModelGroupDisclosure
                            modern
                            name={selector.groupName(id)}
                            expanded={selector.expanded(id)}
                            controls={rowsID}
                            disabled={selector.searching()}
                            onToggle={(shift) => selector.toggle(id, shift)}
                          />
                        </MenuV2.GroupLabel>
                        <MenuV2.RadioGroup id={rowsID} value={selector.current()}>
                          <Show when={selector.expanded(id)}>
                            <For each={selector.items(id)}>
                              {(item) => {
                                const key = rowKey(id, item)
                                const active = () => selector.active()?.key === key
                                return (
                                  <TooltipV2
                                    class="w-full"
                                    placement="right-start"
                                    gutter={6}
                                    openDelay={0}
                                    value={
                                      <ModelTooltip
                                        model={item}
                                        latest={item.latest}
                                        free={isFree(item.provider.id, item.cost)}
                                        v2
                                      />
                                    }
                                  >
                                    <MenuV2.RadioItem
                                      value={modelIdentity(item)}
                                      data-option-key={modelKey(item)}
                                      data-selected-model={
                                        selector.current() === modelIdentity(item) ? true : undefined
                                      }
                                      data-active={active()}
                                      class="scroll-my-6 w-full"
                                      classList={{ "!bg-v2-overlay-simple-overlay-hover": active() }}
                                      onFocus={() => selector.setActive(key)}
                                      onMouseEnter={() => hoverOption(key)}
                                      onSelect={() => selectModel(item)}
                                    >
                                      <bdi class="min-w-0 truncate leading-5">{item.name}</bdi>
                                      <Show when={id === "favorites"}>
                                        <bdi class="shrink-0 max-w-[40%] truncate text-xs text-v2-text-text-muted">
                                          {selector.favoriteProvider(item)}
                                        </bdi>
                                      </Show>
                                      <Show when={isFree(item.provider.id, item.cost)}>
                                        <TagV2 class="shrink-0">{language.t("model.tag.free")}</TagV2>
                                      </Show>
                                      <Show when={item.latest}>
                                        <TagV2 class="shrink-0">{language.t("model.tag.latest")}</TagV2>
                                      </Show>
                                    </MenuV2.RadioItem>
                                  </TooltipV2>
                                )
                              }}
                            </For>
                          </Show>
                        </MenuV2.RadioGroup>
                      </MenuV2.Group>
                    )
                  }}
                </For>
              </Show>
            </div>
          </ScrollView>
          <div class="h-px bg-v2-border-border-muted" />
          <div class="flex flex-col p-0.5">
            <MenuV2.Item
              data-option-key={manageKey}
              data-active={selector.active()?.key === manageKey}
              classList={{ "!bg-v2-overlay-simple-overlay-hover": selector.active()?.key === manageKey }}
              onFocus={() => selector.setActive(manageKey)}
              onMouseEnter={() => hoverOption(manageKey)}
              onSelect={manage}
            >
              <Icon name="outline-sliders" size="small" />
              <span class="min-w-0 flex-1 truncate leading-5">{language.t("dialog.model.manage")}</span>
            </MenuV2.Item>
          </div>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )
}

export const DialogSelectModel: Component<{ provider?: string; model?: ModelState }> = (props) => {
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const directory = () => decode64(local.slug())

  createEffect(() => {
    if (!dialog.active) return
    onCleanup(
      dialog.onEscapeKeyDown((event) => {
        if (isComposing(event)) event.preventDefault()
      }),
    )
  })

  const provider = () => {
    void import("./dialog-connect-provider").then((x) => {
      void dialog.show(() => <x.DialogConnectProvider directory={directory} />)
    })
  }

  const manage = () => {
    void import("./dialog-manage-models").then((x) => {
      dialog.show(() => <x.DialogManageModels />)
    })
  }

  return (
    <Dialog
      title={language.t("dialog.model.select.title")}
      action={
        <Button class="h-7 -my-1 text-14-medium" icon="plus-small" tabIndex={-1} onClick={provider}>
          {language.t("command.provider.connect")}
        </Button>
      }
    >
      <ModelList provider={props.provider} model={props.model} onSelect={() => dialog.close()} />
      <Button variant="ghost" class="ml-3 mt-5 mb-6 text-text-base self-start" onClick={manage}>
        {language.t("dialog.model.manage")}
      </Button>
    </Dialog>
  )
}
