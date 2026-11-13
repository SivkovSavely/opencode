import { expect, test } from "bun:test"
import { mkdir, realpath, symlink, chmod } from "node:fs/promises"
import path from "node:path"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { tmpdir } from "./fixture/tmpdir"

test("dedicated startup requires managed mode and a supplied canonical existing directory", async () => {
  await using temporary = await tmpdir()
  const directory = await realpath(temporary.path)
  expect(ManagedWorkspace.capture(false, directory)).toBeUndefined()
  expect(ManagedWorkspace.capture(true, undefined)).toBeUndefined()
  expect(ManagedWorkspace.capture(true, directory)?.directory).toBe(directory)
  await symlink(directory, path.join(directory, "alias"))
  for (const value of ["", ".", path.join(directory, "absent"), path.join(directory, "alias"), `${directory}/`])
    expect(() => ManagedWorkspace.capture(true, value)).toThrow()
  const inaccessible = path.join(directory, "inaccessible")
  await mkdir(inaccessible)
  await chmod(inaccessible, 0)
  expect(() => ManagedWorkspace.capture(true, inaccessible)).toThrow()
  await chmod(inaccessible, 0o700)
})

test("captured binding cannot be retargeted by later environment or project-file edits", async () => {
  await using temporary = await tmpdir()
  const directory = await realpath(temporary.path)
  const policy = ManagedWorkspace.capture(true, directory)
  expect(Object.isFrozen(policy)).toBe(true)
  expect(policy?.directory).toBe(directory)
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `
      import { startup } from ${JSON.stringify(new URL("../src/managed-workspace.ts", import.meta.url).pathname)};
      process.env.OPENCODE_MANAGED_WORKSPACE = "/foreign";
      await Bun.write(${JSON.stringify(path.join(directory, "opencode.json"))}, JSON.stringify({ OPENCODE_MANAGED_WORKSPACE: "/foreign" }));
      if (startup?.directory !== ${JSON.stringify(directory)}) throw new Error("retargeted startup");
      console.log(startup.directory);
    `,
    ],
    cwd: directory,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: directory,
      USERPROFILE: directory,
      APPDATA: directory,
      LOCALAPPDATA: directory,
      XDG_CONFIG_HOME: directory,
      XDG_DATA_HOME: directory,
      XDG_CACHE_HOME: directory,
      XDG_STATE_HOME: directory,
      XDG_RUNTIME_DIR: directory,
      TMPDIR: directory,
      TMP: directory,
      TEMP: directory,
      OPENCODE_TEST_HOME: directory,
      OPENCODE_CONFIG_DIR: directory,
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_MANAGED_PROFILE: "1",
      OPENCODE_MANAGED_WORKSPACE: directory,
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_SHARE: "1",
      OTEL_SDK_DISABLED: "true",
      DO_NOT_TRACK: "1",
    },
  })
  expect(child.stderr.toString()).toBe("")
  expect(child.exitCode).toBe(0)
  expect(child.stdout.toString().trim()).toBe(directory)
})
