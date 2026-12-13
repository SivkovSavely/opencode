import { createMemo, For, onCleanup, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Menu } from "@opencode/ui/menu"
import { displayName, getProjectAvatarVariant } from "@opencode/ui/project-avatar"
import { useLanguage } from "@/runtime/i18n/language"
import { useGlobal } from "@/runtime/server/runtime"
import { TAB_GROUP_COLORS } from "@/shell/tabs/schema"
import { tabKey, useTabs, type Tab } from "@/shell/tabs/tabs"
import type { TabGroup } from "@/shell/tabs/groups"
import type { TabStripSection } from "./tab-strip"
import { menuKeys, openedProject } from "./tab-selection"
import { projectGroupKeys } from "./tab-groups"

export function createWindowTabGroups(newTab: (id: string) => void) {
  const tabs = useTabs()
  const global = useGlobal()
  const language = useLanguage()
  const dialog = useDialog()
  const groups = createMemo(() => tabs.entries.filter((item) => item.type === "group"))

  const label = (group: TabGroup) =>
    group.name ||
    language.t("tabs.groups.unnamed", {
      number: groups().findIndex((item) => item.id === group.id) + 1,
    })

  function edit(id: string) {
    const group = () => groups().find((item) => item.id === id)
    dialog.show(() => {
      let field!: HTMLInputElement
      const save = () => tabs.updateGroup(id, { name: field.value.trim() })

      return (
        <Dialog fit>
          <DialogHeader>
            <DialogTitleGroup title={language.t("tabs.groups.edit")} />
          </DialogHeader>
          <div class="flex flex-col gap-3 px-4 py-2">
            <input
              ref={field}
              autofocus
              aria-label={language.t("tabs.groups.name.placeholder")}
              placeholder={language.t("tabs.groups.name.placeholder")}
              value={group()?.name ?? ""}
              class="rounded-md border border-v2-border-border-base px-2 py-1"
              onBlur={save}
              onKeyDown={(event) => {
                if (event.isComposing) return

                if (event.key === "Escape") field.value = group()?.name ?? ""

                if (event.key !== "Enter") return
                event.preventDefault()
                save()
                dialog.close()
              }}
            />
            <div class="flex gap-2" role="group" aria-label={language.t("tabs.groups.color")}>
              <For each={TAB_GROUP_COLORS}>
                {(color) => (
                  <button
                    type="button"
                    data-group-color={color}
                    data-group-swatch
                    class="size-5 rounded-full aria-pressed:border-2 aria-pressed:border-v2-border-border-strong"
                    aria-label={language.t(`tabs.groups.color.${color}`)}
                    aria-pressed={group()?.color === color}
                    onClick={() => tabs.updateGroup(id, { color })}
                  />
                )}
              </For>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                dialog.close()
                newTab(id)
              }}
            >
              {language.t("tabs.groups.newTab")}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                dialog.close()
                tabs.ungroup(id)
              }}
            >
              {language.t("tabs.groups.ungroup")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                dialog.close()
                tabs.closeGroup(id)
              }}
            >
              {language.t("tabs.groups.closeGroup")}
            </Button>
            <Button
              onClick={() => {
                save()
                dialog.close()
              }}
            >
              {language.t("common.save")}
            </Button>
          </DialogFooter>
        </Dialog>
      )
    })
  }

  function Header(props: { id: string; count: () => number }) {
    return (
      <Show when={groups().find((group) => group.id === props.id)}>
        {(group) => (
          <div class="flex h-7 min-w-0 items-center gap-1 px-1 text-[13px]">
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-1 rounded-md focus-visible:-outline-offset-2"
              aria-expanded={!group().collapsed}
              onClick={() => tabs.updateGroup(props.id, { collapsed: !group().collapsed })}
              onContextMenu={(event) => {
                event.preventDefault()
                edit(props.id)
              }}
              onKeyDown={(event) => {
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
                event.preventDefault()
                edit(props.id)
              }}
            >
              <span data-tab-group-chip class="truncate" dir="auto">
                {label(group())}
              </span>
              <span>{props.count()}</span>
            </button>
            <button
              type="button"
              data-group-menu-trigger
              class="size-5 rounded-md"
              aria-label={language.t("tabs.groups.edit")}
              onClick={() => edit(props.id)}
            >
              ...
            </button>
          </div>
        )}
      </Show>
    )
  }

  const sections = createMemo<TabStripSection[]>(() => {
    const visible = new Set(tabs.visible.map(tabKey))

    return tabs.entries.map((entry) => {
      if (entry.type !== "group") return { key: tabKey(entry), tabs: visible.has(tabKey(entry)) ? [entry] : [] }

      const members = entry.tabs.filter((tab) => visible.has(tabKey(tab)))

      return {
        key: entry.id,
        tabs: entry.collapsed ? [] : members,
        groupMeta: { color: entry.color, collapsed: entry.collapsed, count: members.length },
        renderHeader: (count) => <Header id={entry.id} count={count} />,
      }
    })
  })

  function projectOf(tab: Tab) {
    const ctx = global.serverCtx(tab.server)

    if (!ctx) return
    const session = tab.type === "session" ? ctx.data.session.get(tab.sessionId) : undefined

    const directory =
      tab.type === "draft" ? tab.directory : (session?.location.directory ?? tabs.info[tabKey(tab)]?.directory)

    if (!directory) return
    const resolved = session ? ctx.projects.forSession(session) : ctx.projects.forDirectory(directory)

    return openedProject(ctx.projects.used(), directory, resolved?.worktree)
  }

  function Items(props: { tab: Tab; selection: string[]; clear: () => void }) {
    onCleanup(props.clear)
    const target = tabKey(props.tab)
    const keys = () => menuKeys(props.selection, tabs.store.map(tabKey), target)
    const project = createMemo(() => projectOf(props.tab))
    const grouped = () => groups().some((group) => group.tabs.some((tab) => tabKey(tab) === target))

    function byProject() {
      const value = project()

      if (!value) return
      const matches = projectGroupKeys(tabs.entries, target, (item) => projectOf(item)?.worktree)

      if (!matches.length) return
      tabs.createGroup(target, matches, { name: displayName(value), color: getProjectAvatarVariant(value.icon?.color) })
    }

    return (
      <>
        <Menu.Sub gutter={4} overflowPadding={16} overlap>
          <Menu.SubTrigger>{language.t("tabs.groups.addToGroup")}</Menu.SubTrigger>
          <Menu.Portal>
            <Menu.SubContent>
              <Menu.Item onSelect={() => edit(tabs.createGroup(target, keys()))}>
                {language.t("tabs.groups.new")}
              </Menu.Item>
              <For each={groups()}>
                {(group) => (
                  <Menu.Item onSelect={() => tabs.addToGroup(group.id, keys())}>
                    <span data-group-color={group.color} data-group-swatch class="size-2 rounded-full" />
                    {label(group)}
                  </Menu.Item>
                )}
              </For>
            </Menu.SubContent>
          </Menu.Portal>
        </Menu.Sub>
        <Show when={groups().some((group) => group.tabs.some((tab) => keys().includes(tabKey(tab))))}>
          <Menu.Item onSelect={() => tabs.removeFromGroups(keys())}>
            {language.t("tabs.groups.removeFromGroup")}
          </Menu.Item>
        </Show>
        <Menu.Item disabled={grouped() || !project()} onSelect={byProject}>
          {language.t("tabs.groups.byProject")}
        </Menu.Item>
      </>
    )
  }

  return { sections, Items }
}
