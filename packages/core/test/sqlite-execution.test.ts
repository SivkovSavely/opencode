import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test.each(["bun", "node"])("%s SQLite execution and hang diagnostics are independent", async (runtime) => {
  const root = mkdtempSync(join(tmpdir(), "sqlite-execution-"))
  try {
    const fixture = join(import.meta.dir, "fixture/sqlite-execution.ts")
    const command = [process.execPath, "--no-env-file", fixture]
    if (runtime === "node") {
      const build = await Bun.build({
        entrypoints: [fixture],
        target: "node",
        outdir: root,
        naming: "fixture.mjs",
        sourcemap: "inline",
      })
      expect(build.success, JSON.stringify(build.logs)).toBe(true)
      command.splice(0, 3, "node", "--enable-source-maps", build.outputs[0].path)
    }
    for (const hang of [false, true]) {
      for (const sql of [false, true]) {
        const dir = mkdtempSync(join(root, "home-"))
        const result = Bun.spawnSync([...command, dir, runtime === "bun" && hang ? "volume" : "normal"], {
          cwd: dir,
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            TMPDIR: dir,
            XDG_DATA_HOME: dir,
            XDG_CACHE_HOME: dir,
            XDG_CONFIG_HOME: dir,
            XDG_STATE_HOME: dir,
            XDG_RUNTIME_DIR: dir,
            ...(hang && { OPENCODE_HANG_DIAGNOSTICS: "1" }),
            ...(sql && { OPENCODE_SQLITE_EXECUTION_DIAGNOSTICS: "1" }),
          },
        })
        expect(result.exitCode, `hang=${hang} sql=${sql}: ${result.stderr}`).toBe(0)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
