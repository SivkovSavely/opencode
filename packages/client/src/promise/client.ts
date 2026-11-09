export * as OpenCode from "./client.js"

import { SharedEvents } from "../shared-events.js"
import { OpenCode } from "./generated/index.js"
import type { ClientOptions } from "./generated/client.js"
import { makeRpc } from "./rpc.js"

export type { ClientOptions, RequestOptions } from "./generated/client.js"

export function make(options: ClientOptions) {
  const raw = OpenCode.make({
    ...options,
    fetch: Object.assign((input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      // Strict queue routes carry the owning Session scope in their request.
      if (
        new URL(input instanceof Request ? input.url : String(input)).pathname.match(
          /\/api\/experimental\/queue(?:\/|$)/,
        )
      ) {
        headers.delete("x-opencode-directory")
        headers.delete("x-opencode-workspace")
      }
      return (options.fetch ?? fetch)(input, { ...init, headers })
    }, options.fetch ?? fetch),
  })
  const events = SharedEvents.make((signal, onActivity) => raw.event.subscribe(undefined, { signal, onActivity }))
  return {
    ...raw,
    rpc: Object.assign(makeRpc(raw, events), raw.rpc),
    event: events,
  }
}
