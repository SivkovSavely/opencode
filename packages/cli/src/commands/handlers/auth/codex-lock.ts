export async function openLock(file: string) {
  if (process.versions.bun) {
    // Keep the Bun-only module out of Node's bundle graph.
    const driver = "bun:sqlite"
    const { Database } = await import(driver)
    return new Database(file, { create: true })
  }
  const { DatabaseSync } = await import("node:sqlite")
  return new DatabaseSync(file)
}

export function busy(error: unknown) {
  if (!(error instanceof Error) || !("code" in error)) return false
  if (error.code === "SQLITE_BUSY") return true
  // Node exposes SQLite's extended result code; the low byte is the primary code.
  return error.code === "ERR_SQLITE_ERROR" && "errcode" in error && typeof error.errcode === "number" && (error.errcode & 255) === 5
}
