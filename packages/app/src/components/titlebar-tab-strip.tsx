import { createEffect, createMemo, createResource, createRoot, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { DragDropProvider, PointerSensor } from "@dnd-kit/solid"
import { isSortable, useSortable } from "@dnd-kit/solid/sortable"
import { Accessibility, AutoScroller, DragDropManager, Feedback, PointerActivationConstraints } from "@dnd-kit/dom"
import { RestrictToHorizontalAxis, RestrictToVerticalAxis } from "@dnd-kit/abstract/modifiers"
import { RestrictToElement } from "@dnd-kit/dom/modifiers"
import { arrayMove } from "@dnd-kit/helpers"
import { tabHref, tabKey, type SessionTab, type Tab } from "@/context/tabs"
import { ServerConnection } from "@/context/server"
import { DraftTabItem, TabNavItem, type TabGroupMenuProps } from "@/components/titlebar-tab-nav"
import { useGlobal, type ServerCtx } from "@/context/global"
import { useLanguage } from "@/context/language"
import { useCommand } from "@/context/command"
import { useTabs } from "@/context/tabs"
import { createTabPromptState } from "@/context/prompt"
import { createDraftPromptSession } from "@/context/prompt-state"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { showToast } from "@/utils/toast"
import { canStartTabDrag, isTabCloseTarget } from "./titlebar-tab-gesture"
import { adjacentTabKey, mergeVisibleTabOrder } from "./titlebar-tab-order"
import { distributeTabWidths } from "./titlebar-tab-width"
import type { Session } from "@opencode-ai/sdk/v2"
import type { TabContent } from "@/context/settings"
import { displayName, projectForSessionPresentation } from "@/pages/layout/helpers"
import { getProjectAvatarVariant } from "@/context/layout"
import { pathKey } from "@/utils/path-key"
import { entryKey, groupColor, groupForTab, type TabEntry, type TabGroup } from "@/context/tab-groups"
import { TabGroupMenu, TitlebarTabGroup } from "./titlebar-tab-group"
import { startGroupDrag } from "./titlebar-tab-group-drag"
import { draftTitle } from "./draft-title"
import { tabSubtitle } from "./titlebar-tab-subtitle"

type RowProps = {
  grouped: boolean
  group?: TabGroup
  onSession?: (session: Session | undefined) => void
  interactions: TabGroupMenuProps
}

function SessionTabSlot(
  props: RowProps & {
    tab: SessionTab
    id: string
    index: () => number
    active: () => boolean
    forceTruncate: boolean
    orientation: "horizontal" | "vertical"
    content: TabContent
    session: () => Session | undefined
    fallbackTitle?: string
    fallbackDirectory?: string
    onRename: (title: string) => Promise<void>
    onNavigate: (element: HTMLDivElement) => void
    onClose: () => void
  },
) {
  const sortable = useSortable({
    get id() {
      return props.id
    },
    get index() {
      return props.index()
    },
    get plugins() {
      return props.grouped ? [] : undefined
    },
    get disabled() {
      return !!props.group?.collapsed
    },
  })
  let ref!: HTMLDivElement

  return (
    <div
      ref={sortable.ref}
      data-titlebar-tab-slot
      data-tab-row={props.id}
      data-tab-key={props.id}
      data-group-id={props.group?.id}
      hidden={props.group?.collapsed}
      style={{ "--tab-group-color": props.group && groupColor(props.group.color) }}
      data-active={props.active()}
      data-orientation={props.orientation}
      class="relative flex min-w-7 shrink-0"
    >
      <TabNavItem
        {...props.interactions}
        ref={(el) => {
          ref = el
        }}
        href={tabHref(props.tab)}
        server={props.tab.server}
        session={props.session}
        fallbackTitle={props.fallbackTitle}
        fallbackDirectory={props.fallbackDirectory}
        orientation={props.orientation}
        content={props.content}
        onRename={props.onRename}
        onNavigate={() => props.onNavigate(ref)}
        onClose={props.onClose}
        active={props.active()}
        forceTruncate={props.forceTruncate}
        dragging={sortable.isDragSource()}
      />
    </div>
  )
}

function SessionTabEntry(
  props: RowProps & {
    tab: SessionTab
    id: string
    index: () => number
    active: () => boolean
    forceTruncate: boolean
    orientation: "horizontal" | "vertical"
    content: TabContent
    serverCtx: () => ServerCtx | undefined
    onVisibleChange: (visible: boolean) => void
    onNavigate: (element: HTMLDivElement) => void
    onClose: () => void
  },
) {
  const tabs = useTabs()
  const language = useLanguage()
  const sdk = createMemo(() => props.serverCtx()?.sdk ?? null)
  const cachedSession = createMemo(() => props.serverCtx()?.sync.session.peek(props.tab.sessionId))
  const persisted = createMemo(() => tabs.info[props.id])
  const [loadedSession] = createResource(
    () => {
      const ctx = props.serverCtx()
      return ctx ? { id: props.tab.sessionId, ctx } : null
    },
    ({ id, ctx }) => ctx.sync.session.resolve(id).catch(() => undefined),
  )
  const session = createMemo(() => cachedSession() ?? loadedSession())
  const missingSession = createMemo(() => !!props.serverCtx() && !loadedSession.loading && !session())
  const visible = createMemo(() => !!session() || missingSession() || !!persisted()?.title)
  let prefetched = false

  const rename = async (title: string) => {
    const value = session()
    const ctx = props.serverCtx()
    if (!value || !ctx) return

    ctx.sync.session.remember({ ...value, title })
    try {
      await ctx.sdk.api.session.rename({ sessionID: value.id, title })
    } catch (err) {
      const current = session()
      const currentCtx = props.serverCtx()
      if (current && currentCtx) currentCtx.sync.session.remember({ ...current, title: value.title })
      showToast({
        title: language.t("common.requestFailed"),
        description: err instanceof Error ? err.message : undefined,
      })
    }
  }

  createEffect(() => props.onVisibleChange(visible()))
  createEffect(() => props.onSession?.(session()))
  onCleanup(() => props.onSession?.(undefined))

  createEffect(() => {
    const ctx = props.serverCtx()
    const value = session()
    if (!ctx || !value || prefetched) return
    prefetched = true
    createRoot((dispose) => {
      try {
        void ctx.sync
          .ensureDirSyncContext(value.directory)
          .session.sync(value.id)
          .catch(() => {})
          .finally(dispose)
      } catch {
        dispose()
      }
    })
  })

  createEffect(() => {
    const value = session()
    if (!value) return
    tabs.rememberSessionInfo(props.tab, value)
    const current = sdk()
    if (!current) return
    createTabPromptState(tabs, props.tab, current.scope, {
      dir: base64Encode(value.directory),
      id: value.id,
    })
  })

  return (
    <Show when={visible()}>
      <SessionTabSlot
        grouped={props.grouped}
        group={props.group}
        interactions={props.interactions}
        tab={props.tab}
        id={props.id}
        index={props.index}
        active={props.active}
        forceTruncate={props.forceTruncate}
        orientation={props.orientation}
        content={props.content}
        session={session}
        fallbackTitle={persisted()?.title ?? (missingSession() ? language.t("session.tab.unknown") : undefined)}
        fallbackDirectory={persisted()?.directory}
        onRename={rename}
        onNavigate={props.onNavigate}
        onClose={props.onClose}
      />
    </Show>
  )
}

function DraftTabSlot(
  props: RowProps & {
    tab: Extract<Tab, { type: "draft" }>
    id: string
    index: () => number
    active: () => boolean
    title: string
    subtitle?: string
    orientation: "horizontal" | "vertical"
    content: TabContent
    onNavigate: (element: HTMLDivElement) => void
    onClose: () => void
  },
) {
  const sortable = useSortable({
    get id() {
      return props.id
    },
    get index() {
      return props.index()
    },
    get plugins() {
      return props.grouped ? [] : undefined
    },
    get disabled() {
      return !!props.group?.collapsed
    },
  })
  let ref!: HTMLDivElement

  return (
    <div
      ref={sortable.ref}
      data-titlebar-tab-slot
      data-tab-row={props.id}
      data-tab-key={props.id}
      data-group-id={props.group?.id}
      hidden={props.group?.collapsed}
      style={{ "--tab-group-color": props.group && groupColor(props.group.color) }}
      data-active={props.active()}
      data-orientation={props.orientation}
      class="relative flex min-w-7 shrink-0"
    >
      <DraftTabItem
        {...props.interactions}
        ref={(el) => {
          ref = el
        }}
        href={tabHref(props.tab)}
        title={props.title}
        subtitle={props.subtitle}
        orientation={props.orientation}
        content={props.content}
        onNavigate={() => props.onNavigate(ref)}
        onClose={props.onClose}
        active={props.active()}
        dragging={sortable.isDragSource()}
      />
    </div>
  )
}

function GroupSlot(props: Parameters<typeof TitlebarTabGroup>[0]) {
  const sortable = useSortable({ id: props.group.id, index: 0, plugins: [] })
  return (
    <div
      ref={sortable.ref}
      data-tab-row={props.group.id}
      data-titlebar-tab-group
      data-group-id={props.group.id}
      style={{ "--tab-group-color": groupColor(props.group.color) }}
      class="relative flex min-w-0 shrink-0"
    >
      <TitlebarTabGroup {...props} dragging={sortable.isDragSource()} />
    </div>
  )
}

export function TitlebarTabStrip(props: {
  tabs: Tab[]
  currentTab: () => Tab | undefined
  forceTruncate: boolean
  orientation: "horizontal" | "vertical"
  content: TabContent
  onNavigate: (tab: Tab, el?: HTMLDivElement) => void
  onClose: (tab: Tab) => void
  onReorder: (keys: string[]) => void
  onNewTab: (group: string) => void
  onOverflowChange: (overflowing: boolean) => void
}) {
  const global = useGlobal()
  const tabs = useTabs()
  const language = useLanguage()
  const command = useCommand()
  let stripRef!: HTMLDivElement
  let scrollRef!: HTMLDivElement
  let listRef!: HTMLDivElement
  let spacer: HTMLElement | null = null
  let observer: ResizeObserver | undefined
  let resizeFrame: number | undefined
  let dragging = false
  let groupDrag: ReturnType<typeof startGroupDrag>
  let cancelSettlement: (() => void) | undefined
  let settlementVersion: string | undefined
  let dragVersion: string | undefined
  const [projected, setProjected] = createSignal<TabEntry[]>()
  const [selection, setSelection] = createStore({
    keys: [] as string[],
    anchor: undefined as string | undefined,
    target: "",
    editor: "",
  })
  const [sessions, setSessions] = createStore<Record<string, Session | undefined>>({})
  const measured = new Set<HTMLElement>()
  const [visibility, setVisibility] = createStore<Record<string, boolean>>({})
  const visibleTabs = createMemo(() => props.tabs.filter((tab) => tab.type === "draft" || visibility[tabKey(tab)]))
  const visibleTabIds = () => visibleTabs().map(tabKey)
  const groups = createMemo(() => tabs.entries.filter((entry): entry is TabGroup => entry.type === "group"))
  const displayed = createMemo(() => {
    const rows = new Map<string, { group?: TabGroup; tab?: Tab }>()
    for (const entry of projected() ?? tabs.entries) {
      if (entry.type === "group") {
        rows.set(entry.id, { group: entry })
        for (const tab of entry.tabs) rows.set(tabKey(tab), { tab, group: entry })
      } else rows.set(tabKey(entry), { tab: entry })
    }
    return rows
  })
  const vertical = () => props.orientation === "vertical"
  // Reactive provider configuration must not replace the manager retained by sortable items.
  const manager = new DragDropManager()
  // Measure the new layout after Solid has applied the keyed projection, not
  // inside the Solid provider's batching of onDragMove.
  onCleanup(
    manager.monitor.addEventListener("dragmove", (event) => {
      groupDrag?.move(setProjected, event.to ?? event.operation.position.current)
    }),
  )
  const clearSelection = () => setSelection({ keys: [], anchor: undefined, target: "" })
  const cancelVisualSettlement = () => {
    cancelSettlement?.()
    cancelSettlement = undefined
    settlementVersion = undefined
  }
  const dismissOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    if (!selection.target && selection.keys.length) clearSelection()
    if (groupDrag) {
      event.preventDefault()
      manager.actions.stop({ canceled: true, event })
    }
  }
  const dismissOutside = (event: PointerEvent) => {
    // The menu owns dismissal while open, including its portaled submenu.
    if (selection.target || !selection.keys.length || event.composedPath().includes(stripRef)) return
    clearSelection()
  }
  document.addEventListener("keydown", dismissOnEscape, true)
  document.addEventListener("pointerdown", dismissOutside, true)
  window.addEventListener("resize", cancelVisualSettlement)
  onCleanup(() => {
    document.removeEventListener("keydown", dismissOnEscape, true)
    document.removeEventListener("pointerdown", dismissOutside, true)
    window.removeEventListener("resize", cancelVisualSettlement)
    cancelVisualSettlement()
    groupDrag?.dispose()
    manager.destroy()
  })
  const version = createMemo(() => JSON.stringify([tabs.entries, visibleTabIds(), props.orientation, props.content]))
  createEffect(
    on(
      version,
      (value) => {
        if (dragVersion !== undefined && value !== dragVersion) manager.actions.stop({ canceled: true })
        if (settlementVersion !== undefined && value !== settlementVersion) cancelVisualSettlement()
      },
      { defer: true },
    ),
  )

  const rangeOrder = () => visibleTabIds().filter((id) => !displayed().get(id)?.group?.collapsed)
  const selected = () => selection.keys.filter((id) => rangeOrder().includes(id))
  const menuKeys = (id: string) => new Set(selection.target === id && selected().includes(id) ? selected() : [id])
  function press(id: string, event: MouseEvent) {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      event.preventDefault()
      const order = rangeOrder()
      const current = props.currentTab()
      const anchor = order.indexOf(selection.anchor ?? (current ? tabKey(current) : ""))
      const clicked = order.indexOf(id)
      if (event.shiftKey && anchor >= 0 && clicked >= 0) {
        setSelection("keys", order.slice(Math.min(anchor, clicked), Math.max(anchor, clicked) + 1))
        setSelection("anchor", order[anchor])
        return true
      }
      const keys = selected()
      setSelection("keys", keys.includes(id) ? keys.filter((key) => key !== id) : [...keys, id])
      setSelection("anchor", id)
      return true
    }
    setSelection({ keys: [], anchor: id })
    return false
  }

  function context(tab: Tab) {
    const conn = global.servers.list().find((conn) => ServerConnection.key(conn) === tab.server)
    if (conn) return global.ensureServerCtx(conn)
  }

  function project(tab: Tab, ctx = context(tab)) {
    if (!ctx) return
    const id = tabKey(tab)
    const session =
      tab.type === "draft"
        ? { projectID: "", directory: tab.directory }
        : (sessions[id] ??
          ctx.sync.session.peek(tab.sessionId) ?? { projectID: "", directory: tabs.info[id]?.directory })
    if (!session.directory) return
    return projectForSessionPresentation(
      { ...session, directory: session.directory },
      ctx.projects.list(),
      () => ctx.sync.data.project,
    )
  }

  function groupByProject(tab: Tab) {
    if (groupForTab(tabs.entries, tabKey(tab))) return
    const match = project(tab)
    if (!match) return
    const keys = tabs.entries.flatMap((entry) => {
      if (entry.type === "group" || entry.server !== tab.server) return []
      const candidate = project(entry)
      return candidate && pathKey(candidate.worktree) === pathKey(match.worktree) ? [tabKey(entry)] : []
    })
    tabs.createGroup(tabKey(tab), new Set(keys), {
      name: displayName(match),
      color: getProjectAvatarVariant(match.icon?.color) as TabGroup["color"],
    })
  }

  command.register("titlebar-tab-cycle", () => [
    {
      id: `tab.prev`,
      category: "tab",
      title: "",
      keybind: `mod+option+ArrowLeft,ctrl+shift+tab`,
      hidden: true,
      onSelect: () => selectAdjacentTab(-1),
    },
    {
      id: `tab.next`,
      category: "tab",
      title: "",
      keybind: `mod+option+ArrowRight,ctrl+tab`,
      hidden: true,
      onSelect: () => selectAdjacentTab(1),
    },
  ])

  function selectAdjacentTab(offset: -1 | 1) {
    const current = props.currentTab()
    const key = adjacentTabKey(visibleTabIds(), current ? tabKey(current) : undefined, offset)
    const next = props.tabs.find((tab) => tabKey(tab) === key)
    if (next) props.onNavigate(next)
  }

  function refreshOverflow() {
    if (!scrollRef) return
    props.onOverflowChange(!vertical() && scrollRef.scrollWidth > scrollRef.clientWidth)
  }

  function resizeTabs() {
    if (!stripRef || dragging || vertical()) return
    const slots = Array.from(listRef.querySelectorAll<HTMLElement>("[data-tab-row]:not([hidden])"))
    const sizes = slots.map((slot) => slot.querySelector<HTMLElement>("[data-titlebar-tab-size]")!)
    const minimum = slots.find((slot) => slot.hasAttribute("data-tab-key"))
    const minWidth = minimum ? parseFloat(getComputedStyle(minimum).minWidth) : 28
    const gap = parseFloat(getComputedStyle(listRef).columnGap) || 0
    const gaps = Math.max(0, slots.length - 1) * gap
    // The spacer is unused tab capacity, including when the strip is currently compact.
    const available =
      parseFloat(getComputedStyle(stripRef).width) + (spacer ? parseFloat(getComputedStyle(spacer).width) : 0)
    // Preserve full glyphs at natural width; round shrinking caps down to layout units.
    const natural = sizes.map((size) => Math.ceil(parseFloat(getComputedStyle(size).width) * 64) / 64)
    const rowMinimums = slots.map((slot) => {
      const size = slot.querySelector<HTMLElement>("[data-titlebar-tab-group-min-size]")
      return size ? Math.ceil(parseFloat(getComputedStyle(size).width) * 64) / 64 : minWidth
    })
    const widths = distributeTabWidths(natural, available - gaps, minWidth, rowMinimums).map(
      (width) => Math.floor(width * 64) / 64,
    )
    const width = `${Math.min(
      available,
      widths.reduce((sum, width) => sum + width, gaps),
    )}px`

    for (const size of measured) {
      if (sizes.includes(size)) continue
      observer?.unobserve(size)
      measured.delete(size)
    }
    for (const size of sizes) {
      if (measured.has(size)) continue
      observer?.observe(size, { box: "border-box" })
      measured.add(size)
    }
    slots.forEach((slot, index) => {
      const width = `${widths[index]}px`
      if (slot.style.width !== width) slot.style.width = width
      const shrunk = String(widths[index] < natural[index])
      if (slot.dataset.shrunk !== shrunk) slot.dataset.shrunk = shrunk
    })
    if (stripRef.style.width !== width) stripRef.style.width = width
  }

  function scheduleResize() {
    if (vertical() || resizeFrame !== undefined) return
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = undefined
      refreshOverflow()
      resizeTabs()
    })
  }

  createEffect(() => {
    if (vertical()) {
      stripRef.style.removeProperty("width")
      for (const slot of listRef.querySelectorAll<HTMLElement>("[data-tab-row]")) {
        slot.style.removeProperty("width")
        delete slot.dataset.shrunk
      }
      props.onOverflowChange(false)
      return
    }
    spacer =
      stripRef.closest("[data-titlebar-tabs-host]")?.querySelector<HTMLElement>("[data-titlebar-tabs-spacer]") ?? null
    observer = new ResizeObserver(scheduleResize)
    for (const element of [stripRef, scrollRef, listRef, spacer]) {
      if (element) observer.observe(element)
    }
    scheduleResize()
    onCleanup(() => {
      observer?.disconnect()
      observer = undefined
      measured.clear()
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
      resizeFrame = undefined
    })
  })

  createEffect(() => {
    version()
    props.content
    scheduleResize()
  })

  createEffect(() => {
    const current = props.currentTab()
    visibleTabIds()
    props.orientation
    props.content
    if (!current) return
    const key = tabKey(current)
    const frame = requestAnimationFrame(() => {
      if (dragging) return
      const slot = Array.from(listRef.querySelectorAll<HTMLElement>("[data-titlebar-tab-slot]:not([hidden])")).find(
        (item) => item.dataset.tabKey === key,
      )
      if (!slot) return
      const row = slot.getBoundingClientRect()
      const view = scrollRef.getBoundingClientRect()
      if (vertical()) {
        scrollRef.scrollTop += row.top < view.top ? row.top - view.top : Math.max(0, row.bottom - view.bottom)
        return
      }
      scrollRef.scrollLeft += row.left < view.left ? row.left - view.left : Math.max(0, row.right - view.right)
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  return (
    <div
      data-slot="titlebar-tabs"
      data-orientation={props.orientation}
      data-content={props.content}
      class="relative min-w-0"
      ref={stripRef}
    >
      <div
        data-slot="titlebar-tabs-scroll"
        class="flex min-w-0 flex-row items-center gap-1.5 overflow-x-auto no-scrollbar [app-region:no-drag]"
        ref={scrollRef}
        onScroll={() => groupDrag?.move(setProjected)}
      >
        <DragDropProvider
          manager={manager}
          sensors={[
            PointerSensor.configure({
              activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })],
              preventActivation: (event) =>
                !canStartTabDrag(event.pointerType) ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                isTabCloseTarget(event.target) ||
                (event.target instanceof Element &&
                  !!event.target.closest('[contenteditable="true"], [data-no-tab-drag]')),
            }),
          ]}
          modifiers={[
            vertical() ? RestrictToVerticalAxis : RestrictToHorizontalAxis,
            RestrictToElement.configure({ element: () => listRef }),
          ]}
          plugins={(defaults) => [
            ...defaults.filter((plugin) => plugin !== Accessibility),
            AutoScroller.configure({ acceleration: 8, threshold: vertical() ? { x: 0, y: 0.1 } : { x: 0.05, y: 0 } }),
            Feedback.configure({ dropAnimation: null, feedback: () => (groups().length ? "none" : "default") }),
          ]}
          onDragStart={(event) => {
            cancelVisualSettlement()
            dragging = true
            const source = event.operation.source
            if (!source) return
            dragVersion = version()
            if (groups().length) {
              groupDrag = startGroupDrag(
                listRef,
                scrollRef,
                tabs.entries.slice(),
                String(source.id),
                vertical(),
                event.operation.position.initial,
              )
              setSelection("editor", "")
              // The distance sensor starts the drag on this event without emitting dragmove.
              if (event.nativeEvent instanceof PointerEvent) {
                groupDrag?.move(setProjected, { x: event.nativeEvent.clientX, y: event.nativeEvent.clientY })
              }
            }
            const tab = props.tabs.find((item) => tabKey(item) === source.id.toString())
            if (!tab) return
            const tabEl = source.element?.querySelector<HTMLDivElement>("[data-titlebar-tab]")
            props.onNavigate(tab, tabEl ?? undefined)
          }}
          onDragEnd={(event) => {
            dragging = false
            scheduleResize()
            const valid = !event.canceled && dragVersion === version()
            const invalidated = dragVersion !== version()
            dragVersion = undefined
            if (groupDrag) {
              const drag = groupDrag
              groupDrag = undefined
              drag.restoreProjectedDOM()
              if (invalidated) {
                setProjected(undefined)
                drag.dispose()
                return
              }
              if (valid && projected()) tabs.commitOrganization(drag.result)
              setProjected(undefined)
              cancelSettlement = drag.settle(valid, resizeTabs)
              settlementVersion = version()
              return
            }
            const current = visibleTabIds()
            const source = event.operation.source
            if (!valid || !isSortable(source)) return

            const { initialIndex, index } = source
            if (initialIndex !== index) {
              props.onReorder(
                mergeVisibleTabOrder(
                  props.tabs.map(tabKey),
                  current,
                  arrayMove(current, source.initialIndex, source.index),
                ),
              )
            }
          }}
        >
          <div data-titlebar-tab-list class="relative flex w-full min-w-0 flex-row items-center" ref={listRef}>
            <For each={[...displayed().keys()]}>
              {(id) => {
                const row = () => displayed().get(id)
                const group = () => row()?.group
                return (
                  <Show
                    when={row()?.tab}
                    keyed
                    fallback={
                      <Show when={group()}>
                        {(group) => (
                          <GroupSlot
                            group={group()}
                            count={group().tabs.length}
                            active={group().tabs.some((tab) => tab === props.currentTab())}
                            dragging={false}
                            editorOpen={selection.editor === id}
                            onEditorOpen={(open) => {
                              if (open || selection.editor === id) setSelection("editor", open ? id : "")
                            }}
                            onToggle={() => tabs.editGroup(id, { collapsed: !group().collapsed })}
                            onEdit={(patch) => tabs.editGroup(id, patch)}
                            onNewTab={() => {
                              setSelection("editor", "")
                              props.onNewTab(id)
                            }}
                            onUngroup={() => {
                              setSelection("editor", "")
                              tabs.ungroup(id)
                            }}
                            onClose={() => {
                              setSelection("editor", "")
                              tabs.closeGroup(id)
                            }}
                          />
                        )}
                      </Show>
                    }
                  >
                    {(tab) => {
                      const visibleIndex = () => visibleTabs().findIndex((item) => tabKey(item) === id)
                      useTabShortcut(visibleIndex, () => props.onNavigate(tab))
                      const serverCtx = createMemo(() => context(tab))
                      const interactions: TabGroupMenuProps = {
                        onPress: (event) => press(id, event),
                        onMenuOpenChange: (open) => {
                          if (!open) {
                            if (selection.target === id) clearSelection()
                            return
                          }
                          if (!selected().includes(id)) setSelection({ keys: [], anchor: id })
                          setSelection("target", id)
                        },
                        get selected() {
                          return selected().includes(id)
                        },
                        get groupMenu() {
                          const keys = () => menuKeys(id)
                          return (
                            <TabGroupMenu
                              groups={groups()}
                              count={keys().size}
                              memberOf={(groupID) =>
                                [...keys()].every((key) => groupForTab(tabs.entries, key)?.id === groupID)
                              }
                              removable={[...keys()].some((key) => !!groupForTab(tabs.entries, key))}
                              byProject={!group() && project(tab, serverCtx()) ? () => groupByProject(tab) : undefined}
                              onCreate={() => {
                                const groupID = tabs.createGroup(id, keys(), { name: "", color: "blue" })
                                // Let the menu finish restoring focus before focusing the new editor.
                                requestAnimationFrame(() =>
                                  requestAnimationFrame(() => {
                                    if (listRef.isConnected) setSelection("editor", groupID)
                                  }),
                                )
                              }}
                              onMove={(id) => tabs.moveToGroup(id, keys())}
                              onRemove={() => tabs.removeFromGroups(keys())}
                            />
                          )
                        },
                      }

                      if (tab.type === "session") {
                        return (
                          <SessionTabEntry
                            tab={tab}
                            grouped={groups().length > 0}
                            group={group()}
                            interactions={interactions}
                            onSession={(value) => setSessions(id, value)}
                            id={id}
                            index={visibleIndex}
                            active={() => props.currentTab() === tab}
                            forceTruncate={props.forceTruncate}
                            orientation={props.orientation}
                            content={props.content}
                            serverCtx={serverCtx}
                            onVisibleChange={(visible) => setVisibility(id, visible)}
                            onNavigate={(element) => props.onNavigate(tab, element)}
                            onClose={() => props.onClose(tab)}
                          />
                        )
                      }

                      const prompt = tabs.state(tab, "prompt", () => createDraftPromptSession(tab.draftID))
                      const title = createMemo(() => (prompt.ready() ? draftTitle(prompt.current()) : undefined))
                      const subtitle = createMemo(() => {
                        if (props.content !== "two-line") return
                        const ctx = serverCtx()
                        return tabSubtitle(
                          tab.worktree === "main"
                            ? { ...tab, projectID: ctx?.sync.project.idForDirectory(tab.directory) }
                            : tab,
                          ctx?.projects.list() ?? [],
                          ctx?.sync.data.project ?? [],
                          ctx?.sync.gitCheckouts(),
                          ctx?.sync.gitCheckoutPathStyle(),
                          ctx?.presentation()({
                            projectID:
                              tab.worktree === "main" ? (ctx.sync.project.idForDirectory(tab.directory) ?? "") : "",
                            directory: tab.directory,
                          }),
                        )
                      })

                      return (
                        <DraftTabSlot
                          tab={tab}
                          grouped={groups().length > 0}
                          group={group()}
                          interactions={interactions}
                          id={id}
                          index={visibleIndex}
                          active={() => props.currentTab() === tab}
                          title={title() ?? language.t("command.session.new")}
                          orientation={props.orientation}
                          content={props.content}
                          subtitle={subtitle()}
                          onNavigate={(element) => props.onNavigate(tab, element)}
                          onClose={() => props.onClose(tab)}
                        />
                      )
                    }}
                  </Show>
                )
              }}
            </For>
          </div>
        </DragDropProvider>
      </div>
      <div
        data-slot="titlebar-tabs-fade-left"
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-[linear-gradient(to_right,var(--v2-background-bg-deep),transparent)]"
      />
      <div
        data-slot="titlebar-tabs-fade-right"
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-[linear-gradient(to_left,var(--v2-background-bg-deep),transparent)]"
      />
    </div>
  )
}

function useTabShortcut(index: () => number, onSelect: () => void) {
  const command = useCommand()

  command.register(() => {
    const number = index() + 1
    if (number < 1 || number > 9) return []
    return [
      {
        id: `tab.${number}`,
        category: "tab",
        title: "",
        keybind: `mod+${number}`,
        hidden: true,
        onSelect,
      },
    ]
  })
}
