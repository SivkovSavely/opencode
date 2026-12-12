import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { scheduleBackend } from "../e2e/utils/schedule-backend"

// The dummy uses a POSIX executable shebang as the BUN_BINARY override.
test.skipIf(process.platform === "win32")("cleans up an unverified schedule child after failed readiness", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "schedule-child-test-"))
  const binary = path.join(directory, "dummy")
  const marker = path.join(directory, "child.json")
  const previous = process.env.BUN_BINARY

  try {
    await Bun.write(
      binary,
      `#!${process.execPath}
import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, directory: process.argv[4] }))
console.log('F035_UI_READY ' + JSON.stringify({ token: 'wrong', pid: process.pid, url: 'http://127.0.0.1' }))
setTimeout(() => process.exit(1), 15000)
`,
    )
    await chmod(binary, 0o700)
    process.env.BUN_BINARY = binary

    await expect(scheduleBackend()).rejects.toThrow("Owned child identity mismatch")
    // SAFETY: the dummy above is the only writer in this private directory and writes both fields before readiness.
    const child = (await Bun.file(marker).json()) as { pid: number; directory: string }
    expect(child.pid).toBeGreaterThan(0)
    expect(path.basename(child.directory)).toStartWith("f035-native-ui-")
    expect(() => process.kill(child.pid, 0)).toThrow()
    await expect(stat(child.directory)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    if (previous === undefined) delete process.env.BUN_BINARY
    else process.env.BUN_BINARY = previous
    await rm(directory, { recursive: true, force: true })
  }
}, 8_000)
