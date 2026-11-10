export * as McpEnableTool from "./mcp-enable.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Bus } from "../../bus.js"
import { Location } from "../../location.js"
import { Mcp } from "../../mcp/index.js"
import { Permission } from "../../permission.js"
import { McpActivation } from "../../session/mcp-activation.js"
import { SessionStore } from "../../session/store.js"

export const Plugin = {
  id: "opencode.tools.experimental.mcp-enable",
  effect: Effect.fn("McpEnableTool.Plugin")(function* (ctx: Context) {
    const mcp = yield* Mcp.Service
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const sessions = yield* SessionStore.Service
    const location = yield* Location.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "mcp_enable",
          options: { codemode: false },
          description:
            "Experimental: activate an already configured MCP server for this Session. Requires separate approval before connecting. This does not approve its tools or resource reads. Newly available capabilities can be used on the next step.",
          input: Schema.Struct({
            name: Schema.NonEmptyString.annotate({
              description: "Exact raw configured server name from the activation catalogue.",
            }),
          }),
          output: Schema.Struct({ activated: Schema.Boolean, message: Schema.String }),
          execute: (input, context) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const configuration = yield* restore(mcp.configuration(input.name))
                const session = yield* restore(sessions.get(context.sessionID))
                if (
                  !session ||
                  session.location.directory !== location.directory ||
                  session.location.workspaceID !== location.workspaceID
                )
                  return yield* new ToolFailure({ message: "MCP activation requires the current Session's Location." })
                yield* restore(
                  permission.assert({
                    action: "mcp_enable",
                    resources: [input.name],
                    save: [`=${input.name}`],
                    metadata: { server: input.name },
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source: { type: "tool", messageID: context.messageID, id: context.id },
                  }),
                )
                const connected = yield* restore(mcp.ensureConnected(input.name, configuration.identity))
                if (connected.status.status !== "connected")
                  return {
                    output: {
                      activated: false,
                      message:
                        connected.status.status === "needs_auth"
                          ? `MCP server "${input.name}" needs explicit authentication or client registration. Sign in from /mcps, then request mcp_enable again. No Session grant was stored.`
                          : `MCP server "${input.name}" did not connect. No Session grant was stored. ${"error" in connected.status ? connected.status.error : connected.status.status}`,
                    },
                  }
                // This interruptible checkpoint precedes the atomic admission. Once admitted, finish with its persisted outcome.
                yield* restore(Effect.void)
                yield* McpActivation.commit(bus, {
                  sessionID: context.sessionID,
                  server: input.name,
                  identity: connected.identity,
                })
                // Native interruption can end the caller after commit; retain the authoritative admission in its tool evidence.
                const metadata = { experimental: { mcpActivation: { name: input.name, activated: true } } }
                yield* context.progress(metadata)
                return {
                  output: {
                    activated: true,
                    message: `MCP server "${input.name}" is activated for this Session. Its eligible capabilities are available on the next step while connected.`,
                  },
                  metadata,
                }
              }),
            ).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: error.message, error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
