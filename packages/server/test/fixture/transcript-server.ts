import { Deferred, Effect, Schedule, Stream } from "effect"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { ServerFetch } from "@opencode/server/fetch"
import { OpenCode } from "@opencode/client/promise"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { TestLLM } from "../../../ai/src/testing"
import { importTranscriptFixture } from "../../../core/test/fixture/transcript-import"

const home = process.env.OPENCODE_TEST_HOME
if (!home) throw new Error("Transcript fixture requires a disposable OPENCODE_TEST_HOME")
const path = `${home}/transcript.db`
const password = "synthetic-f002"
const options: {
  port?: number
  modelName?: string
  prepare?: { sessionID: string; title: string; text: string; running?: boolean }
} = JSON.parse(process.argv[2] ?? "{}")
if (options.prepare && !options.modelName) throw new Error("Preparing a native session requires a fixture model")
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
      const running = yield* Deferred.make<void>()
      const config = {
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
      }
      const handler = yield* ServerFetch.make(
        {
          app: { version: "f002-fixture" },
          database: { path },
          password,
          config: { directory: home, project: false },
          instructions: { claude: false },
          models: { fetch: false },
          fs: { filewatcher: false, fff: false },
        },
        {
          overrides: [
            Config.node.replace(Config.configured({ ...config, system: false })),
            ...(options.modelName
              ? [
                  LayerNodePlatform.llmClient.replace(
                    TestLLM.testLayer({
                      fallback: options.prepare?.running
                        ? Stream.unwrap(
                            Deferred.succeed(running, undefined).pipe(
                              Effect.as(
                                TestLLM.hangAfter(
                                  ...TestLLM.text("F020 native work is running", "f020-running").slice(0, -2),
                                ),
                              ),
                            ),
                          )
                        : TestLLM.text("F020 native model answer", "f020-answer"),
                    }),
                  ),
                ]
              : []),
          ],
        },
      )
      if (options.modelName) {
        const api = OpenCode.make({
          baseUrl: "http://127.0.0.1",
          headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
          fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
            preconnect: fetch.preconnect,
          }),
        })
        // Native catalog reads may return a partial snapshot while the configured provider activates.
        yield* Effect.promise((signal) => api.model.list({ location: { directory: home } }, { signal })).pipe(
          Effect.repeat({
            until: ({ data }) => data.some((model) => model.providerID === "f020" && model.id === "native"),
            schedule: Schedule.spaced("25 millis"),
          }),
          Effect.timeout("10 seconds"),
        )
        const prepare = options.prepare
        if (prepare) {
          const sessionID = prepare.sessionID
          yield* Effect.promise((signal) => api.session.update({ sessionID, title: prepare.title }, { signal }))
          yield* Effect.promise((signal) => api.session.prompt({ sessionID, text: prepare.text }, { signal }))
          const idle = Effect.promise((signal) => api.experimental.session.wait({ sessionID }, { signal }))
          yield* prepare.running
            ? Effect.raceFirst(
                Deferred.await(running),
                idle.pipe(
                  Effect.andThen(Effect.die("Expected synthetic model work to remain active before listening")),
                ),
              )
            : idle
        }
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
