import { expect } from "bun:test"
import fs from "node:fs/promises"
import { accessSync, closeSync, constants, statSync, watch } from "node:fs"
import path from "node:path"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Shell } from "@opencode/core/shell"
import { ID } from "@opencode/schema/shell"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { tempLocationLayer } from "./fixture/location"
import { it } from "./lib/effect"

const layer = AppNodeBuilder.build(Shell.node, [
  Location.node.replace(tempLocationLayer),
  Global.node.replace(tempGlobalLayer),
  Config.node.replace(Config.testLayer()),
  Environment.node.replace(hostEnvironmentLayer),
])
const command = (code: string) =>
  process.platform === "win32"
    ? `& '${process.execPath.replaceAll("'", "''")}' --no-env-file -e 'eval(Buffer.from("${Buffer.from(code).toString("base64")}","base64").toString())'`
    : `exec ${JSON.stringify(process.execPath)} --no-env-file -e ${JSON.stringify(code)}`

// POSIX process signals and inherited pipe behavior are not available on Windows.
const posixTest = process.platform === "win32" ? it.live.skip : it.live

const closeTest = process.platform === "linux" ? it.live : it.live.skip
it.live("F033 actual terminal Bus listener failure reaches result and output waiters", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const bus = yield* Bus.Service
    const failure = new Error("terminal Shell publication failed")
    const unsubscribe = yield* bus.listen((event) =>
      event.type === "shell.exited" ? Effect.die(failure) : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    const info = yield* shell.create({
      timeout: 5000,
      command: command(
        [
          'const fs = require("node:fs")',
          'const finish = () => { if (fs.existsSync("finish")) watcher.close() }',
          'const watcher = fs.watch(".", finish); process.stdout.write("ready"); finish()',
        ].join("; "),
      ),
    })
    expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("ready")
    const waiting = yield* shell
      .output(info.id, { cursor: 5, experimental: { waitForOutput: true } })
      .pipe(Effect.asVoid, Effect.exit, Effect.forkScoped({ startImmediately: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(info.cwd, "finish"), ""))
    for (const exit of [yield* shell.result(info).pipe(Effect.asVoid, Effect.exit), yield* Fiber.join(waiting)]) {
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit))
        expect(exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === failure)).toBe(true)
    }
    expect((yield* shell.get(info.id)).status).toBe("exited")
    yield* shell.cancel(info.id)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Shell.node, Bus.node]), [
        Location.node.replace(tempLocationLayer),
        Global.node.replace(tempGlobalLayer),
        Config.node.replace(Config.testLayer()),
        Environment.node.replace(hostEnvironmentLayer),
      ]),
    ),
  ),
)

posixTest("F033 cancellation joins an already-terminating command without changing the winning timeout", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({
      shell: "/bin/sh",
      timeout: 5000,
      command: command(
        [
          'const fs = require("node:fs")',
          "let stopping = false",
          'const finish = () => { if (stopping && fs.existsSync("release")) { watcher.close(); process.exit(0) } }',
          'const watcher = fs.watch(".", finish)',
          'process.on("SIGTERM", () => { stopping = true; process.stdout.write("terminating"); finish() })',
          'process.stdout.write("ready")',
        ].join("; "),
      ),
    })
    expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("ready")
    yield* shell.timeout(info.id, 1)
    expect((yield* shell.output(info.id, { cursor: 5, experimental: { waitForOutput: true } })).output).toBe(
      "terminating",
    )
    const cancellation = yield* shell.cancel(info.id).pipe(Effect.forkScoped({ startImmediately: true }))
    expect(cancellation.pollUnsafe()).toBeUndefined()
    yield* Effect.promise(() => fs.writeFile(path.join(info.cwd, "release"), ""))
    yield* Fiber.join(cancellation)
    expect((yield* shell.result(info)).info.status).toBe("timeout")
    expect((yield* shell.output(info.id)).output).toBe("readyterminating")
    expect(yield* Effect.promise(() => fs.readFile(info.file, "utf8"))).toBe("readyterminating")
  }).pipe(Effect.provide(layer)),
)

closeTest("F033 actual late capture close failure completes waiters without phantom running state", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({
      shell: "/bin/sh",
      timeout: 0,
      command: command(
        'process.on("SIGUSR1", () => process.exit(0)); process.stdout.write("partial"); setInterval(() => {}, 60000)',
      ),
    })
    expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("partial")
    const descriptors = yield* Effect.promise(async () =>
      Promise.all(
        (await fs.readdir("/proc/self/fd")).map(async (fd) => ({
          fd: Number(fd),
          target: await fs.readlink(`/proc/self/fd/${fd}`).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined
            throw error
          }),
        })),
      ),
    )
    const descriptor = descriptors.find((entry) => entry.target === info.file)
    if (!descriptor || info.pid === undefined)
      return yield* Effect.die(new Error("Owned capture descriptor/PID missing"))
    // The exact descriptor belongs to this capture. Close it after all writes but before native EOF.
    closeSync(descriptor.fd)
    process.kill(info.pid, "SIGUSR1")
    const exit = yield* shell.wait(info.id).pipe(Effect.timeout("5 seconds"), Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("EBADF")
    expect((yield* shell.get(info.id)).status).not.toBe("running")
    expect((yield* shell.list()).some((entry) => entry.id === info.id)).toBe(false)
    expect(Exit.isFailure(yield* shell.output(info.id).pipe(Effect.exit))).toBe(true)
    yield* shell.cancel(info.id)
  }).pipe(Effect.provide(layer)),
)

it.live("F033 silent output waits terminate, cancel locally, and remount without consuming output", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({ command: command("setInterval(() => {}, 60000)"), timeout: 5000 })
    const abandoned = yield* shell
      .output(info.id, { experimental: { waitForOutput: true } })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    expect(abandoned.pollUnsafe()).toBeUndefined()
    yield* Fiber.interrupt(abandoned)
    expect((yield* shell.get(info.id)).status).toBe("running")
    const remounted = yield* shell
      .output(info.id, { experimental: { waitForOutput: true } })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    expect(remounted.pollUnsafe()).toBeUndefined()
    yield* shell.cancel(info.id)
    expect(yield* Fiber.join(remounted)).toMatchObject({ output: "", size: 0 })
    expect((yield* shell.result(info)).info.status).toBe("killed")
    yield* shell.remove(info.id)
    expect(yield* shell.output(info.id).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
  }).pipe(Effect.provide(layer)),
)

for (const outcome of ["timeout", "killed"] as const) {
  posixTest(`F033 inherited pipes preserve partial output when ${outcome} wins after parent exit`, () =>
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const info = yield* shell.create({
        shell: "/bin/sh",
        timeout: 5000,
        command: command(
          [
            'const cp = require("node:child_process")',
            'cp.spawn(process.execPath, ["--no-env-file", "-e", \'process.stdout.write("inherited"); setInterval(() => {}, 60000)\'], { stdio: ["ignore", 1, 2] }).unref()',
          ].join("; "),
        ),
      })
      expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("inherited")
      if (outcome === "timeout") yield* shell.timeout(info.id, 1)
      if (outcome === "killed") yield* shell.cancel(info.id)
      const result = yield* shell.result(info)
      expect(result.info.status).toBe(outcome)
      expect(result.capture).toMatchObject({ output: "inherited", truncated: false })
      expect(yield* Effect.promise(() => fs.readFile(info.file, "utf8"))).toBe("inherited")
    }).pipe(Effect.provide(layer)),
  )
}

it.live("F033 stream defects retain the original error and join the owned process", () =>
  Effect.gen(function* () {
    const fault = yield* Deferred.make<void>()
    const failure = new Error("owned capture stream defect")
    const environment = Layer.effect(
      Environment.Service,
      Effect.gen(function* () {
        const host = yield* Environment.Service
        return Environment.Service.of({
          ...host,
          spawner: ChildProcessSpawner.make((input) =>
            host.spawner.spawn(input).pipe(
              Effect.map((handle) => ({
                ...handle,
                all: Stream.merge(
                  handle.all,
                  Stream.fromEffect(Deferred.await(fault).pipe(Effect.andThen(Effect.die(failure)))),
                ),
              })),
            ),
          ),
        })
      }),
    ).pipe(Layer.provide(hostEnvironmentLayer))
    yield* Effect.gen(function* () {
      const shell = yield* Shell.Service
      const info = yield* shell.create({
        timeout: 5000,
        command: command('process.stdout.write("partial"); setInterval(() => {}, 60000)'),
      })
      expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("partial")
      yield* Deferred.succeed(fault, undefined)
      const exit = yield* shell.result(info).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit))
        expect(exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === failure)).toBe(true)
      yield* shell.cancel(info.id)
      expect((yield* shell.get(info.id)).status).toBe("killed")
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(Shell.node, [
          Location.node.replace(tempLocationLayer),
          Global.node.replace(tempGlobalLayer),
          Config.node.replace(Config.testLayer()),
          Environment.node.replace(environment),
        ]),
      ),
    )
  }),
)

it.live("F033 a reader remaining open after termination is bounded and marked incomplete", () =>
  Effect.gen(function* () {
    const environment = Layer.effect(
      Environment.Service,
      Effect.gen(function* () {
        const host = yield* Environment.Service
        return Environment.Service.of({
          ...host,
          spawner: ChildProcessSpawner.make((input) =>
            host.spawner
              .spawn(input)
              .pipe(Effect.map((handle) => ({ ...handle, all: Stream.concat(handle.all, Stream.never) }))),
          ),
        })
      }),
    ).pipe(Layer.provide(hostEnvironmentLayer))
    yield* Effect.gen(function* () {
      const shell = yield* Shell.Service
      const info = yield* shell.create({ timeout: 5000, command: command('process.stdout.write("partial")') })
      expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("partial")
      yield* shell.timeout(info.id, 1)
      const result = yield* shell.result(info)
      expect(result.info.status).toBe("timeout")
      expect(result.capture).toMatchObject({
        truncated: true,
        output: expect.stringMatching(/^partial[\s\S]*before EOF/),
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(Shell.node, [
          Location.node.replace(tempLocationLayer),
          Global.node.replace(tempGlobalLayer),
          Config.node.replace(Config.testLayer()),
          Environment.node.replace(environment),
        ]),
      ),
    )
  }),
)

it.live("F033 zero timeout does not bound a running direct parent", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({
      timeout: 0,
      command: command(
        [
          'const fs = require("node:fs")',
          'const finish = () => { if (fs.existsSync("parent-release")) { watcher.close(); process.stdout.write("done") } }',
          'const watcher = fs.watch(".", finish); process.stdout.write("ready"); finish()',
        ].join("; "),
      ),
    })
    yield* Effect.gen(function* () {
      expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("ready")
      const result = yield* shell.result(info).pipe(Effect.forkScoped({ startImmediately: true }))
      // Exceed the post-exit cutoff while the actual parent is still running.
      yield* Effect.sleep("1300 millis")
      expect(result.pollUnsafe()).toBeUndefined()
      expect((yield* shell.get(info.id)).status).toBe("running")
      yield* Effect.promise(() => fs.writeFile(path.join(info.cwd, "parent-release"), ""))
      expect((yield* Fiber.join(result)).capture?.output).toBe("readydone")
    }).pipe(Effect.ensuring(Effect.promise(() => fs.writeFile(path.join(info.cwd, "parent-release"), ""))))
  }).pipe(Effect.provide(layer)),
)

it.live("F033 cold output wait wakes on readable bytes and preserves immediate reads", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({
      timeout: 5000,
      command: command(
        [
          'const fs = require("node:fs")',
          'const emit = () => { if (fs.existsSync("release")) { watcher.close(); process.stdout.write("first"); } }',
          'const watcher = fs.watch(".", emit); emit()',
        ].join("; "),
      ),
    })
    expect(yield* shell.output(info.id)).toMatchObject({ output: "", size: 0 })
    const waiting = yield* shell
      .output(info.id, { experimental: { waitForOutput: true } })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    expect(waiting.pollUnsafe()).toBeUndefined()
    yield* Effect.promise(() => fs.writeFile(path.join(info.cwd, "release"), ""))
    expect(yield* Fiber.join(waiting)).toMatchObject({ output: "first", cursor: 5, size: 5 })
    expect((yield* shell.result(info)).capture?.output).toBe("first")
  }).pipe(Effect.provide(layer)),
)

// Inherited descriptors and POSIX shell process exit are required for this lifecycle regression.
for (const [initialTimeout, exitCode] of [
  [0, 0],
  [5000, 0],
  [0, 7],
] as const) {
  posixTest(
    `F033 bounds inherited output after parent exit ${exitCode} with timeout ${initialTimeout} changed to zero`,
    () =>
      Effect.gen(function* () {
        const shell = yield* Shell.Service
        const child = [
          'const fs = require("node:fs")',
          'const finish = () => { if (fs.existsSync("release-inherited")) { watcher.close(); fs.writeFileSync("child-finished", "") } }',
          'const watcher = fs.watch(".", finish); process.on("SIGTERM", () => { watcher.close(); fs.writeFileSync("child-finished", ""); process.exit(0) }); process.stdout.write("held"); finish()',
        ].join("; ")
        const info = yield* shell.create({
          shell: "/bin/sh",
          timeout: initialTimeout,
          command: command(
            `require("node:child_process").spawn(process.execPath, ["--no-env-file", "-e", ${JSON.stringify(child)}], { stdio: ["ignore", 1, 2] }).unref(); process.exit(${exitCode})`,
          ),
        })
        yield* Effect.gen(function* () {
          expect((yield* shell.output(info.id, { experimental: { waitForOutput: true } })).output).toBe("held")
          if (initialTimeout) yield* shell.timeout(info.id, 0)
          const result = yield* shell.result(info).pipe(Effect.timeout("2500 millis"))
          expect(result.info).toMatchObject({ status: "exited", exit: exitCode })
          expect(result.capture).toMatchObject({
            output: "held\n\n[output capture stopped before EOF]",
            truncated: true,
          })
          expect(yield* Effect.promise(() => fs.readFile(info.file, "utf8"))).toBe("held")
          yield* shell.cancel(info.id)
        }).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              const done = path.join(info.cwd, "child-finished")
              const finished = Promise.withResolvers<void>()
              const watcher = watch(info.cwd, (_event, name) => {
                if (name === "child-finished") finished.resolve()
              })
              const timer = setTimeout(
                () => finished.reject(new Error("Inherited child completion not observed")),
                5000,
              )
              try {
                await fs.writeFile(path.join(info.cwd, "release-inherited"), "")
                if (
                  !(await fs.stat(done).then(
                    () => true,
                    () => false,
                  ))
                )
                  await finished.promise
              } finally {
                clearTimeout(timer)
                watcher.close()
              }
            }),
          ),
        )
      }).pipe(Effect.provide(layer)),
  )
}

posixTest("F033 inherited output after one second is captured before the finite deadline", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({
      shell: "/bin/sh",
      timeout: 5000,
      command: command(
        [
          'const cp = require("node:child_process")',
          'cp.spawn(process.execPath, ["--no-env-file", "-e", \'setTimeout(() => { process.stdout.write("late-out"); process.stderr.write("late-err") }, 1300)\'], { stdio: ["ignore", 1, 2] }).unref()',
          'process.stdout.write("early-")',
        ].join("; "),
      ),
    })
    const result = yield* shell.result(info)
    expect(result.info).toMatchObject({ status: "exited", exit: 0 })
    expect(result.capture?.output).toContain("early-")
    expect(result.capture?.output).toContain("late-out")
    expect(result.capture?.output).toContain("late-err")
    expect(result.capture).toBeDefined()
    expect(yield* Effect.promise(() => fs.readFile(info.file, "utf8"))).toBe(result.capture?.output ?? "")
  }).pipe(Effect.provide(layer)),
)

const fullDevice = (() => {
  if (process.platform === "win32") return false
  try {
    if (!statSync("/dev/full").isCharacterDevice()) return false
    accessSync("/dev/full", constants.W_OK)
    return true
  } catch {
    return false
  }
})()
for (const failure of ["open", "write"] as const) {
  // The write fault requires the POSIX /dev/full device and symlink support.
  ;(failure === "write" && !fullDevice ? it.live.skip : it.live)(
    `F033 actual capture ${failure} failure reaches the caller without successful output`,
    () =>
      Effect.gen(function* () {
        const shell = yield* Shell.Service
        const admitted = yield* Deferred.make<ID>()
        const result = yield* shell
          .create({ timeout: 5000, command: command('process.stdout.write("broken")') }, undefined, (info) =>
            Deferred.succeed(admitted, info.id).pipe(
              Effect.andThen(
                Effect.promise(() => (failure === "open" ? fs.mkdir(info.file) : fs.symlink("/dev/full", info.file))),
              ),
            ),
          )
          .pipe(
            Effect.flatMap((info) => shell.result(info)),
            Effect.exit,
          )
        expect(result._tag).toBe("Failure")
        if (failure === "write") {
          const id = yield* Deferred.await(admitted)
          expect((yield* shell.output(id).pipe(Effect.exit))._tag).toBe("Failure")
        }
        if (Exit.isFailure(result))
          expect(
            result.cause.reasons.some(
              (reason) =>
                Cause.isDieReason(reason) &&
                reason.defect instanceof Error &&
                "code" in reason.defect &&
                (failure === "open"
                  ? ["EISDIR", "EACCES"].includes(String(reason.defect.code))
                  : reason.defect.code === "ENOSPC"),
            ),
          ).toBe(true)
      }).pipe(Effect.provide(layer)),
  )
}

it.live("F033 byte cursors preserve raw capture while UTF-8 pages decode independently", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const bytes = Buffer.from([0x61, 0xe2, 0x82, 0xac, 0xff, 0x62])
    const info = yield* shell.create({
      timeout: 5000,
      command: command(`process.stdout.write(Buffer.from(${JSON.stringify([...bytes])}))`),
    })
    yield* shell.wait(info.id)
    expect(yield* Effect.promise(() => fs.readFile(info.file))).toEqual(bytes)
    const pages = yield* Effect.forEach([0, 2, 4], (cursor) => shell.output(info.id, { cursor, limit: 2 }))
    expect(pages.map((page) => page.cursor)).toEqual([2, 4, 6])
    expect(pages.map((page) => page.output)).toEqual([
      bytes.subarray(0, 2).toString("utf8"),
      bytes.subarray(2, 4).toString("utf8"),
      bytes.subarray(4, 6).toString("utf8"),
    ])
    expect((yield* shell.output(info.id)).output).toBe(bytes.toString("utf8"))
  }).pipe(Effect.provide(layer)),
)
