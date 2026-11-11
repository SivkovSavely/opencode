import { Effect, Stream } from "effect"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { ServerFetch } from "@opencode/server/fetch"
import { OpenCode } from "@opencode/client/promise"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { TestLLM } from "../../../ai/src/testing"
import { importTranscriptFixture } from "../../../core/test/fixture/transcript-import"

const home = process.env.OPENCODE_TEST_HOME!
const path = `${home}/transcript.db`
const options: {
  port?: number
  modelName?: string
  prepare?: { sessionID: string; title: string; text: string; running?: boolean }
} = JSON.parse(process.argv[2] ?? "{}")
if (!(await Bun.file(path).exists()))
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        // Keep the imported turn outside the first native history window.
        yield* importTranscriptFixture(database.db, home, 80)
      }).pipe(
        Effect.provide(Database.layer({ path })),
        Effect.provideService(Global.Service, Global.make({ data: home })),
      ),
    ),
  )

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const running = Promise.withResolvers<void>()
      const handler = yield* ServerFetch.make(
        {
          app: { version: "f002-fixture" },
          database: { path },
          password: "synthetic-f002",
          config: {
            directory: home,
            project: false,
            claude: false,
            content: JSON.stringify(
              options.modelName
                ? {
                    model: "f020/native",
                    providers: {
                      f020: {
                        name: "F020 Offline Fixture",
                        package: "@opencode/ai/providers/openai-compatible",
                        settings: { apiKey: "synthetic-only", baseURL: "http://127.0.0.1:9" },
                        models: { native: { name: options.modelName, limit: { context: 200000, output: 1000 } } },
                      },
                    },
                  }
                : {},
            ),
          },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        {
          overrides: options.modelName
            ? [
                LayerNodePlatform.llmClient.replace(
                  TestLLM.testLayer({
                    fallback: options.prepare?.running
                      ? Stream.unwrap(
                          Effect.sync(() => {
                            running.resolve()
                            return TestLLM.hangAfter(
                              ...TestLLM.text("F020 native work is running", "f020-running").slice(0, -2),
                            )
                          }),
                        )
                      : TestLLM.text("F020 native model answer", "f020-answer"),
                  }),
                ),
              ]
            : [],
        },
      )
      if (options.prepare) {
        const api = OpenCode.make({
          baseUrl: "http://127.0.0.1",
          headers: { authorization: `Basic ${btoa("opencode:synthetic-f002")}` },
          fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
            preconnect: fetch.preconnect,
          }),
        })
        const prepare = options.prepare
        yield* Effect.promise(() => api.session.update({ sessionID: prepare.sessionID, title: prepare.title }))
        yield* Effect.promise(() => api.session.prompt({ sessionID: prepare.sessionID, text: prepare.text }))
        yield* Effect.promise(() =>
          prepare.running
            ? Promise.race([
                running.promise,
                api.experimental.session.wait({ sessionID: prepare.sessionID }).then(() => {
                  throw new Error("Expected synthetic model work to remain active before listening")
                }),
              ])
            : api.experimental.session.wait({ sessionID: prepare.sessionID }),
        )
      }
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: options.port ?? 0,
            fetch: (request) => handler(request),
            idleTimeout: 0,
          }),
        ),
        (server) =>
          Effect.promise(async () => {
            await server.stop(true)
          }),
      )
      console.log(`F002_READY http://127.0.0.1:${server.port} pid=${process.pid}`)
      yield* Effect.callback<void>((resume) => {
        const stop = () => resume(Effect.void)
        process.once("SIGTERM", stop)
        return Effect.sync(() => process.removeListener("SIGTERM", stop))
      })
    }),
  ),
)
