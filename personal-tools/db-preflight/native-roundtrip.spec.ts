import { expect, test } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../packages/core/test/fixture/tmpdir"
import { Hash } from "../../packages/util/src/hash"
import { convert } from "./text-transfer.mjs"
import { verify } from "./verify-transfer.mjs"

test("stock import and export preserve a converted v1 text exchange at its new destination", async () => {
  if (!process.env.OPENCODE_TEST_HOME || process.env.HOME !== process.env.OPENCODE_TEST_HOME) {
    throw new Error("Run through packages/core/script/test.ts for an isolated home")
  }
  const { serveRoutes } = await import("../../packages/server/test/fixture/routes")
  await using destination = await tmpdir()
  const directory = destination.path
  const sessionID = "ses_roundtrip"
  const candidate = convert({
    info: { id: sessionID, projectID: "source", title: "Synthetic", time: { created: 1, updated: 4 } },
    messages: [
      {
        info: { sessionID, id: "msg_question", role: "user", time: { created: 2 } },
        parts: [{ sessionID, messageID: "msg_question", id: "prt_q", type: "text", text: "Hello?" }],
      },
      {
        info: {
          sessionID, id: "msg_reply", role: "assistant", parentID: "msg_question", agent: "build",
          providerID: "local", modelID: "tiny", finish: "stop", time: { created: 3, completed: 4 },
          cost: 0.25, tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [{ sessionID, messageID: "msg_reply", id: "prt_a", type: "text", text: "Hello!" }],
      },
    ],
  }, directory)

  await Effect.gen(function* () {
    const server = yield* serveRoutes({
      app: { version: "test" },
      database: { path: ":memory:" },
      config: { directory },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const base = "http://opencode.local/api/experimental/session"
    const updatedMin = Date.now()
    const imported = yield* Effect.promise(() => server.fetch(`${base}/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(candidate),
    }))
    const updatedMax = Date.now()
    expect(imported.status).toBe(200)
    expect(yield* Effect.promise(() => imported.json())).toMatchObject({ data: { id: sessionID } })
    const exported = yield* Effect.promise(() => server.fetch(`${base}/${sessionID}/export`))
    expect(exported.status).toBe(200)
    const result = (yield* Effect.promise(() => exported.json())) as { data: unknown }
    expect(result).toMatchObject({ data: { messages: [{ text: "Hello?" }, { content: [{ text: "Hello!" }] }] } })
    const projectID = Hash.fast(`directory:${directory}`)
    expect(verify(candidate, result.data, { projectID, location: { directory }, updatedMin, updatedMax })).toEqual([])
  }).pipe(Effect.scoped, Effect.runPromise)
})
