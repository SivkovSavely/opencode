import { useDialog, useDialogLayer } from "@opencode/ui/context/dialog"
import { useGlobal } from "@/runtime/server/runtime"
import { useLanguage } from "@/runtime/i18n/language"
import { createAllServerSessionEntries, createSessionSearchOpener, type CommandPaletteEntry } from "./palette"
import { CommandPaletteView } from "./dialog"

const RECENT_LIMIT = 10

export function DialogSessionSearch() {
  const dialog = useDialog()
  const layer = useDialogLayer()
  const global = useGlobal()
  const language = useLanguage()
  const openSession = createSessionSearchOpener()
  const sessions = createAllServerSessionEntries({ includeArchived: true, recentLimit: RECENT_LIMIT })

  const select = (item: CommandPaletteEntry | undefined) => {
    if (!item?.sessionID || !item.server) return
    void openSession({
      server: item.server,
      sessionID: item.sessionID,
      directory: item.project?.worktree ?? item.directory,
    })
  }

  // Each server is its own source, so a slow or failing server never holds back or hides another's sessions.
  return (
    <CommandPaletteView
      placeholder={language.t("home.sessions.search.placeholder")}
      items={sessions.items}
      sources={sessions.sources}
      highlight={() => {}}
      select={select}
      close={() => dialog.close(layer?.id)}
      bare
      unhide={(entry) => {
        const server = entry.server
        const id = entry.sessionID

        if (!server || !id || !global.sessionPreferences.hidden(server, id)) return

        return () => {
          global.sessionPreferences.update("hidden", server, id, false)
          dialog.close(layer?.id)
        }
      }}
    />
  )
}
