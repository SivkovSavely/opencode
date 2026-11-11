import { suiteProfile } from "./suite-profile"
import { existsSync } from "node:fs"

const original = {
  db: process.env.OPENCODE_DB,
  fetch: process.env.OPENCODE_DISABLE_MODELS_FETCH,
  home: process.env.HOME,
}
const profile = await suiteProfile()
const db = process.env.OPENCODE_DB!
const result: {
  root: string
  captured?: string
  count?: number
  disabledRequests?: number
  controlRequests?: number
  restored?: boolean
  removed?: boolean
} = { root: profile.root }
const requests = { count: 0, arrived: Promise.withResolvers<void>() }
const catalog = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    requests.count++
    requests.arrived.resolve()
    return Response.json({})
  },
})
try {
  const { Effect } = await import("effect")
  const { OpenCode, Session, Location, AbsolutePath } = await import("../../src/effect")
  const { Global } = await import("@opencode/util/global")
  result.captured = Global.Path.data
  const options = {
    database: { path: db },
    models: { fetch: false, url: catalog.url.origin },
    config: { project: false, claude: false, content: "{}" },
    fs: { filewatcher: false },
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const first = yield* OpenCode.create(options)
        yield* first.model.list({
          location: Location.Ref.make({ directory: AbsolutePath.make(`${profile.root}/home`) }),
        })
        yield* first.sessions.create({
          id: Session.ID.create(),
          location: Location.Ref.make({ directory: AbsolutePath.make(`${profile.root}/home`) }),
        })
      }),
    ),
  )
  result.disabledRequests = requests.count
  // Positive control: the same native host can reach this catalog when discovery is enabled.
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const control = yield* OpenCode.create({
          ...options,
          database: { path: ":memory:" },
          models: { fetch: true, url: catalog.url.origin },
        })
        yield* control.model.list({
          location: Location.Ref.make({ directory: AbsolutePath.make(`${profile.root}/home`) }),
        })
        yield* Effect.promise(() => requests.arrived.promise)
      }),
    ),
  )
  result.controlRequests = requests.count
  // A later import and a second host reuse the original private profile, not a switched per-test XDG path.
  const again = await import("../../src/effect")
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const second = yield* again.OpenCode.create(options)
        yield* second.sessions.create({
          id: again.Session.ID.create(),
          location: again.Location.Ref.make({ directory: again.AbsolutePath.make(`${profile.root}/home`) }),
        })
        result.count = (yield* second.sessions.list({})).data.length
      }),
    ),
  )
  if (process.argv[2] === "fail") throw new Error("Intentional SDK fixture failure")
} finally {
  await catalog.stop(true)
  await profile[Symbol.asyncDispose]()
  result.restored =
    process.env.OPENCODE_DB === original.db &&
    process.env.OPENCODE_DISABLE_MODELS_FETCH === original.fetch &&
    process.env.HOME === original.home
  result.removed = !existsSync(profile.root)
  console.log(`F023_SDK_PROFILE ${JSON.stringify(result)}`)
}
