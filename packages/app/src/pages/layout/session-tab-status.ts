import { createMemo, mapArray, type Accessor } from "solid-js"
import type { ServerCtx } from "@/context/global"
import type { SessionTab, Tab } from "@/context/tabs"
import type { PermissionRequest, Session } from "@opencode-ai/sdk/v2/client"
import { sessionPermissionRequest, sessionQuestionRequest } from "@/pages/session/composer/session-request-tree"

export function sessionTabPending(
  data: Pick<ServerCtx["sync"]["session"]["data"], "permission" | "question">,
  id: string,
  sessions: Accessor<Session[]>,
  include: (request: PermissionRequest) => boolean,
) {
  const permissions = Object.values(data.permission).some((items) => items?.length)
  const questions = Object.values(data.question).some((items) => items?.length)
  if (!permissions && !questions) return false
  const tree = sessions()
  return (
    (permissions && !!sessionPermissionRequest(tree, data.permission, id, include)) ||
    (questions && !!sessionQuestionRequest(tree, data.question, id))
  )
}

type Activity = { working: boolean; pending: boolean; unseen: Accessor<readonly { type: string }[]> }

export function createTabGroupStatus(tabs: Accessor<Tab[]>, read: (tab: SessionTab) => Activity | undefined) {
  const members = createMemo(
    mapArray(tabs, (tab) => {
      const activity = createMemo(() => (tab.type === "session" ? read(tab) : undefined))
      return createMemo(() => {
        const state = activity()
        if (!state || state.pending) return
        if (state.working) return "working"
        if (state.unseen().some((item) => item.type === "turn-complete")) return "unread"
      })
    }),
  )
  return {
    working: createMemo(() => members().some((status) => status() === "working")),
    unread: createMemo(() => members().some((status) => status() === "unread")),
  }
}
