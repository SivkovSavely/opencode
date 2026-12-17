export * as CommandPlugin from "./command.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Stream } from "effect"
import { Bus } from "../bus.js"
import { Command } from "../command.js"
import { Location } from "../location.js"
import { Mcp } from "../mcp/index.js"
import PROMPT_INITIALIZE from "./command/initialize.txt"
import PROMPT_REVIEW from "./command/review.txt"

export const Plugin = define({
  id: "opencode.command",
  effect: Effect.fn(function* (ctx) {
    const location = yield* Location.Service
    const mcp = yield* Mcp.Service
    const bus = yield* Bus.Service
    const commands = yield* Command.Service
    const loaded = { prompts: [] as Mcp.Prompt[] }
    yield* bus.subscribe(Mcp.PromptsChanged).pipe(
      Stream.runForEach(() =>
        mcp.prompts().pipe(
          Effect.tap((prompts) => Effect.sync(() => (loaded.prompts = prompts))),
          Effect.andThen(ctx.command.reload()),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    loaded.prompts = yield* mcp.prompts()
    yield* commands.transform((editor) => {
      for (const [name, description, template] of [
        ["init", "guided AGENTS.md setup", PROMPT_INITIALIZE],
        ["review", "review changes [commit|branch|pr], defaults to uncommitted", PROMPT_REVIEW],
      ] as const) {
        const expand = (input: Command.Invocation) => ({
          ...input.prompt,
          text: append(template.replace("${path}", location.project.directory), input.prompt.text),
        })
        editor.add({
          name,
          description,
          prepare: (input) => Effect.succeed({ prompt: expand(input) }),
          execute: (input) =>
            ctx.session
              .prompt({
                ...expand(input),
                sessionID: input.sessionID,
                delivery: input.delivery,
                selection: input.selection,
              })
              .pipe(Effect.asVoid),
        })
      }
      for (const prompt of loaded.prompts) {
        const name = mcpCommandName(prompt.server, prompt.name)
        const declared = prompt.arguments ?? []
        const prepare = Effect.fnUntraced(function* (input: Command.Invocation) {
          const args = Command.parseArguments(input.prompt.text)
          const missing = declared.filter((argument, index) => argument.required && args[index] === undefined)
          if (missing.length > 0)
            return yield* Effect.fail(
              new Error(
                `/${name} needs ${missing.map((argument) => argument.name).join(", ")}. Usage: /${name} ${declared
                  .map((argument) => (argument.required ? `<${argument.name}>` : `[${argument.name}]`))
                  .join(" ")}`,
              ),
            )
          if (input.selection?.model || input.selection?.variant !== undefined || input.foreground?.fallback) {
            const parent = input.capturedParent ?? input.direct?.session
            if (!parent || !input.capture) return yield* Effect.fail(new Error("Command selection resolver unavailable"))
            const live =
              !input.capturedParent && input.delivery === "steer" && input.direct?.live
                ? yield* input.direct.live
                : undefined
            yield* input.capture(
              { ...parent, agent: input.foreground?.agent ?? parent.agent },
              { ...input.selection, model: input.selection?.model ?? input.foreground?.fallback },
              live,
            )
          }
          const result = yield* mcp
            .prompt({
              server: prompt.server,
              name: prompt.name,
              sessionID: input.sessionID,
              // Optional arguments the user left out are omitted, not sent as empty strings.
              args: Object.fromEntries(
                declared.flatMap((argument, index) => {
                  const value = args[index]
                  return value === undefined ? [] : [[argument.name, value]]
                }),
              ),
            })
            .pipe(
              Effect.mapError(
                (error) => new Error(`MCP prompt ${prompt.server}:${prompt.name} failed: ${error.message}`),
              ),
            )
          if (!result) return yield* Effect.fail(new Error(`MCP prompt not found: ${prompt.server}:${prompt.name}`))
          return {
            prompt: {
              ...input.prompt,
              text: result.messages
                .map((message) => promptMessageText(message.content))
                .join("\n")
                .trim(),
            },
          }
        })
        editor.add({
          name,
          description: prompt.description,
          prepare,
          execute: (input) =>
            prepare(input).pipe(
              Effect.flatMap(({ prompt }) =>
                ctx.session.prompt({
                  ...prompt,
                  sessionID: input.sessionID,
                  delivery: input.delivery,
                  selection: input.selection,
                }),
              ),
              Effect.asVoid,
            ),
        })
      }
    })
  }),
})

function append(template: string, input: string) {
  const value = input.trim()
  if (template.includes("$ARGUMENTS")) return template.replaceAll("$ARGUMENTS", () => value)
  return [template, value].filter(Boolean).join("\n\n")
}

function promptMessageText(content: Mcp.PromptResult["messages"][number]["content"]) {
  if (content.type === "text") return content.text
  // An embedded text resource is part of the prompt; binary resources and media have no text to send.
  if (content.type === "resource" && "text" in content.resource) return content.resource.text
  return ""
}

function mcpCommandName(server: string, prompt: string) {
  return `${sanitize(server)}:${sanitize(prompt)}`
}

function sanitize(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_")
}
