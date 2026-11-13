export * as ManagedWorkspace from "./managed-workspace.js"

import { accessSync, constants, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { Context } from "effect"

/** Trusted startup policy only. Omission is not dedicated HTTP isolation. */
export function capture(enabled: boolean, directory: string | undefined) {
  if (!enabled || directory === undefined) return undefined
  if (!directory || !path.isAbsolute(directory) || realpathSync.native(directory) !== directory)
    throw new Error("Managed workspace must be an existing absolute canonical directory")
  if (!statSync(directory).isDirectory()) throw new Error("Managed workspace must be a directory")
  accessSync(directory, constants.R_OK | constants.X_OK)
  return Object.freeze({ directory })
}

export const startup = capture(process.env.OPENCODE_MANAGED_PROFILE === "1", process.env.OPENCODE_MANAGED_WORKSPACE)

export const Policy = Context.Reference<typeof startup>("@opencode/ManagedWorkspace", {
  defaultValue: () => startup,
})
