export * as ManagedProfile from "./managed-profile.js"

import { realpath } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Context, Effect, Option, Schema } from "effect"
import { Npm } from "@opencode/util/npm"
import { ManagedWorkspace } from "./managed-workspace.js"

export class Error extends Schema.TaggedError<Error>()("ManagedProfile.Error", {
  message: Schema.String,
}) {}

export const unsafePlugin = (name: string) => /(?:^|[/\\])opencode-pty(?:@[^/]*)?$/.test(name)

/** Capture once at startup. This is privileged-code policy, not a sandbox or hot unload. */
export function capture(
  profile: string | undefined,
  allowlist: string | undefined,
  workspace?: string,
  rustToolchain?: string,
) {
  const enabled = profile === "1"
  const allowed: readonly string[] = Option.getOrElse(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))(allowlist),
    () => [],
  )
  return Object.freeze({
    enabled,
    coverageEligible: enabled && allowed.length === 0,
    workspace,
    rustToolchain,
    plugin: (target: string) =>
      Effect.gen(function* () {
        if (!enabled) return
        if (unsafePlugin(target)) return yield* new Error({ message: "Managed profile refuses opencode-pty" })
        if (!path.isAbsolute(target) && !(yield* Effect.promise(() => Npm.isExactRegistryPackage(target))))
          return yield* new Error({ message: `Managed profile requires an exact registry package version: ${target}` })
        const identity = path.isAbsolute(target)
          ? pathToFileURL(yield* Effect.tryPromise(() => realpath(target))).href
          : target
        if (!allowed.includes(identity))
          return yield* new Error({
            message: `External server plugin is not approved by the managed profile: ${identity}`,
          })
      }),
    shell: Effect.suspend(() =>
      enabled
        ? Effect.fail(
            new Error({
              message: "Managed shell execution requires the F025 tracked launcher; host fallback is refused",
            }),
          )
        : Effect.void,
    ),
  })
}

export const workQueueEnvironment = process.env.OPENCODE_MANAGED_WORK_QUEUE

export const startup = capture(
  process.env.OPENCODE_MANAGED_PROFILE,
  process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST,
  ManagedWorkspace.startup?.directory,
  process.env.OPENCODE_MANAGED_RUST_TOOLCHAIN,
)

export const Policy = Context.Reference<typeof startup>("@opencode/ManagedProfile", {
  defaultValue: () => startup,
})
