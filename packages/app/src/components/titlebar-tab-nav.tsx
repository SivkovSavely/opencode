import { createEffect, createMemo, createSignal, onCleanup, onMount, Show, type JSX, type Ref } from "solid-js"
import { createStore } from "solid-js/store"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMutation } from "@tanstack/solid-query"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { ServerConnection, serverName } from "@/context/server"
import { displayName } from "@/pages/layout/helpers"
import { SessionTabAvatar, SessionTabAvatarView } from "@/pages/layout/session-tab-avatar"
import type { Session } from "@opencode-ai/sdk/v2"
import type { TabContent } from "@/context/settings"
import { canOpenTabRename, forwardTabRef } from "./titlebar-tab-gesture"
import { TabPreviewPopover } from "./titlebar-tab-popover"
import { tabSubtitle } from "./titlebar-tab-subtitle"
import "./titlebar-tab-nav.css"

// MouseEvent.button uses 1 for the middle/wheel button.
const MIDDLE_MOUSE_BUTTON = 1

export type TabGroupMenuProps = {
  onPress?: (event: MouseEvent) => boolean
  onMenuOpenChange?: (open: boolean) => void
  groupMenu?: JSX.Element
  selected?: boolean
}

export function TabNavItem(props: {
  ref?: Ref<HTMLDivElement>
  href: string
  server: ServerConnection.Key
  session: () => Session | undefined
  fallbackTitle?: string
  fallbackDirectory?: string
  fallbackProjectID?: string
  orientation: "horizontal" | "vertical"
  content: TabContent
  onRename: (title: string) => Promise<void>
  onClose: () => void
  onNavigate: () => void
  active?: boolean
  forceTruncate?: boolean
  suppressNavigation?: () => boolean
  dragging?: boolean
  pressed?: boolean
  hidden?: boolean
  onPress?: TabGroupMenuProps["onPress"]
  onMenuOpenChange?: TabGroupMenuProps["onMenuOpenChange"]
  groupMenu?: TabGroupMenuProps["groupMenu"]
  selected?: boolean
}) {
  const language = useLanguage()
  const [menu, setMenu] = createStore({ open: false, rename: false })
  const [editing, setEditing] = createSignal(false)
  let tabRoot!: HTMLDivElement
  let titleEl!: HTMLSpanElement
  const rename = createMutation(() => ({ mutationFn: props.onRename }))

  const closeTab = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    props.onClose()
  }
  const global = useGlobal()
  const serverCtx = createMemo(() => {
    const conn = global.servers.list().find((item) => ServerConnection.key(item) === props.server)
    if (conn) return global.ensureServerCtx(conn)
  })
  createEffect(() => {
    if (props.active || props.session() || !props.fallbackDirectory) return
    serverCtx()?.sync.prefetchGitCheckouts(props.fallbackDirectory, props.fallbackProjectID)
  })
  const project = createMemo(() => {
    const session = props.session()
    const directory = session?.directory ?? props.fallbackDirectory
    if (!directory) return
    const ctx = serverCtx()
    if (!ctx) return
    return ctx.presentation()(session ?? { projectID: props.fallbackProjectID ?? "", directory })
  })
  const title = createMemo(() => props.session()?.title ?? props.fallbackTitle)

  const projectName = createMemo(() => {
    const directory = props.session()?.directory ?? props.fallbackDirectory
    if (!directory) return
    return displayName(project() ?? { worktree: directory })
  })
  const subtitle = createMemo(() => {
    if (props.content !== "two-line") return
    const session = props.session()
    const directory = session?.directory ?? props.fallbackDirectory
    if (!directory) return
    const ctx = serverCtx()
    return tabSubtitle(
      { directory, projectID: session?.projectID ?? props.fallbackProjectID },
      ctx?.projects.list() ?? [],
      ctx?.sync.data.project ?? [],
      ctx?.sync.gitCheckouts(),
      ctx?.sync.gitCheckoutPathStyle(),
      project(),
    )
  })
  const previewPath = createMemo(() => {
    const session = props.session()
    if (!session) return
    const home = serverCtx()?.sync.data.path.home
    return home ? session.directory.replace(home, "~") : session.directory
  })
  // Only label the server when multiple servers are connected.
  const serverLabel = createMemo(() => {
    if (global.servers.list().length <= 1) return
    const conn = global.servers.list().find((item) => ServerConnection.key(item) === props.server)
    return conn ? serverName(conn) : undefined
  })

  const [popoverOpen, setPopoverOpen] = createSignal(false)
  const previewBlocked = () => !!props.dragging || editing() || menu.open || !!props.pressed || !props.session()

  const selectTitle = () => {
    const range = document.createRange()
    range.selectNodeContents(titleEl)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  const closeRename = async (save: boolean) => {
    if (rename.isPending || !editing()) return

    const original = props.session()?.title ?? ""
    const next = (titleEl.textContent ?? "").trim()

    titleEl.scrollLeft = 0
    setEditing(false)

    if (!save || !next || next === original) {
      return
    }

    await rename.mutateAsync(next)
  }

  createEffect(() => {
    if (editing()) return
    if (!titleEl) return
    const value = title()
    if (value === undefined) return
    titleEl.textContent = value
  })

  const openRename = (event?: MouseEvent) => {
    event?.preventDefault()
    event?.stopPropagation()
    if (!canOpenTabRename(props.dragging, editing(), rename.isPending)) return
    const session = props.session()
    if (!session) return
    titleEl.textContent = session.title
    setEditing(true)

    requestAnimationFrame(() => {
      titleEl.focus()
      selectTitle()
    })
  }

  createEffect(() => {
    if (!editing()) return

    const cleanup = makeEventListener(
      document,
      "pointerdown",
      (event) => {
        const target = event.target
        if (!(target instanceof Node)) return
        if (tabRoot.contains(target)) return
        void closeRename(true)
      },
      { capture: true },
    )

    onCleanup(cleanup)
  })

  const tab = () => (
    <div
      ref={(el) => {
        tabRoot = el
        forwardTabRef(props.ref, el)
      }}
      data-titlebar-tab
      data-slot="titlebar-tab-item"
      data-editing={editing()}
      data-orientation={props.orientation}
      data-content={props.content}
      class="group relative flex h-7 w-full min-w-0 select-none flex-row items-center overflow-hidden whitespace-nowrap rounded-[6px] [container-type:inline-size]"
      classList={{ invisible: props.hidden }}
      data-active={props.active}
      data-group-selected={props.selected}
      aria-pressed={props.selected}
      data-dragging={props.dragging}
      data-state={props.active || props.pressed ? "pressed" : undefined}
      onMouseDown={(event) => {
        if (event.button !== MIDDLE_MOUSE_BUTTON) return
        event.preventDefault()
        event.stopPropagation()
      }}
      onAuxClick={(event) => {
        if (event.button !== MIDDLE_MOUSE_BUTTON) return
        closeTab(event)
      }}
    >
      <MenuV2.Context.Trigger
        as="a"
        disabled={editing() || props.dragging}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        data-slot="tab-link"
        data-titlebar-tab-link
        href={props.href}
        draggable={false}
        onDragStart={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
        onMouseDown={(event) => {
          // Navigate on mousedown to shave the press-release delay off tab switches.
          if (event.button !== 0) return
          if (editing()) return
          if (props.onPress?.(event)) return
          if (props.suppressNavigation?.()) return
          props.onNavigate()
        }}
        onClick={(event) => {
          event.preventDefault()
          // Mouse navigation already happened on mousedown; detail 0 means keyboard activation.
          if (event.detail > 0) return
          if (editing()) return
          if (props.onPress?.(event)) return
          if (props.suppressNavigation?.()) return
          props.onNavigate()
        }}
        class="flex h-full min-w-0 flex-1 flex-row items-center text-[13px] font-medium text-v2-text-text-faint group-data-[active='true']:text-v2-text-text-base group-data-[editing='true']:text-v2-text-text-base [-webkit-user-drag:none]"
      >
        <span data-slot="project-avatar-slot" data-titlebar-tab-icon class="flex shrink-0 items-center justify-center">
          <Show
            when={props.session()}
            keyed
            fallback={
              <Show
                when={props.fallbackDirectory}
                fallback={
                  <span class="block size-4 rounded-[3px] border border-v2-border-border-muted" aria-hidden="true" />
                }
              >
                {(directory) => (
                  <SessionTabAvatarView project={project()} directory={directory()} unread={false} loading={false} />
                )}
              </Show>
            }
          >
            {(session) => (
              <SessionTabAvatar
                project={project()}
                directory={session.directory}
                sessionId={session.id}
                server={props.server}
              />
            )}
          </Show>
        </span>
        <span data-slot="tab-labels" class="min-w-0 flex-1">
          <span
            ref={(el) => {
              titleEl = el
              titleEl.textContent = title() ?? ""
            }}
            data-slot="tab-title"
            data-titlebar-tab-title
            class="block min-w-0 outline-none leading-4"
            classList={{
              "overflow-hidden text-clip whitespace-nowrap": !editing(),
              "select-text": editing(),
            }}
            contenteditable={editing() ? true : undefined}
            onDblClick={openRename}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === "Enter") {
                event.preventDefault()
                void closeRename(true)
                return
              }
              if (event.key !== "Escape") return
              event.preventDefault()
              titleEl.textContent = props.session()?.title ?? ""
              void closeRename(false)
            }}
            onBlur={() => void closeRename(true)}
            onPointerDown={(event) => {
              if (!editing()) return
              event.stopPropagation()
            }}
            onClick={(event) => {
              if (!editing()) return
              event.preventDefault()
            }}
          />
          <Show when={props.content === "two-line"}>
            <span data-slot="tab-project" dir="auto">
              {subtitle()}
            </span>
          </Show>
        </span>
        <Show when={props.orientation === "horizontal"}>
          <TabTitleMeasure title={title()} subtitle={subtitle()} content={props.content} editing={editing()} />
        </Show>
      </MenuV2.Context.Trigger>

      <div data-slot="tab-close">
        <IconButtonV2
          size="small"
          variant="ghost-muted"
          class="hover-reveal relative z-10 group-hover:opacity-100 group-data-[active=true]:opacity-100 group-data-[editing=true]:opacity-100"
          onPointerDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
          }}
          onClick={closeTab}
          icon={<IconV2 name="xmark-small" />}
          aria-label={language.t("common.closeTab")}
        />
      </div>
    </div>
  )

  return (
    <MenuV2.Context
      onOpenChange={(open) => {
        setMenu("open", open)
        if (open) setPopoverOpen(false)
        props.onMenuOpenChange?.(open)
      }}
    >
      <TabPreviewPopover
        trigger={tab()}
        open={popoverOpen() && !previewBlocked()}
        onOpenChange={(value) => {
          if (value && previewBlocked()) return
          setPopoverOpen(value)
        }}
        data={{
          projectName: projectName(),
          title: props.session()?.title,
          path: previewPath(),
          serverName: serverLabel(),
        }}
        orientation={props.orientation}
      />
      <MenuV2.Context.Portal>
        <MenuV2.Context.Content
          onCloseAutoFocus={(event) => {
            if (!menu.rename) return
            event.preventDefault()
            setMenu("rename", false)
            openRename()
          }}
        >
          {props.groupMenu}
          <Show when={props.groupMenu}>{<MenuV2.Separator />}</Show>
          <MenuV2.Item disabled={!props.session() || rename.isPending} onSelect={() => setMenu("rename", true)}>
            {language.t("common.rename")}
          </MenuV2.Item>
          <MenuV2.Item onSelect={props.onClose}>{language.t("common.closeTab")}</MenuV2.Item>
        </MenuV2.Context.Content>
      </MenuV2.Context.Portal>
    </MenuV2.Context>
  )
}

export function DraftTabItem(props: {
  ref?: Ref<HTMLDivElement>
  href: string
  title: string
  subtitle?: string
  orientation: "horizontal" | "vertical"
  content: TabContent
  active?: boolean
  onNavigate: () => void
  onClose: () => void
  suppressNavigation?: () => boolean
  dragging?: boolean
  pressed?: boolean
  hidden?: boolean
  onPress?: TabGroupMenuProps["onPress"]
  onMenuOpenChange?: TabGroupMenuProps["onMenuOpenChange"]
  groupMenu?: TabGroupMenuProps["groupMenu"]
  selected?: boolean
}) {
  const language = useLanguage()
  const [menuOpen, setMenuOpen] = createSignal(false)
  const closeTab = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    props.onClose()
  }
  return (
    <MenuV2.Context
      onOpenChange={(open) => {
        setMenuOpen(open)
        props.onMenuOpenChange?.(open)
      }}
    >
      <div
        ref={(el) => forwardTabRef(props.ref, el)}
        data-titlebar-tab
        data-slot="titlebar-tab-item"
        data-active={props.active}
        data-group-selected={props.selected}
        aria-pressed={props.selected}
        data-orientation={props.orientation}
        data-content={props.content}
        data-dragging={props.dragging}
        data-state={props.active || props.pressed ? "pressed" : undefined}
        class="group relative flex h-7 w-full min-w-0 flex-row items-center overflow-hidden rounded-[6px] [container-type:inline-size] whitespace-nowrap"
        classList={{ invisible: props.hidden }}
        onMouseDown={(event) => {
          if (event.button !== MIDDLE_MOUSE_BUTTON) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onAuxClick={(event) => {
          if (event.button !== MIDDLE_MOUSE_BUTTON) return
          closeTab(event)
        }}
      >
        <MenuV2.Context.Trigger
          as="a"
          aria-haspopup="menu"
          aria-expanded={menuOpen()}
          data-slot="tab-link"
          data-titlebar-tab-link
          href={props.href}
          draggable={false}
          onDragStart={(event) => {
            event.preventDefault()
            event.stopPropagation()
          }}
          onMouseDown={(event) => {
            // Navigate on mousedown to shave the press-release delay off tab switches.
            if (event.button !== 0) return
            if (props.onPress?.(event)) return
            if (props.suppressNavigation?.()) return
            props.onNavigate()
          }}
          onClick={(event) => {
            event.preventDefault()
            // Mouse navigation already happened on mousedown; detail 0 means keyboard activation.
            if (event.detail > 0) return
            if (props.onPress?.(event)) return
            if (props.suppressNavigation?.()) return
            props.onNavigate()
          }}
          class="flex h-full min-w-0 flex-1 flex-row items-center text-[13px] font-medium text-v2-text-text-faint group-data-[active='true']:text-v2-text-text-base [-webkit-user-drag:none]"
        >
          <span data-titlebar-tab-icon class="flex shrink-0 items-center justify-center">
            <IconV2 name="edit" />
          </span>
          <span data-slot="tab-labels" class="min-w-0 flex-1">
            <span
              data-slot="tab-title"
              data-titlebar-tab-title
              class="block min-w-0 overflow-hidden text-clip whitespace-nowrap outline-none leading-4"
            >
              {props.title}
            </span>
            <Show when={props.content === "two-line"}>
              <span data-slot="tab-project" dir="auto">
                {props.subtitle}
              </span>
            </Show>
          </span>
          <Show when={props.orientation === "horizontal"}>
            <TabTitleMeasure title={props.title} subtitle={props.subtitle} content={props.content} />
          </Show>
        </MenuV2.Context.Trigger>
        <div data-slot="tab-close">
          <IconButtonV2
            size="small"
            variant="ghost-muted"
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            class="hover-reveal relative z-10 group-hover:opacity-100 group-data-[active=true]:opacity-100 group-data-[editing=true]:opacity-100"
            onClick={closeTab}
            icon={<IconV2 name="xmark-small" />}
            aria-label={language.t("common.closeTab")}
          />
        </div>
        <MenuV2.Context.Portal>
          <MenuV2.Context.Content>
            {props.groupMenu}
            <Show when={props.groupMenu}>{<MenuV2.Separator />}</Show>
            <MenuV2.Item onSelect={props.onClose}>{language.t("common.closeTab")}</MenuV2.Item>
          </MenuV2.Context.Content>
        </MenuV2.Context.Portal>
      </div>
    </MenuV2.Context>
  )
}

function TabTitleMeasure(props: { title?: string; subtitle?: string; content: TabContent; editing?: boolean }) {
  let ref!: HTMLSpanElement
  onMount(() => {
    const root = ref.closest<HTMLElement>("[data-titlebar-tab]")!
    const title = root.querySelector<HTMLElement>("[data-titlebar-tab-title]")!
    let frame: number | undefined
    const schedule = () => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        root.dataset.titleOverflow = String(!props.editing && title.scrollWidth > title.clientWidth)
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(ref, { box: "border-box" })
    observer.observe(title)
    createEffect(() => {
      props.title
      props.editing
      schedule()
    })
    onCleanup(() => {
      observer.disconnect()
      delete root.dataset.titleOverflow
      if (frame !== undefined) cancelAnimationFrame(frame)
    })
  })
  return (
    <span data-titlebar-tab-size aria-hidden="true" ref={ref}>
      <span>{props.title}</span>
      <Show when={props.content === "two-line"}>
        <span data-slot="tab-project-measure" dir="auto">
          {props.subtitle}
        </span>
      </Show>
    </span>
  )
}
