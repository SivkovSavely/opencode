import { Show } from "solid-js"
import { Menu } from "@opencode/ui/menu"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { ServerConnection } from "@/runtime/server/registry"
import type { LocalProject } from "@/shell/state/layout"
import { fileManagerApp } from "./file-manager"
import type { ProjectBrowserTarget } from "./browse"

export function ProjectMenuItems(props: {
  server: ServerConnection.Any
  project: LocalProject
  unread: boolean
  onViewHistory?: (target: ProjectBrowserTarget) => void
  canImportSession: boolean
  importingSession?: boolean
  canRevealProject: (server: ServerConnection.Any) => boolean
  onOpenProjectNewSession: (server: ServerConnection.Any, directory: string) => void
  onImportSession: (server: ServerConnection.Any, project: LocalProject) => void
  onEditProject: (server: ServerConnection.Any, project: LocalProject) => void
  onRevealProject: (server: ServerConnection.Any, project: LocalProject) => void
  onClearNotifications: (server: ServerConnection.Any, project: LocalProject) => void
  onHideProject: (server: ServerConnection.Any, project: LocalProject) => void
  projectsForServer?: (server: ServerConnection.Any) => LocalProject[]
  onMoveProject?: (server: ServerConnection.Any, project: LocalProject, offset: -1 | 1) => void
}) {
  const language = useLanguage()

  const platform = usePlatform()
  const projects = () => props.projectsForServer?.(props.server) ?? []
  const index = () => projects().findIndex((project) => project.worktree === props.project.worktree)

  return (
    <>
      <Menu.Item onSelect={() => props.onOpenProjectNewSession(props.server, props.project.worktree)}>
        {language.t("command.session.new")}
      </Menu.Item>
      <Show when={props.onViewHistory} keyed>
        {(open) => (
          <Menu.Item
            onSelect={() => open({ server: ServerConnection.key(props.server), directory: props.project.worktree })}
          >
            {language.t("project.browse.history")}
          </Menu.Item>
        )}
      </Show>
      <Show when={props.canImportSession}>
        <Menu.Item
          disabled={props.importingSession}
          onSelect={() => props.onImportSession(props.server, props.project)}
        >
          {language.t("command.session.import")}
        </Menu.Item>
      </Show>
      <Menu.Item onSelect={() => props.onEditProject(props.server, props.project)}>
        {language.t("dialog.project.edit.title")}
      </Menu.Item>
      <Show when={props.canRevealProject(props.server)}>
        <Menu.Item onSelect={() => props.onRevealProject(props.server, props.project)}>
          {language.t(
            fileManagerApp(platform.platform === "desktop" ? (platform.os ?? "unknown") : "unknown").actionLabel,
          )}
        </Menu.Item>
      </Show>
      <Menu.Item disabled={!props.unread} onSelect={() => props.onClearNotifications(props.server, props.project)}>
        {language.t("sidebar.project.clearNotifications")}
      </Menu.Item>
      <Menu.Separator />
      <Show when={props.onMoveProject} keyed>
        {(move) => (
          <>
            <Menu.Item disabled={index() < 1} onSelect={() => move(props.server, props.project, -1)}>
              {language.t("sidebar.project.moveUp")}
            </Menu.Item>
            <Menu.Item
              disabled={index() < 0 || index() >= projects().length - 1}
              onSelect={() => move(props.server, props.project, 1)}
            >
              {language.t("sidebar.project.moveDown")}
            </Menu.Item>
          </>
        )}
      </Show>
      <Menu.Item onSelect={() => props.onHideProject(props.server, props.project)}>
        {language.t("common.close")}
      </Menu.Item>
    </>
  )
}
