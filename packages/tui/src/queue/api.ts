import type { OpenCodeClient } from "@opencode/client"
import type { QueueAPI } from "./controller"
import type { JsonValue } from "@opencode/client"
import type { Schema } from "effect"

export function createQueueAPI(api: () => OpenCodeClient): QueueAPI {
  const run = async (
    sessionID: string,
    request: (
      owner: OpenCodeClient,
      scope: { sessionID: string; projectID: string; directory: string },
    ) => Promise<unknown>,
  ) => {
    const owner = api()
    // Refresh owner metadata, rather than trusting startup or a pre-move cache.
    const session = await owner.session.get({ sessionID })
    if (session.id !== sessionID || api() !== owner) throw new Error("Queue Session origin changed")
    const result = await request(owner, {
      sessionID,
      projectID: session.projectID,
      directory: session.location.directory,
    })
    if (api() !== owner) throw new Error("Queue response origin changed")
    return result
  }
  return {
    list: (sessionID) => run(sessionID, (owner, scope) => owner.experimental.queue.snapshot(scope)),
    submit: (sessionID, input) =>
      run(sessionID, (owner, scope) => {
        const payload = input.payload
        return owner.experimental.queue.submit({
          scope,
          input: {
            ...input,
            payload:
              payload.kind !== "prompt"
                ? payload
                : {
                    ...payload,
                    format:
                      payload.format?.type === "json_schema"
                        ? {
                            ...payload.format,
                            schema: Object.fromEntries(
                              Object.entries(payload.format.schema).map(([key, value]) => [key, mutableJson(value)]),
                            ),
                          }
                        : payload.format,
                  },
          },
        })
      }),
    update: (sessionID, input) => run(sessionID, (owner, scope) => owner.experimental.queue.update({ scope, input })),
    flush: (sessionID, revision) =>
      run(sessionID, (owner, scope) => owner.experimental.queue.flush({ scope, revision })),
  }
}

function mutableJson(value: typeof Schema.Json.Type): JsonValue {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(mutableJson)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mutableJson(item)]))
}
