import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useTabGroupStatus } from "./titlebar-tab-group-status"
import { Popover } from "@kobalte/core/popover"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import { createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { TAB_GROUP_COLORS, groupColor, type TabGroup, type TabGroupColor } from "@/context/tab-groups"

export function TitlebarTabGroup(props: {
  group: TabGroup
  count: number
  active: boolean
  dragging: boolean
  editorOpen: boolean
  onEditorOpen: (open: boolean) => void
  onToggle: () => void
  onEdit: (patch: Partial<Pick<TabGroup, "name" | "color">>) => void
  onNewTab: () => void
  onUngroup: () => void
  onClose: () => void
}) {
  const language = useLanguage()
  const [name, setName] = createSignal(props.group.name)
  const status = useTabGroupStatus(() => props.group.tabs)
  const chevron = () => (
    <span data-group-chevron class="flex shrink-0" style={{ rotate: props.group.collapsed ? undefined : "180deg" }}>
      <IconV2 name="chevron-down" />
    </span>
  )
  let toggle!: HTMLButtonElement
  let input!: HTMLInputElement
  const label = () => props.group.name.trim() || language.t("tabs.group.unnamed")
  const save = () => props.onEdit({ name: name().trim() })
  return (
    <Popover open={props.editorOpen} onOpenChange={props.onEditorOpen} placement="bottom-start" gutter={4}>
      <div
        data-slot="titlebar-tab-group-header"
        data-active={props.active}
        data-dragging={props.dragging}
        class="relative flex min-w-0 items-center"
        onContextMenu={(event) => {
          event.preventDefault()
          props.onEditorOpen(true)
        }}
      >
        <Popover.Anchor
          as="button"
          ref={toggle}
          type="button"
          data-titlebar-tab-group-toggle
          aria-label={language.plural("tabs.group.toggle", props.count, { name: label() })}
          aria-description={
            status.working()
              ? language.t(status.unread() ? "tabs.group.both" : "tabs.group.working")
              : status.unread()
                ? language.t("tabs.group.unread")
                : undefined
          }
          aria-expanded={!props.group.collapsed}
          onClick={props.onToggle}
          class="flex h-7 min-w-0 items-center gap-1 rounded-md px-2 text-[12px] font-medium text-v2-text-text-base"
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
            event.preventDefault()
            props.onEditorOpen(true)
          }}
        >
          <span
            data-group-status
            aria-hidden="true"
            class="pointer-events-none relative grid size-4 shrink-0 place-items-center"
          >
            <Show when={status.working()}>
              <svg class="absolute inset-0" width="16" height="16" fill="none">
                <circle
                  cx="8"
                  cy="8"
                  r="6.25"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-dasharray="29 11"
                />
              </svg>
            </Show>
            <Show when={status.unread()}>
              <span class="size-1.5 rounded-full bg-current" />
            </Show>
          </span>
          <span class="block min-w-0 truncate">{label()}</span>
          <span class="shrink-0" aria-hidden="true">
            {props.count}
          </span>
          {chevron()}
        </Popover.Anchor>
        <TooltipV2 placement="bottom" value={language.t("tabs.group.newTab")}>
          <IconButtonV2
            type="button"
            data-no-tab-drag
            size="small"
            variant="ghost-muted"
            aria-label={language.t("tabs.group.newTab")}
            onClick={props.onNewTab}
            icon={<IconV2 name="plus" />}
          />
        </TooltipV2>
        <span data-titlebar-tab-size data-titlebar-tab-group-size aria-hidden="true" class="text-[12px] font-medium">
          <span class="size-4 shrink-0" />
          <span>{label()}</span>
          <span>{props.count}</span>
          {chevron()}
          <span data-titlebar-tab-group-menu-size class="flex size-5 shrink-0 items-center justify-center">
            <IconV2 name="plus" />
          </span>
        </span>
        <span data-titlebar-tab-group-min-size aria-hidden="true" class="text-[12px] font-medium">
          <span class="size-4 shrink-0" />
          <span>{props.count}</span>
          {chevron()}
          <span data-titlebar-tab-group-menu-size class="flex size-5 shrink-0 items-center justify-center">
            <IconV2 name="plus" />
          </span>
        </span>
      </div>
      <Popover.Portal>
        <Popover.Content
          data-titlebar-tab-group-editor
          data-no-tab-drag
          onCloseAutoFocus={(event) => {
            if (
              document.activeElement !== document.body &&
              !(event.target instanceof Node && event.target.contains(document.activeElement))
            )
              return
            event.preventDefault()
            toggle.focus({ preventScroll: true })
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            setName(props.group.name)
            input.focus()
            input.select()
          }}
          class="z-50 w-68 rounded-lg border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-3 shadow-[var(--v2-elevation-floating)]"
        >
          <label class="mb-2 block text-xs text-v2-text-text-muted" for={`tab-group-name-${props.group.id}`}>
            {language.t("tabs.group.name")}
          </label>
          <input
            ref={input}
            id={`tab-group-name-${props.group.id}`}
            data-no-tab-drag
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
            onBlur={save}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === "Enter") {
                event.preventDefault()
                save()
                props.onEditorOpen(false)
              }
              if (event.key === "Escape") {
                setName(props.group.name)
                props.onEditorOpen(false)
              }
            }}
            class="mb-3 w-full rounded border border-v2-border-border-muted bg-v2-background-bg-base px-2 py-1 text-sm"
          />
          <div class="mb-3 flex gap-2" role="group" aria-label={language.t("tabs.group.color")}>
            <For each={TAB_GROUP_COLORS}>
              {(color: TabGroupColor) => (
                <button
                  type="button"
                  data-no-tab-drag
                  aria-label={language.t("tabs.group.selectColor", { color: language.t(`tabs.group.color.${color}`) })}
                  aria-pressed={props.group.color === color}
                  onClick={() => props.onEdit({ color })}
                  class="size-5 rounded-full border border-v2-border-border-muted aria-pressed:outline aria-pressed:outline-offset-2"
                  style={{ "background-color": groupColor(color) }}
                />
              )}
            </For>
          </div>
          <div class="flex flex-col gap-0.5 text-sm [&>button]:min-h-7 [&>button]:rounded-md [&>button]:px-2 [&>button]:py-1 [&>button]:text-start [&>button]:wrap-anywhere [&>button:hover]:bg-v2-background-bg-layer-02 [&>button:focus-visible]:outline">
            <button
              type="button"
              data-no-tab-drag
              onClick={() => {
                save()
                props.onEditorOpen(false)
              }}
            >
              {language.t("common.save")}
            </button>
            <button type="button" data-no-tab-drag onClick={props.onNewTab}>
              {language.t("tabs.group.newTab")}
            </button>
            <button type="button" data-no-tab-drag onClick={props.onUngroup}>
              {language.t("tabs.group.ungroup")}
            </button>
            <button type="button" data-no-tab-drag onClick={props.onClose}>
              {language.t("tabs.group.close")}
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}

export function TabGroupMenu(props: {
  groups: TabGroup[]
  count: number
  memberOf: (id: string) => boolean
  removable: boolean
  byProject?: () => void
  onCreate: () => void
  onMove: (id: string) => void
  onRemove: () => void
}) {
  const language = useLanguage()
  return (
    <>
      <Show when={props.byProject}>
        <MenuV2.Item onSelect={() => props.byProject?.()}>{language.t("tabs.group.byProject")}</MenuV2.Item>
      </Show>
      <MenuV2.Sub gutter={0} overflowPadding={8}>
        <MenuV2.SubTrigger>{language.plural("tabs.group.addTo", props.count)}</MenuV2.SubTrigger>
        <MenuV2.Portal>
          <MenuV2.SubContent>
            <MenuV2.Item onSelect={props.onCreate}>{language.t("tabs.group.create")}</MenuV2.Item>
            <For each={props.groups}>
              {(group) => (
                <MenuV2.Item disabled={props.memberOf(group.id)} onSelect={() => props.onMove(group.id)}>
                  <span
                    class="me-2 inline-block size-4 shrink-0"
                    style={{ "background-color": groupColor(group.color) }}
                    aria-hidden="true"
                  />
                  {group.name.trim() || language.t("tabs.group.unnamed")}
                </MenuV2.Item>
              )}
            </For>
          </MenuV2.SubContent>
        </MenuV2.Portal>
      </MenuV2.Sub>
      <Show when={props.removable}>
        <MenuV2.Item onSelect={props.onRemove}>{language.t("tabs.group.remove")}</MenuV2.Item>
      </Show>
    </>
  )
}
