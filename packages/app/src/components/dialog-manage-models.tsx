import { CollisionPriority, CollisionType, type CollisionDetector } from "@dnd-kit/abstract"
import { RestrictToVerticalAxis } from "@dnd-kit/abstract/modifiers"
import { Accessibility, AutoScroller, Feedback, PointerActivationConstraints } from "@dnd-kit/dom"
import { DragDropProvider, PointerSensor, useDraggable, useDroppable } from "@dnd-kit/solid"
import { Switch } from "@kobalte/core/switch"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { TextField } from "@opencode-ai/ui/text-field"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogBody, DialogHeader, DialogTitleGroup, DialogV2 } from "@opencode-ai/ui/v2/dialog-v2"
import { TextInputV2 } from "@opencode-ai/ui/v2/text-input-v2"
import fuzzysort from "fuzzysort"
import { batch, createEffect, createMemo, createUniqueId, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { useModels } from "@/context/models"
import { decode64 } from "@/utils/base64"
import { catalogModelID, catalogModelKey, groupModels } from "@/utils/model-catalog"
import { DialogConnectProvider } from "./dialog-connect-provider"
import { matchesModelSearch } from "./dialog-select-model-search"
import { SettingsListV2 } from "./settings-v2/parts/list"
import { SettingsRowV2 } from "./settings-v2/parts/row"
import "@opencode-ai/ui/list"
import "@opencode-ai/ui/switch"
import "@opencode-ai/ui/v2/switch-v2"
import "./settings-v2/settings-v2.css"
import "./dialog-manage-models.css"

type ModelItem = ReturnType<ReturnType<typeof useModels>["list"]>[number]
const rowKey = (model: ModelItem) => catalogModelID(catalogModelKey(model))

export function DialogManageModels() {
  return <ManageModelsDialog modern={false} />
}

export function DialogManageModelsV2() {
  return <ManageModelsDialog modern />
}

function ManageModelsDialog(props: { modern: boolean }) {
  const local = useLocal()
  const language = useLanguage()
  const dialog = useDialog()
  const directory = () => decode64(local.slug())
  const connect = () => void dialog.show(() => <DialogConnectProvider directory={directory} />)
  const title = () => language.t("dialog.model.manage")
  const description = () => language.t("dialog.model.manage.description")

  if (props.modern) {
    return (
      <DialogV2 size="large" variant="settings" class="manage-models-dialog">
        <DialogHeader hideClose closeLabel={language.t("common.close")}>
          <DialogTitleGroup title={title()} description={description()} />
          <ButtonV2 variant="neutral" icon="plus" onClick={connect}>
            {language.t("command.provider.connect")}
          </ButtonV2>
        </DialogHeader>
        <DialogBody class="flex min-h-0 flex-1 flex-col">
          <ManageModelsBody modern />
        </DialogBody>
      </DialogV2>
    )
  }

  return (
    <Dialog
      class="manage-models-dialog"
      title={title()}
      description={description()}
      action={
        <Button class="h-7 -my-1 text-14-medium" icon="plus-small" onClick={connect}>
          {language.t("command.provider.connect")}
        </Button>
      }
    >
      <ManageModelsBody modern={false} />
    </Dialog>
  )
}

function ManageModelsBody(props: { modern: boolean }) {
  const models = useModels()
  const catalog = models.catalog
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({ query: "", dragging: false, active: "" })
  let scroll!: HTMLDivElement
  let searchInput: HTMLInputElement | HTMLTextAreaElement

  const query = createMemo(() => state.query.trim())
  const controlsDisabled = () => !!query()
  const groups = createMemo(() =>
    groupModels(models.list(), catalog.order()).flatMap((group) =>
      group.provider ? [{ ...group, provider: group.provider }] : [],
    ),
  )
  const results = createMemo(() => {
    const search = query()
    if (!search) return groups()

    const fuzzy = new Set(
      fuzzysort
        .go(search, models.list(), { keys: ["provider.name", "provider.id", "name", "id"] })
        .map((match) => match.obj),
    )
    return groups().flatMap((group) => {
      if (matchesModelSearch(search, [group.provider.name, group.provider.id])) return [group]
      const items = group.items.filter(
        (model) => matchesModelSearch(search, [model.name, model.id]) || fuzzy.has(model),
      )
      return items.length ? [{ ...group, items }] : []
    })
  })
  const providerIDs = createMemo(() => groups().map((group) => group.provider.id))
  const allGroups = createMemo(() => new Map(groups().map((group) => [group.provider.id, group])))
  const shownGroups = createMemo(() => new Map(results().map((group) => [group.provider.id, group])))
  const visibleRows = createMemo(() =>
    props.modern || !models.ready()
      ? []
      : results().flatMap((group) => (query() || !catalog.collapsed("manage", group.id) ? group.items : [])),
  )
  const active = createMemo(() => {
    const rows = visibleRows()
    const row = rows.find((model) => rowKey(model) === state.active) ?? rows[0]
    return row && rowKey(row)
  })
  const placeholder = () => language.t("dialog.model.search.placeholder")
  const setQuery = (query: string) => {
    setState({ query, active: "" })
    scroll.scrollTop = 0
  }
  const clear = () => {
    setQuery("")
    searchInput?.focus()
  }
  const onSearchKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.metaKey || event.shiftKey) return
    const key = event.ctrlKey ? (event.key === "n" ? "ArrowDown" : event.key === "p" ? "ArrowUp" : "") : event.key
    if (key !== "Enter" && key !== "ArrowDown" && key !== "ArrowUp") return
    const rows = visibleRows()
    const index = rows.findIndex((model) => rowKey(model) === active())
    if (index < 0) return
    event.preventDefault()
    event.stopPropagation()
    if (key === "Enter") {
      const model = catalogModelKey(rows[index])
      models.setVisibility(model, !models.visible(model))
      return
    }
    const next = rowKey(rows[(index + (key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length])
    setState("active", next)
    scroll.querySelector(".manage-models-legacy-row[data-active]")?.scrollIntoView({ block: "nearest" })
  }

  // The dialog sees Escape first; let the pointer sensor cancel without dismissing the dialog.
  createEffect(() => {
    if (!dialog.active) return
    onCleanup(
      dialog.onEscapeKeyDown((event) => {
        if (state.dragging) event.preventDefault()
      }),
    )
  })

  const groupAt = (x: number, y: number) => {
    const group = scroll.ownerDocument.elementFromPoint(x, y)?.closest<HTMLElement>("[data-provider-id]")
    if (!group || !scroll.contains(group)) return
    return group.dataset.providerId
  }
  const collisionDetector: CollisionDetector = (input) => {
    const point = input.dragOperation.position.current
    const id = groupAt(point.x, point.y)
    if (id === undefined || id !== input.droppable.id) return null
    return { id, priority: CollisionPriority.Normal, type: CollisionType.PointerIntersection, value: 1 }
  }

  return (
    <div
      class="manage-models-body min-h-0 flex-1"
      data-dragging={state.dragging ? "" : undefined}
      data-component={props.modern ? undefined : "list"}
    >
      <Show
        when={props.modern}
        fallback={
          <div class="mx-3" data-slot="list-search-wrapper">
            <div data-slot="list-search">
              <div data-slot="list-search-container">
                <Icon name="magnifying-glass" />
                <TextField
                  ref={(element: HTMLInputElement | HTMLTextAreaElement) => (searchInput = element)}
                  variant="ghost"
                  data-slot="list-search-input"
                  class="w-full"
                  value={state.query}
                  onChange={setQuery}
                  onKeyDown={onSearchKeyDown}
                  placeholder={placeholder()}
                  aria-label={placeholder()}
                  spellcheck={false}
                  autocorrect="off"
                  autocomplete="off"
                  autocapitalize="off"
                  autofocus
                />
              </div>
              <Show when={state.query}>
                <IconButton icon="circle-x" variant="ghost" onClick={clear} aria-label={language.t("common.clear")} />
              </Show>
            </div>
          </div>
        }
      >
        <div class="shrink-0 px-4 pt-px pb-3">
          <TextInputV2
            ref={(element) => (searchInput = element)}
            type="search"
            class="!w-full"
            value={state.query}
            onInput={(event) => setQuery(event.currentTarget.value)}
            showClearButton={!!state.query}
            clearLabel={language.t("common.clear")}
            onClearClick={clear}
            placeholder={placeholder()}
            aria-label={placeholder()}
            spellcheck={false}
            autocorrect="off"
            autocomplete="off"
            autocapitalize="off"
            autofocus
          />
        </div>
      </Show>
      <div
        ref={scroll}
        data-slot="manage-models-scroll"
        class={props.modern ? "settings-v2-panel settings-v2-models px-4 py-4" : "manage-models-legacy-scroll px-3"}
      >
        <Show
          when={models.ready()}
          fallback={
            <div class="settings-v2-models-status" role="status">
              {language.t("common.loading")}
              {language.t("common.loading.ellipsis")}
            </div>
          }
        >
          <DragDropProvider
            sensors={[
              PointerSensor.configure({
                activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })],
              }),
            ]}
            modifiers={[RestrictToVerticalAxis]}
            plugins={(defaults) => [
              ...defaults.filter(
                (plugin) => plugin !== Accessibility && plugin !== AutoScroller && plugin !== Feedback,
              ),
              AutoScroller.configure({ acceleration: 18, threshold: { x: 0, y: 0.12 } }),
              Feedback.configure({ dropAnimation: null }),
            ]}
            onDragStart={() => setState("dragging", true)}
            onDragEnd={(event) => {
              setState("dragging", false)
              const from = event.operation.source?.id
              const pointer = event.nativeEvent
              if (
                event.canceled ||
                controlsDisabled() ||
                typeof from !== "string" ||
                !(pointer instanceof PointerEvent) ||
                pointer.type !== "pointerup"
              ) {
                return
              }
              // The last measured collision can be stale during auto-scroll or a quick release.
              const to = groupAt(pointer.clientX, pointer.clientY)
              if (to === undefined || from === to) return
              // Let the drag feedback remove its temporary placeholder before moving the keyed DOM nodes.
              requestAnimationFrame(() => {
                if (!scroll.isConnected || controlsDisabled() || !allGroups().has(from) || !allGroups().has(to)) return
                catalog.move(from, to)
              })
            }}
          >
            <Show
              when={results().length > 0}
              fallback={
                <div class="settings-v2-models-status" role="status">
                  <span>{language.t("dialog.model.empty")}</span>
                  <Show when={props.modern && state.query}>
                    <span class="settings-v2-models-status-filter">&quot;{state.query}&quot;</span>
                  </Show>
                </div>
              }
            >
              <For each={results().map((group) => group.provider.id)}>
                {(id) => (
                  <ManageProvider
                    id={id}
                    modern={props.modern}
                    group={allGroups().get(id)!}
                    items={shownGroups().get(id)?.items ?? []}
                    filtering={controlsDisabled()}
                    canReorder={!controlsDisabled() && providerIDs().length > 1}
                    active={active()}
                    collisionDetector={collisionDetector}
                    onMove={(event) => {
                      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
                      event.preventDefault()
                      event.stopPropagation()
                      if (controlsDisabled() || state.dragging) return
                      const handle = event.currentTarget
                      catalog.move(id, { offset: event.key === "ArrowUp" ? -1 : 1 })
                      handle.focus({ preventScroll: true })
                      handle.scrollIntoView({ block: "nearest", inline: "nearest" })
                    }}
                    onToggle={(shift) => {
                      if (controlsDisabled()) return
                      catalog.toggle("manage", `provider:${id}`, shift ? groups().map((group) => group.id) : undefined)
                    }}
                  />
                )}
              </For>
            </Show>
          </DragDropProvider>
        </Show>
      </div>
    </div>
  )
}

function ManageProvider(props: {
  id: string
  modern: boolean
  group: { provider: { name: string }; items: ModelItem[] }
  items: ModelItem[]
  filtering: boolean
  canReorder: boolean
  active?: string
  collisionDetector: CollisionDetector
  onMove: (event: KeyboardEvent & { currentTarget: HTMLButtonElement }) => void
  onToggle: (shift: boolean) => void
}) {
  const models = useModels()
  const language = useLanguage()
  const rowsId = createUniqueId()
  const name = () => props.group.provider.name
  const expanded = () => props.filtering || !models.catalog.collapsed("manage", `provider:${props.id}`)
  const reorderLabel = () => language.t("dialog.model.provider.reorder", { provider: name() })
  const disclosureLabel = () =>
    language.t(expanded() ? "dialog.model.group.collapse" : "dialog.model.group.expand", { provider: name() })
  const draggable = useDraggable({
    id: props.id,
    get disabled() {
      return !props.canReorder
    },
  })
  const droppable = useDroppable({
    id: props.id,
    get disabled() {
      return !props.canReorder
    },
    collisionDetector: props.collisionDetector,
  })
  const rows = () => (
    <For each={props.items}>
      {(model) => <ManageModelRow model={model} modern={props.modern} active={props.active === rowKey(model)} />}
    </For>
  )

  return (
    <div
      ref={(element) => {
        draggable.ref(element)
        droppable.ref(element)
      }}
      data-component={props.modern ? "settings-models-provider" : undefined}
      data-provider-id={props.id}
      data-drop-target={droppable.isDropTarget() && !draggable.isDragSource() ? "" : undefined}
      class={props.modern ? "settings-v2-section" : "manage-models-legacy-group"}
    >
      <div class={props.modern ? "settings-v2-models-group-header" : "manage-models-legacy-header"}>
        <button
          ref={draggable.handleRef}
          type="button"
          class="manage-models-icon manage-models-handle"
          aria-label={reorderLabel()}
          title={reorderLabel()}
          disabled={!props.canReorder}
          onKeyDown={props.onMove}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
            <path d="M5 3h2v2H5zm4 0h2v2H9zM5 7h2v2H5zm4 0h2v2H9zm-4 4h2v2H5zm4 0h2v2H9z" />
          </svg>
        </button>
        <h3 class="flex min-w-0 flex-1 items-center gap-2 mx-2">
          <ProviderIcon id={props.id} width={16} height={16} class="shrink-0" />
          <bdi class={props.modern ? "settings-v2-section-title truncate" : "truncate"}>{name()}</bdi>
        </h3>
        <div class="shrink-0 me-2">
          <ModelVisibility
            label={name()}
            title={language.t("dialog.model.manage.provider.toggle", { provider: name() })}
            checked={props.group.items.every((model) => models.visible(catalogModelKey(model)))}
            onChange={(checked) =>
              batch(() => props.group.items.forEach((model) => models.setVisibility(catalogModelKey(model), checked)))
            }
          />
        </div>
        <button
          type="button"
          class="manage-models-icon"
          aria-expanded={expanded()}
          aria-controls={rowsId}
          aria-label={disclosureLabel()}
          title={disclosureLabel()}
          disabled={props.filtering}
          onClick={(event) => props.onToggle(event.shiftKey)}
        >
          <span class="manage-models-chevron" data-expanded={expanded() ? "" : undefined}>
            <Icon name="chevron-down" size="small" />
          </span>
        </button>
      </div>
      <div id={rowsId} hidden={!expanded()}>
        <Show when={expanded()}>
          <Show when={props.modern} fallback={rows()}>
            <SettingsListV2>{rows()}</SettingsListV2>
          </Show>
        </Show>
      </div>
    </div>
  )
}

function ManageModelRow(props: { model: ModelItem; modern: boolean; active: boolean }) {
  const models = useModels()
  const language = useLanguage()
  const visibilityID = createUniqueId()
  const key = () => catalogModelKey(props.model)
  const visible = () => models.visible(key())
  const favorite = () => models.catalog.favorite.has(key())
  const favoriteLabel = () => {
    const model = props.model.name
    if (favorite()) {
      return language.t(visible() ? "dialog.model.favorite.remove" : "dialog.model.favorite.removeHidden", { model })
    }
    return language.t(visible() ? "dialog.model.favorite.add" : "dialog.model.favorite.addHidden", { model })
  }
  const title = () => (
    <div class="flex min-w-0 items-center gap-2">
      <button
        type="button"
        class="manage-models-icon manage-models-star"
        aria-label={favoriteLabel()}
        title={favoriteLabel()}
        aria-pressed={favorite()}
        onClick={() => models.catalog.favorite.toggle(key())}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="m8 1.8 1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6L8 1.8Z"
            stroke="currentColor"
            stroke-linejoin="round"
            fill={favorite() ? "currentColor" : "none"}
          />
        </svg>
      </button>
      <Show when={!props.modern} fallback={<bdi class="truncate">{props.model.name}</bdi>}>
        <label for={visibilityID} class="min-w-0 cursor-pointer truncate">
          <bdi>{props.model.name}</bdi>
        </label>
      </Show>
    </div>
  )
  const visibility = () => (
    <ModelVisibility
      id={visibilityID}
      label={props.model.name}
      checked={visible()}
      onChange={(checked) => models.setVisibility(key(), checked)}
    />
  )

  if (props.modern) {
    return (
      <SettingsRowV2 title={title()} description="">
        {visibility()}
      </SettingsRowV2>
    )
  }
  return (
    <div class="manage-models-legacy-row" data-active={props.active ? "" : undefined}>
      {title()}
      {visibility()}
    </div>
  )
}

function ModelVisibility(props: {
  id?: string
  label: string
  title?: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <Switch data-component="switch" title={props.title} checked={props.checked} onChange={props.onChange}>
      <Switch.Input
        id={props.id}
        data-slot="switch-input"
        aria-label={props.label}
        style={{ inset: "0", width: "100%", height: "100%", margin: 0, clip: "auto", "clip-path": "none", opacity: 0 }}
      />
      <Switch.Control data-slot="switch-control">
        <Switch.Thumb data-slot="switch-thumb" />
      </Switch.Control>
    </Switch>
  )
}
