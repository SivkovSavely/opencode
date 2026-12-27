import { createHash } from "node:crypto"
import { once } from "node:events"
import { realpath } from "node:fs/promises"
import { createServer } from "node:net"
import { busy, openLock } from "../commands/handlers/auth/codex-lock"

export async function tryServiceLock(file: string) {
  // Never unlink this file: contenders must lock the same inode across registration renames.
  const lock = `${file}.lock.sqlite`
  const db = await openLock(lock)
  try {
    db.exec("PRAGMA busy_timeout = 0")
    db.exec("BEGIN IMMEDIATE")
    if (process.platform !== "linux") return db

    // Closing any descriptor for this inode can drop the process's POSIX locks.
    // An abstract socket stays bound independently until close or process exit.
    const digest = createHash("sha256").update(await realpath(lock)).digest("hex")
    const server = createServer((socket) => socket.destroy())
    const ready = once(server, "listening")
    server.listen({ path: `\0opencode-service-${digest}`, exclusive: true })
    await ready
    server.unref()
    return {
      close() {
        server.close()
        db.close()
      },
    }
  } catch (error) {
    db.close()
    if (busy(error)) return undefined
    if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") return undefined
    throw error
  }
}
