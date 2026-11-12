import { Schema } from "effect"
import { tmpdir } from "./tmpdir.js"

export const workQueueDefinition = {
  name: "wq_get_work",
  description: "Synthetic work lookup",
  inputSchema: {
    type: "object" as const,
    properties: { issueId: { type: "string" } },
    required: ["issueId"],
    additionalProperties: false,
  },
}

export async function workQueueFixture(
  options: {
    name?: string
    call?: (id: unknown) => Response | Promise<Response>
    list?: () => Promise<void>
  } = {},
) {
  const directory = await tmpdir()
  const messages: string[] = []
  const arrived = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const message = Schema.decodeUnknownSync(
        Schema.Struct({
          method: Schema.String,
          id: Schema.optional(Schema.Unknown),
        }),
      )(await request.json())
      messages.push(message.method)
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (message.method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "synthetic", version: "1" },
          },
        })
      if (message.method === "tools/list") {
        await options.list?.()
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: { tools: [{ ...workQueueDefinition, name: options.name ?? workQueueDefinition.name }] },
        })
      }
      if (message.method === "tools/call") {
        arrived.resolve()
        return (
          options.call?.(message.id) ??
          Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: "synthetic native completion" }],
            },
          })
        )
      }
      return new Response(null, { status: 400 })
    },
  })
  return {
    directory: directory.path,
    raw: JSON.stringify({
      directory: directory.path,
      project: "TEST",
      tools: [options.name ?? workQueueDefinition.name],
      url: `http://127.0.0.1:${server.port}/mcp?project=TEST`,
    }),
    messages,
    arrived: arrived.promise,
    async [Symbol.asyncDispose]() {
      await server.stop(true)
      await directory[Symbol.asyncDispose]()
    },
  }
}
