import { appendFile } from "node:fs/promises"
import { Effect, Layer, Stream } from "effect"
import { TestLLM } from "../../../ai/src/testing"
import { LLMClient } from "../../../ai/src/effect"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { ServerFetch } from "@opencode/server/fetch"

const root = process.env.OPENCODE_E2E_ROOT
if (!root || !process.env.OPENCODE_E2E_TOKEN) throw new Error("Use the isolated F023 runner")
const gates = new Map<string, { labels: Set<string>; ready: ReturnType<typeof Promise.withResolvers<void>> }>()

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
      yield* llm.serve((request) => {
        if (request.system.some((part) => part.text.startsWith("You name conversations")))
          return TestLLM.text("F023 fixture", "title")
        const user = request.messages
          .filter((message) => message.role === "user")
          .flatMap((message) => message.content)
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
        const match = /F023_([a-f0-9]+)_([ABR])/.exec(user)
        if (!match) throw new Error(`Unexpected synthetic prompt: ${user}`)
        const key = match[1]!
        const label = match[2]!
        const results = request.messages
          .flatMap((message) => message.content)
          .filter((part) => part.type === "tool-result")
        const responses = [
          TestLLM.toolCall(`read-${label}`, "read", { path: "target.txt" }),
          TestLLM.toolCall(`edit-${label}`, "edit", {
            path: "target.txt",
            oldString: label,
            newString: `${label}-edited`,
          }),
          TestLLM.toolCall(`write-${label}`, "write", { path: "written.txt", content: `${label}-written\n` }),
          TestLLM.toolCall(`shell-${label}`, "shell", {
            command: `printf '${label}-shell\\n' > shell.txt; pwd; cat target.txt`,
          }),
          TestLLM.text(`F023 ${label} complete`, `done-${label}`),
        ]
        const response = responses[results.length]
        if (!response) throw new Error(`Unexpected synthetic step count ${results.length}`)
        return Stream.unwrap(
          Effect.promise(async () => {
            await appendFile(
              `${root}/model-requests.jsonl`,
              JSON.stringify({ key, label, results, system: request.system }) + "\n",
            )
            if (label !== "R" && results.length === 0) {
              const gate = gates.get(key) ?? { labels: new Set<string>(), ready: Promise.withResolvers<void>() }
              gates.set(key, gate)
              gate.labels.add(label)
              if (gate.labels.size === 2) gate.ready.resolve()
              await gate.ready.promise
            }
            return Stream.fromIterable(response)
          }),
        )
      })
      const handler = yield* ServerFetch.make(
        {
          app: { version: "f023-synthetic" },
          database: { path: `${root}/test.db` },
          password: "synthetic-f023",
          config: {
            directory: `${root}/home`,
            project: false,
            claude: false,
            content: JSON.stringify({
              model: "f023/native",
              update: "disable",
              share: "disabled",
              formatter: false,
              lsp: false,
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
              providers: {
                f023: {
                  name: "F023 offline deterministic model",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { apiKey: "synthetic-only", baseURL: "http://127.0.0.1:9" },
                  models: { native: { name: "F023 Native", limit: { context: 200000, output: 1000 } } },
                },
              },
            }),
          },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        {
          overrides: [LayerNodePlatform.llmClient.replace(Layer.succeed(LLMClient.Service, llm))],
        },
      )
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            idleTimeout: 0,
            fetch: (request) => handler(request),
          }),
        ),
        (server) =>
          Effect.promise(async () => {
            await server.stop(true)
          }),
      )
      console.log(`F023_READY ${JSON.stringify({ origin: `http://127.0.0.1:${server.port}` })}`)
      yield* Effect.callback<void>((resume) => {
        const stop = () => resume(Effect.void)
        process.once("SIGTERM", stop)
        return Effect.sync(() => process.removeListener("SIGTERM", stop))
      })
    }),
  ),
)
