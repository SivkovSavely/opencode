import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

export async function managedFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "managed-native-"))
  const workspace = path.join(root, "workspace")
  await mkdir(workspace)
  return {
    root,
    workspace,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_STATE_HOME: path.join(root, "state"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(root, "cache/transpiler"),
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_SHARE: "1",
      OTEL_SDK_DISABLED: "true",
      DO_NOT_TRACK: "1",
    },
    async [Symbol.asyncDispose]() {
      if ((await readdir(root)).some((name) => name.startsWith("opencode-managed-")))
        throw new Error(`Retained uncertain managed artifacts: ${root}`)
      await rm(root, { recursive: true })
    },
  }
}
