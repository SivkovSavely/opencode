import { expect, test } from "bun:test"
import path from "node:path"
import { symlink } from "node:fs/promises"
import { Effect } from "effect"
import { QueueConflict } from "@opencode/core/plugin/queue-conflict"
import { PluginModule } from "@opencode/core/plugin/module"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Npm } from "@opencode/util/npm"
import { PluginTestLayer } from "./plugin/fixture"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

test("competing plugin identity is exact across npm, repository and local source forms", () => {
  for (const spec of [
    "opencode-queue",
    "opencode-queue@1.0.0",
    "npm:opencode-queue@latest",
    "mirsella/opencode-queue",
    "github:mirsella/opencode-queue#main",
    "git+https://github.com/mirsella/opencode-queue.git#main",
    "git@github.com:mirsella/opencode-queue.git",
    "/tmp/opencode-queue/index.ts",
    "file:///tmp/opencode-queue.ts",
    "C:\\fixture\\opencode-queue.js",
  ])
    expect(QueueConflict.matches(spec)).toBe(true)
  for (const spec of [
    "opencode-queue-extra",
    "@other/opencode-queue",
    "other/opencode-queue",
    "https://github.com/other/opencode-queue",
    "https://github.com/mirsella/opencode-queue-tools",
    "/tmp/queue.ts",
    "/tmp/opencode-queue-tools/index.ts",
    "my-opencode-queue",
  ])
    expect(QueueConflict.matches(spec)).toBe(false)
  expect(QueueConflict.matches("/tmp/renamed", { name: "opencode-queue" })).toBe(true)
  expect(QueueConflict.matches("/tmp/renamed", { name: "other-queue" })).toBe(false)
})

const it = testEffect(PluginTestLayer)
it.live(
  "rejects known queue sources before installation and resolves local, symlink, and cached package identities",
  () =>
    Effect.gen(function* () {
      const modules = yield* PluginModule.make().pipe(Effect.provide(Watcher.testLayer))
      const npm = yield* Npm.Service
      const installs: string[] = []
      const reject = (target: string) =>
        modules.load({ type: "add", target, options: {} }).pipe(
          Effect.provideService(Npm.Service, {
            ...npm,
            add: (spec) =>
              Effect.sync(() => {
                installs.push(spec)
                throw new Error("Installer must not run")
              }),
          }),
          Effect.flip,
          Effect.tap((error) =>
            Effect.sync(() =>
              expect(error).toMatchObject({ _tag: "PluginModule.LoadError", message: QueueConflict.Diagnostic }),
            ),
          ),
        )
      yield* reject("opencode-queue@latest")
      yield* reject("github:mirsella/opencode-queue")
      const directory = yield* tmpdirScoped()
      const renamed = path.join(directory.path, "renamed")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(renamed, "package.json"),
          JSON.stringify({ name: "opencode-queue", exports: { ".": "./index.ts" } }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(renamed, "index.ts"), 'throw new Error("Plugin evaluation must not run")'),
      )
      yield* reject(renamed)
      const installed = yield* modules
        .load({ type: "add", target: "queue-alias", options: {} }, { install: false })
        .pipe(
          Effect.provideService(Npm.Service, {
            ...npm,
            add: () => Effect.die("Installer must not run for cached resolution"),
            resolve: () => Effect.succeed({ directory: renamed, name: "queue-alias" }),
          }),
          Effect.flip,
        )
      expect(installed).toMatchObject({ _tag: "PluginModule.LoadError", message: QueueConflict.Diagnostic })
      const named = path.join(directory.path, "opencode-queue")
      yield* Effect.promise(() =>
        Bun.write(path.join(named, "index.ts"), 'throw new Error("Canonical evaluation must not run")'),
      )
      const link = path.join(directory.path, "innocent")
      yield* Effect.promise(() => symlink(named, link, process.platform === "win32" ? "junction" : "dir"))
      yield* reject(link)
      expect(installs).toEqual([])
    }),
)
