import { sameDirectory } from "@opencode/util/path"

type Identity = { scope: string; project: string; root: string }

type Destination =
  | { type: "default" }
  | { type: "selected"; directory: string; owner?: Identity; checkout?: { strategy?: string } }
  | { type: "reconfirm"; directory: string }

type Event =
  | { type: "choose"; directory?: string }
  | {
      type: "refresh"
      directory?: string
      source: string
      owner?: Identity
      inventory?: readonly { directory: string; strategy?: string }[]
    }

export function transitionDestination(state: Destination, event: Event): Destination {
  const directory = event.directory

  if (!directory || directory === "main" || directory === "create") return { type: "default" }

  if (event.type === "choose") return { type: "selected", directory }

  const previous = state.type !== "default" && state.directory === directory ? state : undefined

  if (previous?.type === "reconfirm") return previous

  // An inherited folder need not be a worktree. Picking the same path explicitly opts into validation.
  if (!previous && sameDirectory(directory, event.source)) return { type: "default" }

  const owner = event.owner ?? previous?.owner
  const before = previous?.owner

  if (
    before &&
    owner &&
    (before.scope !== owner.scope || before.project !== owner.project || !sameDirectory(before.root, owner.root))
  )
    return { type: "reconfirm", directory }

  const item = event.inventory?.find((entry) => sameDirectory(entry.directory, directory))

  if (event.inventory && (!item || (previous?.checkout && previous.checkout.strategy !== item.strategy)))
    return { type: "reconfirm", directory }

  return { type: "selected", directory, owner, checkout: item ? { strategy: item.strategy } : previous?.checkout }
}
