import { Clock, Context, Effect } from "effect"
import { Global } from "@opencode/util/global"
import { ServerProcess } from "../../src/process"

const [directory, token, timestamp] = process.argv.slice(2)
if (!directory || !token) throw new Error("Private directory and ownership token required")
const now = timestamp === undefined ? undefined : Number(timestamp)
if (now !== undefined && !Number.isFinite(now)) throw new Error("Invalid private fixture clock")
const live = Context.get(Context.empty(), Clock.Clock)
const clock: Clock.Clock =
  now === undefined
    ? live
    : {
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.succeed(now),
        currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
        currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) => live.sleep(duration),
      }
setTimeout(() => process.exit(70), 45_000).unref()
await Effect.runPromise(
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "schedule-fixture",
      app: { version: "fixture" },
      database: { path: `${directory}/schedule.sqlite` },
      config: {
        global: false,
        system: false,
        project: false,
        claude: false,
        content: JSON.stringify({ experimental: { schedules: true }, permission: { shell: "allow" } }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    if (!("port" in server.address)) return yield* Effect.die("Expected TCP listener")
    console.log(
      `F035_UI_READY ${JSON.stringify({ token, pid: process.pid, url: `http://127.0.0.1:${server.address.port}` })}`,
    )
    yield* Effect.never
  }).pipe(
    Effect.scoped,
    Effect.provideService(Global.Service, Global.make({ data: directory })),
    Effect.provideService(Clock.Clock, clock),
  ),
)
