import { uuid } from "@opencode/util/uuid"

export type WorkspaceName = { name: string; generated: string; revision: string }

export function workspaceSlug(input: string, generated: string) {
  const slug = input.trim() ? input.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() : generated

  if (slug.length && slug.length <= 100) return slug
}

export function confirmedWorkspaceName(draft?: { worktree?: string; workspaceName?: WorkspaceName }) {
  if (draft?.worktree !== "create") return
  const value = draft.workspaceName

  if (!value?.revision || !value.name || !value.generated) return

  if (workspaceSlug(value.name, "") !== value.name || workspaceSlug(value.generated, "") !== value.generated) return

  return value
}

export function confirmWorkspaceName(input: string, generated: string, current?: WorkspaceName): WorkspaceName | undefined {
  const name = workspaceSlug(input, generated)

  if (!name) return

  if (current?.name === name) return current

  return { name, generated, revision: uuid() }
}
