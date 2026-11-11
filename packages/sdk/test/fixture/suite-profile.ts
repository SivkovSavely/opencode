import { mkdtemp, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { isolatedEnvironment } from "../../../script/src/isolated-environment"

export async function suiteProfile() {
  const original = { ...process.env }
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-sdk-suite-"))
  await Promise.all(["home", "config", "cache", "data", "state", "tmp"].map((name) => mkdir(`${root}/${name}`)))
  Object.keys(process.env).forEach((key) => delete process.env[key])
  Object.assign(
    process.env,
    isolatedEnvironment(root, process.platform === "win32" ? { PATH: original.PATH ?? "" } : {}),
  )
  const state = { closed: false }
  return {
    root,
    async [Symbol.asyncDispose]() {
      if (state.closed) return
      state.closed = true
      try {
        await rm(root, { recursive: true })
      } finally {
        Object.keys(process.env).forEach((key) => delete process.env[key])
        Object.assign(process.env, original)
      }
    },
  }
}
