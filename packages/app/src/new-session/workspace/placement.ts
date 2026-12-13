import { Schema } from "effect"
import { sameDirectory } from "@opencode/util/path"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { Persistence } from "@/runtime/persistence/schema"
import type { DraftTab, useTabs } from "@/shell/tabs/tabs"
import { confirmedWorkspaceName, type WorkspaceName } from "./name"

const Placement = Persistence.struct({
  server: Schema.String,
  directory: Schema.String,
  workspaceName: Persistence.optional(
    Persistence.struct({ name: Schema.String, generated: Schema.String, revision: Schema.String }),
  ),
})

export function draftPlacement(tabs: ReturnType<typeof useTabs>, draft: DraftTab) {
  return tabs.state(draft, "workspace-name", () => {
    const [state, set, , ready] = persisted(Persist.draft(draft.draftID, "workspace-name"), Placement, {
      server: draft.server,
      directory: draft.directory,
    })

    return {
      ready,
      matches: (tab: DraftTab) => state.server === tab.server && sameDirectory(state.directory, tab.directory),
      current(tab: DraftTab) {
        if (!this.matches(tab)) return

        return confirmedWorkspaceName({ worktree: tab.worktree, workspaceName: state.workspaceName })
      },
      save(tab: { server: string; directory: string }, workspaceName?: WorkspaceName) {
        set({ server: tab.server, directory: tab.directory, workspaceName })
      },
    }
  })
}
