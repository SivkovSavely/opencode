import { createMemo } from "solid-js"
import type { ServerCtx } from "@/context/global"

// The route loads the session and messages on activation. Restoring a tab only observes the cache.
export function createSessionTabState(
  cache: () => Pick<ServerCtx["sync"]["session"], "peek"> | undefined,
  id: () => string,
  title: () => string | undefined,
) {
  const session = createMemo(() => cache()?.peek(id()))
  const visible = createMemo(() => !!cache() || !!title())
  return { session, visible }
}
