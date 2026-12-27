import { lstatSync, realpathSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

export function withSnapshot(file, inspect) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file) throw new Error("invalid snapshot")
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) {
      console.error(`refused: ${suffix} sidecar`)
      return 2
    }
  }
  // Immutable prevents SQLite from creating sidecars even for a WAL-mode header.
  const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true })
  try {
    return inspect(db)
  } finally {
    db.close()
  }
}
