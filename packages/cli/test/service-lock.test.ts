import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { tryServiceLock } from "../src/services/service-lock"
import { isolatedEnv } from "./fixture/environment"

// Linux abstract sockets protect against POSIX record locks being dropped on close.
test.if(process.platform === "linux")("reading the lock file does not admit another process", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "service-lock-"))
  const file = path.join(dir, "service.json")
  async function contend() {
    const script = `
      import { tryServiceLock } from ${JSON.stringify(import.meta.resolve("../src/services/service-lock"))}
      const lock = await tryServiceLock(${JSON.stringify(file)})
      lock?.close()
      console.log(lock ? "admitted" : "busy")
    `
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: dir, env: isolatedEnv(dir), stderr: "pipe" })
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited])
    expect(err).toBe("")
    expect(code).toBe(0)
    return out.trim()
  }
  try {
    const owner = await tryServiceLock(file)
    if (!owner) throw new Error("First start was denied")
    try {
      expect(await contend()).toBe("busy")
      await readFile(`${file}.lock.sqlite`)
      expect(await contend()).toBe("busy")
    } finally {
      owner.close()
    }
    expect(await contend()).toBe("admitted")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("managed admission survives registration loss and permits stale replacement after close", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "service-lock-"))
  const file = path.join(dir, "service.json")
  try {
    const owner = await tryServiceLock(file)
    if (!owner) throw new Error("First start was denied")
    try {
      await writeFile(file, JSON.stringify({ url: "http://127.0.0.1:4100" }))
      await unlink(file)
      expect(await tryServiceLock(file)).toBeUndefined()
      await writeFile(file, JSON.stringify({ url: "http://127.0.0.1:4101" }))
      expect(await tryServiceLock(file)).toBeUndefined()
    } finally {
      owner.close()
    }
    const next = await tryServiceLock(file)
    expect(next).toBeDefined()
    next?.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
