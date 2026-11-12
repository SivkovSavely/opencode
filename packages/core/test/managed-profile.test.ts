import { expect } from "bun:test"
import { Effect } from "effect"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import { PluginModule } from "@opencode/core/plugin/module"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Directory, Document } from "@opencode/schema/config"
import { AbsolutePath } from "@opencode/schema/schema"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Npm } from "@opencode/util/npm"

it.effect("only exact startup opt-in restricts external server code and shell", () =>
  Effect.gen(function* () {
    for (const flag of [undefined, "0", "true", "01"]) {
      const policy = ManagedProfile.capture(flag, undefined)
      expect(policy.enabled).toBe(false)
      expect(policy.coverageEligible).toBe(false)
      yield* policy.plugin("arbitrary-plugin@1")
      yield* policy.shell
    }
    for (const value of [undefined, "invalid", "{}", '"package"', '["package",1]', "[]"]) {
      const policy = ManagedProfile.capture("1", value)
      expect(policy.coverageEligible).toBe(true)
      expect(yield* policy.plugin("package").pipe(Effect.flip)).toMatchObject({ _tag: "ManagedProfile.Error" })
      expect(yield* policy.shell.pipe(Effect.flip)).toMatchObject({
        message: expect.stringContaining("host fallback is refused"),
      })
    }
    const policy = ManagedProfile.capture("1", '["package@1.2.3","opencode-pty@1","@scope/opencode-pty@2"]')
    yield* policy.plugin("package@1.2.3")
    expect(policy.coverageEligible).toBe(false)
    for (const target of ["package", "package@1.2.4", "opencode-pty@1", "@scope/opencode-pty@2"])
      expect(yield* policy.plugin(target).pipe(Effect.flip)).toMatchObject({ _tag: "ManagedProfile.Error" })
  }),
)

it.effect("managed registry authority requires an exact package version even when allowlisted", () =>
  Effect.gen(function* () {
    for (const target of [
      "example",
      "example@latest",
      "example@next",
      "example@^1",
      "example@1",
      "example@1.2",
      "example@~1.2.3",
      "example@*",
      "example@1.2.x",
      "example@>=1.2.3",
      "example@1.2.3 || 2.0.0",
      "@scope/example",
      "@scope/example@latest",
      "@scope/example@^1.2.3",
      "@scope/example@*",
      "alias@npm:example@1.2.3",
      "example@file:./plugin",
      "https://example.invalid/example-1.2.3.tgz",
      "git+https://example.invalid/example.git#0123456789012345678901234567890123456789",
      "github:example/plugin#main",
    ]) {
      const result = yield* ManagedProfile.capture("1", JSON.stringify([target]))
        .plugin(target)
        .pipe(Effect.result)
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ManagedProfile.Error" } })
      yield* ManagedProfile.capture(undefined, JSON.stringify([target])).plugin(target)
    }
    for (const target of [
      "example@1.2.3",
      "example@0.0.0",
      "example@1.2.3-rc.1",
      "example@1.2.3+build.5",
      "@scope/example@1.2.3",
      "@scope/example@1.2.3-rc.1+build.5",
    ])
      yield* ManagedProfile.capture("1", JSON.stringify([target])).plugin(target)
  }),
)

testEffect(PluginTestLayer).live(
  "mutable and nonregistry approvals never reach native installation or evaluation",
  () =>
    Effect.gen(function* () {
      const npm = yield* Npm.Service
      const installations: string[] = []
      for (const target of [
        "example@latest",
        "@scope/example@^1.2.3",
        "alias@npm:example@1.2.3",
        "github:example/plugin",
      ]) {
        const modules = yield* PluginModule.make().pipe(
          Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", JSON.stringify([target]))),
        )
        const result = yield* modules.load({ type: "add", target, options: {} }).pipe(
          Effect.provideService(Npm.Service, {
            ...npm,
            add: (specifier) =>
              Effect.sync(() => {
                installations.push(specifier)
                throw new Error("Unapproved native installation")
              }),
          }),
          Effect.flip,
        )
        expect(result).toMatchObject({
          _tag: "PluginModule.LoadError",
          message: expect.stringContaining("requires an exact registry package version"),
        })
      }
      expect(installations).toEqual([])
    }).pipe(Effect.provide(Watcher.testLayer)),
)

it.live("local sources match only their canonical absolute file URL", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(directory.path, "plugin.js")
    yield* Effect.promise(() => Bun.write(file, "export default {}"))
    const canonical = pathToFileURL(yield* Effect.promise(() => realpath(file))).href
    yield* ManagedProfile.capture("1", JSON.stringify([canonical])).plugin(file)
    for (const allowed of [file, "./plugin.js", `${canonical}?version=1`])
      expect(
        yield* ManagedProfile.capture("1", JSON.stringify([allowed]))
          .plugin(file)
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "ManagedProfile.Error" })
  }),
)

testEffect(PluginTestLayer).live(
  "configured and discovered server plugins share the native startup gate before evaluation",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const configured = path.join(directory.path, "configured")
      const discovered = path.join(directory.path, "plugins", "discovered.js")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(configured, "package.json"),
          JSON.stringify({ name: "configured-fixture", exports: { ".": "./index.js" } }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(configured, "index.js"), 'export default { id: "configured-fixture", effect() {} }'),
      )
      yield* Effect.promise(() => Bun.write(discovered, 'export default { id: "discovered-fixture", effect() {} }'))
      yield* Effect.gen(function* () {
        const sources = yield* ConfigPluginSource.Service
        const operations = (yield* sources.operations()).filter((operation) => operation.type === "add")
        expect(operations.map((operation) => operation.target).sort()).toEqual([configured, discovered].sort())
        const denied = yield* PluginModule.make().pipe(
          Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]")),
        )
        for (const operation of operations)
          expect(yield* denied.load(operation).pipe(Effect.flip)).toMatchObject({
            _tag: "PluginModule.LoadError",
            message: expect.stringContaining("not approved"),
          })
        const identities = yield* Effect.promise(() =>
          Promise.all([configured, discovered].map(async (target) => pathToFileURL(await realpath(target)).href)),
        )
        const allowed = yield* PluginModule.make().pipe(
          Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", JSON.stringify(identities))),
        )
        for (const operation of operations)
          expect(yield* allowed.load(operation)).toMatchObject({ features: { server: true } })
        // The captured policy remains in force for subsequent loads; no environment hot-unload contract.
        for (const operation of operations)
          expect(yield* denied.load(operation).pipe(Effect.flip)).toMatchObject({ _tag: "PluginModule.LoadError" })
        yield* Effect.promise(() =>
          Bun.write(
            path.join(configured, "package.json"),
            JSON.stringify({ name: "opencode-pty", exports: { ".": "./index.js" } }),
          ),
        )
        yield* Effect.promise(() =>
          Bun.write(path.join(configured, "index.js"), 'throw new Error("unsafe plugin must not evaluate")'),
        )
        const operation = operations.find((operation) => operation.target === configured)
        if (!operation) return yield* Effect.die(new Error("Missing configured fixture"))
        expect(yield* allowed.load(operation).pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining("opencode-pty"),
        })
      }).pipe(
        Effect.provide(ConfigPluginSource.layer),
        Effect.provide(Watcher.testLayer),
        Effect.provide(
          Config.testLayer([
            new Directory({ type: "directory", path: AbsolutePath.make(directory.path) }),
            new Document({
              type: "document",
              path: AbsolutePath.make(path.join(directory.path, "opencode.json")),
              info: { plugins: ["./configured"] },
            }),
          ]),
        ),
      )
    }),
)
