import { expect, test } from "bun:test"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { openSync, closeSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir.js"

test("real Bun and non-Bun Node SQLite adapters write/read each other's mixed TEXT/OCEZ sources", async () => {
  await using dir = await tmpdir()
  const root = process.env.F034_EVIDENCE
    ? path.join(process.env.F034_EVIDENCE, `runtime-${crypto.randomUUID()}`)
    : dir.path
  await mkdir(root, { recursive: true, mode: 0o700 })
  const build = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "fixture/event-runtime.ts")],
    target: "node",
    format: "esm",
    external: ["bun:sqlite"],
    outdir: root,
  })
  expect(build.success).toBe(true)
  const argv = path.join(root, "event-runtime.js")
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir.path,
    XDG_CONFIG_HOME: dir.path,
    XDG_DATA_HOME: dir.path,
    XDG_CACHE_HOME: dir.path,
    XDG_STATE_HOME: dir.path,
    TMPDIR: dir.path,
    TMP: dir.path,
    TEMP: dir.path,
    OPENCODE_CONFIG_DIR: dir.path,
    OPENCODE_CONFIG_CONTENT: "{}",
    BUN_OPTIONS: "--no-env-file",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_SHARE: "true",
    OPENCODE_DISABLE_TELEMETRY: "true",
    DO_NOT_TRACK: "1",
  }
  for (const [index, runtime, mode, database] of [
    [0, "bun", "write", "bun.sqlite"],
    [1, "node", "read", "bun.sqlite"],
    [2, "node", "write", "node.sqlite"],
    [3, "bun", "read", "node.sqlite"],
  ] as const) {
    const command = [
      runtime === "bun" ? process.execPath : "node",
      ...(runtime === "bun" ? ["--no-env-file"] : []),
      argv,
      runtime,
      mode,
      path.join(root, database),
    ]
    const start = new Date().toISOString()
    const descriptor = openSync(path.join(root, `${index}.log`), "wx", 0o600)
    const child = Bun.spawn(command, { cwd: dir.path, env, stdout: descriptor, stderr: descriptor })
    const exit = await child.exited
    closeSync(descriptor)
    const combined = await readFile(path.join(root, `${index}.log`), "utf8")
    await writeFile(
      path.join(root, `${index}.receipt.json`),
      JSON.stringify(
        {
          argv: command,
          cwd: dir.path,
          env,
          parentPID: process.pid,
          pid: child.pid,
          start,
          end: new Date().toISOString(),
          exit,
          logSHA256: createHash("sha256").update(combined).digest("hex"),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )
    expect(combined).toContain('"sourceUnchanged":true')
    expect(exit).toBe(0)
    if (runtime === "node") expect(combined).toContain('"bun":null')
  }
})
