export * as Shell from "./shell.js"

import path from "path"
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Schema, Schedule, Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { produce } from "immer"
import { Shell } from "@opencode/schema/shell"
import { AppProcess } from "@opencode/util/process"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Bus } from "./bus.js"
import { Environment } from "./environment/index.js"
import { FileRetention } from "./file-retention.js"
import { Location } from "./location.js"
import { Global } from "@opencode/util/global"
import { ShellSelect } from "./shell/select.js"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import { PluginHooks } from "./plugin/hooks.js"
import { SessionEnvironment } from "./session/environment.js"
import { SessionSchema } from "./session/schema.js"
import { Config } from "./config.js"
import { ToolOutput } from "./tool-output.js"
import { ShellResult } from "./shell/result.js"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Shell.NotFoundError", {
  id: Shell.ID,
}) {}

// Keep recent exited processes observable in memory, including their file-backed output.
// The process-local cap complements the time-based sweep, which also cleans files left by restarts.
const EXITED_LIMIT = 25
export const RETENTION = Duration.days(7)
export const DIRECTORY = "shell"

type Info = Shell.Info
type CreateInput = Shell.CreateInput & {
  shell?: string
}

type Active = {
  // Immutable snapshot; lifecycle updates replace it via immer `produce`.
  info: Info
  file: string
  size: number
  newlines: number
  incomplete: boolean
  // Resolves with the terminal Info once the command exits, times out, or is killed. A wait
  // started after termination resolves immediately from the already-completed deferred.
  done: Deferred.Deferred<Info, NotFoundError>
  changed: Deferred.Deferred<void, NotFoundError>
  released: Deferred.Deferred<void>
  cancel?: () => Effect.Effect<void>
  timeoutFiber?: Fiber.Fiber<void>
  timeout?: (duration: number) => Effect.Effect<void>
}

type Ended = {
  status: "exited" | "timeout" | "killed"
  exit?: number
  signal?: string
  completed: number
}

/**
 * Location-owned non-interactive shell command process service.
 *
 * Each `create` spawns one shell command, captures combined stdout/stderr to a
 * file, and returns an ID. Clients poll `get` for status and `output` for
 * file-backed output by cursor. No session, message, or permission state lives
 * here; callers (e.g. `ShellTool`) own that association and store the shell ID.
 */
export interface Interface {
  readonly create: <E = never, R = never>(
    input: CreateInput,
    before?: (input: ShellCreateBefore) => Effect.Effect<void, E, R>,
    admitted?: (info: Shell.Info) => Effect.Effect<void, E, R>,
    boundary?: Effect.Effect<void, E, R>,
  ) => Effect.Effect<Shell.Info, E | AppProcess.AppProcessError, R>
  // Currently running commands only; exited shells are retained for get/output but excluded here.
  readonly list: () => Effect.Effect<Shell.Info[]>
  readonly get: (id: Shell.ID) => Effect.Effect<Shell.Info, NotFoundError>
  // Resolves once the command reaches a terminal status, returning its final Info. Fails with
  // NotFoundError if the command is unknown or is removed before it terminates.
  readonly wait: (id: Shell.ID) => Effect.Effect<Shell.Info, NotFoundError>
  // A known shell's terminal state and bounded tail. Missing capture remains distinct from its exit status.
  readonly result: (started: Shell.Info) => Effect.Effect<ShellResult.Result>
  // Replaces the running command's timeout from now; zero clears it. Ignored once the command has
  // ended or timed out, even while its process is still being killed or its output captured.
  readonly timeout: (id: Shell.ID, duration: number) => Effect.Effect<Shell.Info, NotFoundError>
  readonly output: (id: Shell.ID, input?: Shell.OutputInput) => Effect.Effect<Shell.Output, NotFoundError>
  readonly cancel: (id: Shell.ID) => Effect.Effect<void, NotFoundError>
  readonly remove: (id: Shell.ID) => Effect.Effect<void, NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Shell") {}

export const cleanup = Effect.fn("Shell.cleanup")(function* () {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const directory = path.join(global.data, DIRECTORY)
  const projects = yield* fs.readDirectoryEntries(directory).pipe(
    Effect.map((entries) => entries.filter((entry) => entry.type === "directory")),
    Effect.orElseSucceed(() => []),
  )
  const files = yield* Effect.forEach(
    projects,
    (project) =>
      fs.readDirectoryEntries(path.join(directory, project.name)).pipe(
        Effect.map((entries) =>
          entries.flatMap((entry) =>
            entry.type === "file" && /^sh_[0-9a-f]{12}.*\.out$/.test(entry.name)
              ? [path.join(directory, project.name, entry.name)]
              : [],
          ),
        ),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 8 },
  )
  yield* FileRetention.cleanup(fs, files.flat(), RETENTION)
})

const cleanupLayer = Layer.effectDiscard(
  cleanup().pipe(Effect.repeat(Schedule.spaced(Duration.hours(1))), Effect.forkScoped),
)

const cleanupNode = makeGlobalNode({
  name: "shell-output-cleanup",
  layer: cleanupLayer,
  deps: [FSUtil.node, Global.node],
})

const layer = () =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const location = yield* Location.Service
      const global = yield* Global.Service
      const shell = yield* ShellSelect.Service
      const environment = yield* Environment.Service
      const hooks = yield* PluginHooks.Service
      const environments = yield* SessionEnvironment.Service
      const config = yield* Config.Service
      const scope = yield* Scope.Scope
      const commands = new Map<Shell.ID, Active>()
      const exitOrder: Shell.ID[] = []

      const outputDir = path.join(global.data, DIRECTORY, location.project.id)
      const { mkdir, unlink, open } = yield* Effect.promise(() => import("fs/promises"))
      const { createReadStream } = yield* Effect.promise(() => import("fs"))
      yield* Effect.promise(() => mkdir(outputDir, { recursive: true }))

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          for (const command of commands.values()) {
            if (command.cancel) yield* command.cancel()
            if (command.timeoutFiber) yield* Fiber.interrupt(command.timeoutFiber)
            // Teardown interrupts pending commands; it is not a terminal command failure.
            yield* Deferred.interrupt(command.done)
            yield* Deferred.interrupt(command.changed)
          }
          commands.clear()
          exitOrder.length = 0
        }),
      )

      const require = Effect.fnUntraced(function* (id: Shell.ID) {
        const command = commands.get(id)
        if (!command) return yield* new NotFoundError({ id })
        return command
      })

      const removeCommand = Effect.fnUntraced(function* (id: Shell.ID) {
        const command = commands.get(id)
        const index = exitOrder.indexOf(id)
        if (index !== -1) exitOrder.splice(index, 1)
        if (!command) return
        if (command.cancel) yield* command.cancel()
        commands.delete(id)
        if (command.timeoutFiber) yield* Fiber.interrupt(command.timeoutFiber)
        // Unblock any wait still pending when the command is removed before it terminated.
        yield* Deferred.fail(command.done, new NotFoundError({ id }))
        yield* Deferred.fail(command.changed, new NotFoundError({ id }))
        yield* Effect.promise(() => unlink(command.file).catch(() => {}))
        // Every shell reports exactly one exit; removing a running one ends it as killed.
        if (command.info.status === "running") yield* bus.publish(Shell.Event.Exited, { id, status: "killed" })
        yield* bus.publish(Shell.Event.Deleted, { id })
      })

      const remove = Effect.fn("Shell.remove")(function* (id: Shell.ID) {
        yield* cancel(id)
        yield* removeCommand(id)
      })

      const cancel = Effect.fn("Shell.cancel")(function* (id: Shell.ID) {
        const command = yield* require(id)
        if (command.cancel) yield* command.cancel()
        yield* Deferred.await(command.released)
      })

      const list = Effect.fn("Shell.list")(function* () {
        return Array.from(commands.values())
          .filter((command) => command.info.status === "running")
          .map((command) => command.info)
      })

      const get = Effect.fn("Shell.get")(function* (id: Shell.ID) {
        return (yield* require(id)).info
      })

      const wait = Effect.fn("Shell.wait")(function* (id: Shell.ID) {
        return yield* Deferred.await((yield* require(id)).done)
      })

      const timeout = Effect.fn("Shell.timeout")(function* (id: Shell.ID, duration: number) {
        const command = yield* require(id)
        if (command.info.status !== "running" || !command.timeout) return command.info
        yield* command.timeout(duration)
        return command.info
      })

      const output = Effect.fnUntraced(function* (id: Shell.ID, input?: Shell.OutputInput) {
        const command = yield* require(id)
        const cursor = input?.cursor ?? 0
        const limit = input?.limit ?? 65536
        while (input?.experimental?.waitForOutput && cursor >= command.size && !Deferred.isDoneUnsafe(command.done)) {
          yield* Deferred.await(command.changed)
        }
        if (Deferred.isDoneUnsafe(command.done)) yield* Deferred.await(command.done)
        if (cursor >= command.size)
          return { output: "", cursor: command.size, size: command.size, truncated: command.incomplete }
        const start = Math.max(0, cursor)
        const length = Math.min(limit, command.size - start)
        const buffer = Buffer.alloc(length)
        const bytesRead = yield* Effect.tryPromise({
          try: () =>
            new Promise<number>((resolve, reject) => {
              const stream = createReadStream(command.file, { start, end: start + length - 1 })
              let offset = 0
              stream.on("data", (chunk: string | Buffer) => {
                const bytes = Buffer.from(chunk)
                bytes.copy(buffer, offset)
                offset += bytes.length
              })
              stream.on("end", () => resolve(offset))
              stream.on("error", reject)
            }),
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) =>
            commands.get(id) !== command ? Effect.fail(new NotFoundError({ id })) : Effect.die(error),
          ),
        )
        return {
          output: buffer.subarray(0, bytesRead).toString("utf8"),
          cursor: start + bytesRead,
          size: command.size,
          truncated: command.incomplete,
        }
      })

      const result = Effect.fn("Shell.result")(function* (started: Shell.Info) {
        const info = yield* wait(started.id).pipe(
          Effect.catchTag("Shell.NotFoundError", () =>
            Effect.succeed({ ...started, status: "killed" as const, time: { ...started.time, completed: Date.now() } }),
          ),
        )
        const capture = yield* Effect.gen(function* () {
          const limits = Config.latest(yield* config.entries(), "tool_output")
          const maxLines = limits?.max_lines ?? ToolOutput.MAX_LINES
          const maxBytes = limits?.max_bytes ?? ToolOutput.MAX_BYTES
          const latest = yield* output(info.id, { cursor: Number.MAX_SAFE_INTEGER })
          const page = yield* output(info.id, { cursor: Math.max(0, latest.size - maxBytes), limit: maxBytes })
          const lines = page.output.split("\n")
          if (page.output.endsWith("\n")) lines.pop()
          const truncated = latest.truncated || latest.size > maxBytes || lines.length > maxLines
          const text = lines.length > maxLines ? lines.slice(-maxLines).join("\n") : page.output
          const total = (yield* require(info.id)).newlines + (page.output.endsWith("\n") ? 0 : 1)
          const shown = Math.min(lines.length, maxLines)
          const notice =
            latest.size > maxBytes || lines.length > maxLines
              ? `\n\n[showing lines ${total - shown + 1}-${total} of ${total}; full output saved to ${info.file}]`
              : ""
          return {
            output: `${text || "(no output)"}${notice}${latest.truncated ? "\n\n[output capture stopped before EOF]" : ""}`,
            truncated,
          }
        }).pipe(Effect.catchTag("Shell.NotFoundError", () => Effect.succeed(undefined)))
        return { info, capture }
      })

      const create = Effect.fn("Shell.create")(function* <E = never, R = never>(
        input: CreateInput,
        before?: (input: ShellCreateBefore) => Effect.Effect<void, E, R>,
        admitted?: (info: Shell.Info) => Effect.Effect<void, E, R>,
        boundary?: Effect.Effect<void, E, R>,
      ) {
        const sessionID = input.metadata?.sessionID
        const baseEnv =
          location.workspaceID !== undefined
            ? undefined
            : ((Schema.is(SessionSchema.ID)(sessionID) ? yield* environments.get(sessionID) : undefined) ?? process.env)
        const invocation: ShellCreateBefore = {
          command: input.command,
          cwd: input.cwd ?? location.directory,
          timeout: input.timeout ?? 0,
          shell: input.shell ?? (yield* shell.resolve({ priority: "config" })),
          env: {
            ...baseEnv,
            TERM: "xterm-256color",
            OPENCODE_TERMINAL: "1",
          },
        }
        const id = Shell.ID.ascending()
        const file = path.join(outputDir, `${id}.out`)
        const initial: Info = {
          id,
          status: "running",
          command: invocation.command,
          cwd: invocation.cwd,
          shell: invocation.shell,
          file,
          metadata: input.metadata ?? {},
          time: { started: Date.now() },
        }
        if (admitted) yield* admitted(initial)
        yield* hooks.trigger("shell", "create.before", invocation)
        if (before) yield* before(invocation)
        const info = { ...initial, command: invocation.command, cwd: invocation.cwd, shell: invocation.shell }
        const args = ShellSelect.args(invocation.shell, invocation.command)
        const context = yield* Effect.context<R>()

        // Capture and process ownership share one scoped manager; create returns after registration.
        const ready = Deferred.makeUnsafe<Active, AppProcess.AppProcessError | E>()
        const released = Deferred.makeUnsafe<void>()
        const managing = yield* Effect.scoped(
          Effect.gen(function* () {
            if (boundary) yield* boundary.pipe(Effect.provide(context))
            const fileHandle = yield* Effect.acquireRelease(
              Effect.promise(() => open(file, "w")),
              (handle) => Effect.promise(() => handle.close()),
            )
            const captureControl = {
              exited: Deferred.makeUnsafe<readonly [number | null, NodeJS.Signals | null]>(),
              stop: Deferred.makeUnsafe<void>(),
            }
            const handle = yield* environment.spawner
              .spawn(
                ChildProcess.make(invocation.shell, args, {
                  cwd: invocation.cwd,
                  env: invocation.env,
                  stdin: "ignore",
                  detached: process.platform !== "win32",
                  forceKillAfter: Duration.seconds(3),
                }),
              )
              .pipe(
                Effect.provideService(CrossSpawnSpawner.WaitForOutputClose, true),
                Effect.provideService(CrossSpawnSpawner.CaptureControl, captureControl),
                Effect.mapError((cause) => new AppProcess.AppProcessError({ command: invocation.command, cause })),
              )
            const command: Active = {
              info: produce(info, (draft) => {
                draft.pid = handle.pid
              }),
              file,
              size: 0,
              newlines: 0,
              incomplete: false,
              done: Deferred.makeUnsafe<Info, NotFoundError>(),
              changed: Deferred.makeUnsafe<void, NotFoundError>(),
              released,
            }
            commands.set(id, command)
            const ended = Deferred.makeUnsafe<Ended>()
            let timeoutDuration = invocation.timeout
            let timeoutChanged = Deferred.makeUnsafe<void>()
            const end = (outcome: Omit<Ended, "completed">) =>
              Effect.suspend(() => Deferred.succeed(ended, { ...outcome, completed: Date.now() }))
            const stopping = Deferred.makeUnsafe<Fiber.Fiber<void>>()

            const terminate = (status: "timeout" | "killed") =>
              Effect.gen(function* () {
                if (!(yield* end({ status }))) return
                // Initiation is independent of callers blocked in persistence or Job admission.
                const killing = yield* handle
                  .kill({ forceKillAfter: Duration.seconds(3) })
                  .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
                yield* Deferred.succeed(stopping, killing)
              }).pipe(Effect.uninterruptible)
            command.cancel = () => terminate("killed")

            const pump = yield* handle.all.pipe(
              Stream.runForEach((chunk: Uint8Array) =>
                Effect.gen(function* () {
                  // Publish size only after the write is acknowledged, so a cold cursor can read it.
                  yield* Effect.promise(() => fileHandle.writeFile(chunk))
                  command.size += chunk.length
                  for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, index + 1))
                    command.newlines++
                  const changed = command.changed
                  command.changed = Deferred.makeUnsafe<void, NotFoundError>()
                  yield* Deferred.succeed(changed, undefined)
                }),
              ),
              Effect.orDie,
              Effect.onError(() => terminate("killed")),
              Effect.forkScoped({ startImmediately: true }),
            )

            command.timeout = (duration) =>
              Effect.gen(function* () {
                if (Deferred.isDoneUnsafe(ended)) return
                if (command.timeoutFiber) yield* Fiber.interrupt(command.timeoutFiber)
                command.timeoutFiber = undefined
                timeoutDuration = duration
                const changed = timeoutChanged
                timeoutChanged = Deferred.makeUnsafe<void>()
                yield* Deferred.succeed(changed, undefined)
                if (duration === 0) return
                command.timeoutFiber = yield* Effect.sleep(Duration.millis(duration)).pipe(
                  // The Location owns the kill, so interrupting this timer cannot cancel it or join it.
                  Effect.andThen(terminate("timeout")),
                  Effect.forkIn(scope),
                )
              })

            yield* command.timeout(invocation.timeout)

            yield* Effect.gen(function* () {
              const outcome = yield* Effect.raceFirst(
                Deferred.await(captureControl.exited).pipe(
                  Effect.map(([exit, signal]) => ({
                    status: "exited" as const,
                    ...(exit === null ? { signal: signal ?? undefined } : { exit }),
                  })),
                ),
                handle.exitCode.pipe(
                  Effect.map((exit) => ({ status: "exited" as const, exit })),
                  Effect.catch((error) =>
                    Effect.succeed({
                      status: "exited" as const,
                      signal: error.cause instanceof CrossSpawnSpawner.KilledBySignal ? error.cause.signal : undefined,
                    }),
                  ),
                ),
              )
              while (true) {
                const completed = yield* Effect.raceFirst(
                  Fiber.join(pump).pipe(Effect.as(true)),
                  timeoutDuration === 0
                    ? Effect.raceFirst(
                        Effect.sleep("1 second").pipe(Effect.as(false)),
                        Deferred.await(timeoutChanged).pipe(Effect.as(undefined)),
                      )
                    : Deferred.await(timeoutChanged).pipe(Effect.as(undefined)),
                )
                if (completed === undefined) continue
                if (!completed) {
                  command.incomplete = true
                  yield* Deferred.succeed(captureControl.stop, undefined)
                  yield* Fiber.join(pump)
                }
                break
              }
              yield* end(outcome)
            }).pipe(Effect.forkScoped({ startImmediately: true }))

            yield* bus.publish(Shell.Event.Created, { info: command.info })
            yield* Deferred.succeed(ready, command)

            yield* Effect.gen(function* () {
              const outcome = yield* Deferred.await(ended)
              const capture = yield* (
                outcome.status === "exited"
                  ? Fiber.join(pump)
                  : Fiber.join(pump).pipe(
                      Effect.timeoutOrElse({
                        duration: "3500 millis",
                        orElse: () =>
                          Effect.sync(() => {
                            command.incomplete = true
                          }).pipe(Effect.andThen(Fiber.interrupt(pump))),
                      }),
                    )
              ).pipe(Effect.exit)
              if (outcome.status !== "exited") {
                const killing = yield* Deferred.await(stopping)
                yield* Fiber.join(killing)
              }
              // All successful writes are readable before terminal state becomes visible.
              yield* Effect.promise(() => fileHandle.close())
              if (commands.get(id) !== command) return
              command.info = produce(command.info, (draft) => {
                draft.status = outcome.status
                if (outcome.exit !== undefined) draft.exit = outcome.exit
                if (outcome.signal !== undefined) draft.signal = outcome.signal
                draft.time.completed = outcome.completed
              })
              yield* bus.publish(Shell.Event.Exited, {
                id,
                ...(outcome.exit !== undefined ? { exit: outcome.exit } : {}),
                status: outcome.status,
              })
              if (Exit.isFailure(capture)) yield* Deferred.failCause(command.done, capture.cause)
              if (Exit.isSuccess(capture)) yield* Deferred.succeed(command.done, command.info)
              yield* Deferred.succeed(command.changed, undefined)
              exitOrder.push(id)
              while (exitOrder.length > EXITED_LIMIT) {
                const oldest = exitOrder[0]
                if (!oldest) break
                yield* removeCommand(oldest)
              }
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  command.cancel = undefined
                  command.timeout = undefined
                  if (command.timeoutFiber) yield* Fiber.interrupt(command.timeoutFiber)
                  command.timeoutFiber = undefined
                }),
              ),
            )
          }),
        ).pipe(
          Effect.onError((cause) =>
            Effect.gen(function* () {
              const command = commands.get(id)
              if (command) {
                command.cancel = undefined
                command.timeout = undefined
                if (command.timeoutFiber) yield* Fiber.interrupt(command.timeoutFiber)
                command.timeoutFiber = undefined
                if (!Deferred.isDoneUnsafe(command.done)) {
                  command.incomplete = true
                  if (command.info.status === "running")
                    command.info = {
                      ...command.info,
                      status: "killed",
                      time: { ...command.info.time, completed: Date.now() },
                    }
                  const failed = yield* Effect.failCause(cause).pipe(Effect.orDie, Effect.exit)
                  if (Exit.isFailure(failed)) yield* Deferred.failCause(command.done, failed.cause)
                  yield* Deferred.succeed(command.changed, undefined)
                }
              }
              yield* Deferred.failCause(ready, cause)
            }),
          ),
          Effect.ensuring(Deferred.succeed(released, undefined)),
          Effect.forkIn(scope),
        )

        const command = yield* Deferred.await(ready).pipe(Effect.onInterrupt(() => Fiber.interrupt(managing)))
        return command.info
      })

      return Service.of({ create, list, get, wait, result, timeout, output, remove, cancel })
    }),
  )

export const node = makeLocationNode({
  service: Service,
  layer: layer(),
  deps: [
    Bus.node,
    Location.node,
    Global.node,
    ShellSelect.node,
    Environment.node,
    PluginHooks.node,
    SessionEnvironment.node,
    Config.node,
    cleanupNode,
  ],
})
