import { createStore } from "solid-js/store"
import { ScopedKey, type ServerScope } from "@/utils/server-scope"
import { uuid } from "@/utils/uuid"

type Workspace = { scope: ServerScope; directory: string }
type PendingEdit = VoidFunction & {
  acknowledged(): boolean
  /** Record an attempt synchronously immediately before its POST. */
  submitted(messageID: string): VoidFunction
}
type Edit = {
  revision: string
  consume: PendingEdit
  clear?: VoidFunction
  setSubmitted?: (messageID: string, submitted: boolean) => void
}
const [pending, setPending] = createStore<Record<string, Edit | undefined>>({})

export function markModelSelectionEdit(
  workspace: Workspace,
  sessionID?: string,
  clear?: VoidFunction,
  revision = uuid(),
  setSubmitted?: Edit["setSubmitted"],
) {
  if (!sessionID) return
  const key = ScopedKey.from(workspace.scope, workspace.directory, sessionID)
  let acknowledged = false
  const consume: PendingEdit = Object.assign(
    () => {
      acknowledged = true
      const edit = pending[key]
      if (edit?.revision !== revision) return
      setPending(key, undefined)
      edit.clear?.()
    },
    {
      acknowledged: () => acknowledged,
      submitted(messageID: string) {
        if (pending[key]?.revision === revision) pending[key]?.setSubmitted?.(messageID, true)
        return () => {
          if (pending[key]?.revision === revision) pending[key]?.setSubmitted?.(messageID, false)
        }
      },
    },
  )
  setPending(key, { revision, consume, clear, setSubmitted })
  return revision
}

export function pendingModelSelectionEdit(workspace: Workspace, sessionID?: string) {
  return sessionID ? pending[ScopedKey.from(workspace.scope, workspace.directory, sessionID)]?.consume : undefined
}
