import { describe, expect } from "bun:test"
import path from "path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Exit, Fiber, Layer, Result } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { GlobalProjectList } from "@/server/global-project-list"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([FSUtil.node, CrossSpawnSpawner.node, GlobalProjectList.node])))
const posix = process.platform === "win32" ? it.live.skip : it.live

function remap(root: string, file: string) {
  if (file === Global.Path.data) return root
  if (file.startsWith(Global.Path.data + path.sep)) return path.join(root, path.relative(Global.Path.data, file))
  return file
}

function remappedFs(root: string, gate?: { file: string; wait: Effect.Effect<void> }) {
  return Layer.effect(
    FSUtil.Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      return FSUtil.Service.of({
        ...fs,
        isDir: (file) => fs.isDir(remap(root, file)),
        readJson: (file) => {
          const target = remap(root, file)
          const read = fs.readJson(target)
          return target === gate?.file ? gate.wait.pipe(Effect.andThen(read)) : read
        },
        writeWithDirs: (file, content, mode) => fs.writeWithDirs(remap(root, file), content, mode),
        readFileString: (file) => fs.readFileString(remap(root, file)),
        remove: (file) => fs.remove(remap(root, file)),
        glob: (pattern, options) =>
          fs.glob(pattern, options?.cwd ? { ...options, cwd: remap(root, options.cwd) } : options),
      })
    }),
  ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
}

// Layer.fresh forces a new GlobalProjectList (and Storage) so each build re-reads
// the persisted file from `root` instead of reusing an in-memory copy.
const service = (fs: Layer.Layer<FSUtil.Service>) =>
  Layer.fresh(LayerNode.compile(GlobalProjectList.node, [[FSUtil.node, fs]]))

const withService = <A, E>(root: string, run: (svc: GlobalProjectList.Interface) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* run(yield* GlobalProjectList.Service)
  }).pipe(Effect.provide(service(remappedFs(root))))

const readAfterCancellation = Effect.fnUntraced(function* <A, E>(
  name: string,
  contents: unknown,
  read: (svc: GlobalProjectList.Interface) => Effect.Effect<A, E>,
) {
  const fs = yield* FSUtil.Service
  const root = yield* tmpdirScoped()
  const file = path.join(root, "storage", "global", name)
  yield* fs.writeWithDirs(file, JSON.stringify(contents))
  // Keep Storage's own lazy migration out of the gated project read.
  yield* fs.writeWithDirs(path.join(root, "storage", "migration"), "2")

  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const open = Deferred.succeed(release, undefined)
  let reads = 0
  const wait = Effect.sync(() => reads++).pipe(
    Effect.andThen(Deferred.succeed(started, undefined)),
    Effect.andThen(Deferred.await(release)),
  )

  return yield* Effect.gen(function* () {
    const svc = yield* GlobalProjectList.Service
    const first = yield* read(svc).pipe(Effect.forkScoped)
    yield* awaitWithTimeout(Deferred.await(started), `first read of ${name} did not reach the gate`)
    const waiting = yield* Effect.forkScoped(read(svc), { startImmediately: true })
    yield* awaitWithTimeout(Fiber.interrupt(first), `first read of ${name} did not cancel`)
    expect(Exit.hasInterrupts(yield* Fiber.await(first))).toBe(true)

    yield* open
    const exit = yield* awaitWithTimeout(Fiber.await(waiting), `waiting read of ${name} did not finish`)
    expect(reads).toBe(1)
    return exit
  }).pipe(Effect.ensuring(open), Effect.provide(service(remappedFs(root, { file, wait }))))
})

describe("GlobalProjectList", () => {
  it.live("lists saved projects after cancellation of the first read", () =>
    Effect.gen(function* () {
      const projects = ["/first", "/second"]
      const exit = yield* readAfterCancellation("projects.json", { projects }, (svc) => svc.list())
      expect(exit).toEqual(Exit.succeed(projects))
    }),
  )

  it.live("loads saved appearance after cancellation of the first read", () =>
    Effect.gen(function* () {
      const snapshot = { revision: 3, entries: { "/first": { name: "First" } } }
      const exit = yield* readAfterCancellation("project-appearance.json", snapshot, (svc) => svc.getAppearance())
      expect(exit).toEqual(Exit.succeed(snapshot))
    }),
  )

  it.live("starts empty and persists an additive migration merge", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp, "data")

      yield* withService(root, (svc) =>
        Effect.gen(function* () {
          expect(yield* svc.list()).toEqual([])
          expect(yield* svc.apply({ type: "merge", projects: ["/a", "/b"] })).toEqual(["/a", "/b"])
        }),
      )

      yield* withService(root, (svc) =>
        Effect.gen(function* () {
          // A later client merges its own browser list; existing server order wins.
          expect(yield* svc.apply({ type: "merge", projects: ["/b", "/c", "/d"] })).toEqual(["/a", "/b", "/c", "/d"])
          expect(yield* svc.list()).toEqual(["/a", "/b", "/c", "/d"])
        }),
      )
    }),
  )

  it.live("deduplicates normalized paths while keeping the first spelling", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp, "data")

      yield* withService(root, (svc) =>
        Effect.gen(function* () {
          expect(yield* svc.apply({ type: "merge", projects: ["/a/", "/b", "/a", "/b/", ""] })).toEqual(["/a/", "/b"])
          expect(yield* svc.apply({ type: "add", directory: "/a" })).toEqual(["/a/", "/b"])
          expect(yield* svc.apply({ type: "add", directory: "/c" })).toEqual(["/c", "/a/", "/b"])
          expect(yield* svc.apply({ type: "add", directory: "C:\\repo" })).toEqual(["C:\\repo", "/c", "/a/", "/b"])
          expect(yield* svc.apply({ type: "add", directory: "C:/repo/" })).toEqual(["C:\\repo", "/c", "/a/", "/b"])
          expect(yield* svc.apply({ type: "remove", directory: "/b/" })).toEqual(["C:\\repo", "/c", "/a/"])
          expect(yield* svc.apply({ type: "remove", directory: "C:/repo" })).toEqual(["/c", "/a/"])
        }),
      )
    }),
  )

  it.live("reorders with move and clamps out-of-range indexes", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp, "data")

      yield* withService(root, (svc) =>
        Effect.gen(function* () {
          yield* svc.apply({ type: "merge", projects: ["/a", "/b", "/c"] })
          expect(yield* svc.apply({ type: "move", directory: "/a", toIndex: 2 })).toEqual(["/b", "/c", "/a"])
          expect(yield* svc.apply({ type: "move", directory: "/a", toIndex: 99 })).toEqual(["/b", "/c", "/a"])
          expect(yield* svc.apply({ type: "move", directory: "/a", toIndex: -5 })).toEqual(["/a", "/b", "/c"])
          expect(yield* svc.apply({ type: "move", directory: "/missing", toIndex: 0 })).toEqual(["/a", "/b", "/c"])
        }),
      )
    }),
  )

  it.live("serializes concurrent mutations without losing updates", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp, "data")

      yield* withService(root, (svc) =>
        Effect.gen(function* () {
          const directories = Array.from({ length: 20 }, (_, index) => `/project-${index}`)
          yield* Effect.all(
            directories.map((directory) => svc.apply({ type: "add", directory })),
            { concurrency: "unbounded" },
          )

          expect([...(yield* svc.list())].toSorted()).toEqual([...directories].toSorted())
        }),
      )

      yield* withService(root, (svc) =>
        Effect.gen(function* () {
          expect(yield* svc.list()).toHaveLength(20)
        }),
      )
    }),
  )

  posix("reloads the last saved appearance snapshot after a partial write fails", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp, "opencode")
      const before = { revision: 2, entries: { "/a": { name: "First" }, "/b": { color: "blue" } } }
      yield* fs.writeWithDirs(path.join(root, "storage", "global", "project-appearance.json"), JSON.stringify(before))

      // Limit regular file writes only in the child; ignore SIGXFSZ so the write returns EFBIG.
      const child = yield* Effect.sync(() =>
        Bun.spawnSync(
          [
            "sh",
            "-c",
            `trap '' XFSZ && ulimit -f 1 && exec "$@"`,
            "appearance-write",
            process.execPath,
            "run",
            path.join(import.meta.dir, "fixtures/appearance-write.ts"),
          ],
          { env: { ...process.env, XDG_DATA_HOME: tmp }, timeout: 5000 },
        ),
      )
      expect(child.stderr.toString()).toBe("")
      expect(child.exitCode).toBe(0)
      expect(child.stdout.toString()).toMatch(/EFBIG|file too large/i)

      const reloaded = yield* withService(root, (svc) => svc.getAppearance().pipe(Effect.result))
      expect(reloaded).toEqual(Result.succeed(before))
    }),
  )
})
