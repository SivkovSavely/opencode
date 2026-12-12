import type { LocationGetOutput, OpenCodeClient } from "@opencode/client/promise"
import type { Data } from "@opencode/client/solid"

export class WorktreeCleanupError extends Error {
  constructor(
    readonly directory: string,
    cause: unknown,
  ) {
    super(`Worktree cleanup failed: ${directory}`, { cause })
  }
}

export async function createWorktree(input: {
  api: Pick<OpenCodeClient, "location" | "worktree">
  data: Pick<Data, "location">
  directory: string
  project?: LocationGetOutput["project"]
  branch?: string
  signal?: AbortSignal
}) {
  if (input.signal?.aborted) return
  const project = input.project ?? (await input.api.location.get({ location: { directory: input.directory } })).project

  if (input.signal?.aborted) return

  const created = await input.api.worktree.create({
    projectID: project.id,
    from: project.canonical,
    branch: input.branch,
  })

  // Populate the client cache before the destination session mounts.
  await input.data.location.syncInfo({ directory: created.directory }).catch(async (cause) => {
    await input.api.worktree
      .remove({ projectID: project.id, directory: created.directory, force: false })
      .catch((cleanup) => {
        throw new WorktreeCleanupError(created.directory, { initialization: cause, cleanup })
      })
    throw cause
  })

  if (input.signal?.aborted) {
    await input.api.worktree
      .remove({ projectID: project.id, directory: created.directory, force: false })
      .catch((cause) => {
        throw new WorktreeCleanupError(created.directory, cause)
      })

    return
  }

  return created.directory
}
