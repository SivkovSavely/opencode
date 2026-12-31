import { isUtf8 } from "node:buffer"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { project } from "./projection.js"

const maxBytes = 8 * 1024 * 1024
const flags = constants.O_RDONLY | constants.O_NOFOLLOW

export async function readSnapshot(sessionID) {
  const invalid = { sessionID, state: "invalid" }
  const unavailable = { sessionID, state: "unavailable" }
  if (typeof sessionID !== "string" || !/^ses_[A-Za-z0-9_-]{1,124}$/.test(sessionID)) return invalid

  const handles = []
  try {
    const home = process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share")
    if (process.platform !== "linux" || !path.isAbsolute(home)) return unavailable

    // Pin each parent so a rename cannot redirect a later nofollow open.
    let dir = await open("/", flags | constants.O_DIRECTORY)
    handles.push(dir)
    for (const name of path.join(home, "opencode/storage/plugin/dcp").split("/").filter(Boolean)) {
      dir = await open(`/proc/self/fd/${dir.fd}/${name}`, flags | constants.O_DIRECTORY)
      handles.push(dir)
    }
    const file = await open(`/proc/self/fd/${dir.fd}/${sessionID}.json`, flags | constants.O_NONBLOCK)
    handles.push(file)
    const before = await file.stat()
    if (!before.isFile() || before.size > maxBytes) return invalid

    const buffer = Buffer.alloc(before.size)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) return invalid
      length += bytesRead
    }
    const after = await file.stat()
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return invalid
    if (!isUtf8(buffer)) return invalid
    return project(sessionID, JSON.parse(buffer.toString("utf8")))
  } catch (error) {
    if (error.code === "ENOENT") return { sessionID, state: "missing" }
    if (error instanceof SyntaxError || error.code === "ELOOP" || error.code === "ENOTDIR") return invalid
    return unavailable
  } finally {
    await Promise.allSettled(handles.map((handle) => handle.close()))
  }
}
