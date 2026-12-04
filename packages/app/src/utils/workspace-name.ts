import { Slug } from "@opencode-ai/core/util/slug"

export const MAX_WORKSPACE_NAME_LENGTH = 100

export type WorkspaceName = { name: string; generated: string; revision?: string }

export function isWorkspaceName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_WORKSPACE_NAME_LENGTH &&
    Slug.normalize(value) === value
  )
}
